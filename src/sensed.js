import { createHookIpc } from './hooks/ipc.js';
import { writeHookSettings, instrumentationArgs } from './hooks/inject.js';
import { createTailer } from './transcript/tailer.js';
import { isEligibleFallback, summarizeFallback } from './transcript/events.js';
import { routeSessionStart } from './hooks/session-router.js';
import { spawnMirrored, ACTIVE_ENV } from './spawn-utils.js';

// Sensed interactive run (Stage 1, notify-only): claude runs with inherited
// stdio; sensors are an injected SessionStart/SessionEnd hook (exact
// binding via hook-delivered transcript_path — PLAN_FINAL A2) plus a
// transcript tailer that starts at EOF and never replays old events.
//
// Cleanup is idempotent and guaranteed on every path — setup failure,
// spawn failure, and normal exit (review finding B1).
export async function runSensed(claudePath, argv, { env = process.env, notifier }) {
  let tailer = null;
  let currentSession = null;
  let currentPath = null;
  const seenEventUuids = new Set(); // per-session; reset on re-bind
  const seenSessions = new Set(); // every session id bound to (router backward-rebind guard)

  const ipc = createHookIpc({
    // Runtime diagnostics are deferred to the exit summary so they never
    // corrupt the live TUI (review finding M11).
    onWarn: (m) => notifier.note(m),
    onSessionStart(p) {
      // Same source-constrained routing as the auto path (Sol re-review HIGH-4):
      // compaction is never a rebind; startup binds only while unbound;
      // clear/resume are the only forward transitions; a stale/foreign
      // SessionStart can never rebind backward.
      const { action } = routeSessionStart(p, { sessionId: currentSession, path: currentPath, bound: !!tailer?.bound }, seenSessions);
      if (action === 'ignore') return;
      seenSessions.add(p.sessionId);
      bind(p.sessionId, p.transcriptPath, p.source);
    },
    onSessionEnd() {
      // Keep tailing until the process exits; a SessionEnd for the current
      // session may be followed by a SessionStart (e.g. /clear).
    },
  });

  function bind(sessionId, transcriptPath, source) {
    tailer?.close();
    currentSession = sessionId;
    currentPath = transcriptPath;
    seenEventUuids.clear();
    tailer = createTailer(transcriptPath, {
      // Fresh session (startup/clear) → read from the start so a bind-gap
      // fallback is not missed; a resumed transcript seeks EOF (Sol HIGH-2).
      readFromStart: source !== 'resume',
      onLine(line) {
        let evt;
        try {
          evt = JSON.parse(line);
        } catch {
          return; // garbled write; the tailer already handles partials
        }
        if (!isEligibleFallback(evt)) return;
        if (evt.sessionId !== currentSession) return; // cross-session noise
        if (seenEventUuids.has(evt.uuid)) return;
        seenEventUuids.add(evt.uuid);
        notifier.fallbackDetected(summarizeFallback(evt));
      },
      onRecovery(reason) {
        notifier.note(`transcript ${reason}; possible sensor gap, re-synced`);
      },
      onError() { /* transient; tailer keeps retrying on its poll timer */ },
    });
  }

  let cleaned = false;
  // Idempotent AND non-throwing: each step is isolated so one failure can
  // neither mask the original error nor suppress the others.
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try { tailer?.close(); } catch { /* ignore */ }
    try { ipc.close(); } catch { /* ignore */ }
  };

  try {
    const settingsPath = writeHookSettings(ipc.dir, ipc.sockPath, ipc.tokenFile);
    await ipc.listening;
    return await spawnMirrored(
      claudePath,
      [...argv, ...instrumentationArgs(settingsPath)],
      { ...env, [ACTIVE_ENV]: '1' },
      {
        onExit() {
          cleanup();
          try { notifier.exitSummary(); } catch { /* ignore */ }
        },
      },
    );
  } catch (err) {
    cleanup();
    throw err;
  }
}
