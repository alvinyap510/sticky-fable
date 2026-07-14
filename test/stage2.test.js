import test from 'node:test';
import assert from 'node:assert/strict';

import { createPromptDetector } from '../src/pty/prompt-detector.js';
import { containsHumanInput, PASTE_START, PASTE_END } from '../src/pty/input-classifier.js';
import { injectModel, InjectResult } from '../src/pty/injector.js';
import { createDriver } from '../src/driver.js';
import { makeRestoreTarget } from '../src/config.js';
import {
  renderIdle, renderBusy, renderEcho, renderSwitchDialog,
  modelCommandEvents, assistantEvent, queueOp,
} from './fixtures/claude-2.1.204.js';

const SESSION = '00000000-0000-4000-8000-000000000000';

// --- prompt detector (screen model) ---

test('detector: idle requires an EMPTY input box, not just the idle footer', () => {
  const d = createPromptDetector();
  d.feed(renderIdle(''));
  assert.equal(d.isIdle(), true);
  // a draft in the input box is NOT idle (review B1)
  d.feed(renderIdle('some draft'));
  assert.equal(d.isIdle(), false);
});

test('detector: busy footer is not idle', () => {
  const d = createPromptDetector();
  d.feed(renderBusy());
  assert.equal(d.isBusy(), true);
  assert.equal(d.isIdle(), false);
});

test('detector: exact echo only, not a substring of a draft', () => {
  const d = createPromptDetector();
  d.feed(renderEcho('claude-fable-5'));
  assert.equal(d.sawEcho('claude-fable-5'), true);
  // a draft that merely contains the command must NOT satisfy echo (review B1)
  d.feed(renderIdle('notes /model claude-fable-5'));
  assert.equal(d.sawEcho('claude-fable-5'), false);
});

test('detector: switch dialog ready only when complete with Yes selected', () => {
  const d = createPromptDetector();
  d.feed(renderSwitchDialog('Fable 5', { yes: true }));
  assert.equal(d.switchDialogReady(), true);
  // No selected → not ready (review B3)
  const d2 = createPromptDetector();
  d2.feed(renderSwitchDialog('Fable 5', { yes: false }));
  assert.equal(d2.switchDialogReady(), false);
  // title only, no options → not ready (partial render)
  const d3 = createPromptDetector();
  d3.feed('\x1b[2J\x1b[HSwitch model? loading...');
  assert.equal(d3.switchDialogReady(), false);
});

test('detector: real 2.1.207 cached-switch dialog (options 6 rows below title) is ready', () => {
  // Regression for the Stage-2 gate finding: the real dialog interposes a
  // note, a wrapped cache warning, and blank spacers between the title and the
  // options, so a narrow title+5 scan window missed "Yes, switch to" entirely.
  const d = createPromptDetector({ cols: 120, rows: 40 });
  d.feed(
    '\x1b[2J\x1b[H❯ /model claude-fable-5\r\n\r\n──────────\r\n' +
    '  Switch model?\r\n' +
    '  Your next response will be slower and use more tokens\r\n\r\n' +
    '  This conversation is cached for the current model. Switching to Fable 5 means the full history gets re-read on your\r\n' +
    '  next message.\r\n\r\n' +
    '  ❯ 1. Yes, switch to Fable 5\r\n    2. No, go back',
  );
  assert.equal(d.switchDialogReady(), true);
  assert.equal(d.looksLikeDialog(), true);
});

test('detector: split escape sequence across feeds is applied, not leaked', () => {
  const d = createPromptDetector();
  d.feed('\x1b[2J\x1b[H❯ \x1b[3'); // incomplete CSI at the end
  d.feed('8;5;2m\r\n⏸ · ? for shortcuts ·');
  assert.equal(d.isIdle(), true);
  assert.ok(!d._lines().join('').includes('8;5;2m'));
});

