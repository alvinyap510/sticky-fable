#!/usr/bin/env node
// Minimal fake-claude for integration tests (PLAN_FINAL §6 Stage 1).
// Mimics the empirically observed behavior the sensors depend on:
//  - honors --settings by executing the registered SessionStart hook with
//    the documented payload on stdin (session_id, transcript_path, source);
//  - writes a transcript at <dir>/<sessionId>.jsonl where filename == id;
//  - pre-populates a fallback event BEFORE the hook fires (must never be
//    replayed: tail-from-EOF);
//  - appends a live fallback event in two partial writes (split mid-JSON)
//    to exercise the tailer's partial-line buffering;
//  - includes a sentinel apiRefusalExplanation that must never surface.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);

if (args[0] === '--version') {
  process.stdout.write('2.1.204 (fake-claude)\n');
  process.exit(0);
}

function fallbackEvent(extra = {}) {
  return {
    type: 'system',
    subtype: 'model_refusal_fallback',
    level: 'warning',
    sessionId,
    uuid: crypto.randomUUID(),
    isSidechain: false,
    trigger: 'refusal',
    direction: 'retry',
    originalModel: 'claude-fable-5',
    fallbackModel: 'claude-opus-4-8',
    timestamp: new Date().toISOString(),
    apiRefusalExplanation: 'SENTINEL-PRIVATE-CONTENT',
    ...extra,
  };
}

const sessionId = crypto.randomUUID();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-claude-'));
const transcript = path.join(dir, `${sessionId}.jsonl`);
process.on('exit', () => {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
});

// Pre-existing event: binding happens after this, so it must NOT notify.
fs.writeFileSync(transcript, JSON.stringify(fallbackEvent()) + '\n');

const si = args.indexOf('--settings');
if (si !== -1 && args[si + 1]) {
  const settings = JSON.parse(fs.readFileSync(args[si + 1], 'utf8'));
  const command = settings?.hooks?.SessionStart?.[0]?.hooks?.[0]?.command;
  if (command) {
    const payload = {
      hook_event_name: 'SessionStart',
      session_id: sessionId,
      transcript_path: transcript,
      source: 'startup',
      cwd: process.cwd(),
    };
    spawnSync('/bin/sh', ['-c', command], {
      input: JSON.stringify(payload),
      env: process.env,
      timeout: 5000,
    });
  }
}

// Live event, appended as two partial writes across a tailer poll boundary.
setTimeout(() => {
  const line = JSON.stringify(fallbackEvent()) + '\n';
  const fd = fs.openSync(transcript, 'a');
  fs.writeSync(fd, line.slice(0, 25));
  setTimeout(() => {
    fs.writeSync(fd, line.slice(25));
    fs.closeSync(fd);
    setTimeout(() => process.exit(0), 400);
  }, 120);
}, 250);
