import { States } from './state-machine.js';
import { injectModel, InjectResult } from './pty/injector.js';
import {
  isModelCommandEvent,
  modelCommandOutcome,
  assistantModel,
  queueDelta,
} from './transcript/events.js';

// Restoration driver (PLAN_FINAL A1–A9). Pure logic with injected seams:
// clock, delay, PTY write, prompt detector, notifier. No timers or I/O of its
// own — the owner calls tick() on an injected schedule and forwards events.
//
// The full clean-prompt gate (A3) — all required before injecting:
//   1. turn complete (Stop hook)         → gateTurnComplete
//   2. input box idle/empty              → detector.isIdle()
//   3. message queue drained             → queueBalance === 0
//   4. no dialog open                    → !dialogOpen
//   5. N-ms full quiescence              → now - lastActivity >= quiesceMs
// Any user keystroke/activity while a restoration is pending cancels it.
// After FAILED, the session is notify-only for its remainder (no inject loops).

export function createDriver({
  now,
  delay,
  write,
  detector,
  notifier,
  restoreTarget, // (originalModel) => target string (applies STICKY_FABLE_MODEL override)
  quiesceMs = 800,
  confirmTimeoutMs = 15000,
  injectOpts = {},
}) {
  let state = States.WATCHING;
  let pendingTarget = null; // model to restore (latest originalModel, coalesced)
  let queueBalance = 0;
  let lastActivity = now();
  let dialogOpen = false;
  let turnComplete = false;
  let failedForSession = false;
  let injecting = false;
  let confirmDeadline = 0;
  let commandAccepted = false;

  function touch() { lastActivity = now(); }

  function cancelPending(reason) {
    if (state === States.WATCHING) return;
    if (state !== States.MODEL_VERIFIED && state !== States.FAILED) {
      notifier.note(`restoration cancelled (${reason})`);
    }
    resetToWatching();
  }

  function resetToWatching() {
    state = States.WATCHING;
    pendingTarget = null;
    turnComplete = false;
    commandAccepted = false;
    injecting = false;
  }

  function fail(reason) {
    failedForSession = true;
    state = States.FAILED;
    injecting = false;
    notifier.note(`auto-restore failed (${reason}); notify-only for the rest of this session`);
    notifier.restoreFailed?.(pendingTarget, reason);
    pendingTarget = null;
  }

  // --- inbound signals ---

  return {
    // An eligible fallback was detected in the transcript.
    onFallback(summary) {
      touch();
      const target = restoreTarget(summary.originalModel);
      if (failedForSession) {
        // Notify-only remainder: surface it, never inject again.
        notifier.note(`fallback detected; auto-restore disabled for this session`);
        return;
      }
      // Coalesce: latest originalModel wins; stay pending.
      pendingTarget = target;
      if (state === States.WATCHING) state = States.FALLBACK_PENDING;
      turnComplete = false;
    },

    // Stop hook: the turn finished.
    onTurnComplete() {
      touch();
      if (state === States.FALLBACK_PENDING) {
        turnComplete = true;
        state = States.TURN_COMPLETE;
      }
    },

    // Any human input (UserPromptSubmit hook, or classified stdin) cancels a
    // pending restoration and never fights a user who is typing.
    onUserActivity() {
      touch();
      if (state !== States.WATCHING && state !== States.MODEL_VERIFIED) {
        cancelPending('user activity');
      }
    },

    // Notification hook: a dialog opened (permission, etc.). Not injectable.
    setDialogOpen(open) {
      touch();
      dialogOpen = !!open;
    },

    // Session transition (/clear, /resume): the owner re-binds; we cancel.
    onSessionSwitch() { cancelPending('session switch'); },
    onSuspend() { cancelPending('child suspended'); },

    // PTY output delta: feeds the detector and counts as activity (quiescence).
    onOutput(chunk) {
      detector.feed(chunk);
      touch();
    },

    // Every transcript event: queue balance, and (during/after injection) the
    // two-tier confirmation footprint.
    onTranscriptEvent(evt) {
      touch();
      queueBalance = queueDelta(evt, queueBalance);

      if (state === States.RESTORING || state === States.COMMAND_ACCEPTED) {
        // First the `<command-name>/model` event ⇒ COMMAND_ACCEPTED.
        if (!commandAccepted && isModelCommandEvent(evt, pendingTarget)) {
          commandAccepted = true;
          state = States.COMMAND_ACCEPTED;
          return;
        }
        if (commandAccepted) {
          // Then its stdout/stderr sibling: stderr ⇒ rejected.
          const outcome = modelCommandOutcome(evt);
          if (outcome === 'error') return fail('command rejected');
          if (outcome === 'ok') return; // accepted; await the model field
          // Finally the next assistant event's model ⇒ MODEL_VERIFIED / FAILED.
          const m = assistantModel(evt);
          if (m !== null) {
            if (m === pendingTarget) {
              state = States.MODEL_VERIFIED;
              notifier.restoreVerified?.(pendingTarget);
              resetToWatching();
            } else {
              fail(`model is ${m}, expected ${pendingTarget}`);
            }
          }
        }
      }
    },

    // Called on the injected schedule. Advances the gate and drives injection.
    async tick() {
      if (injecting) return;

      // Confirmation timeout.
      if ((state === States.RESTORING || state === States.COMMAND_ACCEPTED) &&
          now() >= confirmDeadline) {
        return fail('confirmation timed out');
      }

      if (state !== States.TURN_COMPLETE) return;

      // Five-condition clean-prompt gate.
      const idle = detector.isIdle();
      const quiescent = now() - lastActivity >= quiesceMs;
      if (!(turnComplete && idle && queueBalance === 0 && !dialogOpen && quiescent)) return;

      // Gate passed → inject.
      state = States.RESTORING;
      injecting = true;
      const target = pendingTarget;
      try {
        const result = await injectModel(
          {
            write,
            sawEcho: () => detector.sawEcho(target),
            sawSwitchDialog: () => detector.sawSwitchDialog(),
            now,
            delay,
          },
          target,
          injectOpts,
        );
        if (result === InjectResult.ECHO_TIMEOUT) {
          fail('prompt echo not observed');
        } else {
          confirmDeadline = now() + confirmTimeoutMs;
          // stay in RESTORING; transcript confirmation drives the rest
        }
      } catch (err) {
        fail(`injection error: ${err?.message ?? err}`);
      } finally {
        injecting = false;
      }
    },

    // introspection for tests
    get state() { return state; },
    get failedForSession() { return failedForSession; },
    get pendingTarget() { return pendingTarget; },
    get queueBalance() { return queueBalance; },
  };
}