test('detector: fail closed on an unhandled cursor op until a full repaint', () => {
  const d = createPromptDetector();
  d.feed('\x1b[2J\x1b[H❯ \r\n⏸ · ? for shortcuts ·');
  assert.equal(d.isIdle(), true);
  d.feed('\x1b[5S'); // SU (scroll up): cursor/content-affecting, unhandled
  assert.equal(d.isIdle(), false, 'untrusted screen is never idle');
  d.feed('\x1b[2J\x1b[H❯ \r\n⏸ · ? for shortcuts ·'); // full repaint restores trust
  assert.equal(d.isIdle(), true);
});

test('detector: SGR/mode no-ops do not taint trust', () => {
  const d = createPromptDetector();
  d.feed('\x1b[2J\x1b[H\x1b[38;2;1;2;3m\x1b[?25l❯ \x1b[0m\r\n⏸ · ? for shortcuts ·');
  assert.equal(d.isIdle(), true);
});

// --- input classifier ---

test('input classifier: human vs terminal auto-responses', () => {
  assert.equal(containsHumanInput('a'), true);
  assert.equal(containsHumanInput('\r'), true);
  assert.equal(containsHumanInput(''), false);
  assert.equal(containsHumanInput('\x1b[12;40R'), false);
  assert.equal(containsHumanInput('\x1b[?1;2c'), false);
  assert.equal(containsHumanInput('\x1b[>0;276;0c'), false);
  assert.equal(containsHumanInput('\x1b[I'), false);
  assert.equal(containsHumanInput('\x1b[O'), false);
  assert.equal(containsHumanInput('\x1b[I' + 'x'), true);
  assert.equal(containsHumanInput(PASTE_START + 'p' + PASTE_END), true);
});

// --- injector ---

function fakeClock() { let t = 0; return { now: () => t, delay: async (ms) => { t += ms; } }; }

test('injector: no dialog but STABLE idle => SUBMITTED (uncached switch applied)', async () => {
  const clk = fakeClock(); const writes = []; let echoed = false;
  const r = await injectModel({
    write: (s) => { writes.push(s); if (s.startsWith('/model')) echoed = true; },
    sawEcho: () => echoed, switchDialogReady: () => false, promptIdle: () => true,
    isAborted: () => false, now: clk.now, delay: clk.delay,
  }, 'claude-fable-5', { echoTimeoutMs: 1000, dialogWaitMs: 2000, submitIdleStableMs: 100, pollMs: 50 });
  assert.equal(r, InjectResult.SUBMITTED);
  assert.deepEqual(writes, ['/model claude-fable-5', '\r']);
});

test('injector: no dialog AND never idle => UNRESOLVED, fail closed (Sol BLOCKER-1)', async () => {
  const clk = fakeClock(); const writes = []; let echoed = false;
  const r = await injectModel({
    write: (s) => { writes.push(s); if (s.startsWith('/model')) echoed = true; },
    sawEcho: () => echoed, switchDialogReady: () => false, promptIdle: () => false,
    isAborted: () => false, now: clk.now, delay: clk.delay,
  }, 'claude-fable-5', { echoTimeoutMs: 1000, dialogWaitMs: 500, submitIdleStableMs: 100, pollMs: 50 });
  assert.equal(r, InjectResult.UNRESOLVED);
  assert.deepEqual(writes, ['/model claude-fable-5', '\r']); // submitted, but never confirmed clean
});

test('injector: stable dialog => confirmed with one more Enter', async () => {
  const clk = fakeClock(); const writes = []; let echoed = false, submitted = false;
  const r = await injectModel({
    write: (s) => { writes.push(s); if (s.startsWith('/model')) echoed = true; if (s === '\r' && echoed) submitted = true; },
    sawEcho: () => echoed, switchDialogReady: () => submitted, isAborted: () => false,
    now: clk.now, delay: clk.delay,
  }, 'claude-fable-5', { echoTimeoutMs: 1000, dialogWaitMs: 1000, dialogStableMs: 100, pollMs: 50 });
  assert.equal(r, InjectResult.CONFIRMED_DIALOG);
  assert.deepEqual(writes, ['/model claude-fable-5', '\r', '\r']);
});

