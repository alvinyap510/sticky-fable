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
//   2. input box idle AND empty            → detector.isIdle()
//   3. no dialog                           → !dialogOpen && !detector.looksLikeDialog()
//   4. message queue drained               → queueBalance === 0
//   5. N-ms full quiescence                → now - lastActivity >= quiesceMs
// Injection is an abortable transaction (review B2). Confirmation is correlated
// to the injection: command event (this session, post-start) → stdout success
// → first assistant model (review H8). FAILED latches until a session switch.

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
  injectOpts = {},
}) {
  let state = States.WATCHING;
  let pendingTarget = null;
  let queueBalance = 0;
  let lastActivity = now();
  let dialogOpen = false;
  let turnActive = false; // true between UserPromptSubmit and Stop
  let turnEverCompleted = false; // a Stop has occurred at least once
  let failedForSession = false;
  let injecting = false;
  let abort = null; // { aborted } for the in-flight injection
  let confirmDeadline = 0;
  let confirmPhase = null; // 'await-command' | 'await-stdout' | 'await-model'
  let currentSession = null;

  function touch() { lastActivity = now(); }

  function resetSessionState() {
    // Everything session-scoped clears on a /clear or /resume (review H7).
    state = States.WATCHING;
    pendingTarget = null;
    queueBalance = 0;
    dialogOpen = false;
    turnActive = false;
    turnEverCompleted = false;
    failedForSession = false;
    confirmPhase = null;
    abortInjection();
  }

  function resetToWatching() {
    state = States.WATCHING;
    pendingTarget = null;
    confirmPhase = null;
    abortInjection();
  }

  function abortInjection() {
    if (abort) abort.aborted = true;
    injecting = false;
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
    abortInjection();
    notifier.restoreFailed?.(target, reason);
    pendingTarget = null;
  }

  // Re-evaluate whether a pending fallback can advance toward the gate: if the
  // turn is already complete (fallback arrived after its Stop — review H6), go
  // straight to TURN_COMPLETE; otherwise wait in FALLBACK_PENDING.
  function evaluatePending() {
    if (state !== States.FALLBACK_PENDING) return;
    if (!turnActive && turnEverCompleted) state = States.TURN_COMPLETE;
  }

  return {
    onBind(sessionId) {
      // Called when the tailer binds/rebinds a session.
      if (currentSession && sessionId !== currentSession) resetSessionState();
      currentSession = sessionId;
    },

    onFallback(summary) {
      touch();
      const target = restoreTarget(summary.originalModel);
      if (target === null) return; // unusable target: nothing to restore to
      if (failedForSession) {
        notifier.note?.('fallback detected; auto-restore disabled for this session');
        return;
      }
      // A new fallback during an in-flight restore aborts it and coalesces to
      // the latest target (review H7).
      if (state === States.RESTORING || state === States.COMMAND_ACCEPTED) {
        abortInjection();
      }
      pendingTarget = target;
      if (state === States.WATCHING || state === States.TURN_COMPLETE ||
          state === States.RESTORING || state === States.COMMAND_ACCEPTED) {
        state = States.FALLBACK_PENDING;
      }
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
      // Human input cancels a pending restore and aborts any in-flight inject.
      if (state !== States.WATCHING && state !== States.MODEL_VERIFIED) {
        cancelPending('user activity');
      }
    },

    setDialogOpen(open) { touch(); dialogOpen = !!open; },

    onPreCompact() {
      // Compaction churns the screen; block the gate and abort any in-flight
      // injection. Quiescence over the compaction output holds the gate until
      // it settles (review H7).
      touch();
      if (state === States.RESTORING || state === States.COMMAND_ACCEPTED) {
        cancelPending('compaction');
      }
    },

    onSessionSwitch() { resetSessionState(); },
    onSuspend() { cancelPending('child suspended'); },

    onOutput(chunk) {
      detector.feed(chunk);
      touch();
    },

    onTranscriptEvent(evt) {
      touch();
      queueBalance = queueDelta(evt, queueBalance);

      if (state !== States.RESTORING && state !== States.COMMAND_ACCEPTED) return;
      // Correlate every confirmation event to this session + main thread.
      if (evt?.isSidechain === true) return;
      if (evt?.sessionId != null && currentSession != null && evt.sessionId !== currentSession) return;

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
        if (outcome === 'ok') { confirmPhase = 'await-model'; }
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
      try {
        const result = await injectModel(
          {
            write,
            sawEcho: () => detector.sawEcho(target),
            switchDialogReady: () => detector.switchDialogReady(target),
            isAborted: () => tok.aborted,
            now,
            delay,
          },
          target,
          injectOpts,
        );
        if (tok.aborted) {
          // Someone cancelled; state was already moved by the canceller.
        } else if (result === InjectResult.ECHO_TIMEOUT) {
          fail('prompt echo not observed');
        } else {
          confirmDeadline = now() + confirmTimeoutMs;
        }
      } catch (err) {
        if (!tok.aborted) fail(`injection error: ${err?.message ?? err}`);
      } finally {
        injecting = false;
        if (abort === tok) abort = null;
        onInjectionEnd();
      }
    },

    // introspection
    injectionActive() { return injecting; },
    abortInjection: () => abortInjection(),
    get state() { return state; },
    get failedForSession() { return failedForSession; },
    get pendingTarget() { return pendingTarget; },
    get queueBalance() { return queueBalance; },
  };
}
