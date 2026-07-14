import os from 'node:os';
import { createHookIpc } from '../hooks/ipc.js';
import { writeHookSettings, instrumentationArgs } from '../hooks/inject.js';
import { createTailer } from '../transcript/tailer.js';
import { isEligibleFallback, summarizeFallback } from '../transcript/events.js';
import { routeSessionStart } from '../hooks/session-router.js';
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
  let childExited = false;
  const seenEventUuids = new Set();
  const inputBuffer = []; // human bytes held during an injection transaction
  let inputOverflowed = false; // latched once a transaction's buffer overflows

  const driver = createDriver({
    now, delay,
    // Once the child is gone, every write is a no-op: an in-flight injection or
    // rollback must never write to a dead PTY (Sol MEDIUM-1).
    write: (s) => { if (!childExited) pty.write(s); },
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
    inputOverflowed = false; // reset the latch at each transaction boundary
    if (childExited) { inputBuffer.length = 0; return; } // nothing to flush into
    if (resolvedClean) {
      while (inputBuffer.length) pty.write(inputBuffer.shift());
    } else if (inputBuffer.length) {
      inputBuffer.length = 0;
      notifier.note('input during a failed model-restore was not delivered; please re-enter it');
    }
    if (pendingSuspend) { pendingSuspend = false; suspendSelf(); }
  }

  function bind(sessionId, transcriptPath, source) {
    try { tailer?.close(); } catch { /* ignore */ }
    currentSession = sessionId;
    currentPath = transcriptPath;
    seenEventUuids.clear();
    driver.onBind(sessionId);
    tailer = createTailer(transcriptPath, {
      // Source-driven baseline (Sol re-review HIGH-2): a fresh session
      // (startup/clear/unknown) is read from the START so a bind-gap fallback
      // is never missed; a `resume` to a prior transcript seeks EOF so its
      // history never replays.
      readFromStart: source !== 'resume',
      onLine(line) {
        let evt; try { evt = JSON.parse(line); } catch { return; }
        driver.onTranscriptEvent(evt);
        if (!isEligibleFallback(evt) || evt.sessionId !== currentSession || seenEventUuids.has(evt.uuid)) return;
        seenEventUuids.add(evt.uuid);
        const summary = summarizeFallback(evt);
        notifier.fallbackDetected(summary);
        driver.onFallback(summary);
      },
      // An UNEXPECTED replacement/truncation mid-session means we may have
      // missed events since the last read: treat it as a sensor gap — warn and
      // abort any pending restoration rather than silently continuing auto (Sol
      // re-review HIGH-2).
      onRecovery: (r) => { notifier.note(`transcript ${r}; possible sensor gap, re-synced`); driver.onSensorGap?.(); },
      onError: () => {},
    });
  }

  const ipc = createHookIpc({
    onWarn: (m) => notifier.note(m),
    onSessionStart(p) {
      const { action } = routeSessionStart(p, { sessionId: currentSession, path: currentPath, bound: !!tailer?.bound });
      if (action === 'ignore') return;
      if (action === 'switch-bind') driver.onSessionSwitch();
      bind(p.sessionId, p.transcriptPath, p.source);
    },
    onEvent({ name, sessionId }) {
      // Correlate every lifecycle hook to the bound session (Sol re-review
      // HIGH-4): reject it unless we are bound AND it carries this exact session
      // id. A missing id, or a straggler from a session we switched away from,
      // must never mutate the current driver.
      if (currentSession == null || sessionId == null || sessionId !== currentSession) return;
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
        // Once this transaction's buffer has overflowed, DROP every further
        // human chunk (Sol re-review MEDIUM-2): re-buffering a later small chunk
        // would flush a suffix of an oversized paste and re-create the
        // truncated-paste hazard. Account for THIS chunk's size so one oversized
        // chunk can't bypass the cap.
        if (inputOverflowed) return;
        const size = inputBuffer.reduce((n, d) => n + d.length, 0);
        if (size + data.length <= MAX_INPUT_BUFFER) {
          inputBuffer.push(data);
        } else {
          inputOverflowed = true;
          inputBuffer.length = 0;
          notifier.note('input during a model-restore exceeded the buffer and was dropped; please re-enter it');
        }
      } else {
        pty.write(data); // terminal auto-response: pass straight through
      }
      return;
    }
    inputOverflowed = false;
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
  // Job control and termination target the child's whole process GROUP, not
  // just its leader, so a stop/term/hup also reaches an in-flight tool
  // subprocess instead of orphaning it (Sol HIGH-5).
  const signalChild = (sig) => { try { pty?.killGroup(sig); } catch { /* ignore */ } };
  const suspendSelf = () => {
    driver.onSuspend();
    try { if (rawSet && stdin.isTTY) stdin.setRawMode(prevRaw === true); } catch { /* ignore */ }
    signalChild('SIGTSTP'); // stop the child's whole group
    process.removeListener('SIGTSTP', onSigtstp);
    try { process.kill(process.pid, 'SIGTSTP'); } catch { /* ignore */ } // stop self
  };
  function onSigtstp() { suspendSelf(); }
  const onSigcont = () => {
    driver.onSuspend();
    try { if (stdin.isTTY) { stdin.setRawMode(true); rawSet = true; } } catch { /* ignore */ }
    signalChild('SIGCONT'); // resume the child's whole group
    process.on('SIGTSTP', onSigtstp);
    installed.push(['SIGTSTP', onSigtstp]);
    onResize();
  };
  const forwardSignal = (sig) => () => signalChild(sig);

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
    // Child is gone: stop writing to the dead PTY and abort any in-flight
    // injection/rollback before tearing down (Sol MEDIUM-1).
    childExited = true;
    ticking = false;
    try { driver.onChildExit(); } catch { /* ignore */ }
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
