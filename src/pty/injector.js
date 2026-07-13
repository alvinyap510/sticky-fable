// Two-phase, dialog-aware `/model` injector (PLAN_FINAL A4, revised after the
// cached-switch confirmation dialog was found empirically).
//
// Sequence:
//   1. write `/model <target>`  (NO carriage return)
//   2. wait until the exact echo appears in PTY output (proves empty buffer +
//      command context, no slash-popup swallow)
//   3. send `\r` to submit
//   4. a REAL switch on a cached conversation now shows a "Switch model?"
//      dialog whose default is "Yes, switch to <target>": if it appears,
//      send one confirming `\r`. A same-model/uncached switch already applied.
//
// Any deviation (echo never appears, dialog with a non-default layout, timeout)
// stops and reports failure; the driver then degrades to notify. We never send
// a keystroke we can't justify from observed output, and never clear the line.

export const InjectResult = Object.freeze({
  ECHO_TIMEOUT: 'ECHO_TIMEOUT', // phase-2 echo never seen; nothing submitted
  SUBMITTED: 'SUBMITTED', // `\r` sent; confirmation is the transcript's job
  CONFIRMED_DIALOG: 'CONFIRMED_DIALOG', // dialog appeared and was confirmed
});

/**
 * @param {object} deps
 * @param {(s:string)=>void} deps.write         PTY write
 * @param {() => boolean} deps.sawEcho          detector.sawEcho(target)
 * @param {() => boolean} deps.sawSwitchDialog  detector.sawSwitchDialog()
 * @param {() => number} deps.now               injected clock
 * @param {(ms:number)=>Promise<void>} deps.delay injected sleep
 * @param {string} target
 * @param {object} [opts]
 * @param {number} [opts.echoTimeoutMs]
 * @param {number} [opts.dialogWaitMs]
 * @param {number} [opts.pollMs]
 */
export async function injectModel(
  { write, sawEcho, sawSwitchDialog, now, delay },
  target,
  { echoTimeoutMs = 4000, dialogWaitMs = 3000, pollMs = 50 } = {},
) {
  // Phase 1: type without submitting.
  write(`/model ${target}`);

  // Phase 2: wait for the verbatim echo.
  const echoDeadline = now() + echoTimeoutMs;
  while (!sawEcho()) {
    if (now() >= echoDeadline) return InjectResult.ECHO_TIMEOUT;
    await delay(pollMs);
  }

  // Phase 3: submit.
  write('\r');

  // Phase 4: a real cached switch pops the confirmation dialog; confirm its
  // default. If no dialog appears within the window, the switch already
  // applied on the first Enter.
  const dialogDeadline = now() + dialogWaitMs;
  while (now() < dialogDeadline) {
    if (sawSwitchDialog()) {
      write('\r'); // default option is "Yes, switch to <target>"
      return InjectResult.CONFIRMED_DIALOG;
    }
    await delay(pollMs);
  }
  return InjectResult.SUBMITTED;
}
