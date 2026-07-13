import { createHookIpc } from '../hooks/ipc.js';
import { writeHookSettings, instrumentationArgs } from '../hooks/inject.js';
import { createTailer } from '../transcript/tailer.js';
import { isEligibleFallback, summarizeFallback } from '../transcript/events.js';
import { ACTIVE_ENV } from '../spawn-utils.js';
import { loadPtyBackend, createPtyTransport } from './transport.js';
import { createPromptDetector } from './prompt-detector.js';
import { containsHumanInput } from './input-classifier.js';
import { createDriver } from '../driver.js';

// Auto-mode interactive run (Stage 2). claude runs inside a PTY so the wrapper
// can inject `/model` at a clean prompt. Passthrough is transparent: raw-mode
// stdin is forwarded to the PTY, PTY output to stdout, SIGWINCH resizes the
// PTY, and terminal state is restored on every exit path. Sensors are the same
// hook bus + transcript tailer as notify mode; the driver decides when to act.
//
// Returns { code, signal }. If the PTY backend can't load, returns null so the
// caller falls back to the inherited-stdio notify-only path.
export async function runPty(claudePath, argv, { env = process.env, notifier, restoreTarget, clock }) {
  const backend = await loadPtyBackend();
  if (!backend) return null;

  const now = clock?.now ?? (() => Date.now());
  const delay = clock?.delay ?? ((ms) => new Promise((r) => setTimeout(r, ms)));

  const detector = createPromptDetector();
  let tailer = null;
  let currentSession = null;
  let currentPath = null;
  const seenEventUuids = new Set();

  const driver = createDriver({ now, delay, write: (s) => pty.write(s), detector, notifier, restoreTarget });

  function bind(sessionId, transcriptPath) {
    tailer?.close();
    currentSession = sessionId;
    currentPath = transcriptPath;
    seenEventUuids.clear();
    tailer = createTailer(transcriptPath, {
      onLine(line) {
        let evt;
        try { evt = JSON.parse(line); } catch { return; }
        driver.onTranscriptEvent(evt);
        if (!isEligibleFallback(evt)) return;
        if (evt.sessionId !== currentSession) return;
        if (seenEventUuids.has(evt.uuid)) return;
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
      else if (name === 'UserPromptSubmit') driver.onUserActivity();
      else if (name === 'Notification') driver.setDialogOpen(true);
    },
  });

  const settingsPath = writeHookSettings(ipc.dir, ipc.sockPath, ipc.tokenFile);
  await ipc.listening;

  const stdin = process.stdin;
  const stdout = process.stdout;
  const cols = stdout.columns || 80;
  const rows = stdout.rows || 24;

  const pty = createPtyTransport(backend, {
    file: claudePath,
    args: [...argv, ...instrumentationArgs(settingsPath)],
    cwd: process.cwd(),
    env: { ...env, [ACTIVE_ENV]: '1' },
    cols,
    rows,
  });

  // --- terminal wiring ---
  const rawWasSet = stdin.isTTY;
  if (rawWasSet) stdin.setRawMode(true);
  stdin.resume();

  const onStdin = (data) => {
    pty.write(data);
    // Any human byte (not a terminal auto-response) cancels a pending restore.
    if (containsHumanInput(data)) driver.onUserActivity();
  };
  stdin.on('data', onStdin);

  const unOutput = pty.onOutput((chunk) => {
    stdout.write(chunk);
    driver.onOutput(chunk);
    // A Notification-opened dialog closes once the idle prompt returns.
    if (detector.isIdle()) driver.setDialogOpen(false);
  });

  const onResize = () => pty.resize(stdout.columns || 80, stdout.rows || 24);
  stdout.on('resize', onResize);

  const onSigcont = () => driver.onSuspend();
  process.on('SIGCONT', onSigcont);

  // Injected-clock schedule for the gate/confirmation loop.
  let ticking = true;
  (async () => {
    while (ticking) {
      try { await driver.tick(); } catch { /* driver self-fails */ }
      await delay(100);
    }
  })();

  function restoreTerminal() {
    ticking = false;
    unOutput();
    stdin.removeListener('data', onStdin);
    stdout.removeListener('resize', onResize);
    process.removeListener('SIGCONT', onSigcont);
    try { if (rawWasSet) stdin.setRawMode(false); } catch { /* ignore */ }
    stdin.pause();
    try { tailer?.close(); } catch { /* ignore */ }
    try { ipc.close(); } catch { /* ignore */ }
  }

  try {
    const { exitCode, signal } = await pty.exited;
    restoreTerminal();
    try { notifier.exitSummary(); } catch { /* ignore */ }
    if (signal) {
      process.exitCode = 128 + (typeof signal === 'number' ? signal : 1);
      return { code: null, signal };
    }
    process.exitCode = exitCode ?? 0;
    return { code: exitCode ?? 0, signal: null };
  } catch (err) {
    restoreTerminal();
    throw err;
  }
}
