import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

import { classify } from '../src/classify.js';
import { isNestedClaudeCode } from '../src/main.js';
import { shellQuote } from '../src/hooks/inject.js';
import { loadConfig, makeRestoreTarget, MODEL_PATTERN } from '../src/config.js';
import { isEligibleFallback, summarizeFallback, modelCommandOutcome } from '../src/transcript/events.js';
import { createTailer } from '../src/transcript/tailer.js';
import { parseVersion, sensorsSupported, actuatorSupported, isValidatedVersion, settingsFlagSupported } from '../src/version.js';
import { routeSessionStart } from '../src/hooks/session-router.js';

const tty = { platform: 'darwin', stdinIsTTY: true, stdoutIsTTY: true };

test('classify: interactive TTY is sensed', () => {
  assert.equal(classify([], tty).mode, 'sensed');
  assert.equal(classify(['--resume'], tty).mode, 'sensed');
  assert.equal(classify(['fix the bug'], tty).mode, 'sensed');
});

test('classify: plain for subcommands, -p, help, non-tty, win32, conflicts', () => {
  assert.equal(classify(['update'], tty).mode, 'plain');
  assert.equal(classify(['mcp', 'list'], tty).mode, 'plain');
  assert.equal(classify(['-p', 'hi'], tty).mode, 'plain');
  assert.equal(classify(['--help'], tty).mode, 'plain');
  assert.equal(classify([], { ...tty, stdinIsTTY: false }).mode, 'plain');
  assert.equal(classify([], { ...tty, platform: 'win32' }).mode, 'plain');
  assert.equal(classify(['--settings', 'x.json'], tty).mode, 'plain');
  assert.equal(classify(['--settings=x.json'], tty).mode, 'plain');
  assert.equal(classify(['--bare'], tty).mode, 'plain');
  assert.equal(classify(['--', 'prompt'], tty).mode, 'plain');
});

test('main: refuses to spawn past the recursion depth limit (audit finding 2)', async () => {
  const { main } = await import('../src/main.js');
  // A `claude` shim that re-invokes sticky-fable would loop forever via the
  // ACTIVE_ENV passthrough; the depth counter caps it. At/above the limit main
  // returns a fatal code WITHOUT resolving/spawning claude.
  const r = await main([], { STICKY_FABLE_DEPTH: '3', STICKY_FABLE_ACTIVE: '1' });
  assert.equal(r.code, 1);
  process.exitCode = 0; // main() set process.exitCode=1 (product behavior); don't fail the test run
});

test('isNestedClaudeCode: detects a nested Claude Code environment, not a plain shell', () => {
  // Real user terminals carry none of these.
  assert.equal(isNestedClaudeCode({}), false);
  assert.equal(isNestedClaudeCode({ TERM: 'xterm-256color', SHELL: '/bin/zsh' }), false);
  // Any of the nested-session markers Claude Code exports to subprocesses.
  assert.equal(isNestedClaudeCode({ CLAUDECODE: '1' }), true);
  assert.equal(isNestedClaudeCode({ CLAUDE_CODE_ENTRYPOINT: 'cli' }), true);
  assert.equal(isNestedClaudeCode({ CLAUDE_CODE_SESSION_ID: 'abc' }), true);
  assert.equal(isNestedClaudeCode({ CLAUDE_CODE_CHILD_SESSION: '1' }), true);
  assert.equal(isNestedClaudeCode({ CLAUDE_CODE_BRIDGE_SESSION_ID: 'x' }), true);
  // CLAUDE_CODE_SSE_PORT is the IDE-integration port, exported into ORDINARY
  // terminals by shell integration — NOT a nested session (empirically a fresh
  // claude there writes a transcript). Must NOT trip the guard.
  assert.equal(isNestedClaudeCode({ CLAUDE_CODE_SSE_PORT: '41520' }), false);
  // An empty-string marker is treated as unset, not nested.
  assert.equal(isNestedClaudeCode({ CLAUDE_CODE_ENTRYPOINT: '' }), false);
  assert.equal(isNestedClaudeCode({ CLAUDECODE: '' }), false);
  // Explicit override forces watching even when a marker is present.
  assert.equal(isNestedClaudeCode({ CLAUDECODE: '1', STICKY_FABLE_FORCE_WATCH: '1' }), false);
});

