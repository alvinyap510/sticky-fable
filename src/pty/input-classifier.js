// Input classifier (PLAN_FINAL A6). The wrapper's stdin carries two kinds of
// bytes: real human keystrokes/paste, and terminal auto-responses the terminal
// emits in reply to queries claude sends (cursor-position reports, Device
// Attributes, focus in/out, etc.) — which arrive exactly when the TUI redraws,
// i.e. right when a restoration would arm. Treating those as "user typed
// something" would cancel restorations constantly; treating human input as
// non-user would inject into a draft. So we positively recognize the terminal
// responses and count everything else as human.
//
// This classifies a chunk as containing human input or not. It is intentionally
// conservative in ONE direction only: an unrecognized escape sequence counts as
// human (safer to cancel a restoration than to type into a draft).

// Terminal → application auto-responses. All begin with ESC.
const AUTO_RESPONSE_PATTERNS = [
  /^\x1b\[\?\d+;\d+\$y/, // DECRPM mode report
  /^\x1b\[\d+;\d+R/, // cursor position report (CPR)
  /^\x1b\[>\d+;\d+;\d+c/, // secondary Device Attributes
  /^\x1b\[\?\d[0-9;]*c/, // primary Device Attributes
  /^\x1b\[I/, // focus in
  /^\x1b\[O/, // focus out
  /^\x1b\]1[01];rgb:[0-9a-f/]+(\x07|\x1b\\)/i, // fg/bg color report (OSC 10/11)
  /^\x1b\[\d+;\d+;\d+;\d+;\d+t/, // window size report
  /^\x1b\[\?\d*u/, // kitty keyboard-protocol flags reply (CSI ? flags u)
  /^\x1bP[!-~]*\x1b\\/, // DCS ... ST (e.g. DECRQSS replies)
];

// Bracketed paste: content between these markers is human input.
export const PASTE_START = '\x1b[200~';
export const PASTE_END = '\x1b[201~';

/**
 * Does this stdin chunk contain human input (keystrokes or pasted text)?
 * Auto-responses and empty chunks do not; anything else does.
 */
export function containsHumanInput(chunk) {
  let s = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('latin1');
  if (s.length === 0) return false;

  // A bracketed paste is unambiguously human.
  if (s.includes(PASTE_START)) return true;

  // Peel off leading auto-responses; if bytes remain, they are human.
  let progressed = true;
  while (progressed && s.length > 0) {
    progressed = false;
    for (const re of AUTO_RESPONSE_PATTERNS) {
      const m = re.exec(s);
      if (m && m.index === 0) {
        s = s.slice(m[0].length);
        progressed = true;
        break;
      }
    }
  }
  return s.length > 0;
}

/**
 * Stateful detector for an interactive Ctrl-Z on raw-mode stdin. Returns a
 * function `(chunk) => boolean` that is true only for a LONE 0x1a byte that
 * arrives OUTSIDE a bracketed paste. Paste state is tracked ACROSS chunks
 * (a chunk may carry both brackets; the last one wins), so paste content split
 * down to a lone 0x1a never suspends the session (Sol verification LOW; audit
 * finding 7). A Ctrl-Z coalesced with other bytes is not recognized — rare in
 * raw mode, and forwarding it is the safe failure.
 */
export function createCtrlZDetector() {
  let inPaste = false;
  return (chunk) => {
    const s = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('latin1');
    const pasteAtStart = inPaste;
    const sIdx = s.lastIndexOf(PASTE_START);
    const eIdx = s.lastIndexOf(PASTE_END);
    if (sIdx !== -1 || eIdx !== -1) inPaste = sIdx > eIdx;
    return !pasteAtStart && s === '\x1a';
  };
}
