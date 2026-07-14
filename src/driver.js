import { States } from './state-machine.js';
import { injectModel, InjectResult, DIALOG_WAIT_MS } from './pty/injector.js';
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
  // Input arbitration spans the WHOLE restoration, not just the keystroke phase
  // (Sol re-review BLOCKER-1): from the first injected byte until confirmation
  // positively resolves. While it is active the owner buffers human input and
  // never flushes it — so a keystroke can't land in a switch dialog that
  // renders after the injector returned. `endArbitration(flush)` releases it.
  let arbitrating = false;
  let abort = null;
  let terminated = false; // child exited: bail out of any in-flight rollback loop
  let confirmDeadline = 0;
  let confirmPhase = null;
  let currentSession = null;
  let sessionGen = 0; // bumped on every session switch; binds a rollback to its session

  function touch() { lastActivity = now(); }

  function resetSessionState() {
    sessionGen++;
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
    // If we were waiting on confirmation (not mid-injection — the tick's
    // rollback owns that case), discard any buffered input for the gone session.
    if (!injecting) endArbitration(false);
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
    // Cancelled while awaiting confirmation (not mid-injection, where the tick's
    // rollback releases input after proving the screen clean): discard now.
    if (!injecting) endArbitration(false);
  }

  // Release input arbitration exactly once. `flush` true delivers the owner's
  // buffered human input (screen proven clean); false discards it (unresolved /
  // failed — never flush into an unproven screen).
  function endArbitration(flush) {
    if (!arbitrating) return;
    arbitrating = false;
    onInjectionEnd(flush);
  }

  function fail(reason) {
    const target = pendingTarget;
    failedForSession = true;
    state = States.FAILED;
    confirmPhase = null;
    signalAbort();
    notifier.restoreFailed?.(target, reason);
    pendingTarget = null;
    // A failure while AWAITING confirmation (injection already returned) has no
    // proven-clean screen → discard buffered input. A failure DURING injection
    // (echo timeout / unresolved) is resolved by the tick's rollback, which
    // ends arbitration with the actual proven-clean disposition — so don't
    // pre-empt it here.
    if (!injecting) endArbitration(false);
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

  // Roll back stranded state after an aborted / timed-out injection, bound to
  // the injection's session generation (review B1): never write rollback input
  // into a session that changed under us. Returns 'clean' | 'unclean' |
  // 'superseded'. For a submitted command, Escape is sent ONLY after positively
  // classifying an open switch dialog; a clean prompt is then required to be
  // STABLE before releasing buffered input.
  async function rollback(progress, gen) {
    const pollMs = injectOpts.pollMs ?? 50;
    const stableMs = injectOpts.rollbackStableMs ?? 150;
    // Stop immediately if the session changed under us OR the child exited —
    // there is no live PTY to clean up against (Sol re-review MEDIUM-1).
    const superseded = () => gen !== sessionGen || terminated;

    if (progress.submitted) {
      // A CR was sent, so a cached switch may show its dialog after ~4.5s. Watch
      // the FULL shared dialog horizon for one and Escape it — do NOT break out
      // on a transient idle, or a dialog rendering later would be stranded while
      // we already declared clean and released input (Sol re-review BLOCKER-1).
      // A stable idle held for the whole idle floor means the switch settled
      // with no dialog; only then do we stop watching early.
      const idleFloor = injectOpts.submitIdleStableMs ?? 500;
      const clsDeadline = now() + (injectOpts.dialogWaitMs ?? DIALOG_WAIT_MS);
      let sawDialog = false;
      let idleSince = null;
      while (now() < clsDeadline) {
        if (superseded()) return 'superseded';
        if (detector.switchDialogReady() || detector.looksLikeDialog()) { sawDialog = true; break; }
        if (detector.isIdle()) {
          if (idleSince === null) idleSince = now();
          if (now() - idleSince >= idleFloor) break; // settled, no dialog coming
        } else {
          idleSince = null;
        }
        await delay(pollMs);
      }
      if (sawDialog) {
        if (superseded()) return 'superseded';
        write('\x1b'); // Escape dismisses the dialog (cancels the switch)
      }
    } else if (progress.typed) {
      if (superseded()) return 'superseded';
      write('\x15'); // Ctrl-U clears our own stranded text (box was empty first)
    } else {
      return 'clean'; // nothing was sent
    }

    // Require a STABLE idle, dialog-free prompt before declaring clean.
    const deadline = now() + rollbackTimeoutMs;
    let stableSince = null;
    while (now() < deadline) {
      if (superseded()) return 'superseded';
      const clean = detector.isIdle() && !detector.looksLikeDialog();
      if (clean) {
        if (stableSince === null) stableSince = now();
        if (now() - stableSince >= stableMs) return 'clean';
      } else {
        stableSince = null;
      }
      await delay(pollMs);
    }
    return 'unclean';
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
    // An unexpected transcript truncation/replacement: we may have missed events
    // since the last read, so our confirmation/queue view is untrustworthy.
    // Abort any pending/active restoration rather than acting on a partial view
    // (Sol re-review HIGH-2). Queue balance is also reset — its running count
    // can no longer be trusted after a gap.
    onSensorGap() { queueBalance = 0; cancelPending('transcript gap'); },
    // The PTY child exited: abort any in-flight injection/rollback immediately
    // so it stops awaiting timers and never writes to the dead PTY (Sol
    // MEDIUM-1). No notification — the run is ending.
    onChildExit() { terminated = true; signalAbort(); if (!injecting) endArbitration(false); },

    onOutput(chunk) {
      detector.feed(chunk);
      touch();
      refreshDialogState();
    },

    onTranscriptEvent(evt) {
      touch();
      // Strict session correlation BEFORE any accounting (review H3/#4): once
      // bound, an event MUST carry this exact session id — a missing or
      // mismatched id (e.g. from a closing old tailer) touches nothing.
      if (currentSession != null && evt?.sessionId !== currentSession) return;

      queueBalance = queueDelta(evt, queueBalance);

      if (state !== States.RESTORING && state !== States.COMMAND_ACCEPTED) return;
      // Confirmation events must additionally be main-thread (not a sidechain).
      if (evt?.isSidechain !== false) return;

      if (confirmPhase === 'await-command') {
        if (isModelCommandEvent(evt, pendingTarget)) {
          state = States.COMMAND_ACCEPTED;
          confirmPhase = 'await-stdout';
        }
        return;
      }
      if (confirmPhase === 'await-stdout') {
        // The `<local-command-stdout>` "Set model to <X> and saved as your
        // default" IS the authoritative success signal, and it arrives
        // autonomously within ~1s of the switch. Empirically (2.1.207,
        // references/gate-findings.md) NO assistant turn follows a bare
        // `/model` — the next `message.model` only appears once the USER sends
        // another message. In auto mode the user is AFK by definition, so
        // requiring an assistant event here would time out and FALSELY mark a
        // successful restore as FAILED (latching notify-only for the whole
        // session). So stdout-ok == MODEL_VERIFIED. A wrong-model assistant
        // event that somehow arrives BEFORE stdout still fails closed.
        const outcome = modelCommandOutcome(evt);
        if (outcome === 'error') return fail('command rejected');
        if (outcome === 'ok') {
          state = States.MODEL_VERIFIED;
          notifier.restoreVerified?.(pendingTarget);
          resetToWatching();
          endArbitration(true); // verified + screen clean → release buffered input
          return;
        }
        const m = assistantModel(evt);
        if (m !== null && m !== pendingTarget) fail(`model is ${m}, expected ${pendingTarget}`);
        return;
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
      arbitrating = true; // hold human input for the WHOLE restoration
      confirmPhase = 'await-command';
      const target = pendingTarget;
      const gen = sessionGen;
      const tok = { aborted: false };
      abort = tok;
      const progress = {};
      let resolvedClean = true;
      let keepArbitrating = false; // true → confirmation (not the injector) releases input
      try {
        const result = await injectModel(
          {
            write,
            sawEcho: () => detector.sawEcho(target),
            switchDialogReady: () => detector.switchDialogReady(),
            promptIdle: () => detector.isIdle(),
            isAborted: () => tok.aborted,
            now, delay, progress,
          },
          target,
          injectOpts,
        );
        // ABORTED always needs rollback of any stranded phase-1 text (its whole
        // point); it never coincides with completed confirmation (an abort that
        // fired after verification would not have set the abort flag). For
        // UNRESOLVED, though, the `/model` footprint may have arrived DURING the
        // injection (state advanced past RESTORING) — that is real progress, so
        // await confirmation instead of failing a switch that is under way.
        const confirmProgressed = state !== States.RESTORING;
        const awaitConfirmation =
          result === InjectResult.SUBMITTED ||
          result === InjectResult.CONFIRMED_DIALOG ||
          (result === InjectResult.UNRESOLVED && confirmProgressed);
        if (awaitConfirmation) {
          // A stable dialog was confirmed, the prompt returned to a stable clean
          // idle (uncached switch applied), or confirmation is already underway.
          // Keep arbitrating: buffered human input is released only when the
          // transcript positively confirms (MODEL_VERIFIED → flush) or the
          // confirmation window fails (→ discard) — never on the injector's
          // idle heuristic (Sol re-review BLOCKER-1).
          keepArbitrating = true;
          if (state === States.RESTORING || state === States.COMMAND_ACCEPTED) {
            confirmDeadline = now() + confirmTimeoutMs;
          }
        } else {
          // ABORTED, ECHO_TIMEOUT, or UNRESOLVED with no confirmation progress:
          // roll back stranded text/dialog and prove a STABLE clean prompt
          // before the owner flushes buffered human input. Never treat
          // absence-at-deadline as a clean submission (Sol BLOCKER-1).
          const rb = await rollback(progress, gen);
          resolvedClean = rb === 'clean';
          if (rb === 'superseded') {
            // The session changed under us; the new session owns state now.
          } else if (result === InjectResult.ECHO_TIMEOUT) {
            fail('prompt echo not observed');
          } else if (result === InjectResult.UNRESOLVED) {
            fail('post-submit switch state could not be resolved');
          } else if (rb === 'unclean' && !failedForSession) {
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
        // If we are awaiting confirmation, arbitration stays live and will be
        // released there. Otherwise (rollback path) release it now with the
        // proven-clean disposition. endArbitration is idempotent, so a path that
        // already resolved (fail / MODEL_VERIFIED during injection) is a no-op.
        if (!keepArbitrating) endArbitration(resolvedClean);
      }
    },

    // Human input is buffered for the WHOLE arbitration window, not just while
    // keystrokes are being injected (Sol re-review BLOCKER-1).
    injectionActive() { return arbitrating; },
    get state() { return state; },
    get failedForSession() { return failedForSession; },
    get pendingTarget() { return pendingTarget; },
    get queueBalance() { return queueBalance; },
  };
}
