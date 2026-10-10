import os from 'node:os';
import { createHookIpc } from '../hooks/ipc.js';
import { writeHookSettings, instrumentationArgs } from '../hooks/inject.js';
import { createTailer } from '../transcript/tailer.js';
import { isEligibleFallback, summarizeFallback } from '../transcript/events.js';
import { routeSessionStart } from '../hooks/session-router.js';
import { ACTIVE_ENV } from '../spawn-utils.js';
import { loadPtyBackend, createPtyTransport } from './transport.js';
import { createPromptDetector } from './prompt-detector.js';
import { containsHumanInput, createCtrlZDetector } from './input-classifier.js';
import { createDriver } from '../driver.js';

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
export async function runPty(claudePath, argv, { env = process.env, notifier, restoreTarget, capability = {} }) {
  const backend = await loadPtyBackend();
  if (!backend) return null;

  const now = () => Date.now();
  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  const stdin = process.stdin;
  const stdout = process.stdout;

  // `capability` carries version-sensitive TUI markers (default today); passing
  // it here is the single seam that adapts detection to a future claude TUI.
  const detector = createPromptDetector({
    cols: stdout.columns || 120, rows: stdout.rows || 32, ...capability,
  });

  let pty = null;
  let tailer = null;
  let currentSession = null;
  let currentPath = null;
  let childExited = false;
  const seenEventUuids = new Set();
  const seenSessions = new Set(); // every session id we have bound to (router guard)

  const driver = createDriver({
    now, delay,
    // Once the child is gone, every write is a no-op: an in-flight injection or
    // rollback must never write to a dead PTY (Sol MEDIUM-1).
    write: (s) => { if (!childExited) pty.write(s); },
    detector, notifier, restoreTarget,
    onInjectionEnd: onRestorationEnd,
  });

  let pendingSuspend = false;

  // When an injection transaction fully unwinds, honor a Ctrl-Z that arrived
  // DURING it — only now, after any rollback, so we never suspend with a
  // half-injected line on screen (review round-4 B1). Also re-arm the drop
  // warning so a subsequent restoration warns afresh even with no intervening
  // input (Sol re-review LOW-1).
  function onRestorationEnd() {
    inputDropWarned = false;
    // Honor a deferred Ctrl-Z — but NOT if the child already exited (Sol audit
    // MEDIUM-6): suspending ourselves after claude is gone would leave the shell
    // job stopped until the user runs `fg`. We are exiting anyway.
    if (pendingSuspend) {
      pendingSuspend = false;
      if (!childExited) suspendSelf();
    }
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
      const { action } = routeSessionStart(p, { sessionId: currentSession, path: currentPath, bound: !!tailer?.bound }, seenSessions);
      if (action === 'ignore') return;
      if (action === 'switch-bind') driver.onSessionSwitch();
      seenSessions.add(p.sessionId);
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

  let inputDropWarned = false; // one warning per restoration that drops input
  const isCtrlZ = createCtrlZDetector(); // tracks bracketed-paste state across chunks

  const onStdin = (data) => {
    // Interactive Ctrl-Z arrives as a LONE raw byte (0x1a) in raw mode, not as
    // SIGTSTP (review B2). Only a lone 0x1a OUTSIDE a bracketed paste counts —
    // never a 0x1a inside pasted content, even when the paste is split across
    // chunks (audit finding 7, Sol verification LOW). Intercept it — never
    // forward or buffer it. (Call on every chunk so paste state stays current.)
    if (isCtrlZ(data)) {
      if (driver.injectionActive()) {
        // Abort the transaction, then suspend. If we are mid-INJECTION the
        // injector's finally (onRestorationEnd) will honor pendingSuspend after
        // rollback, so we never stop with a half-injected line (review-4 B1).
        // If we were only AWAITING confirmation, cancelling unblocks
        // synchronously and no finally will run — suspend now (Sol re-review
        // MEDIUM-1).
        pendingSuspend = true;
        driver.onUserActivity();
        if (!driver.injectionActive() && pendingSuspend) { pendingSuspend = false; suspendSelf(); }
      } else {
        suspendSelf();
      }
      return;
    }
    const human = containsHumanInput(data);
    if (driver.injectionActive()) {
      if (human) {
        // A restoration is in flight (injecting keystrokes OR awaiting transcript
        // confirmation). Human keystrokes are DROPPED — never buffered or
        // forwarded (Sol re-review BLOCKER-1/HIGH-1): buffering-then-flushing
        // could deliver them into a switch dialog that renders after the injector
        // returned. Signal activity so the injection aborts, and warn once so the
        // (rare, AFK-window) loss is visible; the user simply re-enters them.
        driver.onUserActivity();
        if (!inputDropWarned) {
          inputDropWarned = true;
          notifier.note('keystrokes during an automatic model-restore were dropped; please re-enter them');
        }
      } else {
        pty.write(data); // terminal auto-response: pass straight through
      }
      return;
    }
    inputDropWarned = false; // next restoration warns afresh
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
