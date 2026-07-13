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
import { isEligibleFallback, summarizeFallback } from '../src/transcript/events.js';
import { createTailer } from '../src/transcript/tailer.js';
import { parseVersion, sensorsSupported } from '../src/version.js';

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

test('isNestedClaudeCode: detects a nested Claude Code environment, not a plain shell', () => {
  // Real user terminals carry none of these.
  assert.equal(isNestedClaudeCode({}), false);
  assert.equal(isNestedClaudeCode({ TERM: 'xterm-256color', SHELL: '/bin/zsh' }), false);
  // Any of the nested-session markers Claude Code exports to subprocesses.
  assert.equal(isNestedClaudeCode({ CLAUDECODE: '1' }), true);
  assert.equal(isNestedClaudeCode({ CLAUDE_CODE_ENTRYPOINT: 'cli' }), true);
  assert.equal(isNestedClaudeCode({ CLAUDE_CODE_SESSION_ID: 'abc' }), true);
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

test('version: parse + exact-allowlist capability gate with env escape hatch', () => {
  assert.equal(parseVersion('2.1.204 (Claude Code)').raw, '2.1.204');
  assert.ok(sensorsSupported(parseVersion('2.1.204'), {}));
  assert.ok(!sensorsSupported(parseVersion('2.1.0'), {}));
  assert.ok(!sensorsSupported(parseVersion('3.0.0'), {}));
  assert.ok(!sensorsSupported(null, { STICKY_FABLE_ALLOW_UNTESTED: '1' }));
  assert.ok(sensorsSupported(parseVersion('2.2.0'), { STICKY_FABLE_ALLOW_UNTESTED: '1' }));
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

test('tailer: waits for a not-yet-created file, then binds at its EOF', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tailer-test-'));
  const file = path.join(dir, 'later.jsonl');

  const lines = [];
  const tailer = createTailer(file, { onLine: (l) => lines.push(l), pollMs: 25 });
  assert.equal(tailer.bound, false);

  await new Promise((r) => setTimeout(r, 80));
  // File appears with pre-existing content: must bind at EOF, no replay.
  fs.writeFileSync(file, 'PRE-EXISTING\n');
  await waitFor(() => tailer.bound);
  fs.appendFileSync(file, 'live-line\n');
  await waitFor(() => lines.length === 1);
  assert.deepEqual(lines, ['live-line']);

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
