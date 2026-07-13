import { createHookIpc } from '../hooks/ipc.js';
import { writeHookSettings, instrumentationArgs } from '../hooks/inject.js';
import { createTailer } from '../transcript/tailer.js';
import { isEligibleFallback, summarizeFallback } from '../transcript/events.js';
import { ACTIVE_ENV } from '../spawn-utils.js';
import { loadPtyBackend, createPtyTransport } from './transport.js';
import { createPromptDetector } from './prompt-detector.js';
import { containsHumanInput } from './input-classifier.js';
import { createDriver } from '../driver.js';

const SIGNAL_NUMBERS = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGTERM: 15 };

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
    onInjectionEnd: flushInput,
  });

  function flushInput() {
    while (inputBuffer.length) pty.write(inputBuffer.shift());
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
    const human = containsHumanInput(data);
    if (driver.injectionActive()) {
      if (human) {
        driver.onUserActivity(); // aborts the in-flight injection + cancels
        inputBuffer.push(data); // delivered by flushInput once the injector stops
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

  const onSigcont = () => {
    driver.onSuspend();
    try { if (stdin.isTTY) stdin.setRawMode(true); } catch { /* ignore */ }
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
      driver.onOutput(chunk);
      if (detector.isIdle()) driver.setDialogOpen(false);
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

    // Mirror the child's termination (review M13).
    if (signal) {
      const num = typeof signal === 'number' ? signal : SIGNAL_NUMBERS[signal];
      const name = typeof signal === 'string' ? signal : Object.keys(SIGNAL_NUMBERS).find((k) => SIGNAL_NUMBERS[k] === signal);
      if (name) { try { process.kill(process.pid, name); } catch { /* ignore */ } }
      process.exitCode = 128 + (num || 1);
      return { code: null, signal };
    }
    process.exitCode = exitCode ?? 0;
    return { code: exitCode ?? 0, signal: null };
  } catch (err) {
    cleanup();
    throw err;
  }
}