test('injector: echo never appears => ECHO_TIMEOUT, nothing submitted', async () => {
  const clk = fakeClock(); const writes = [];
  const r = await injectModel({
    write: (s) => writes.push(s), sawEcho: () => false, switchDialogReady: () => false,
    isAborted: () => false, now: clk.now, delay: clk.delay,
  }, 'claude-fable-5', { echoTimeoutMs: 500, pollMs: 50 });
  assert.equal(r, InjectResult.ECHO_TIMEOUT);
  assert.deepEqual(writes, ['/model claude-fable-5']);
});

test('injector: abort before echo => ABORTED, nothing submitted', async () => {
  const clk = fakeClock(); const writes = []; let aborted = false;
  const p = injectModel({
    write: (s) => writes.push(s), sawEcho: () => false, switchDialogReady: () => false,
    isAborted: () => aborted, now: clk.now, delay: clk.delay,
  }, 'claude-fable-5', { echoTimeoutMs: 5000, pollMs: 50 });
  aborted = true;
  const r = await p;
  assert.equal(r, InjectResult.ABORTED);
  assert.deepEqual(writes, ['/model claude-fable-5']); // no CR
});

// --- driver state machine ---

function makeHarness({ autoEcho = true } = {}) {
  const clk = fakeClock();
  const writes = [], notes = [], verified = [], failures = [];
  const detState = { idle: true, empty: true, echo: false, dialog: false, epoch: 0 };
  const detector = {
    feed() {}, isIdle: () => detState.idle && detState.empty, isBusy: () => !detState.idle,
    sawEcho: () => detState.echo, switchDialogReady: () => detState.dialog,
    looksLikeDialog: () => detState.dialog, epoch: () => detState.epoch,
  };
  const notifier = {
    fallbackDetected() {}, note: (m) => notes.push(m),
    restoreVerified: (t) => verified.push(t), restoreFailed: (t, r) => failures.push(r),
  };
  const driver = createDriver({
    now: clk.now, delay: clk.delay,
    write: (s) => { writes.push(s); if (autoEcho && s.startsWith('/model')) detState.echo = true; },
    detector, notifier, restoreTarget: makeRestoreTarget(null),
    quiesceMs: 100, injectOpts: { echoTimeoutMs: 500, dialogWaitMs: 400, dialogStableMs: 20, submitIdleStableMs: 40, pollMs: 20 },
  });
  driver.onBind(SESSION);
  return { clk, writes, notes, verified, failures, detState, driver };
}

function confirm(driver, target, { ok = true } = {}) {
  for (const e of modelCommandEvents(target, { ok, sessionId: SESSION })) driver.onTranscriptEvent(e);
}

test('driver: happy path fallback -> restore -> verified', async () => {
  const h = makeHarness();
  h.driver.onFallback({ originalModel: 'claude-fable-5' });
  assert.equal(h.driver.state, 'FALLBACK_PENDING');
  h.driver.onTurnComplete();
  assert.equal(h.driver.state, 'TURN_COMPLETE');
  h.clk.delay(200);
  await h.driver.tick();
  assert.equal(h.driver.state, 'RESTORING');
  assert.deepEqual(h.writes, ['/model claude-fable-5', '\r']);
  confirm(h.driver, 'claude-fable-5', { ok: true });
  h.driver.onTranscriptEvent(assistantEvent('claude-fable-5'));
  assert.equal(h.driver.state, 'WATCHING');
  assert.deepEqual(h.verified, ['claude-fable-5']);
});

test('driver: Stop BEFORE the fallback event still restores (review H6)', async () => {
  const h = makeHarness();
  // Turn starts and ends before the tailer surfaces the fallback line.
  h.driver.onTurnStart();
  h.driver.onTurnComplete();
  h.driver.onFallback({ originalModel: 'claude-fable-5' });
  // Fallback arrived after Stop → should be TURN_COMPLETE immediately.
  assert.equal(h.driver.state, 'TURN_COMPLETE');
  h.clk.delay(200);
  await h.driver.tick();
  assert.equal(h.driver.state, 'RESTORING');
});

