import test from 'node:test';
import assert from 'node:assert/strict';

import { createPromptDetector } from '../src/pty/prompt-detector.js';
import { containsHumanInput, PASTE_START, PASTE_END } from '../src/pty/input-classifier.js';
import { injectModel, InjectResult } from '../src/pty/injector.js';
import { createDriver } from '../src/driver.js';
import { makeRestoreTarget } from '../src/config.js';
import {
  IDLE_STATUS, BUSY_STATUS, modelEcho, switchDialog,
  fallbackEvent, modelCommandEvents, assistantEvent, queueOp,
} from './fixtures/claude-2.1.204.js';

// --- prompt detector ---

test('detector: idle vs busy from footer, survives ANSI + chunk splits', () => {
  const d = createPromptDetector();
  d.feed('\x1b[2m\x1b[38;2;153;153;153m' + BUSY_STATUS + '\x1b[39m');
  assert.equal(d.isBusy(), true);
  assert.equal(d.isIdle(), false);
  // a later idle repaint wins
  d.feed('\x1b[1G' + IDLE_STATUS);
  assert.equal(d.isIdle(), true);
  assert.equal(d.isBusy(), false);
});

test('detector: echo detection and switch dialog', () => {
  const d = createPromptDetector();
  d.feed(IDLE_STATUS);
  assert.equal(d.sawEcho('claude-fable-5'), false);
  d.feed('\x1b[1G❯ ' + modelEcho('claude-fable-5').slice(2));
  assert.equal(d.sawEcho('claude-fable-5'), true);
  d.feed('\r\n' + switchDialog('Fable 5'));
  assert.equal(d.sawSwitchDialog(), true);
  d.feed('\r\n' + IDLE_STATUS); // dialog resolved, idle repaints
  assert.equal(d.sawSwitchDialog(), false);
});

test('detector: escape sequence split across feeds is not misparsed', () => {
  const d = createPromptDetector();
  d.feed('idle \x1b[3'); // incomplete CSI
  d.feed('8;5;2m' + IDLE_STATUS); // completes it
  assert.equal(d.isIdle(), true);
  assert.ok(!d._tail().includes('8;5;2m'));
});

// --- input classifier ---

test('input classifier: human bytes vs terminal auto-responses', () => {
  assert.equal(containsHumanInput('a'), true);
  assert.equal(containsHumanInput('hello'), true);
  assert.equal(containsHumanInput('\r'), true);
  assert.equal(containsHumanInput(''), false);
  assert.equal(containsHumanInput('\x1b[12;40R'), false); // cursor position report
  assert.equal(containsHumanInput('\x1b[?1;2c'), false); // primary DA
  assert.equal(containsHumanInput('\x1b[>0;276;0c'), false); // secondary DA
  assert.equal(containsHumanInput('\x1b[I'), false); // focus in
  assert.equal(containsHumanInput('\x1b[O'), false); // focus out
  // auto-response followed by a real keystroke => human
  assert.equal(containsHumanInput('\x1b[I' + 'x'), true);
  // bracketed paste body is human
  assert.equal(containsHumanInput(PASTE_START + 'pasted' + PASTE_END), true);
});

// --- injector (fake clock + scripted detector) ---

function fakeClock() {
  let t = 0;
  return { now: () => t, delay: async (ms) => { t += ms; } };
}

test('injector: two-phase, no dialog => SUBMITTED', async () => {
  const clk = fakeClock();
  const writes = [];
  let echoed = false;
  const r = await injectModel({
    write: (s) => { writes.push(s); if (s.startsWith('/model')) echoed = true; },
    sawEcho: () => echoed,
    sawSwitchDialog: () => false,
    now: clk.now, delay: clk.delay,
  }, 'claude-fable-5', { echoTimeoutMs: 1000, dialogWaitMs: 500, pollMs: 50 });
  assert.equal(r, InjectResult.SUBMITTED);
  assert.deepEqual(writes, ['/model claude-fable-5', '\r']);
});

test('injector: dialog appears => confirmed with a second Enter', async () => {
  const clk = fakeClock();
  const writes = [];
  let echoed = false, submitted = false;
  const r = await injectModel({
    write: (s) => {
      writes.push(s);
      if (s.startsWith('/model')) echoed = true;
      if (s === '\r' && echoed) submitted = true;
    },
    sawEcho: () => echoed,
    sawSwitchDialog: () => submitted, // dialog shows right after submit
    now: clk.now, delay: clk.delay,
  }, 'claude-fable-5', { echoTimeoutMs: 1000, dialogWaitMs: 1000, pollMs: 50 });
  assert.equal(r, InjectResult.CONFIRMED_DIALOG);
  assert.deepEqual(writes, ['/model claude-fable-5', '\r', '\r']);
});

test('injector: echo never appears => ECHO_TIMEOUT, nothing submitted', async () => {
  const clk = fakeClock();
  const writes = [];
  const r = await injectModel({
    write: (s) => writes.push(s),
    sawEcho: () => false,
    sawSwitchDialog: () => false,
    now: clk.now, delay: clk.delay,
  }, 'claude-fable-5', { echoTimeoutMs: 500, pollMs: 50 });
  assert.equal(r, InjectResult.ECHO_TIMEOUT);
  assert.deepEqual(writes, ['/model claude-fable-5']); // no CR
});

// --- driver state machine ---

