import { createScreen } from './screen.js';

// Prompt detector (PLAN_FINAL A3, the one version-sensitive component), backed
// by a real screen model so it can prove the input box is empty and the echo is
// exact (review B1/B3/B4).
//
// These text signatures are the ONLY version-sensitive surface in the tool. They
// are captured from real claude 2.1.204/2.1.207 and exposed as `DEFAULT_MARKERS`
// so a future version's strings can be supplied without code changes (a
// capability adapter). They are matched POSITIVELY on the current reconstructed
// screen and every check FAILS CLOSED — so if a version changes them, auto
// simply never finds a clean prompt and degrades to notify (which is entirely
// TUI-independent and keeps working). It can never misfire.
export const DEFAULT_MARKERS = Object.freeze({
  busy: 'esc to interrupt',        // busy footer
  idle: '? for shortcuts',         // idle footer
  promptGlyph: '❯',                // input prompt line
  dialogTitle: 'Switch model?',    // cached-switch dialog title
  yesOption: /\b(?:\d+\.\s*)?Yes, switch to\b/,
  noOption: /\b(?:\d+\.\s*)?No, go back\b/,
});

export function createPromptDetector({ cols = 120, rows = 32, markers = DEFAULT_MARKERS } = {}) {
  const BUSY_MARKER = markers.busy;
  const IDLE_MARKER = markers.idle;
  const PROMPT_GLYPH = markers.promptGlyph;
  const DIALOG_TITLE = markers.dialogTitle;
  const YES_OPTION = markers.yesOption;
  const NO_OPTION = markers.noOption;
  const screen = createScreen({ cols, rows });

  // The input line: the last screen row that starts with the prompt glyph.
  function inputLine() {
    const rows = screen.lines();
    for (let i = rows.length - 1; i >= 0; i--) {
      const t = rows[i].trimStart();
      if (t.startsWith(PROMPT_GLYPH)) return t.slice(PROMPT_GLYPH.length).trim();
    }
    return null;
  }

  function footerIsIdle() {
    const joined = screen.lines().join('\n');
    const idleAt = joined.lastIndexOf(IDLE_MARKER);
    const busyAt = joined.lastIndexOf(BUSY_MARKER);
    return idleAt !== -1 && idleAt > busyAt;
  }

  return {
    feed: (chunk) => screen.feed(chunk),
    resize: (c, r) => screen.resize(c, r),
    epoch: () => screen.epoch,
    trusted: () => screen.trusted,

    // Idle AND empty input box: footer says idle, and the prompt line has no
    // user content. Only ever true on a TRUSTED screen (fail closed if an
    // unhandled cursor op has occurred since the last full repaint).
    isIdle() {
      if (!screen.trusted) return false;
      if (!footerIsIdle()) return false;
      return inputLine() === '';
    },
    isBusy() {
      const joined = screen.lines().join('\n');
      const idleAt = joined.lastIndexOf(IDLE_MARKER);
      const busyAt = joined.lastIndexOf(BUSY_MARKER);
      return busyAt !== -1 && busyAt > idleAt;
    },

    // The input line currently shows EXACTLY `/model <target>` and nothing
    // else (proves no draft was prepended). Trusted screen only.
    sawEcho(target) {
      return screen.trusted && inputLine() === `/model ${target}`;
    },

    // A COMPLETE, unambiguous switch-confirmation dialog with the "Yes, switch"
    // option currently selected (❯ marker on the Yes line, not the No line).
    // The dialog shows the model's DISPLAY name ("Fable 5"), not its id, so we
    // verify structure + selection rather than the target string; correlation
    // to our target comes from buffering user input during our own injection.
    // Requiring all parts present stops a partial render from triggering a CR.
    switchDialogReady() {
      if (!screen.trusted) return false;
      const rows = screen.lines();
      // Locate the LATEST title, then require the two option rows in order
      // within a bounded adjacent region below it (review M6) — so stale or
      // unrelated rows elsewhere on screen can't compose a false dialog.
      let titleIdx = -1;
      for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i].includes(DIALOG_TITLE)) { titleIdx = i; break; }
      }
      if (titleIdx === -1) return false;
      // The real 2.1.207 dialog puts a variable number of description lines
      // (a "slower/more tokens" note + a cache warning that wraps to 1-2 lines,
      // with blank spacers) between the title and the options — empirically 6
      // rows to the "Yes" line. Scan a generous bounded window below the title,
      // and require the two option rows to be ADJACENT to each other so stale
      // or unrelated rows elsewhere can't compose a false dialog (review M6).
      const region = rows.slice(titleIdx + 1, titleIdx + 14);
      const yLocal = region.findIndex((r) => YES_OPTION.test(r));
      const nLocal = region.findIndex((r) => NO_OPTION.test(r));
      if (yLocal === -1 || nLocal === -1 || nLocal !== yLocal + 1) return false;
      const yesSelected = region[yLocal].trimStart().startsWith(PROMPT_GLYPH);
      const noSelected = region[nLocal].trimStart().startsWith(PROMPT_GLYPH);
      return yesSelected && !noSelected;
    },

    // Is OUR "Switch model?" dialog OPEN — recognized by the title plus a Yes/No
    // option line below it, WITHOUT requiring the strict confirm-ready structure
    // (adjacent options, Yes-selected). This is the correct predicate for the
    // rollback's Escape decision (Sol verification BLOCKER-1): switchDialogReady
    // is too strict to recognize a dialog with a wrapped/non-adjacent layout or
    // a No-selected default (an unvalidated version), leaving it stranded;
    // looksLikeDialog is too broad and would Escape ordinary output. This matches
    // specifically our modal so Escape dismisses it, and nothing else.
    switchDialogOpen() {
      if (!screen.trusted) return false;
      const rows = screen.lines();
      let titleIdx = -1;
      for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i].includes(DIALOG_TITLE)) { titleIdx = i; break; }
      }
      if (titleIdx === -1) return false;
      const region = rows.slice(titleIdx + 1, titleIdx + 14);
      return region.some((r) => YES_OPTION.test(r)) || region.some((r) => NO_OPTION.test(r));
    },

    // Any dialog-ish state at all (used to hold the gate). Broader than the
    // switch dialog: any non-idle, non-busy modal content.
    looksLikeDialog() {
      const joined = screen.lines().join('\n');
      return joined.includes(DIALOG_TITLE) ||
        /\b1\.\s|\bEsc to cancel\b|\bYes\b.*\bNo\b/.test(joined) && !footerIsIdle();
    },

    epoch() { return screen.epoch; },
    _lines: () => screen.lines(),
  };
}