test('shellQuote: survives hostile paths through a real POSIX shell', () => {
  const nasty = `/tmp/a b'c$(touch pwned)\`date\`$HOME\\x`;
  const out = spawnSync('/bin/sh', ['-c', `printf %s ${shellQuote(nasty)}`], { encoding: 'utf8' });
  assert.equal(out.stdout, nasty);
});

test('config: auto stays auto; invalid model ignored with a warning', () => {
  const c = loadConfig({ STICKY_FABLE_MODE: 'auto', STICKY_FABLE_MODEL: 'bad model!' });
  assert.equal(c.mode, 'auto');
  assert.equal(c.modelOverride, null);
  assert.equal(c.warnings.length, 1);
  assert.ok(MODEL_PATTERN.test('claude-fable-5[1m]'));
  assert.ok(!MODEL_PATTERN.test('claude-fable-5\r/model'));
});

test('config: restore target prefers override, else originalModel', () => {
  const withOverride = makeRestoreTarget('claude-opus-4-8');
  assert.equal(withOverride('claude-fable-5'), 'claude-opus-4-8');
  const noOverride = makeRestoreTarget(null);
  assert.equal(noOverride('claude-fable-5[1m]'), 'claude-fable-5[1m]');
  assert.equal(noOverride('bad model!'), null);
});

function goodEvent() {
  return {
    type: 'system',
    subtype: 'model_refusal_fallback',
    uuid: crypto.randomUUID(),
    isSidechain: false,
    trigger: 'refusal',
    direction: 'retry',
    originalModel: 'claude-fable-5[1m]',
    fallbackModel: 'claude-opus-4-8',
    timestamp: 't',
    apiRefusalExplanation: 'secret',
  };
}

test('events: eligibility predicate enforces every clause', () => {
  assert.ok(isEligibleFallback(goodEvent()));
  assert.ok(!isEligibleFallback({ ...goodEvent(), isSidechain: true }));
  assert.ok(!isEligibleFallback({ ...goodEvent(), trigger: 'other' }));
  assert.ok(!isEligibleFallback({ ...goodEvent(), direction: 'final' }));
  assert.ok(!isEligibleFallback({ ...goodEvent(), uuid: 'nope' }));
  assert.ok(!isEligibleFallback({ ...goodEvent(), originalModel: 'x y' }));
  assert.ok(!isEligibleFallback({ ...goodEvent(), subtype: 'other' }));
});

test('events: summary never carries content fields', () => {
  const s = summarizeFallback(goodEvent());
  assert.deepEqual(Object.keys(s).sort(), ['fallbackModel', 'originalModel', 'timestamp', 'uuid']);
});

test('events: only a real "Set model to" stdout confirms; unrelated stdout does not (Sol HIGH-1)', () => {
  const user = (content) => ({ type: 'user', isSidechain: false, message: { role: 'user', content } });
  assert.equal(modelCommandOutcome(user('<local-command-stdout>Set model to \x1b[1mFable 5\x1b[22m and saved as your default</local-command-stdout>')), 'ok');
  assert.equal(modelCommandOutcome(user('<local-command-stderr>Unknown model</local-command-stderr>')), 'error');
  // An unrelated local-command stdout must NOT falsely verify a rejected switch.
  assert.equal(modelCommandOutcome(user('<local-command-stdout>Compacted (ctrl+o to see full summary)</local-command-stdout>')), null);
  assert.equal(modelCommandOutcome(user('<local-command-stdout>Bye!</local-command-stdout>')), null);
});

