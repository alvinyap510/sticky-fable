// Prompt detector (PLAN_FINAL A3, the one version-sensitive component).
//
// Consumes PTY output incrementally and maintains a best-effort view of
// whether the TUI is at an idle, empty input prompt. It keeps a bounded tail
// of ANSI-stripped visible text (claude repaints the footer constantly, so the
// recent tail always contains the current status line) and matches stable text
// tokens captured from real claude 2.1.204:
//
//   busy  → footer contains "esc to interrupt"
//   idle  → footer contains "? for shortcuts"
//
// This is deliberately conservative: readiness is only asserted on a positive
// idle match with no busy marker. Anything ambiguous reads as "not ready", so
// the driver falls back to waiting/notify rather than injecting. The Stop hook
// remains the authoritative turn-complete signal; this corroborates and adds
// the "input box empty" check that hooks cannot provide.

const BUSY_MARKER = 'esc to interrupt';
const IDLE_MARKER = '? for shortcuts';
// A REAL model switch on a cached conversation pops this confirmation dialog
// (empirically, Opus→Fable — exactly the restore case). "Yes, switch" is the
// default-highlighted option, so confirming needs one more Enter. Detected so
// the injector confirms deliberately instead of blindly double-pressing Enter.
const SWITCH_DIALOG_MARKER = 'Switch model?';
const TAIL_LIMIT = 8192; // enough to hold several repaints of the footer region

// Strip the ANSI/control noise that would otherwise hide the text tokens.
// Incremental-safe: a sequence split across chunks stays in the pending buffer.
const CSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const OTHER_ESC = /\x1b[()#][0-9A-Za-z]|\x1b[=>]|\x1b[A-Za-z]/g;

// Does `frag` (which starts with ESC) begin with a COMPLETE escape sequence?
// Used to decide whether a trailing fragment is a whole sequence to strip now
// or an incomplete one to defer to the next feed.
function startsWithCompleteEscape(frag) {
  return (
    /^\x1b\[[0-9;?]*[ -/]*[@-~]/.test(frag) || // CSI
    /^\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/.test(frag) || // OSC
    /^\x1b[()#][0-9A-Za-z]/.test(frag) || // charset select
    /^\x1b[=>]/.test(frag) || // keypad mode
    /^\x1b[A-Za-z]/.test(frag) // simple ESC letter
  );
}

export function createPromptDetector() {
  let pending = ''; // holds a possibly-incomplete trailing escape sequence
  let tail = ''; // ANSI-stripped visible tail

  function feed(chunk) {
    const s = pending + (typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    // If the chunk ends mid-escape, hold the fragment back for the next feed.
    const lastEsc = s.lastIndexOf('\x1b');
    let usable = s;
    pending = '';
    if (lastEsc !== -1) {
      const frag = s.slice(lastEsc);
      // Defer only a genuinely incomplete trailing escape sequence.
      if (!startsWithCompleteEscape(frag)) {
        usable = s.slice(0, lastEsc);
        pending = frag;
        if (pending.length > 64) pending = ''; // runaway guard: drop it
      }
    }
    const visible = usable
      .replace(OSC, '')
      .replace(CSI, '')
      .replace(OTHER_ESC, '')
      .replace(/[\x00-\x08\x0e-\x1f\x7f]/g, '');
    tail = (tail + visible).slice(-TAIL_LIMIT);
  }

  return {
    feed,
    // Idle + empty prompt: idle marker present and busy marker absent in the
    // recent tail. (claude reprints the whole footer each repaint, so the most
    // recent marker wins by position.)
    isIdle() {
      const idleAt = tail.lastIndexOf(IDLE_MARKER);
      const busyAt = tail.lastIndexOf(BUSY_MARKER);
      if (idleAt === -1) return false;
      return busyAt < idleAt;
    },
    isBusy() {
      const idleAt = tail.lastIndexOf(IDLE_MARKER);
      const busyAt = tail.lastIndexOf(BUSY_MARKER);
      return busyAt !== -1 && busyAt > idleAt;
    },
    // Did the exact injected command echo appear at the input prompt? Used by
    // the two-phase injector before sending the carriage return (A4).
    sawEcho(target) {
      return tail.includes(`/model ${target}`);
    },
    // Is the "Switch model?" confirmation dialog currently the latest state?
    // (Appears only for a real, cached model change.)
    sawSwitchDialog() {
      const dlgAt = tail.lastIndexOf(SWITCH_DIALOG_MARKER);
      if (dlgAt === -1) return false;
      // Superseded once the idle footer repaints after it.
      return tail.lastIndexOf(IDLE_MARKER) < dlgAt;
    },
    // Confirmation stdout line, for corroborating a successful switch via TUI.
    sawModelSet(target) {
      return /Set model to /.test(tail);
    },
    _tail() {
      return tail;
    },
  };
}
