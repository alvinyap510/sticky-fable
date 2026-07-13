#!/usr/bin/env node
// Fake-claude TUI for Stage 2 end-to-end tests. Behaves over a PTY the way
// real claude 2.1.204 does for the surfaces the actuator depends on:
//  - fires the injected SessionStart hook with a real-shaped payload;
//  - writes a transcript JSONL at the hook-reported path;
//  - repaints an idle prompt (a "❯" input line + idle footer), a busy footer
//    during a "turn", and the "Switch model?" confirmation dialog;
//  - accepts an injected `/model <target>`: echoes it on the input line, and on
//    CR shows the switch dialog (options on separate lines, ❯ on "Yes"); on the
//    confirming CR writes the /model command footprint + an assistant event
//    with message.model === target, and repaints idle;
//  - emits a synthetic fallback event to trigger the driver.
// Everything it emits is synthetic; no real model or network is involved.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('2.1.204 (fake)\n'); process.exit(0); }

const IDLE_FOOTER = '⏸ manual mode on · ? for shortcuts · ← for agents ◉ xhigh · /effort';
const BUSY_FOOTER = '⏸ manual mode on · esc to interrupt · ← for agents ◉ xhigh · /effort';
const CLEAR = '\x1b[2J\x1b[H';
const w = (s) => process.stdout.write(s);
const paintIdle = (draft = '') => w(`${CLEAR}❯ ${draft}\r\n${IDLE_FOOTER}`);
const paintBusy = () => w(`${CLEAR}❯ \r\n${BUSY_FOOTER}`);
// Matches the real 2.1.207 cached-switch dialog layout: description lines and
// blank spacers push the options 6 rows below the title.
const paintDialog = (name) => w(
  `${CLEAR}────────────────────────────\r\n` +
  `  Switch model?\r\n` +
  `  Your next response will be slower and use more tokens\r\n` +
  `\r\n` +
  `  This conversation is cached for the current model. Switching to ${name} means the full history ` +
  `gets re-read on your\r\n  next message.\r\n` +
  `\r\n` +
  `  ❯ 1. Yes, switch to ${name}\r\n    2. No, go back`,
);

const sessionId = crypto.randomUUID();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-tui-'));
const transcript = path.join(dir, `${sessionId}.jsonl`);
fs.writeFileSync(transcript, ''); // exists before the fallback (real ordering)
process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

function append(evt) { fs.appendFileSync(transcript, JSON.stringify({ sessionId, ...evt }) + '\n'); }
function fireHook(payload) {
  const si = args.indexOf('--settings');
  if (si === -1) return;
  const s = JSON.parse(fs.readFileSync(args[si + 1], 'utf8'));
  const cmd = s?.hooks?.[payload.hook_event_name]?.[0]?.hooks?.[0]?.command;
  if (cmd) spawnSync('/bin/sh', ['-c', cmd], { input: JSON.stringify(payload), timeout: 4000 });
}
const base = { session_id: sessionId, transcript_path: transcript, cwd: process.cwd() };

fireHook({ hook_event_name: 'SessionStart', source: 'startup', ...base });
paintIdle();

const target = process.env.STICKY_FAKE_TARGET || 'claude-fable-5';
const displayName = process.env.STICKY_FAKE_DISPLAY || 'Fable 5';
setTimeout(() => {
  append({
    type: 'system', subtype: 'model_refusal_fallback', level: 'warning',
    uuid: crypto.randomUUID(), isSidechain: false, trigger: 'refusal',
    direction: 'retry', originalModel: target, fallbackModel: 'claude-opus-4-8',
    timestamp: new Date().toISOString(), apiRefusalExplanation: 'SENTINEL-NEVER-LOGGED',
  });
  fireHook({ hook_event_name: 'Stop', stop_hook_active: false, ...base });
  paintIdle(); // clean prompt
}, 900);

let inbuf = '';
let awaitingConfirm = false;
// Real claude puts the terminal in raw mode: bytes arrive immediately (no
// canonical line buffering) and the app renders its own echo. Without this the
// PTY buffers a no-newline `/model` write and echoes it raw — exactly what the
// injector's two-phase echo verify must see the app render, not the tty.
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  if (d.includes('\x04')) { // Ctrl-D
    fireHook({ hook_event_name: 'SessionEnd', reason: 'prompt_input_exit', ...base });
    process.exit(0);
  }
  inbuf += d;
  const typed = inbuf.replace(/[\r\n]/g, '');
  if (!awaitingConfirm && typed.startsWith('/model ')) paintIdle(typed); // phase-1 echo

  let nl;
  while ((nl = inbuf.search(/[\r\n]/)) !== -1) {
    const line = inbuf.slice(0, nl).replace(/[\r\n]/g, '');
    inbuf = inbuf.slice(nl + 1);
    if (line === '' && !awaitingConfirm) continue;
    if (!awaitingConfirm && line.startsWith('/model ')) {
      awaitingConfirm = line.slice('/model '.length).trim();
      paintDialog(displayName);
    } else if (awaitingConfirm) {
      const t = awaitingConfirm;
      awaitingConfirm = false;
      const iso = new Date().toISOString();
      append({ type: 'user', isSidechain: false, message: { role: 'user', content: '<local-command-caveat>Caveat</local-command-caveat>' }, uuid: crypto.randomUUID(), timestamp: iso });
      append({ type: 'user', isSidechain: false, message: { role: 'user', content: `<command-name>/model</command-name> <command-args>${t}</command-args>` }, uuid: crypto.randomUUID(), timestamp: iso });
      append({ type: 'user', isSidechain: false, message: { role: 'user', content: `<local-command-stdout>Set model to ${displayName} and saved as your default for new sessions</local-command-stdout>` }, uuid: crypto.randomUUID(), timestamp: iso });
      append({ type: 'assistant', isSidechain: false, message: { role: 'assistant', model: t, stop_reason: 'end_turn', content: [] }, uuid: crypto.randomUUID(), timestamp: iso });
      paintIdle();
    }
  }
});

setTimeout(() => process.exit(0), 15000).unref?.();