test('version: permissive, safe-by-degradation policy (compat across versions)', () => {
  assert.equal(parseVersion('2.1.204 (Claude Code)').raw, '2.1.204');

  // Validated version → supported.
  assert.ok(sensorsSupported(parseVersion('2.1.204'), {}));
  // Any version at/above the instrumentable floor (2.0.0) → supported, incl.
  // ones we've never tested and FUTURE majors (detection is read-only + schema-
  // validated, so it can only miss, never misfire).
  assert.ok(sensorsSupported(parseVersion('2.1.0'), {}));
  assert.ok(sensorsSupported(parseVersion('2.2.0'), {}));
  assert.ok(sensorsSupported(parseVersion('3.5.9'), {}));
  // Below the floor → not instrumented (mechanisms assumed absent).
  assert.ok(!sensorsSupported(parseVersion('1.9.0'), {}));
  // Unknown/unparseable version (enterprise shim, odd --version) → NOT
  // instrumented: appending --settings to a CLI that may reject it would break
  // startup (Sol audit HIGH). Plain passthrough unless the user force-enables.
  assert.ok(!sensorsSupported(null, {}));
  assert.ok(sensorsSupported(null, { STICKY_FABLE_FORCE_WATCH: '1' }));
  // Explicit opt-out → off.
  assert.ok(!sensorsSupported(parseVersion('2.1.207'), { STICKY_FABLE_NO_WATCH: '1' }));

  // The actuator has the same reach (safe by construction; degrades to notify).
  assert.equal(actuatorSupported(parseVersion('3.0.0'), {}), sensorsSupported(parseVersion('3.0.0'), {}));

  // "Validated" is informational, not a gate.
  assert.ok(isValidatedVersion(parseVersion('2.1.207')));
  assert.ok(!isValidatedVersion(parseVersion('2.2.0')));
  assert.ok(!isValidatedVersion(null));
});

