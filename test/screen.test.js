import test from 'node:test';
import assert from 'node:assert/strict';
import { createScreen } from '../src/pty/screen.js';
import { createPromptDetector } from '../src/pty/prompt-detector.js';

// These frames reproduce how real claude 2.1.204 paints its prompt region
// (verified against captured output): a bordered header, box rules, a "❯"
// input line, and a footer — all via cursor-absolute moves + erase-line, with
// SGR/mode sequences interleaved, and NO full-screen [2J clear (claude never
// emits one). The screen model must stay TRUSTED and read these correctly.

// Cursor-addressed paint of an idle prompt with optional input text.
function paintRealisticIdle(input = '') {
  let s = '';
  s += '\x1b[?2026h'; // begin synchronized update (mode, no-op for us)
  s += '\x1b[1;1H\x1b[2K╭─── Claude Code v2.1.204 ───╮';
  s += '\x1b[2;1H\x1b[2K│ Welcome back              │';
  s += '\x1b[3;1H\x1b[2K╰───────────────────────────╯';
  s += '\x1b[5;1H\x1b[2K─────────────────────────────';
  s += `\x1b[6;1H\x1b[2K\x1b[38;2;177;185;249m❯\x1b[39m ${input}`;
  s += '\x1b[7;1H\x1b[2K─────────────────────────────';
  s += '\x1b[8;1H\x1b[2K⏸ manual mode on · ? for shortcuts · ← for agents ◉ xhigh';
  s += '\x1b[?2026l'; // end synchronized update
  s += '\x1b[6;4H'; // park cursor in the input box
  return s;
}

test('screen: reads an empty idle prompt from a cursor-addressed paint', () => {
  const d = createPromptDetector({ cols: 80, rows: 24 });
  d.feed(paintRealisticIdle(''));
  assert.equal(d.trusted(), true, 'realistic claude paint must not taint trust');
  assert.equal(d.isIdle(), true);
  assert.equal(d.sawEcho('claude-fable-5'), false);
});

test('screen: reads the exact echo, then a fresh empty box after submit', () => {
  const d = createPromptDetector({ cols: 80, rows: 24 });
  d.feed(paintRealisticIdle('/model claude-fable-5'));
  assert.equal(d.sawEcho('claude-fable-5'), true);
  assert.equal(d.isIdle(), false); // box not empty
  // Submit: claude prints the command to scrollback and paints a NEW empty box
  // lower on screen. The lowest ❯ (current box) is what we read.
  let s = '\x1b[6;1H\x1b[2K❯ /model claude-fable-5';       // old command in place
  s += '\x1b[7;1H\x1b[2K  ⎿ Set model to Fable 5';          // result line
  s += '\x1b[9;1H\x1b[2K─────────────';
  s += '\x1b[10;1H\x1b[2K❯ ';                                // new empty box
  s += '\x1b[11;1H\x1b[2K─────────────';
  s += '\x1b[12;1H\x1b[2K⏸ manual mode on · ? for shortcuts · ← for agents';
  d.feed(s);
  assert.equal(d.sawEcho('claude-fable-5'), false); // current box is empty
  assert.equal(d.isIdle(), true);
});

test('screen: save/restore cursor is applied (DECSC/DECRC)', () => {
  const s = createScreen({ cols: 40, rows: 6 });
  s.feed('\x1b[3;5HX');       // write X at row3,col5
  s.feed('\x1b7');            // save cursor
  s.feed('\x1b[6;1Hlater');   // move + write elsewhere
  s.feed('\x1b8Y');           // restore, write Y where X's cursor was (after X)
  const rows = s.lines();
  assert.ok(rows[2].includes('XY'), `expected XY on row 3, got: ${JSON.stringify(rows[2])}`);
});

test('screen: DECSTBM reset homes the cursor; margin form taints', () => {
  const s1 = createScreen({ cols: 20, rows: 6 });
  s1.feed('\x1b[3;5Hxx\x1b[r'); // reset scroll region -> cursor home
  s1.feed('A'); // written at home (row0,col0)
  assert.ok(s1.lines()[0].startsWith('A'));
  const d = createPromptDetector({ cols: 20, rows: 6 });
  d.feed('\x1b[1;1H❯ \x1b[2;1H⏸ ? for shortcuts');
  assert.equal(d.isIdle(), true);
  d.feed('\x1b[2;5r'); // margin-setting DECSTBM: not modeled -> taint
  assert.equal(d.trusted(), false);
});

