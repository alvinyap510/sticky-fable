// Two-phase, dialog-aware, ABORTABLE `/model` injector (PLAN_FINAL A4).
//
// Sequence:
//   1. write `/model <target>`  (NO carriage return)
//   2. wait until the input line shows EXACTLY `/model <target>` (proves an
//      empty box + command context, no draft prepended, no slash-popup swallow)
//   3. send `\r` to submit
//   4. a REAL cached switch shows a "Switch model?" dialog whose default is
//      "Yes, switch to <target>": confirm it with ONE more `\r`, but ONLY once
//      the dialog is completely rendered with "Yes" selected (never on the
//      title alone). A same-model/uncached switch already applied on step 3.
//
// The transaction is abortable: `isAborted()` is checked before every write and
// after every await. If the user types, a session switches, or a new fallback
// fires, the owner flips the abort flag and no further keystroke is sent.

export const InjectResult = Object.freeze({
  ECHO_TIMEOUT: 'ECHO_TIMEOUT', // phase-2 echo never seen; nothing submitted
  ABORTED: 'ABORTED', // aborted before/after a write; may be mid-sequence
  SUBMITTED: 'SUBMITTED', // `\r` sent; prompt returned to a STABLE clean idle (no dialog)
  CONFIRMED_DIALOG: 'CONFIRMED_DIALOG', // dialog rendered + confirmed
  UNRESOLVED: 'UNRESOLVED', // `\r` sent but neither a stable dialog nor a stable idle
                            // appeared within the dialog horizon — state UNKNOWN,
                            // fail closed (review Sol BLOCKER-1: never treat
                            // absence-at-deadline as a clean submission).
});

// One shared dialog horizon used by BOTH the injector's post-submit wait and the
// driver's abort rollback, so an abort right after submit can't finish
// classifying before the empirically observed ~4.5s cached-dialog render (Sol
// BLOCKER-1). Comfortably exceeds the observed latency.
export const DIALOG_WAIT_MS = 8000;

export async function injectModel(
  {
    write, sawEcho, switchDialogReady,
    // True when the input box is idle AND empty. Used to detect an uncached /
    // same-model switch that applied WITHOUT a dialog, so we can return promptly
    // instead of waiting out the whole dialog window. Optional for older callers.
    promptIdle = null,
    isAborted = () => false, now, delay, progress = {},
  },
  target,
  // dialogWaitMs must comfortably exceed how long real claude takes to render
  // the cached-switch dialog after submit: measured ~4.5s at 2.1.207 (Stage-2
  // gate finding). submitIdleStableMs is a SEPARATE, longer stability floor for
  // treating a no-dialog idle as a genuine "switch applied" (not a mid-render
  // idle flicker): the observed behavior is that claude keeps `/model <t>` in
  // the box until the dialog appears, so a stable idle means the command
  // completed with no dialog.
  {
    echoTimeoutMs = 4000, dialogWaitMs = DIALOG_WAIT_MS,
    dialogStableMs = 150, submitIdleStableMs = 500, pollMs = 50,
  } = {},
) {
  // `progress` is mutated so the caller knows how far we got and can roll back
  // any stranded input-line text or an open dialog (review B1).
  progress.typed = false;
  progress.submitted = false;
  if (isAborted()) return InjectResult.ABORTED;

  // Phase 1: type without submitting.
  write(`/model ${target}`);
  progress.typed = true;

  // Phase 2: wait for the EXACT echo on the input line.
  const echoDeadline = now() + echoTimeoutMs;
  while (!sawEcho()) {
    if (isAborted()) return InjectResult.ABORTED;
    if (now() >= echoDeadline) return InjectResult.ECHO_TIMEOUT;
    await delay(pollMs);
  }
  if (isAborted()) return InjectResult.ABORTED;

  // Phase 3: submit.
  write('\r');
  progress.submitted = true;

  // Phase 4: a cached switch shows "Switch model?"; an uncached/same-model
  // switch applies immediately with no dialog. Real claude 2.1.207 can take
  // ~4.5s to render the dialog, and it leaves `/model <target>` in the input
  // box until then — so the box is NOT idle-empty while we wait for the dialog.
  // We therefore poll for EITHER a complete+stable dialog (→ confirm) OR a
  // stable idle-empty prompt (→ the switch already applied, no dialog). Both
  // require stability for dialogStableMs to defeat mid-render races.
  const dialogDeadline = now() + dialogWaitMs;
  let dialogStableSince = null;
  let idleStableSince = null;
  while (now() < dialogDeadline) {
    if (isAborted()) return InjectResult.ABORTED;
    if (switchDialogReady()) {
      idleStableSince = null;
      if (dialogStableSince === null) dialogStableSince = now();
      if (now() - dialogStableSince >= dialogStableMs) {
        if (isAborted()) return InjectResult.ABORTED;
        write('\r'); // default option is "Yes, switch to <target>"
        return InjectResult.CONFIRMED_DIALOG;
      }
    } else if (promptIdle && promptIdle()) {
      dialogStableSince = null;
      if (idleStableSince === null) idleStableSince = now();
      // Require a LONGER stable idle than a dialog needs, so a brief mid-render
      // idle can't be mistaken for a completed no-dialog switch (Sol BLOCKER-1).
      if (now() - idleStableSince >= submitIdleStableMs) return InjectResult.SUBMITTED;
    } else {
      dialogStableSince = null;
      idleStableSince = null;
    }
    await delay(pollMs);
  }
  // Deadline reached with neither a stable dialog nor a stable idle: the switch
  // state is UNKNOWN. Do NOT report a clean submission (that would flush buffered
  // human input into a possibly-open modal). Fail closed via the caller's
  // rollback (Sol BLOCKER-1).
  return InjectResult.UNRESOLVED;
}
