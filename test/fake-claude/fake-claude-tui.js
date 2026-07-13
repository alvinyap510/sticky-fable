#!/usr/bin/env node
// Fake-claude TUI for Stage 2 end-to-end tests. Behaves over a PTY the way
// real claude 2.1.204 does for the surfaces the actuator depends on:
//  - fires the injected SessionStart hook with a real-shaped payload;
//  - writes a transcript JSONL at the hook-reported path;
//  - renders an idle-prompt footer, and a busy footer during a "turn";
//  - accepts an injected `/model <target>`: echoes it, and on CR shows the
//    "Switch model?" confirmation dialog (a real cached switch), then on the
//    confirming CR writes the /model command footprint + an assistant event
//    with message.model === target, and repaints idle;
//  - on a control command from the test (via env STICKY_FAKE_SCRIPT) it can
//    also emit a synthetic fallback event to trigger the driver.
//
// Everything it emits is synthetic; no real model or network is involved.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('2.1.204 (fake)\n'); process.exit(0); }

const IDLE = '\x1b[1G⏸ manual mode on · ? for shortcuts · ← for agents ◉ xhigh · /effort\x1b[K';
const BUSY = '\x1b[1G⏸ manual mode on · esc to interrupt · ← for agents ◉ xhigh · /effort\x1b[K';

const sessionId = crypto.randomUUID();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-tui-'));
const transcript = path.join(dir, `${sessionId}.jsonl`);
// Real claude has written the transcript by the time a fallback can occur
// (it appears after turn 1). Create it up front so the tailer binds at EOF=0
// and catches the fallback appended later — matching the real ordering.
fs.writeFileSync(transcript, '');
process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

function append(evt) {
  fs.appendFileSync(transcript, JSON.stringify({ sessionId, ...evt }) + '\n');
}
function fireHook(payload) {
  const si = args.indexOf('--settings');
  if (si === -1) return;
  const s = JSON.parse(fs.readFileSync(args[si + 1], 'utf8'));
  const cmd = s?.hooks?.[payload.hook_event_name]?.[0]?.hooks?.[0]?.command;
  if (cmd) spawnSync('/bin/sh', ['-c', cmd], { input: JSON.stringify(payload), timeout: 4000 });
}

const w = (s) => process.stdout.write(s);
const base = { session_id: sessionId, transcript_path: transcript, cwd: process.cwd() };

// Startup: bind + idle.
fireHook({ hook_event_name: 'SessionStart', source: 'startup', ...base });
w('\r\nfake-claude ready\r\n' + IDLE);

// Drive a synthetic fallback shortly after startup so the wrapper has
// something to restore. originalModel is a real model id the injector will
// try to switch back to.
const target = process.env.STICKY_FAKE_TARGET || 'claude-fable-5';
setTimeout(() => {  // after the tailer has surely bound at EOF=0
  append({
    type: 'system', subtype: 'model_refusal_fallback', level: 'warning',
    uuid: crypto.randomUUID(), isSidechain: false, trigger: 'refusal',
    direction: 'retry', originalModel: target, fallbackModel: 'claude-opus-4-8',
    timestamp: new Date().toISOString(), apiRefusalExplanation: 'SENTINEL-NEVER-LOGGED',
  });
  // Turn completes → Stop hook, then idle repaint (clean prompt).
  fireHook({ hook_event_name: 'Stop', stop_hook_active: false, ...base });
  w('\r\n' + IDLE);
}, 900);

// Input handling: recognize an injected `/model <target>`. The PTY line
// discipline may translate CR→LF, so treat both as submission (as real
// claude does).
let inbuf = '';
let awaitingConfirm = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  if (d.includes('\x04')) { // Ctrl-D
    fireHook({ hook_event_name: 'SessionEnd', reason: 'prompt_input_exit', ...base });
    process.exit(0);
  }
  inbuf += d;
  // Phase 1 echo: reflect typed text (minus line terminators) at the prompt.
  const typed = inbuf.replace(/[\r\n]/g, '');
  if (typed.startsWith('/model ')) w('\x1b[1G❯ ' + typed + '\x1b[K');

  let nl;
  while ((nl = inbuf.search(/[\r\n]/)) !== -1) {
    const line = inbuf.slice(0, nl).replace(/[\r\n]/g, '');
    inbuf = inbuf.slice(nl + 1);
    if (line === '' && !awaitingConfirm) continue; // ignore blank submits
    if (!awaitingConfirm && line.startsWith('/model ')) {
      const t = line.slice('/model '.length).trim();
      awaitingConfirm = t; // real cached switch → confirmation dialog
      w('\r\n\x1b[1GSwitch model? This conversation is cached for the current model. ' +
        `Switching to ${t} means the full history gets re-read.\r\n` +
        `❯ 1. Yes, switch to ${t}   2. No, go back\x1b[K`);
    } else if (awaitingConfirm) {
      const t = awaitingConfirm;
      awaitingConfirm = false;
      const iso = new Date().toISOString();
      append({ type: 'user', isSidechain: false, message: { role: 'user', content: '<local-command-caveat>Caveat</local-command-caveat>' }, uuid: crypto.randomUUID(), timestamp: iso });
      append({ type: 'user', isSidechain: false, message: { role: 'user', content: `<command-name>/model</command-name> <command-args>${t}</command-args>` }, uuid: crypto.randomUUID(), timestamp: iso });
      append({ type: 'user', isSidechain: false, message: { role: 'user', content: '<local-command-stdout>Set model to X and saved as your default for new sessions</local-command-stdout>' }, uuid: crypto.randomUUID(), timestamp: iso });
      append({ type: 'assistant', isSidechain: false, message: { role: 'assistant', model: t, stop_reason: 'end_turn', content: [] }, uuid: crypto.randomUUID(), timestamp: iso });
      w(`\r\n⎿ Set model to ${t} and saved as your default for new sessions\r\n` + IDLE);
    }
  }
});
setTimeout(() => process.exit(0), 15000).unref?.();