test('screen: an unsafe mode / cursor ESC op taints trust', () => {
  const d = createPromptDetector({ cols: 20, rows: 6 });
  d.feed('\x1b[1;1H❯ \x1b[2;1H⏸ ? for shortcuts');
  assert.equal(d.isIdle(), true);
  d.feed('\x1b[?7l'); // autowrap off: not in the safe allowlist -> taint
  assert.equal(d.trusted(), false);
  const d2 = createPromptDetector({ cols: 20, rows: 6 });
  d2.feed('\x1b[1;1H❯ \x1b[2;1H⏸ ? for shortcuts');
  d2.feed('\x1bM'); // reverse index (scroll): unhandled cursor op -> taint
  assert.equal(d2.trusted(), false);
});

test('screen: an oversized unterminated OSC taints trust, not fail-open (Sol HIGH-3)', () => {
  const d = createPromptDetector({ cols: 40, rows: 6 });
  d.feed('\x1b[2J\x1b[H❯ \r\n⏸ · ? for shortcuts ·');
  assert.equal(d.trusted(), true);
  assert.equal(d.isIdle(), true);
  // An OSC with no terminator exceeding the 512-byte bound must taint: the
  // bytes after it are really still invisible OSC content.
  d.feed('\x1b]' + 'A'.repeat(600));
  assert.equal(d.trusted(), false, 'discarding an oversized unterminated OSC must taint');
  assert.equal(d.isIdle(), false);
});

test('screen: OSC discard persists across chunks; inner ED2 cannot restore trust (Sol re-review HIGH-3)', () => {
  const d = createPromptDetector({ cols: 40, rows: 6 });
  d.feed('\x1b[2J\x1b[H❯ \r\n⏸ ? for shortcuts');
  assert.equal(d.isIdle(), true);
  // An oversized OSC begins but its terminator is in a LATER chunk. The bytes
  // in between — even an embedded ED2 + a fake idle prompt — must be swallowed
  // as OSC content and must NOT restore trust.
  d.feed('\x1b]8;;http://evil/' + 'x'.repeat(600));
  assert.equal(d.trusted(), false);
  d.feed('\x1b[2J\x1b[H❯ \r\n⏸ ? for shortcuts'); // still inside the OSC — invisible
  assert.equal(d.trusted(), false, 'ED2 inside the unterminated OSC must not restore trust');
  assert.equal(d.isIdle(), false);
  // Only the real terminator ends the OSC; trust stays tainted until a fresh repaint.
  d.feed('\x07');
  assert.equal(d.trusted(), false);
  d.feed('\x1b[2J\x1b[H❯ \r\n⏸ ? for shortcuts'); // a genuine repaint after the OSC
  assert.equal(d.isIdle(), true);
});

test('screen: an ST terminator split across chunks still ends the OSC discard (Sol re-review LOW-1)', () => {
  const d = createPromptDetector({ cols: 40, rows: 6 });
  d.feed('\x1b[2J\x1b[H❯ \r\n⏸ ? for shortcuts');
  d.feed('\x1b]52;c;' + 'y'.repeat(600) + '\x1b'); // over-bound OSC; chunk ends on a lone ESC
  assert.equal(d.trusted(), false);
  d.feed('\\'); // the ST's second half arrives next — must complete the terminator
  d.feed('\x1b[2J\x1b[H❯ \r\n⏸ ? for shortcuts'); // now a real repaint is honored
  assert.equal(d.isIdle(), true, 'a chunk-split ST must not strand the discard forever');
});

test('screen: a resize leaves the grid untrusted until a real full clear (fail-closed)', () => {
  const s = createScreen({ cols: 40, rows: 6 });
  s.feed('\x1b[2J\x1b[H❯ ');
  assert.equal(s.trusted, true);
  s.resize(50, 8); // resize blanks the grid and drops trust
  assert.equal(s.trusted, false);
  // A cursor-addressed repaint alone does NOT restore trust (no fail-open)...
  s.feed('\x1b[1;1H❯ \x1b[2;1H⏸ ? for shortcuts');
  assert.equal(s.trusted, false);
  s.feed('\x1b[?2026h...\x1b[?2026l'); // nor does a bare synchronized-update frame
  assert.equal(s.trusted, false);
  // ...only an authoritative full clear does.
  s.feed('\x1b[2J\x1b[H❯ ');
  assert.equal(s.trusted, true);
});

test('screen: entering the alternate screen taints trust until it is left', () => {
  const d = createPromptDetector({ cols: 40, rows: 6 });
  d.feed('\x1b[1;1H❯ \x1b[2;1H⏸ ? for shortcuts');
  assert.equal(d.isIdle(), true);
  d.feed('\x1b[?1049h'); // enter alt screen
  assert.equal(d.trusted(), false);
  assert.equal(d.isIdle(), false);
  d.feed('\x1b[?1049l'); // leave alt screen -> known state restored
  d.feed('\x1b[1;1H❯ \x1b[2;1H⏸ ? for shortcuts');
  assert.equal(d.isIdle(), true);
});