test('driver: user activity cancels a pending restoration', async () => {
  const h = makeHarness();
  h.driver.onFallback({ originalModel: 'claude-fable-5' });
  h.driver.onTurnComplete();
  h.driver.onUserActivity();
  assert.equal(h.driver.state, 'WATCHING');
  h.clk.delay(200);
  await h.driver.tick();
  assert.equal(h.writes.length, 0);
  assert.ok(h.notes.some((n) => /cancelled/.test(n)));
});

test('driver: queue not drained blocks the gate', async () => {
  const h = makeHarness();
  h.driver.onFallback({ originalModel: 'claude-fable-5' });
  h.driver.onTranscriptEvent(queueOp('enqueue', 'q'));
  h.driver.onTurnComplete();
  h.clk.delay(200);
  await h.driver.tick();
  assert.equal(h.driver.state, 'TURN_COMPLETE');
  h.driver.onTranscriptEvent(queueOp('dequeue'));
  h.clk.delay(200);
  await h.driver.tick();
  assert.equal(h.driver.state, 'RESTORING');
});

test('driver: dialog open blocks the gate', async () => {
  const h = makeHarness();
  h.driver.onFallback({ originalModel: 'claude-fable-5' });
  h.driver.onTurnComplete();
  h.driver.setDialogOpen(true);
  h.clk.delay(200);
  await h.driver.tick();
  assert.equal(h.writes.length, 0);
  h.driver.setDialogOpen(false);
  h.clk.delay(200);
  await h.driver.tick();
  assert.equal(h.driver.state, 'RESTORING');
});

test('driver: a draft input box (not idle) blocks the gate', async () => {
  const h = makeHarness();
  h.driver.onFallback({ originalModel: 'claude-fable-5' });
  h.driver.onTurnComplete();
  h.detState.empty = false; // input box has a draft
  h.clk.delay(200);
  await h.driver.tick();
  assert.equal(h.writes.length, 0);
});

test('driver: stdout success verifies even with no following assistant turn (AFK)', async () => {
  // The core auto-mode case: after a restore the user is idle, so NO assistant
  // event follows. stdout-ok must verify on its own (gate finding: requiring an
  // assistant turn falsely FAILED every AFK restore).
  const h = makeHarness();
  h.driver.onFallback({ originalModel: 'claude-fable-5' });
  h.driver.onTurnComplete();
  h.clk.delay(200); await h.driver.tick();
  confirm(h.driver, 'claude-fable-5', { ok: true }); // caveat, cmd, stdout — no assistant event
  assert.equal(h.driver.state, 'WATCHING');
  assert.deepEqual(h.verified, ['claude-fable-5']);
});

test('driver: a wrong-model assistant event BEFORE stdout => FAILED + notify-only remainder', async () => {
  const h = makeHarness();
  h.driver.onFallback({ originalModel: 'claude-fable-5' });
  h.driver.onTurnComplete();
  h.clk.delay(200); await h.driver.tick();
  // command footprint puts us in await-stdout; a non-target assistant event
  // arriving there (before any success stdout) fails closed.
  const [caveat, cmd] = modelCommandEvents('claude-fable-5', { ok: true, sessionId: SESSION });
  h.driver.onTranscriptEvent(caveat);
  h.driver.onTranscriptEvent(cmd);
  assert.equal(h.driver.state, 'COMMAND_ACCEPTED');
  h.driver.onTranscriptEvent(assistantEvent('claude-opus-4-8'));
  assert.equal(h.driver.state, 'FAILED');
  assert.equal(h.driver.failedForSession, true);
  h.driver.onFallback({ originalModel: 'claude-fable-5' });
  assert.equal(h.driver.state, 'FAILED');
});

test('driver: missing confirmation => FAILED on timeout (no blind retry)', async () => {
  const h = makeHarness();
  h.driver.onFallback({ originalModel: 'claude-fable-5' });
  h.driver.onTurnComplete();
  h.clk.delay(200); await h.driver.tick(); // injects, enters RESTORING, sets confirmDeadline
  assert.equal(h.driver.state, 'RESTORING');
  // No confirmation events ever arrive. Advance past the default confirm window.
  h.clk.delay(16000);
  await h.driver.tick();
  assert.equal(h.driver.state, 'FAILED');
  assert.equal(h.driver.failedForSession, true);
  assert.ok(h.failures.some((r) => /timed out/.test(r)));
});

