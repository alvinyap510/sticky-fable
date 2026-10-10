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
  let abort = null;
  let terminated = false; // child exited: bail out of any in-flight rollback loop
  let confirmDeadline = 0;
  let confirmPhase = null;
  let currentSession = null;
  let sessionGen = 0; // bumped on every session switch; binds a rollback to its session
  // The live restoration's injector progress ({typed, submitted}); lets a
  // termination decide whether a CR was already sent and a late dialog might
  // still appear (→ CLEANUP) vs. nothing to clean (Sol re-review BLOCKER-1).
  let activeProgress = null;
  let cleanupOutcome = null; // 'watching' | 'failed' — where CLEANUP settles
  let cleaning = false; // guards the async cleanup pass against re-entry
  let cleanupAttempts = 0; // bounded retries when the screen won't come clean
  let deferredFallbackTarget = null; // a fallback that arrived mid-CLEANUP
  let verifiedThisTx = false; // MODEL_VERIFIED reached during the current injection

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
    activeProgress = null;
    cleanupOutcome = null;
    deferredFallbackTarget = null;
    signalAbort();
  }

  function resetToWatching() {
    state = States.WATCHING;
    pendingTarget = null;
    confirmPhase = null;
    activeProgress = null;
    cleanupOutcome = null;
    signalAbort();
  }

  function signalAbort() {
    if (abort) abort.aborted = true;
  }

  // A restoration that already SUBMITTED a `/model` (CR sent) and is now only
  // awaiting confirmation must not unblock input on termination without first
  // proving the screen clean — a cached-switch dialog can still be rendering.
  // Such terminations route through CLEANUP; everything else settles directly.
  function submittedAwaiting() {
    return !injecting && !!activeProgress?.submitted &&
      (state === States.RESTORING || state === States.COMMAND_ACCEPTED);
  }

  // Enter the CLEANUP phase: keep input blocked while a fresh attempt proves the
  // screen clean (dismissing any late dialog), then settle to `outcome`.
  function enterCleanup(outcome) {
    state = States.CLEANUP;
    cleanupOutcome = outcome;
    cleanupAttempts = 0;
    confirmPhase = null;
    pendingTarget = null;
  }

  function cancelPending(reason) {
    // While cleaning, a cancel cannot short-circuit the clean-prove (input must
    // stay blocked); it is a no-op except that a sensor gap / session reset,
    // which invalidate our view, clear a deferred fallback via their own paths.
    // FAILED is TERMINAL (notify-only for the session remainder, state-machine.js)
    // — a cancel must NOT move it back to WATCHING (audit finding 5).
    if (state === States.WATCHING || state === States.MODEL_VERIFIED ||
        state === States.CLEANUP || state === States.FAILED) return;
    if (state !== States.FAILED) notifier.note?.(`restoration cancelled (${reason})`);
    if (submittedAwaiting()) { enterCleanup('watching'); return; }
    resetToWatching();
  }

  function fail(reason) {
    const target = pendingTarget;
    failedForSession = true;
    confirmPhase = null;
    pendingTarget = null;
    notifier.restoreFailed?.(target, reason);
    // Defer the terminal FAILED until CLEANUP has dismissed any late dialog.
    if (submittedAwaiting()) { enterCleanup('failed'); return; }
    state = States.FAILED;
    activeProgress = null;
    signalAbort();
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
      // A CR was sent, so a cached switch may render its dialog as late as ~4.5s.
      // Watch the FULL shared dialog horizon for one and Escape it — do NOT
      // shortcut on a transient idle (Sol re-review BLOCKER-1): a dialog
      // rendering after an early exit would be stranded, and once input unblocks
      // the user's next keystroke would land in it. If the switch instead
      // resolved with no dialog, the horizon simply elapses; the stability check
      // below then confirms the clean prompt. The block is only paid on the rare
      // abort-during-restoration path.
      const clsDeadline = now() + (injectOpts.dialogWaitMs ?? DIALOG_WAIT_MS);
      let sawDialog = false;
      while (now() < clsDeadline) {
        if (superseded()) return 'superseded';
        // ACTUATE (send Escape) when OUR "Switch model?" modal is OPEN —
        // recognized by its title plus a Yes/No option line, WITHOUT requiring
        // the strict confirm-ready structure (adjacent options, Yes-selected).
        // switchDialogReady is too strict for the Escape decision: on an
        // unvalidated version whose dialog wraps its options or defaults to No,
        // a genuine switch modal would never match and would be left stranded
        // (Sol verification BLOCKER-1). The broad `looksLikeDialog` heuristic is
        // the opposite error — it matches ordinary output (any "1." list, any
        // "Yes…No") so Escaping on it could interrupt real work (audit finding
        // 3). switchDialogOpen is the correct middle: it fires only on our modal.
        // The broad heuristic still GATES (fail-closed) via the stability check
        // below; it just never fires a keystroke.
        if (detector.switchDialogOpen()) { sawDialog = true; break; }
        await delay(pollMs);
      }
      if (sawDialog) {
        if (superseded()) return 'superseded';
        write('\x1b'); // Escape dismisses the dialog (cancels the switch)
      }
    } else if (progress.typed) {
      if (superseded()) return 'superseded';
      // Clear our own stranded `/model <target>` text. The gate proved the box
      // empty first, so this only deletes what we typed. Ctrl-U only — NOT
      // backspace: any key can be rebound (Claude Code keybindings are
      // user-configurable), and a backspace rebound to `chat:submit` would
      // BLIND-SUBMIT the command, the exact single-shot hazard the two-phase
      // design avoids (Sol verification). If Ctrl-U is itself rebound, the
      // stranded text is `/model <target>`, which is benign — submitting it just
      // performs the intended restore — and the stability check below then
      // reports 'unclean' so we never claim a clean prompt we didn't prove.
      write('\x15');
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

  // Short, bounded stable-clean-prompt wait used ONLY after a VERIFIED success,
  // to let the TUI finish repainting before input is released (Sol verification
  // HIGH). Unlike rollback it sends NO keystrokes and never watches the full
  // dialog horizon — there is no dialog after a verified switch, only a possibly
  // still-settling header/input box. Input remains blocked while this awaits
  // (the caller still holds `injecting === true`). Returns when the prompt is a
  // stable clean idle, or when the short deadline elapses (the switch is already
  // confirmed, so we never block a verified restore indefinitely).
  async function proveCleanShort(gen) {
    const pollMs = injectOpts.pollMs ?? 50;
    const stableMs = injectOpts.rollbackStableMs ?? 150;
    const deadline = now() + (injectOpts.verifiedSettleMs ?? 2000);
    let stableSince = null;
    while (now() < deadline) {
      if (gen !== sessionGen || terminated) return;
      const clean = detector.isIdle() && !detector.looksLikeDialog();
      if (clean) {
        if (stableSince === null) stableSince = now();
        if (now() - stableSince >= stableMs) return;
      } else {
        stableSince = null;
      }
      await delay(pollMs);
    }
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
      // A fallback arriving mid-CLEANUP is held until cleanup finishes, then
      // re-armed — never interrupts an in-progress screen cleanup.
      if (state === States.CLEANUP) { deferredFallbackTarget = target; return; }
      // A SECOND fallback while a prior restore is submitted-but-unconfirmed must
      // NOT drop straight to FALLBACK_PENDING — that would unblock input while
      // the first restore's late dialog can still render (Sol audit BLOCKER-2).
      // Route through CLEANUP to prove that screen clean first, then restore to
      // the newer target.
      if (submittedAwaiting()) {
        signalAbort();
        deferredFallbackTarget = target;
        enterCleanup('watching');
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
    // A gap invalidates our view, so ALSO drop any deferred fallback — re-arming
    // it after cleanup would act on possibly-stale state (Sol audit HIGH-3, the
    // sensor-gap half; a user keystroke does NOT invalidate a real pending
    // fallback, so that path intentionally keeps it).
    onSensorGap() { queueBalance = 0; deferredFallbackTarget = null; cancelPending('transcript gap'); },
    // The PTY child exited: abort any in-flight injection/rollback immediately
    // so it stops awaiting timers and never writes to the dead PTY (Sol
    // MEDIUM-1). No notification — the run is ending.
    onChildExit() { terminated = true; signalAbort(); },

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
          verifiedThisTx = true; // note success even if this races the injector
          notifier.restoreVerified?.(pendingTarget);
          resetToWatching();
          return;
        }
        const m = assistantModel(evt);
        if (m !== null && m !== pendingTarget) fail(`model is ${m}, expected ${pendingTarget}`);
        return;
      }
    },

    async tick() {
      if (injecting || cleaning) return;
      refreshDialogState();

      // CLEANUP: a submitted restoration ended without a positive verify. Prove
      // the screen clean — dismissing any late switch dialog across the full
      // horizon — BEFORE settling and unblocking input (Sol audit BLOCKER-1).
      if (state === States.CLEANUP) {
        cleaning = true;
        const gen = sessionGen;
        const maxAttempts = injectOpts.maxCleanupAttempts ?? 3;
        let rb;
        try {
          rb = await rollback({ submitted: true }, gen);
        } catch { rb = 'unclean'; /* treat a cleanup error as not-clean */ } finally {
          cleaning = false;
          if (gen !== sessionGen || terminated || rb === 'superseded') {
            // Session moved on / child exited: the switch or exit path owns the
            // state now — don't clobber it, and don't unblock here.
          } else if (rb !== 'clean' && cleanupAttempts < maxAttempts) {
            // The screen is NOT proven clean (a dialog may still be open). Do
            // NOT settle or unblock — stay in CLEANUP and retry on the next tick
            // so input keeps being blocked (Sol audit BLOCKER-1). The full-horizon
            // rollback also re-Escapes a dialog each pass.
            cleanupAttempts++;
          } else {
            // Clean, OR we exhausted retries without proving clean. On the
            // latter, fail CLOSED: latch FAILED (notify-only) and warn that a
            // dialog may be stranded — never claim clean when it is not.
            const proven = rb === 'clean';
            const outcome = proven ? cleanupOutcome : 'failed';
            if (!proven) {
              failedForSession = true;
              notifier.note?.('could not confirm a clean prompt after an auto-restore; a switch dialog may still be open');
            }
            cleanupOutcome = null;
            activeProgress = null;
            confirmPhase = null;
            cleanupAttempts = 0;
            if (outcome === 'failed') {
              state = States.FAILED;
            } else {
              state = States.WATCHING;
              pendingTarget = null;
            }
            // Re-arm a fallback that arrived during cleanup (unless we latched
            // FAILED → notify-only for the session).
            const deferred = deferredFallbackTarget;
            deferredFallbackTarget = null;
            if (deferred && !failedForSession) {
              pendingTarget = deferred;
              state = States.FALLBACK_PENDING;
              evaluatePending();
            }
            onInjectionEnd(); // honor a deferred Ctrl-Z suspend (only once settled)
          }
        }
        return;
      }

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
      const gen = sessionGen;
      const tok = { aborted: false };
      abort = tok;
      const progress = {};
      activeProgress = progress; // exposes {typed, submitted} to a later termination
      verifiedThisTx = false;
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
        // Verification can COMPLETE during the injector's post-submit wait: the
        // tailer delivers the `/model` footprint + stdout success while the
        // injector is still confirming, MODEL_VERIFIED runs resetToWatching()
        // which signals the abort token, and the injector then returns ABORTED
        // (audit finding 1). The restore SUCCEEDED and the screen is clean — do
        // NOT roll back (that would needlessly block input for the full dialog
        // horizon after a completed restore).
        if (verifiedThisTx) {
          // The restore SUCCEEDED (MODEL_VERIFIED) and state is already
          // WATCHING. Do NOT run the full dialog-horizon rollback — there is no
          // dialog to dismiss after a verified switch. But stdout success proves
          // the COMMAND ran, not that the TUI finished REPAINTING (the header /
          // input box may still be settling), so give the prompt a SHORT bounded
          // window to become a stable clean idle before input is released (Sol
          // verification HIGH). Input stays blocked meanwhile (`injecting` is
          // still true).
          await proveCleanShort(gen);
        } else {
        // ABORTED needs rollback of any stranded phase-1 text. For UNRESOLVED,
        // defer to confirmation ONLY if the `/model` footprint genuinely arrived
        // during the injection — i.e. we are specifically in COMMAND_ACCEPTED
        // awaiting stdout. Any other non-RESTORING state (a cancel/reset/
        // new-fallback racing the deadline) is NOT progress and must take the
        // rollback path (Sol re-review MEDIUM-1).
        const confirmProgressed = state === States.COMMAND_ACCEPTED && confirmPhase === 'await-stdout';
        const awaitConfirmation =
          result === InjectResult.SUBMITTED ||
          result === InjectResult.CONFIRMED_DIALOG ||
          (result === InjectResult.UNRESOLVED && confirmProgressed);
        if (awaitConfirmation) {
          // A stable dialog was confirmed, the prompt returned to a stable clean
          // idle (uncached switch applied), or confirmation is already underway.
          // Input stays blocked (injectionActive is derived from the RESTORING/
          // COMMAND_ACCEPTED state) until the transcript resolves this.
          if (state === States.RESTORING || state === States.COMMAND_ACCEPTED) {
            confirmDeadline = now() + confirmTimeoutMs;
          }
        } else {
          // ABORTED, ECHO_TIMEOUT, or UNRESOLVED with no confirmation progress:
          // roll back any stranded input-line text and Escape a late dialog so
          // the screen is clean before input flows again. Never treat
          // absence-at-deadline as a clean submission (Sol BLOCKER-1).
          const rb = await rollback(progress, gen);
          const failure = result === InjectResult.ECHO_TIMEOUT || result === InjectResult.UNRESOLVED;
          const reason = result === InjectResult.ECHO_TIMEOUT
            ? 'prompt echo not observed'
            : result === InjectResult.UNRESOLVED
              ? 'post-submit switch state could not be resolved'
              : 'could not restore a clean prompt after abort';
          if (rb === 'superseded') {
            // The session changed / child exited; nothing more to do.
          } else if (rb === 'unclean') {
            // NOT proven clean — a dialog may still be open, or a resize tainted
            // the screen so we cannot verify it (Sol audit BLOCKER). Do NOT
            // release input yet: hand off to CLEANUP's bounded retry, which
            // re-Escapes and waits for a repaint to restore trust before it
            // eventually settles. Preserve the failure disposition.
            if (failure) { failedForSession = true; notifier.restoreFailed?.(target, reason); }
            // A fallback that arrived DURING this injection (aborting it) lives
            // in pendingTarget (an ABORTED inject leaves pendingTarget null on a
            // user cancel, or set to the new target on a fallback). enterCleanup
            // would clear it, so carry it over as the deferred target to re-arm
            // after cleanup (Sol verification HIGH). Not on a failure — that
            // latches notify-only anyway.
            if (!failure && pendingTarget) {
              deferredFallbackTarget = pendingTarget;
            }
            enterCleanup(failure ? 'failed' : 'watching');
          } else if (failure) {
            // Proven clean → releasing input is safe; the inject still failed.
            fail(reason);
          }
          // A CLEAN abort (user cancelled) needs no failure — input is released.
        }
        } // end: not verifiedThisTx
      } catch (err) {
        if (!tok.aborted) fail(`injection error: ${err?.message ?? err}`);
      } finally {
        injecting = false;
        if (abort === tok) abort = null;
        onInjectionEnd(); // signal the owner (honors a deferred Ctrl-Z suspend)
      }
    },

    // A restoration is "active" — and the owner must block human input from
    // reaching the PTY — while we are injecting keystrokes, awaiting transcript
    // confirmation, OR cleaning up (dismissing a late dialog). Derived purely
    // from state so it can never leak (Sol re-review MEDIUM-1): once the state
    // resolves to WATCHING/FAILED, input flows again.
    injectionActive() {
      return injecting ||
        state === States.RESTORING ||
        state === States.COMMAND_ACCEPTED ||
        state === States.CLEANUP;
    },
    get state() { return state; },
    get failedForSession() { return failedForSession; },
    get pendingTarget() { return pendingTarget; },
    get queueBalance() { return queueBalance; },
  };
}