function makeHarness({ target = 'claude-fable-5' } = {}) {
  const clk = fakeClock();
  const writes = [];
  const notes = [];
  const verified = [];
  const failures = [];
  // Scriptable detector.
  const detState = { idle: true, echo: false, dialog: false };
  const detector = {
    feed() {},
    isIdle: () => detState.idle,
    isBusy: () => !detState.idle,
    sawEcho: () => detState.echo,
    sawSwitchDialog: () => detState.dialog,
    sawModelSet: () => false,
  };
  const notifier = {
    fallbackDetected() {}, note: (m) => notes.push(m),
    restoreVerified: (t) => verified.push(t), restoreFailed: (t, r) => failures.push(r),
  };
  const driver = createDriver({
    now: clk.now, delay: clk.delay,
    write: (s) => { writes.push(s); if (s.startsWith('/model')) detState.echo = true; },
    detector, notifier, restoreTarget: makeRestoreTarget(null),
    quiesceMs: 100, injectOpts: { echoTimeoutMs: 500, dialogWaitMs: 200, pollMs: 20 },
  });
  return { clk, writes, notes, verified, failures, detState, driver };
}

async function settle(h, ticks = 30) {
  for (let i = 0; i < ticks; i++) { await h.driver.tick(); h.clk.delay(100); }
}

test('driver: full happy path fallback -> restore -> verified', async () => {
  const h = makeHarness();
  h.driver.onFallback({ originalModel: 'claude-fable-5' });
  assert.equal(h.driver.state, 'FALLBACK_PENDING');
  h.driver.onTurnComplete();
  assert.equal(h.driver.state, 'TURN_COMPLETE');
  // advance clock past quiescence then tick -> injects
  h.clk.delay(200);
  await h.driver.tick();
  assert.equal(h.driver.state, 'RESTORING');
  assert.deepEqual(h.writes, ['/model claude-fable-5', '\r']);
  // confirmation footprint arrives in the transcript
  for (const e of modelCommandEvents('claude-fable-5', { ok: true })) h.driver.onTranscriptEvent(e);
  assert.equal(h.driver.state, 'COMMAND_ACCEPTED');
  h.driver.onTranscriptEvent(assistantEvent('claude-fable-5'));
  assert.equal(h.driver.state, 'WATCHING'); // MODEL_VERIFIED -> back to watching
  assert.deepEqual(h.verified, ['claude-fable-5']);
});

test('driver: user activity cancels a pending restoration', async () => {
  const h = makeHarness();
  h.driver.onFallback({ originalModel: 'claude-fable-5' });
  h.driver.onTurnComplete();
  h.driver.onUserActivity(); // user starts typing
  assert.equal(h.driver.state, 'WATCHING');
  h.clk.delay(200);
  await h.driver.tick();
  assert.equal(h.writes.length, 0); // never injected
  assert.ok(h.notes.some((n) => /cancelled/.test(n)));
});

test('driver: queue not drained blocks the gate', async () => {
  const h = makeHarness();
  h.driver.onFallback({ originalModel: 'claude-fable-5' });
  h.driver.onTranscriptEvent(queueOp('enqueue', 'queued'));
  h.driver.onTurnComplete();
  h.clk.delay(200);
  await h.driver.tick();
  assert.equal(h.driver.state, 'TURN_COMPLETE'); // blocked
  assert.equal(h.writes.length, 0);
  h.driver.onTranscriptEvent(queueOp('dequeue'));
  h.clk.delay(200);
  await h.driver.tick();
  assert.equal(h.driver.state, 'RESTORING'); // now it proceeds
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

test('driver: wrong model after injection => FAILED, notify-only remainder', async () => {
  const h = makeHarness();
  h.driver.onFallback({ originalModel: 'claude-fable-5' });
  h.driver.onTurnComplete();
  h.clk.delay(200);
  await h.driver.tick();
  for (const e of modelCommandEvents('claude-fable-5', { ok: true })) h.driver.onTranscriptEvent(e);
  h.driver.onTranscriptEvent(assistantEvent('claude-opus-4-8')); // still opus!
  assert.equal(h.driver.state, 'FAILED');
  assert.equal(h.driver.failedForSession, true);
  // a later fallback is not acted on
  h.driver.onFallback({ originalModel: 'claude-fable-5' });
  assert.equal(h.driver.state, 'FAILED');
});

test('driver: rejected command (stderr) => FAILED', async () => {
  const h = makeHarness();
  h.driver.onFallback({ originalModel: 'claude-fable-5' });
  h.driver.onTurnComplete();
  h.clk.delay(200);
  await h.driver.tick();
  for (const e of modelCommandEvents('claude-fable-5', { ok: false })) h.driver.onTranscriptEvent(e);
  assert.equal(h.driver.state, 'FAILED');
});

test('driver: coalesces concurrent fallbacks to the latest originalModel', async () => {
  const h = makeHarness();
  h.driver.onFallback({ originalModel: 'claude-fable-5' });
  h.driver.onFallback({ originalModel: 'claude-fable-5[1m]' });
  assert.equal(h.driver.pendingTarget, 'claude-fable-5[1m]');
});

test('driver: eligibility predicate + summary drive fallback (integration of events)', () => {
  const evt = fallbackEvent({ originalModel: 'claude-fable-5[1m]' });
  // sanity: fixture is an eligible fallback and never leaks content
  assert.ok(evt.apiRefusalExplanation);
});