test('driver: SIGTSTP (child suspend) cancels a pending restoration', () => {
  const h = makeHarness();
  h.driver.onFallback({ originalModel: 'claude-fable-5' });
  h.driver.onTurnComplete();
  assert.equal(h.driver.state, 'TURN_COMPLETE');
  h.driver.onSuspend(); // Ctrl-Z / SIGTSTP
  assert.equal(h.driver.state, 'WATCHING');
  assert.ok(h.notes.some((n) => /cancelled .*suspend/i.test(n)));
});

test('driver: PreCompact regresses an armed restore but preserves session/pending (A2)', () => {
  const h = makeHarness();
  h.driver.onFallback({ originalModel: 'claude-fable-5[1m]' });
  h.driver.onTurnComplete();
  assert.equal(h.driver.state, 'TURN_COMPLETE');
  h.driver.onPreCompact(); // compaction churns the screen
  // Regressed to pending (must re-satisfy the clean-prompt gate), NOT reset:
  assert.equal(h.driver.state, 'FALLBACK_PENDING');
  assert.equal(h.driver.pendingTarget, 'claude-fable-5[1m]'); // target preserved
  assert.equal(h.driver.failedForSession, false);
});

test('driver: rejected command (stderr) => FAILED', async () => {
  const h = makeHarness();
  h.driver.onFallback({ originalModel: 'claude-fable-5' });
  h.driver.onTurnComplete();
  h.clk.delay(200); await h.driver.tick();
  confirm(h.driver, 'claude-fable-5', { ok: false });
  assert.equal(h.driver.state, 'FAILED');
});

test('driver: assistant model before stdout does NOT verify early (review H8)', async () => {
  const h = makeHarness();
  h.driver.onFallback({ originalModel: 'claude-fable-5' });
  h.driver.onTurnComplete();
  h.clk.delay(200); await h.driver.tick();
  // command event, then an assistant model BEFORE the stdout success sibling
  const [caveat, cmd] = modelCommandEvents('claude-fable-5', { ok: true, sessionId: SESSION });
  h.driver.onTranscriptEvent(caveat);
  h.driver.onTranscriptEvent(cmd);
  assert.equal(h.driver.state, 'COMMAND_ACCEPTED');
  h.driver.onTranscriptEvent(assistantEvent('claude-fable-5')); // premature
  assert.equal(h.driver.state, 'COMMAND_ACCEPTED'); // NOT verified yet
});

test('driver: cross-session confirmation events are ignored (review H8)', async () => {
  const h = makeHarness();
  h.driver.onFallback({ originalModel: 'claude-fable-5' });
  h.driver.onTurnComplete();
  h.clk.delay(200); await h.driver.tick();
  for (const e of modelCommandEvents('claude-fable-5', { ok: true, sessionId: 'other-session' })) {
    h.driver.onTranscriptEvent(e);
  }
  assert.equal(h.driver.state, 'RESTORING'); // unchanged; wrong session
});

test('driver: queue events from another session never move the balance (review #4)', () => {
  const h = makeHarness();
  h.driver.onTranscriptEvent({ type: 'queue-operation', operation: 'enqueue', sessionId: 'other', content: 'x' });
  assert.equal(h.driver.queueBalance, 0);
  h.driver.onTranscriptEvent({ type: 'queue-operation', operation: 'enqueue' }); // missing id
  assert.equal(h.driver.queueBalance, 0);
  h.driver.onTranscriptEvent({ type: 'queue-operation', operation: 'enqueue', sessionId: SESSION, content: 'x' });
  assert.equal(h.driver.queueBalance, 1);
});

