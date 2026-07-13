import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Writable } from 'node:stream';

import { runSensed } from '../src/sensed.js';
import { createNotifier } from '../src/notifier.js';

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-claude', 'fake-claude.js');

test('sensed run: binds via hook, detects live fallback, skips pre-existing, leaks nothing', async () => {
  fs.chmodSync(FAKE, 0o755);

  let captured = '';
  const out = new Writable({
    write(chunk, _enc, cb) {
      captured += chunk.toString();
      cb();
    },
  });
  const notifier = createNotifier({ out });

  const { code } = await runSensed(FAKE, [], { env: process.env, notifier });

  assert.equal(code, 0);
  // Exactly one detection: the live appended event. The pre-existing
  // fallback written before binding must not replay (tail-from-EOF).
  assert.equal(notifier.count, 1);
  assert.match(captured, /claude-fable-5 -> claude-opus-4-8/);
  assert.match(captured, /\/model claude-fable-5/);
  // Privacy: refusal content must never surface (PLAN_FINAL A10).
  assert.ok(!captured.includes('SENTINEL-PRIVATE-CONTENT'));
});

test('sensed run: spawn failure rejects and leaves no IPC directory behind', async () => {
  const before = countIpcDirs();
  const notifier = createNotifier({ out: new Writable({ write(_c, _e, cb) { cb(); } }) });
  await assert.rejects(
    () => runSensed('/nonexistent/claude-binary', [], { env: process.env, notifier }),
    /ENOENT/,
  );
  assert.equal(countIpcDirs(), before, 'sticky-fable tmp dirs must be cleaned up');
});

function countIpcDirs() {
  return fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('sticky-fable-')).length;
}
