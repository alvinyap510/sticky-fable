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
  let epoch = 0; // increments on any dialog/erase-display churn — monotonic
  const decoder = new StringDecoder('utf8');
  let esc = ''; // pending partial escape sequence across chunks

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
    if (mode === 2 || mode === 3) { grid = blank(height, width); cr = 0; cc = 0; return; }
    if (mode === 1) { for (let r = 0; r < cr; r++) grid[r].fill(' '); eraseLine(1); }
    else { eraseLine(0); for (let r = cr + 1; r < height; r++) grid[r].fill(' '); }
  }

  function feed(chunk) {
    let s = esc + decoder.write(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    esc = '';
    let i = 0;
    while (i < s.length) {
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
      putChar(c);
      i++;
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
      if (end === -1) return rest.length < 512 ? -1 : rest.length;
      return end + (rest[end] === '\x07' ? 1 : 2);
    }
    if ('()#'.includes(t)) return rest.length >= 3 ? 3 : -1; // charset
    if ('=>'.includes(t)) return 2; // keypad
    if (/[@-Z\\^_a-z]/.test(t)) return 2; // simple ESC X
    return 2;
  }

  function handleCSI(rest) {
    // ESC [ params intermediates final
    const m = /^\x1b\[([0-9;?]*)([ -/]*)([@-~])/.exec(rest);
    if (!m) return rest.length < 64 ? -1 : 2; // incomplete or junk
    const params = m[1].replace('?', '');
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
      case 'd': cr = (n ? n - 1 : 0); break; // VPA
      case 'K': eraseLine(n || 0); break;
      case 'J': eraseDisplay(n || 0); break;
      case 'P': { const cnt = n || 1; grid[cr].splice(cc, cnt); while (grid[cr].length < width) grid[cr].push(' '); break; } // DCH
      case '@': { const cnt = n || 1; for (let k = 0; k < cnt; k++) grid[cr].splice(cc, 0, ' '); grid[cr].length = width; break; } // ICH
      default: break; // SGR (m), modes (h/l), etc.: no-op
    }
    clampCursor();
    return m[0].length;
  }

  function lines() {
    return grid.map((row) => row.join('').replace(/\s+$/, ''));
  }

  return {
    feed,
    resize(c, r) { width = Math.max(20, c); height = Math.max(4, r); grid = blank(height, width); cr = 0; cc = 0; },
    lines,
    get epoch() { return epoch; },
    _grid: () => grid.map((r) => r.join('')),
  };
}