test('session-router: source-constrained binding cannot rebind backward (Sol re-review HIGH-4)', () => {
  const A = { sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', path: '/p/A.jsonl' };
  const B = { sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', path: '/p/B.jsonl' };
  const unbound = { sessionId: null, path: null, bound: false };
  const boundA = { sessionId: A.sessionId, path: A.path, bound: true };

  // startup binds only while unbound; ignored once bound to a good session.
  assert.equal(routeSessionStart({ ...A, transcriptPath: A.path, source: 'startup' }, unbound).action, 'bind');
  assert.equal(routeSessionStart({ ...A, transcriptPath: A.path, source: 'startup' }, boundA).action, 'ignore');

  // compact is NEVER a rebind — same session (in place) or a stale/foreign one.
  assert.equal(routeSessionStart({ sessionId: A.sessionId, transcriptPath: A.path, source: 'compact' }, boundA).action, 'ignore');
  assert.equal(routeSessionStart({ sessionId: B.sessionId, transcriptPath: B.path, source: 'compact' }, boundA).action, 'ignore');

  // clear/resume are the only forward transitions.
  assert.equal(routeSessionStart({ sessionId: B.sessionId, transcriptPath: B.path, source: 'clear' }, boundA).action, 'switch-bind');
  assert.equal(routeSessionStart({ sessionId: B.sessionId, transcriptPath: B.path, source: 'resume' }, boundA).action, 'switch-bind');
  // a duplicate SessionStart for the already-bound session is a no-op.
  assert.equal(routeSessionStart({ sessionId: A.sessionId, transcriptPath: A.path, source: 'clear' }, boundA).action, 'ignore');

  // A stale `clear` for an ALREADY-SEEN session (a real /clear always mints a
  // new id) must not rebind backward once we have moved on (Sol re-review HIGH-4).
  const seen = new Set([A.sessionId, B.sessionId]);
  const boundB = { sessionId: B.sessionId, path: B.path, bound: true };
  assert.equal(routeSessionStart({ sessionId: A.sessionId, transcriptPath: A.path, source: 'clear' }, boundB, seen).action, 'ignore');
  // But a genuinely new clear target (unseen) still switches forward.
  const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  assert.equal(routeSessionStart({ sessionId: C, transcriptPath: '/p/C.jsonl', source: 'clear' }, boundB, seen).action, 'switch-bind');
});

test('settingsFlagSupported: reads --help to confirm the flag before we append it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-help-'));
  const withFlag = path.join(dir, 'has');
  const without = path.join(dir, 'lacks');
  fs.writeFileSync(withFlag, '#!/bin/sh\necho "Usage: claude [options]"\necho "  --settings <file-or-json>  load settings"\n', { mode: 0o755 });
  // Must NOT match a DIFFERENT flag that merely starts with --settings, nor a
  // prose mention (Sol verification: --settings-sources, "legacy --settings").
  fs.writeFileSync(without, '#!/bin/sh\necho "Acme gateway 3.5.9"\necho "  --settings-sources <x>  a different flag"\necho "note: legacy --settings is unsupported"\n', { mode: 0o755 });
  assert.equal(await settingsFlagSupported(withFlag), true);
  assert.equal(await settingsFlagSupported(without), false);
  assert.equal(await settingsFlagSupported(path.join(dir, 'nonexistent')), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

async function waitFor(cond, ms = 2000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('tailer: starts at EOF, buffers partial lines, recovers from truncation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tailer-test-'));
  const file = path.join(dir, 'x.jsonl');
  fs.writeFileSync(file, 'OLD-LINE-MUST-NOT-REPLAY\n');

  const lines = [];
  const recoveries = [];
  const tailer = createTailer(file, {
    onLine: (l) => lines.push(l),
    onRecovery: (r) => recoveries.push(r),
    pollMs: 25,
  });

  fs.appendFileSync(file, '{"a":');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(lines.length, 0, 'partial line must stay buffered');

  fs.appendFileSync(file, '1}\n');
  await waitFor(() => lines.length === 1);
  assert.deepEqual(lines, ['{"a":1}']);

  fs.truncateSync(file, 0);
  await waitFor(() => recoveries.length === 1);
  fs.appendFileSync(file, 'after-truncate\n');
  await waitFor(() => lines.length === 2);
  assert.equal(lines[1], 'after-truncate');

  // Multibyte UTF-8 split across read boundaries must not corrupt.
  const utf8 = Buffer.from('{"x":"é"}\n');
  fs.appendFileSync(file, utf8.subarray(0, 7)); // cuts é in half
  await new Promise((r) => setTimeout(r, 80));
  fs.appendFileSync(file, utf8.subarray(7));
  await waitFor(() => lines.length === 3);
  assert.equal(lines[2], '{"x":"é"}');

  tailer.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('tailer: recovers when the file is REPLACED (new inode), no replay', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tailer-test-'));
  const file = path.join(dir, 'x.jsonl');
  fs.writeFileSync(file, 'ORIGINAL-LINE\n');

  const lines = [];
  const recoveries = [];
  const tailer = createTailer(file, {
    onLine: (l) => lines.push(l),
    onRecovery: (r) => recoveries.push(r),
    pollMs: 25,
  });
  await waitFor(() => tailer.bound);

  // Replace the file with a brand-new inode carrying pre-existing content
  // (e.g. an in-TUI /resume that rewrites the path). Must rebind at EOF and
  // NOT replay the replacement's pre-existing content.
  fs.rmSync(file);
  fs.writeFileSync(file, 'PRE-EXISTING-IN-REPLACEMENT\n');
  await waitFor(() => recoveries.some((r) => /replaced/.test(r)), 3000);
  fs.appendFileSync(file, 'live-after-replace\n');
  await waitFor(() => lines.includes('live-after-replace'));
  assert.ok(!lines.includes('PRE-EXISTING-IN-REPLACEMENT'), 'replacement content must not replay');
  assert.ok(!lines.includes('ORIGINAL-LINE'), 'original content must not replay');

  tailer.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('tailer: a file created AFTER watching starts is read from offset 0 (bind gap)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tailer-test-'));
  const file = path.join(dir, 'later.jsonl');

  const lines = [];
  const tailer = createTailer(file, { onLine: (l) => lines.push(l), pollMs: 25 });
  assert.equal(tailer.bound, false);

  await new Promise((r) => setTimeout(r, 80));
  // The file did not exist when we started watching, so everything it now
  // contains is post-bind (a brand-new session file). It must be read from the
  // start — a fast first fallback written in the bind gap must NOT be lost
  // (Sol HIGH-2), unlike a pre-existing transcript which is seeked to EOF.
  fs.writeFileSync(file, 'bind-gap-line\n');
  await waitFor(() => tailer.bound);
  fs.appendFileSync(file, 'live-line\n');
  await waitFor(() => lines.length === 2);
  assert.deepEqual(lines, ['bind-gap-line', 'live-line']);

  tailer.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('tailer: refuses symlinked transcripts at every open', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tailer-test-'));
  const target = path.join(dir, 'target.jsonl');
  const link = path.join(dir, 'link.jsonl');
  fs.writeFileSync(target, 'x\n');
  fs.symlinkSync(target, link);

  const errors = [];
  const tailer = createTailer(link, {
    onLine: () => { throw new Error('must never read through a symlink'); },
    onError: (e) => errors.push(e),
    pollMs: 25,
  });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(tailer.bound, false);
  assert.ok(errors.length > 0);

  tailer.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