test('driver: session switch mid-injection => rollback superseded, no writes into new session', async () => {
  const h = makeHarness({ autoEcho: false }); // stall echo so injection is in-flight
  h.driver.onFallback({ originalModel: 'claude-fable-5' });
  h.driver.onTurnComplete();
  h.clk.delay(200);
  const tickP = h.driver.tick();
  h.driver.onSessionSwitch(); // /clear or /resume swaps the session under us
  await tickP;
  // Only the phase-1 text was written before the switch; rollback must NOT
  // write Ctrl-U/Escape into the new session.
  assert.deepEqual(h.writes, ['/model claude-fable-5']);
  assert.equal(h.driver.state, 'WATCHING');
});

test('driver: session switch resets the FAILED latch (review H7)', async () => {
  const h = makeHarness();
  h.driver.onFallback({ originalModel: 'claude-fable-5' });
  h.driver.onTurnComplete();
  h.clk.delay(200); await h.driver.tick();
  confirm(h.driver, 'claude-fable-5', { ok: false });
  assert.equal(h.driver.failedForSession, true);
  h.driver.onBind('a-new-session-id'); // /clear or /resume
  assert.equal(h.driver.failedForSession, false);
  assert.equal(h.driver.state, 'WATCHING');
});

test('driver: coalesces concurrent fallbacks to the latest originalModel', () => {
  const h = makeHarness();
  h.driver.onFallback({ originalModel: 'claude-fable-5' });
  h.driver.onFallback({ originalModel: 'claude-fable-5[1m]' });
  assert.equal(h.driver.pendingTarget, 'claude-fable-5[1m]');
});

test('driver: user input mid-injection aborts and cancels', async () => {
  const h = makeHarness({ autoEcho: false }); // stall echo so injection stays in-flight
  h.driver.onFallback({ originalModel: 'claude-fable-5' });
  h.driver.onTurnComplete();
  h.clk.delay(200);
  const tickP = h.driver.tick();
  h.driver.onUserActivity(); // user types during injection
  await tickP;
  assert.equal(h.driver.state, 'WATCHING');
  assert.ok(!h.writes.includes('\r')); // never submitted
});

test('driver: abort rolls back stranded /model text with Ctrl-U before clean', async () => {
  const h = makeHarness({ autoEcho: false }); // echo stalls → stays in phase 2
  const clk = h.clk;
  h.driver.onFallback({ originalModel: 'claude-fable-5' });
  h.driver.onTurnComplete();
  clk.delay(200);
  const tickP = h.driver.tick();
  h.driver.onUserActivity(); // triggers abort mid-phase-2
  await tickP;
  // Ctrl-U (\x15) was written to clear our own stranded text; no CR submitted.
  assert.ok(h.writes.includes('\x15'), 'rollback should clear stranded text');
  assert.ok(!h.writes.includes('\r'));
  assert.equal(h.driver.state, 'WATCHING');
});

test('driver: input arbitration is HELD through confirmation, released on verify (Sol re-review BLOCKER-1)', async () => {
  const h = makeHarness();
  const ends = [];
  // Re-run the standard harness but capture onInjectionEnd via a fresh driver.
  const clk = fakeClock();
  const writes = [];
  const detState = { idle: true, empty: true, echo: false, dialog: false, epoch: 0 };
  const detector = {
    feed() {}, isIdle: () => detState.idle && detState.empty, isBusy: () => false,
    sawEcho: () => detState.echo, switchDialogReady: () => detState.dialog,
    looksLikeDialog: () => detState.dialog, epoch: () => detState.epoch,
  };
  const driver = createDriver({
    now: clk.now, delay: clk.delay,
    write: (s) => { writes.push(s); if (s.startsWith('/model')) detState.echo = true; },
    detector, notifier: { fallbackDetected() {}, note() {}, restoreVerified() {}, restoreFailed() {} },
    restoreTarget: makeRestoreTarget(null), onInjectionEnd: (flush) => ends.push(flush),
    quiesceMs: 100, injectOpts: { echoTimeoutMs: 500, dialogWaitMs: 400, dialogStableMs: 20, submitIdleStableMs: 40, pollMs: 20 },
  });
  driver.onBind(SESSION);
  driver.onFallback({ originalModel: 'claude-fable-5' });
  driver.onTurnComplete();
  clk.delay(200);
  await driver.tick(); // injects, returns SUBMITTED (idle) — but arbitration must NOT release yet
  assert.equal(driver.state, 'RESTORING');
  assert.equal(driver.injectionActive(), true, 'arbitration held while awaiting confirmation');
  assert.deepEqual(ends, [], 'input must not be released on the injector idle heuristic');
  // Confirmation arrives → release with flush.
  for (const e of modelCommandEvents('claude-fable-5', { ok: true, sessionId: SESSION })) driver.onTranscriptEvent(e);
  assert.equal(driver.state, 'WATCHING');
  assert.deepEqual(ends, [true], 'verified → release + flush');
  assert.equal(driver.injectionActive(), false);
});

