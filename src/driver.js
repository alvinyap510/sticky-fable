import { States } from './state-machine.js';
import { injectModel, InjectResult } from './pty/injector.js';
import {
  isModelCommandEvent,
  modelCommandOutcome,
  assistantModel,
  queueDelta,
} from './transcript/events.js';

// Restoration driver (PLAN_FINAL A1–A9). Pure logic with injected seams:
// clock, delay, PTY write, prompt detector, notifier. The owner calls tick()
// on an injected schedule and forwards events.
//
// Clean-prompt gate (A3) — ALL required before injecting:
//   1. turn complete (Stop hook, tracked independently of state)
//   2. input box idle AND empty            → detector.isIdle()  (trusted screen)
//   3. no dialog                           → !dialogOpen && !detector.looksLikeDialog()
//   4. message queue drained               → queueBalance === 0
//   5. N-ms full quiescence                → now - lastActivity >= quiesceMs
//
// Injection is an abortable TRANSACTION (review B1/B2): human input, session
// switch, new fallback, suspend, and compaction abort it. On abort or timeout
// the driver rolls back any stranded input-line text / open dialog and proves
// an empty prompt BEFORE the owner flushes buffered human input; if it cannot
// prove a clean screen it latches notify-only. Confirmation is correlated to
// the injection: ordered command → stdout success → assistant model, all in
// this session and off the sidechain (review H8).

