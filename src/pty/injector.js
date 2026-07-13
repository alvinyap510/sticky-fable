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
  SUBMITTED: 'SUBMITTED', // `\r` sent; no dialog appeared
  CONFIRMED_DIALOG: 'CONFIRMED_DIALOG', // dialog rendered + confirmed
});

export async function injectModel(
  { write, sawEcho, switchDialogReady, isAborted = () => false, now, delay, progress = {} },
  target,
  { echoTimeoutMs = 4000, dialogWaitMs = 3000, dialogStableMs = 150, pollMs = 50 } = {},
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

  // Phase 4: confirm the switch dialog only once it is COMPLETE and STABLE
  // (fully rendered, "Yes" selected) for dialogStableMs. Otherwise the switch
  // already applied without a dialog.
  const dialogDeadline = now() + dialogWaitMs;
  let stableSince = null;
  while (now() < dialogDeadline) {
    if (isAborted()) return InjectResult.ABORTED;
    if (switchDialogReady()) {
      if (stableSince === null) stableSince = now();
      if (now() - stableSince >= dialogStableMs) {
        if (isAborted()) return InjectResult.ABORTED;
        write('\r'); // default option is "Yes, switch to <target>"
        return InjectResult.CONFIRMED_DIALOG;
      }
    } else {
      stableSince = null;
    }
    await delay(pollMs);
  }
  return InjectResult.SUBMITTED;
}
