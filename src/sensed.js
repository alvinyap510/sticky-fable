import { createHookIpc } from './hooks/ipc.js';
import { writeHookSettings, instrumentationArgs } from './hooks/inject.js';
import { createTailer } from './transcript/tailer.js';
import { isEligibleFallback, summarizeFallback } from './transcript/events.js';
import { spawnMirrored, ACTIVE_ENV } from './spawn-utils.js';

// Sensed interactive run (Stage 1, notify-only): claude runs with inherited
// stdio; sensors are an injected SessionStart/SessionEnd hook (exact
// binding via hook-delivered transcript_path — PLAN_FINAL A2) plus a
// transcript tailer that starts at EOF and never replays old events.
export function runSensed(claudePath, argv, { env = process.env, notifier }) {
  let tailer = null;
  let currentSession = null;
  const seenEventUuids = new Set(); // per-session; reset on re-bind

  const ipc = createHookIpc({
    onWarn: (m) => notifier.warn(m),
    onSessionStart({ sessionId, transcriptPath, source }) {
      // Compaction is NOT a rebind: same file, same session — preserve the
      // tail offset and dedup state (PLAN_FINAL A2, round-3 correction).
      if (source === 'compact' && currentSession === sessionId) return;
      if (currentSession === sessionId && tailer && !tailer.failed) return;
      bind(sessionId, transcriptPath);
    },
    onSessionEnd() {
      // Keep tailing until the process exits; a SessionEnd for the current
      // session may be followed by a SessionStart (e.g. /clear).
    },
  });

  function bind(sessionId, transcriptPath) {
    tailer?.close();
    currentSession = sessionId;
    seenEventUuids.clear();
    tailer = createTailer(transcriptPath, {
      onLine(line) {
        let evt;
        try {
          evt = JSON.parse(line);
        } catch {
          return; // partial/garbled writes are the tailer's problem, not ours
        }
        if (!isEligibleFallback(evt)) return;
        if (seenEventUuids.has(evt.uuid)) return;
        seenEventUuids.add(evt.uuid);
        notifier.fallbackDetected(summarizeFallback(evt));
      },
      onRecovery(reason) {
        notifier.warn(`transcript ${reason}; re-synced to end of file`);
      },
      onError() { /* transient stat/read errors; polling retries */ },
    });
    if (tailer.failed) {
      notifier.warn('could not open session transcript; running unwatched');
    }
  }

  const settingsPath = writeHookSettings(ipc.dir);
  const childEnv = {
    ...env,
    [ACTIVE_ENV]: '1',
    STICKY_FABLE_SOCK: ipc.sockPath,
    STICKY_FABLE_TOKEN: ipc.token,
  };

  return ipc.listening.then(() =>
    spawnMirrored(claudePath, [...argv, ...instrumentationArgs(settingsPath)], childEnv, {
      onExit() {
        tailer?.close();
        ipc.close();
        notifier.exitSummary();
      },
    }),
  );
}