export function createDriver({
  now,
  delay,
  write,
  detector,
  notifier,
  restoreTarget,
  onInjectionEnd = () => {},
  quiesceMs = 800,
  confirmTimeoutMs = 15000,
  rollbackTimeoutMs = 1500,
  injectOpts = {},
}) {
  let state = States.WATCHING;
  let pendingTarget = null;
  let queueBalance = 0;
  let lastActivity = now();
  let dialogOpen = false;
  let dialogOpenEpoch = -1;
  let turnActive = false;
  let turnEverCompleted = false;
  let failedForSession = false;
  let injecting = false;
  let abort = null;
  let confirmDeadline = 0;
  let confirmPhase = null;
  let currentSession = null;

  function touch() { lastActivity = now(); }

  function resetSessionState() {
    state = States.WATCHING;
    pendingTarget = null;
    queueBalance = 0;
    dialogOpen = false;
    dialogOpenEpoch = -1;
    turnActive = false;
    turnEverCompleted = false;
    failedForSession = false;
    confirmPhase = null;
    signalAbort();
  }

  function resetToWatching() {
    state = States.WATCHING;
    pendingTarget = null;
    confirmPhase = null;
    signalAbort();
  }

  function signalAbort() {
    if (abort) abort.aborted = true;
  }

  function cancelPending(reason) {
    if (state === States.WATCHING || state === States.MODEL_VERIFIED) return;
    if (state !== States.FAILED) notifier.note?.(`restoration cancelled (${reason})`);
    resetToWatching();
  }

  function fail(reason) {
    const target = pendingTarget;
    failedForSession = true;
    state = States.FAILED;
    confirmPhase = null;
    signalAbort();
    notifier.restoreFailed?.(target, reason);
    pendingTarget = null;
  }

  function evaluatePending() {
    if (state !== States.FALLBACK_PENDING) return;
    if (!turnActive && turnEverCompleted) state = States.TURN_COMPLETE;
  }

  // Clear a hook-opened dialog only after a repaint (epoch advanced) AND a
  // positively idle, empty prompt (review H4).
  function refreshDialogState() {
    if (dialogOpen && detector.isIdle() && detector.epoch?.() > dialogOpenEpoch) {
      dialogOpen = false;
    }
  }

  // Roll back stranded state after an aborted / timed-out injection, then prove
  // an empty prompt. Returns true only if a clean idle prompt is observed.
  async function rollback(progress) {
    if (progress.submitted) {
      // A switch dialog may be open; Escape dismisses it (cancels the switch).
      // If the switch already applied, Escape is a harmless no-op at the prompt.
      write('\x1b');
    } else if (progress.typed) {
      // Our `/model` text sits in a box the gate proved empty; clear our own
      // text (not a user draft) with Ctrl-U.
      write('\x15');
    } else {
      return true; // nothing was sent
    }
    const deadline = now() + rollbackTimeoutMs;
    while (now() < deadline) {
      if (detector.isIdle()) return true;
      await delay(injectOpts.pollMs ?? 50);
    }
    return false;
  }

  return {
    onBind(sessionId) {
      if (currentSession && sessionId !== currentSession) resetSessionState();
      currentSession = sessionId;
    },

    onFallback(summary) {
      touch();
      const target = restoreTarget(summary.originalModel);
      if (target === null) return;
      if (failedForSession) {
        notifier.note?.('fallback detected; auto-restore disabled for this session');
        return;
      }
      if (state === States.RESTORING || state === States.COMMAND_ACCEPTED) signalAbort();
      pendingTarget = target;
      if (state !== States.FALLBACK_PENDING) state = States.FALLBACK_PENDING;
      confirmPhase = null;
      evaluatePending();
    },

    onTurnStart() { touch(); turnActive = true; },

    onTurnComplete() {
      touch();
      turnActive = false;
      turnEverCompleted = true;
      if (state === States.FALLBACK_PENDING) state = States.TURN_COMPLETE;
    },

    onUserActivity() {
      touch();
      if (state !== States.WATCHING && state !== States.MODEL_VERIFIED) {
        cancelPending('user activity');
      }
    },

    setDialogOpen(open) {
      touch();
      if (open) { dialogOpen = true; dialogOpenEpoch = detector.epoch?.() ?? 0; }
      else dialogOpen = false;
    },

    onPreCompact() {
      // Compaction churns the screen. Abort any in-flight injection and regress
      // an armed restoration; quiescence over the compaction output then holds
      // the gate until it settles (review M7).
      touch();
      if (state === States.RESTORING || state === States.COMMAND_ACCEPTED) {
        cancelPending('compaction');
      } else if (state === States.TURN_COMPLETE) {
        state = States.FALLBACK_PENDING;
      }
    },

    onSessionSwitch() { resetSessionState(); },
    onSuspend() { cancelPending('child suspended'); },

    onOutput(chunk) {
      detector.feed(chunk);
      touch();
      refreshDialogState();
    },

    onTranscriptEvent(evt) {
      touch();
      // Strict session correlation BEFORE any accounting (review H3): an event
      // from a closing old tailer must not touch the new session's gate.
      if (evt?.sessionId != null && currentSession != null && evt.sessionId !== currentSession) return;

      queueBalance = queueDelta(evt, queueBalance);

      if (state !== States.RESTORING && state !== States.COMMAND_ACCEPTED) return;
      // Confirmation events must be main-thread and this exact session.
      if (evt?.isSidechain !== false) return;
      if (currentSession != null && evt?.sessionId !== currentSession) return;

      if (confirmPhase === 'await-command') {
        if (isModelCommandEvent(evt, pendingTarget)) {
          state = States.COMMAND_ACCEPTED;
          confirmPhase = 'await-stdout';
        }
        return;
      }
      if (confirmPhase === 'await-stdout') {
        const outcome = modelCommandOutcome(evt);
        if (outcome === 'error') return fail('command rejected');
        if (outcome === 'ok') confirmPhase = 'await-model';
        return;
      }
      if (confirmPhase === 'await-model') {
        const m = assistantModel(evt);
        if (m === null) return;
        if (m === pendingTarget) {
          state = States.MODEL_VERIFIED;
          notifier.restoreVerified?.(pendingTarget);
          resetToWatching();
        } else {
          fail(`model is ${m}, expected ${pendingTarget}`);
        }
      }
    },

    async tick() {
      if (injecting) return;
      refreshDialogState();

      if ((state === States.RESTORING || state === States.COMMAND_ACCEPTED) &&
          now() >= confirmDeadline) {
        return fail('confirmation timed out');
      }

      if (state !== States.TURN_COMPLETE) return;

      const idle = detector.isIdle();
      const noDialog = !dialogOpen && !detector.looksLikeDialog();
      const quiescent = now() - lastActivity >= quiesceMs;
      if (!(idle && noDialog && queueBalance === 0 && quiescent)) return;

      state = States.RESTORING;
      injecting = true;
      confirmPhase = 'await-command';
      const target = pendingTarget;
      const tok = { aborted: false };
      abort = tok;
      const progress = {};
      let resolvedClean = true;
      try {
        const result = await injectModel(
          {
            write,
            sawEcho: () => detector.sawEcho(target),
            switchDialogReady: () => detector.switchDialogReady(),
            isAborted: () => tok.aborted,
            now, delay, progress,
          },
          target,
          injectOpts,
        );
        if (result === InjectResult.SUBMITTED || result === InjectResult.CONFIRMED_DIALOG) {
          confirmDeadline = now() + confirmTimeoutMs;
        } else {
          // ABORTED or ECHO_TIMEOUT: roll back stranded text/dialog and prove
          // a clean prompt before the owner flushes any buffered human input.
          resolvedClean = await rollback(progress);
          if (result === InjectResult.ECHO_TIMEOUT) fail('prompt echo not observed');
          if (!resolvedClean && !failedForSession) {
            // Could not prove a safe screen: stop acting for this session.
            failedForSession = true;
            state = States.FAILED;
            notifier.restoreFailed?.(target, 'could not restore a clean prompt after abort');
          }
        }
      } catch (err) {
        if (!tok.aborted) fail(`injection error: ${err?.message ?? err}`);
        resolvedClean = false;
      } finally {
        injecting = false;
        if (abort === tok) abort = null;
        onInjectionEnd(resolvedClean);
      }
    },

    injectionActive() { return injecting; },
    get state() { return state; },
    get failedForSession() { return failedForSession; },
    get pendingTarget() { return pendingTarget; },
    get queueBalance() { return queueBalance; },
  };
}
