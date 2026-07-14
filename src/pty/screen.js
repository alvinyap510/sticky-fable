// Minimal terminal screen model. Unlike a text-history matcher, this APPLIES
// the cursor/erase operations claude emits, so we can read the actual current
// input line, footer, and dialog from a reconstructed grid — which is what
// makes "input box empty" and "exact echo" provable (review B1/B3/B4/M12).
//
// It is intentionally small: it handles the CSI/CR/LF/erase operations claude
// uses to paint its prompt region, applies SGR/unknown CSI as no-ops, skips
// OSC, and decodes UTF-8 across chunk boundaries. It is not a full VT emulator
// (no scroll regions, tabs, or wrapping subtleties) — enough to read the
// bottom prompt/footer rows reliably, and conservative when unsure.

import { StringDecoder } from 'node:string_decoder';

export function createScreen({ cols = 80, rows = 24 } = {}) {
  let width = Math.max(20, cols);
  let height = Math.max(4, rows);
  let grid = blank(height, width);
  let cr = 0; // cursor row
  let cc = 0; // cursor col
  let savedCr = 0, savedCc = 0; // DECSC/DECRC cursor save-restore
  let epoch = 0; // increments on erase-display / screen churn — monotonic
  let trusted = true; // false after an op that could desync the model
  const decoder = new StringDecoder('utf8');
  let esc = ''; // pending partial escape sequence across chunks
  // True once we gave up parsing an over-bound unterminated OSC: every
  // subsequent byte is still invisible OSC content and must be discarded (never
  // painted) until the real terminator (BEL | ST) arrives — and trust stays
  // tainted, with NO sequence inside the OSC (ED2, alt-screen, resize) allowed
  // to restore it (Sol re-review HIGH-3).
  let discardingOsc = false;

  // Final bytes that neither move the cursor nor change cell contents, so an
  // unhandled one is a genuine no-op and must NOT taint trust: SGR (m), device
  // reports (n,c), cursor style (q), window ops (t), and similar. `r`
  // (DECSTBM), `h`/`l` (modes), and cursor/scroll ESC ops are classified
  // explicitly below — NOT blanket-allowed (review fail-open).
  const SAFE_NOOP_FINALS = new Set(['m', 'n', 'c', 'q', 't', 'p', 'i', 'x']);
  // Private-mode numbers that switch the alternate screen buffer: entering one
  // means our inline-screen proof is no longer valid.
  const ALT_SCREEN = new Set(['?1049', '?47', '?1047']);
  // Private modes that do not affect the reconstructed grid (cursor visibility,
  // synchronized update, bracketed paste, focus, mouse, cursor blink). Verified
  // to be the complete set real claude 2.1.204 emits; anything else taints.
  const SAFE_MODES = new Set([
    '?25', '?2026', '?2004', '?1004', '?2031', '?12',
    '?1000', '?1002', '?1003', '?1005', '?1006', '?1015',
  ]);

  function blank(h, w) {
    return Array.from({ length: h }, () => Array(w).fill(' '));
  }
  function clampCursor() {
    if (cr < 0) cr = 0; if (cr >= height) cr = height - 1;
    if (cc < 0) cc = 0; if (cc > width) cc = width;
  }
  function newline() {
    cr++;
    if (cr >= height) { grid.shift(); grid.push(Array(width).fill(' ')); cr = height - 1; }
  }
  function putChar(ch) {
    if (cc >= width) { newline(); cc = 0; } // simple wrap
    grid[cr][cc] = ch;
    cc++;
  }
  function eraseLine(mode) {
    if (mode === 1) for (let i = 0; i <= cc && i < width; i++) grid[cr][i] = ' ';
    else if (mode === 2) for (let i = 0; i < width; i++) grid[cr][i] = ' ';
    else for (let i = cc; i < width; i++) grid[cr][i] = ' '; // 0: to end
  }
  function eraseDisplay(mode) {
    epoch++;
    if (mode === 2 || mode === 3) {
      // Full clear: a fresh, fully-known repaint follows — restore trust. Does
      // NOT itself move the cursor (real terminals leave it in place; claude
      // pairs [2J with an explicit [H).
      grid = blank(height, width);
      trusted = true;
      return;
    }
    if (mode === 1) { for (let r = 0; r < cr; r++) grid[r].fill(' '); eraseLine(1); }
    else { eraseLine(0); for (let r = cr + 1; r < height; r++) grid[r].fill(' '); }
  }

  function feed(chunk) {
    let s = esc + decoder.write(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    esc = '';
    let i = 0;
    while (i < s.length) {
      // Still swallowing an over-bound OSC from a prior chunk: consume bytes
      // (painting nothing) until the terminator, keeping trust tainted.
      if (discardingOsc) {
        const m = /\x07|\x1b\\/.exec(s.slice(i));
        if (!m) {
          // No terminator in what remains. If it ends with a lone ESC, that may
          // be the first half of a chunk-split ST (ESC \) — keep it so the next
          // chunk's `\` completes the terminator instead of stranding us in
          // discard forever (Sol re-review LOW-1). Otherwise drop it all.
          esc = s.endsWith('\x1b') ? '\x1b' : '';
          return;
        }
        i += m.index + (s[i + m.index] === '\x07' ? 1 : 2);
        discardingOsc = false;
        trusted = false; // an OSC that huge means we lost sync; require a real repaint
        continue;
      }
      const c = s[i];
      if (c === '\x1b') {
        const consumed = handleEscape(s, i);
        if (consumed === -1) { esc = s.slice(i); break; } // incomplete; defer
        i += consumed;
        continue;
      }
      if (c === '\r') { cc = 0; i++; continue; }
      if (c === '\n') { newline(); i++; continue; }
      if (c === '\b') { if (cc > 0) cc--; i++; continue; }
      if (c === '\x07') { i++; continue; } // BEL
      if (c < ' ') { i++; continue; } // other control chars: ignore
      // Advance by whole code points so astral characters (surrogate pairs)
      // occupy one cell and don't desync the grid.
      const cp = s.codePointAt(i);
      const ch = String.fromCodePoint(cp);
      putChar(ch);
      i += ch.length;
    }
  }

  // Returns bytes consumed, or -1 if the sequence is incomplete.
  function handleEscape(s, i) {
    const rest = s.slice(i);
    if (rest.length < 2) return -1;
    const t = rest[1];
    if (t === '[') return handleCSI(rest); // CSI
    if (t === ']') { // OSC ... (BEL | ST)
      const end = rest.search(/\x07|\x1b\\/);
      if (end === -1) {
        // Terminator not in this chunk. Keep deferring while plausibly
        // mid-sequence; but once the unterminated OSC exceeds the bound we give
        // up. We MUST taint (the following bytes are still invisible OSC
        // content) AND enter a persistent discard state so those bytes across
        // later chunks are swallowed, not painted, until the real terminator —
        // and nothing inside the OSC can restore trust (Sol re-review HIGH-3).
        if (rest.length < 512) return -1;
        trusted = false;
        discardingOsc = true;
        // Leave a trailing lone ESC unconsumed — it may be the first half of a
        // chunk-split ST (ESC \); the discard loop preserves it for the next
        // chunk (Sol re-review LOW-1).
        return rest.endsWith('\x1b') ? rest.length - 1 : rest.length;
      }
      return end + (rest[end] === '\x07' ? 1 : 2);
    }
    if ('()#'.includes(t)) return rest.length >= 3 ? 3 : -1; // charset select (no grid effect)
    if ('=>'.includes(t)) return 2; // keypad mode (no grid effect)
    if (t === '7') { savedCr = cr; savedCc = cc; return 2; } // DECSC (save cursor)
    if (t === '8') { cr = savedCr; cc = savedCc; clampCursor(); return 2; } // DECRC (restore cursor)
    if (t === '\x1b') return 1; // ESC ESC: consume one, reprocess the next
    // Any other simple ESC op (IND/NEL/RI cursor+scroll, HTS, etc.) can move
    // the cursor or scroll — fail closed rather than silently ignore it.
    trusted = false;
    return 2;
  }

  function handleCSI(rest) {
    // ESC [ [private] params [intermediates] final. Full CSI grammar: parameter
    // bytes are 0x30–0x3F (digits ; : < = > ?), intermediates 0x20–0x2F.
    const m = /^\x1b\[([0-9;:<=>?]*)([ -/]*)([@-~])/.exec(rest);
    if (!m) {
      // Could be an incomplete sequence (defer) or genuine junk. Defer while
      // plausibly incomplete; once it exceeds the bound, give up — but taint,
      // since consuming only ESC[ leaves the unparsed parameter bytes to be
      // painted as text (fail-open, Sol HIGH-3).
      if (rest.length < 64) return -1;
      trusted = false;
      return 2;
    }
    const params = m[1].replace(/[?<=>:]/g, '');
    const nums = params.split(';').map((p) => (p === '' ? undefined : parseInt(p, 10)));
    const final = m[3];
    const n = nums[0];
    switch (final) {
      case 'G': cc = (n ? n - 1 : 0); break; // CHA
      case 'H': case 'f': cr = (n ? n - 1 : 0); cc = (nums[1] ? nums[1] - 1 : 0); break; // CUP
      case 'A': cr -= (n || 1); break;
      case 'B': cr += (n || 1); break;
      case 'C': cc += (n || 1); break;
      case 'D': cc -= (n || 1); break;
      case 'E': cr += (n || 1); cc = 0; break; // CNL
      case 'F': cr -= (n || 1); cc = 0; break; // CPL
      case 'd': cr = (n ? n - 1 : 0); break; // VPA
      case '`': cc = (n ? n - 1 : 0); break; // HPA
      case 'K': eraseLine(n || 0); break;
      case 'J': eraseDisplay(n || 0); break;
      case 'P': { const cnt = n || 1; grid[cr].splice(cc, cnt); while (grid[cr].length < width) grid[cr].push(' '); break; } // DCH
      case 'X': { const cnt = n || 1; for (let k = 0; k < cnt && cc + k < width; k++) grid[cr][cc + k] = ' '; break; } // ECH
      case '@': { const cnt = n || 1; for (let k = 0; k < cnt; k++) grid[cr].splice(cc, 0, ' '); grid[cr].length = width; break; } // ICH
      case 's': savedCr = cr; savedCc = cc; break; // SCP (ANSI save cursor)
      case 'u': cr = savedCr; cc = savedCc; break; // RCP (ANSI restore cursor)
      case 'r': {
        // DECSTBM. Per spec it homes the cursor. The margin-setting form (with
        // params) alters scrolling in ways this model does not track — taint;
        // the reset form (no params, as real claude uses) just homes.
        if (m[1] === '') { cr = 0; cc = 0; } else { trusted = false; }
        break;
      }
      case 'h': case 'l': {
        // Modes. Alt-screen enter/leave changes what the screen is; leaving it
        // restores a known cleared state. Otherwise ONLY an allowlisted,
        // grid-irrelevant private mode is a no-op; anything else taints.
        const p = m[1];
        if (ALT_SCREEN.has(p)) {
          if (final === 'h') { epoch++; trusted = false; }
          else { grid = blank(height, width); cr = 0; cc = 0; epoch++; trusted = true; }
        } else if (!SAFE_MODES.has(p)) {
          trusted = false;
        }
        break;
      }
      default:
        // Fail closed: an unhandled final byte that could move the cursor or
        // change contents taints trust. Recognized non-positional ops are
        // genuine no-ops.
        if (!SAFE_NOOP_FINALS.has(final)) trusted = false;
        break;
    }
    clampCursor();
    return m[0].length;
  }

  function lines() {
    return grid.map((row) => row.join('').replace(/\s+$/, ''));
  }

  return {
    feed,
    // A resize invalidates the reconstructed grid: blank it and drop trust.
    // Trust is restored only by a subsequent authoritative full clear (ED2) —
    // e.g. claude's post-resize repaint if it clears, or a /clear/compact —
    // never by a mere frame boundary (that would be fail-open, Sol re-review).
    // Until then auto simply does not inject: a safe, fail-closed degradation.
    resize(c, r) { width = Math.max(20, c); height = Math.max(4, r); grid = blank(height, width); cr = 0; cc = 0; trusted = false; epoch++; },
    lines,
    get epoch() { return epoch; },
    get trusted() { return trusted; },
    _grid: () => grid.map((r) => r.join('')),
  };
}
