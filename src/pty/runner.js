import os from 'node:os';
import { createHookIpc } from '../hooks/ipc.js';
import { writeHookSettings, instrumentationArgs } from '../hooks/inject.js';
import { createTailer } from '../transcript/tailer.js';
import { isEligibleFallback, summarizeFallback } from '../transcript/events.js';
import { ACTIVE_ENV } from '../spawn-utils.js';
import { loadPtyBackend, createPtyTransport } from './transport.js';
import { createPromptDetector } from './prompt-detector.js';
import { containsHumanInput } from './input-classifier.js';
import { createDriver } from '../driver.js';

const MAX_INPUT_BUFFER = 64 * 1024; // cap buffered human input during injection

// Inverse of os.constants.signals: number -> name, for mirroring any child
// signal death onto the wrapper (review M8).
const SIGNAL_NAME = Object.fromEntries(
  Object.entries(os.constants.signals).map(([name, num]) => [num, name]),
);

// Auto-mode interactive run (Stage 2). claude runs inside a PTY so the driver
// can inject `/model` at a clean prompt. Passthrough stays transparent; the
// whole setup is resource-scoped so any failure restores the terminal and
// cleans up (review B5/H11). Returns { code, signal }, or null if the PTY
// backend is unavailable so the caller can fall back to notify-only.
export async function runPty(claudePath, argv, { env = process.env, notifier, restoreTarget }) {
  const backend = await loadPtyBackend();
  if (!backend) return null;

  const now = () => Date.now();
  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  const stdin = process.stdin;
  const stdout = process.stdout;

  const detector = createPromptDetector({ cols: stdout.columns || 120, rows: stdout.rows || 32 });

  let pty = null;
  let tailer = null;
  let currentSession = null;
  let currentPath = null;
  const seenEventUuids = new Set();
  const inputBuffer = []; // human bytes held during an injection transaction

  const driver = createDriver({
    now, delay,
    write: (s) => pty.write(s),
    detector, notifier, restoreTarget,
    onInjectionEnd: resolveBufferedInput,
  });

  let pendingSuspend = false;

  // After an injection transaction ends, either flush the buffered human input
  // (the screen was proven clean) or discard it and warn (review B1) — never
  // flush Enter/paste into an unproven screen. A Ctrl-Z that arrived DURING the
  // transaction is honored only now, after rollback, so we never suspend with a
  // half-injected line on screen (review round-4 B1).
  function resolveBufferedInput(resolvedClean) {
    if (resolvedClean) {
      while (inputBuffer.length) pty.write(inputBuffer.shift());
    } else if (inputBuffer.length) {
      inputBuffer.length = 0;
      notifier.note('input during a failed model-restore was not delivered; please re-enter it');
    }
    if (pendingSuspend) { pendingSuspend = false; suspendSelf(); }
  }

  function bind(sessionId, transcriptPath) {
    try { tailer?.close(); } catch { /* ignore */ }
    currentSession = sessionId;
    currentPath = transcriptPath;
    seenEventUuids.clear();
    driver.onBind(sessionId);
    tailer = createTailer(transcriptPath, {
      onLine(line) {
        let evt; try { evt = JSON.parse(line); } catch { return; }
        driver.onTranscriptEvent(evt);
        if (!isEligibleFallback(evt) || evt.sessionId !== currentSession || seenEventUuids.has(evt.uuid)) return;
        seenEventUuids.add(evt.uuid);
        const summary = summarizeFallback(evt);
        notifier.fallbackDetected(summary);
        driver.onFallback(summary);
      },
      onRecovery: (r) => notifier.note(`transcript ${r}; re-synced`),
      onError: () => {},
    });
  }

  const ipc = createHookIpc({
    onWarn: (m) => notifier.note(m),
    onSessionStart({ sessionId, transcriptPath, source }) {
      if (source === 'compact' && sessionId === currentSession && transcriptPath === currentPath) return;
      const switching = currentSession && (sessionId !== currentSession || transcriptPath !== currentPath);
      if (switching) driver.onSessionSwitch();
      if (sessionId === currentSession && transcriptPath === currentPath && tailer?.bound) return;
      bind(sessionId, transcriptPath);
    },
    onEvent({ name }) {
      if (name === 'Stop') driver.onTurnComplete();
      else if (name === 'UserPromptSubmit') { driver.onTurnStart(); driver.onUserActivity(); }
      else if (name === 'Notification') driver.setDialogOpen(true);
      else if (name === 'PreCompact') driver.onPreCompact();
    },
  });

  // --- terminal + lifecycle, resource-scoped ---
  const prevRaw = stdin.isTTY ? stdin.isRaw : null;
  let rawSet = false;
  let ticking = false;
  let cleaned = false;
  const installed = [];

  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    ticking = false;
    for (const [sig, h] of installed) { try { process.removeListener(sig, h); } catch { /* ignore */ } }
    try { stdin.removeListener('data', onStdin); } catch { /* ignore */ }
    try { stdout.removeListener('resize', onResize); } catch { /* ignore */ }
    try { if (rawSet && stdin.isTTY) stdin.setRawMode(prevRaw === true); } catch { /* ignore */ }
    try { stdin.pause(); } catch { /* ignore */ }
    try { tailer?.close(); } catch { /* ignore */ }
    try { ipc.close(); } catch { /* ignore */ }
  }

  const onStdin = (data) => {
    // Interactive Ctrl-Z arrives as a raw byte (0x1a) in raw mode, not as
    // SIGTSTP (review B2). Intercept it — never forward or buffer it.
    if (data.includes(0x1a)) {
      if (driver.injectionActive()) {
        // Abort the transaction and suspend only AFTER rollback completes, so
        // we never stop with a half-injected line on screen (review-4 B1).
        pendingSuspend = true;
        driver.onUserActivity();
      } else {
        suspendSelf();
      }
      return;
    }
    const human = containsHumanInput(data);
    if (driver.injectionActive()) {
      if (human) {
        driver.onUserActivity(); // aborts the in-flight injection + cancels
        // Buffer for delivery once the transaction resolves cleanly. Cap it so
        // a flood during a stuck injection can't grow without bound.
        const size = inputBuffer.reduce((n, d) => n + d.length, 0);
        if (size < MAX_INPUT_BUFFER) inputBuffer.push(data);
      } else {
        pty.write(data); // terminal auto-response: pass straight through
      }
      return;
    }
    pty.write(data);
    if (human) driver.onUserActivity();
  };

  const onResize = () => {
    const c = stdout.columns || 120, r = stdout.rows || 32;
    pty?.resize(c, r);
    detector.resize(c, r);
  };

  // Coordinated job control (review B2). Suspend both the PTY child and the
  // wrapper, restoring the prior terminal mode first so the shell never sees a
  // raw terminal while stopped; re-raise the stop so we actually suspend. On
  // SIGCONT: re-enter raw mode, resume the child, resize, reset quiescence.
  const suspendSelf = () => {
    driver.onSuspend();
    try { if (rawSet && stdin.isTTY) stdin.setRawMode(prevRaw === true); } catch { /* ignore */ }
    try { pty?.kill('SIGTSTP'); } catch { /* ignore */ } // stop the child
    process.removeListener('SIGTSTP', onSigtstp);
    try { process.kill(process.pid, 'SIGTSTP'); } catch { /* ignore */ } // stop self
  };
  function onSigtstp() { suspendSelf(); }
  const onSigcont = () => {
    driver.onSuspend();
    try { if (stdin.isTTY) { stdin.setRawMode(true); rawSet = true; } } catch { /* ignore */ }
    try { pty?.kill('SIGCONT'); } catch { /* ignore */ } // resume the child
    process.on('SIGTSTP', onSigtstp);
    installed.push(['SIGTSTP', onSigtstp]);
    onResize();
  };
  const forwardSignal = (sig) => () => { try { pty?.kill(sig); } catch { /* ignore */ } };

  try {
    const settingsPath = writeHookSettings(ipc.dir, ipc.sockPath, ipc.tokenFile);
    await ipc.listening;

    // Install signal handlers BEFORE entering raw mode so an early signal still
    // restores the terminal.
    for (const sig of ['SIGTERM', 'SIGHUP', 'SIGINT']) {
      const h = forwardSignal(sig);
      installed.push([sig, h]);
      process.on(sig, h);
    }
    installed.push(['SIGCONT', onSigcont]);
    process.on('SIGCONT', onSigcont);
    installed.push(['SIGTSTP', onSigtstp]);
    process.on('SIGTSTP', onSigtstp);

    try {
      pty = createPtyTransport(backend, {
        file: claudePath,
        args: [...argv, ...instrumentationArgs(settingsPath)],
        cwd: process.cwd(),
        env: { ...env, [ACTIVE_ENV]: '1' },
        cols: stdout.columns || 120,
        rows: stdout.rows || 32,
      });
    } catch {
      cleanup();
      return null; // spawn failed → let the caller degrade to notify-only
    }

    if (stdin.isTTY) { stdin.setRawMode(true); rawSet = true; }
    stdin.resume();
    stdin.on('data', onStdin);
    stdout.on('resize', onResize);

    pty.onOutput((chunk) => {
      const ok = stdout.write(chunk);
      if (!ok) { pty.pause?.(); stdout.once('drain', () => pty.resume?.()); }
      driver.onOutput(chunk); // driver reconstructs the screen + manages dialog close
    });

    ticking = true;
    (async () => {
      while (ticking) {
        try { await driver.tick(); } catch { /* driver self-fails */ }
        await delay(100);
      }
    })();

    const { exitCode, signal } = await pty.exited;
    cleanup();
    try { notifier.exitSummary(); } catch { /* ignore */ }

    // Mirror the child's termination for any signal (review M8/M13).
    if (signal) {
      const num = typeof signal === 'number' ? signal : os.constants.signals[signal];
      const name = typeof signal === 'string' ? signal : SIGNAL_NAME[signal];
      process.exitCode = 128 + (num || 1);
      if (name) { try { process.kill(process.pid, name); } catch { /* ignore */ } }
      return { code: null, signal };
    }
    process.exitCode = exitCode ?? 0;
    return { code: exitCode ?? 0, signal: null };
  } catch (err) {
    cleanup();
    throw err;
  }
}