test('driver: arbitration DISCARDs buffered input on confirmation timeout (Sol re-review BLOCKER-1)', async () => {
  const clk = fakeClock();
  const detState = { idle: true, empty: true, echo: false, dialog: false, epoch: 0 };
  const detector = {
    feed() {}, isIdle: () => detState.idle && detState.empty, isBusy: () => false,
    sawEcho: () => detState.echo, switchDialogReady: () => false,
    looksLikeDialog: () => false, epoch: () => detState.epoch,
  };
  const ends = [];
  const driver = createDriver({
    now: clk.now, delay: clk.delay,
    write: (s) => { if (s.startsWith('/model')) detState.echo = true; },
    detector, notifier: { fallbackDetected() {}, note() {}, restoreVerified() {}, restoreFailed() {} },
    restoreTarget: makeRestoreTarget(null), onInjectionEnd: (flush) => ends.push(flush),
    quiesceMs: 100, injectOpts: { echoTimeoutMs: 500, dialogWaitMs: 400, dialogStableMs: 20, submitIdleStableMs: 40, pollMs: 20 },
  });
  driver.onBind(SESSION);
  driver.onFallback({ originalModel: 'claude-fable-5' });
  driver.onTurnComplete();
  clk.delay(200);
  await driver.tick(); // SUBMITTED, awaiting confirmation
  assert.deepEqual(ends, []);
  clk.delay(16000);
  await driver.tick(); // confirmation window elapses → FAILED
  assert.equal(driver.state, 'FAILED');
  assert.deepEqual(ends, [false], 'timeout → release + discard (never flush into an unproven screen)');
});

test('driver: buffered human input is flushed only when the screen is proven clean', async () => {
  // Exercised through the runner-shaped onInjectionEnd contract: resolvedClean
  // true => flush; false => discard. Here we assert the driver reports clean
  // after a successful rollback (detector idle by default in the harness).
  const h = makeHarness({ autoEcho: false });
  const ends = [];
  // wrap: re-create a driver that records onInjectionEnd
  const clk2 = fakeClock();
  const writes2 = [];
  const detState = { idle: true, empty: true, echo: false, dialog: false, epoch: 0 };
  const detector = {
    feed() {}, isIdle: () => detState.idle && detState.empty, isBusy: () => false,
    sawEcho: () => detState.echo, switchDialogReady: () => false,
    looksLikeDialog: () => false, epoch: () => detState.epoch,
  };
  const driver = createDriver({
    now: clk2.now, delay: clk2.delay, write: (s) => writes2.push(s),
    detector, notifier: { fallbackDetected() {}, note() {}, restoreVerified() {}, restoreFailed() {} },
    restoreTarget: makeRestoreTarget(null), onInjectionEnd: (clean) => ends.push(clean),
    quiesceMs: 100, injectOpts: { echoTimeoutMs: 300, pollMs: 20 },
  });
  driver.onBind(SESSION);
  driver.onFallback({ originalModel: 'claude-fable-5' });
  driver.onTurnComplete();
  clk2.delay(200);
  await driver.tick(); // echo never appears -> ECHO_TIMEOUT -> rollback (idle) -> clean
  assert.deepEqual(ends, [true]); // screen proven clean -> owner may flush
});
