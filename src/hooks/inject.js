import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RELAY_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'relay.js');

// Strict POSIX single-quote escaping. Double quotes are NOT safe: shells
// expand $(), backticks, and variables inside them (review finding H2).
export function shellQuote(s) {
  return `'${String(s).replaceAll("'", `'\\''`)}'`;
}

// Build the appended instrumentation arguments (PLAN_FINAL A7): a --settings
// file registering the relay for SessionStart/SessionEnd. Appended ONLY when
// the classifier confirmed the user passed no --settings of their own
// (merge semantics across repeated --settings are unverified — §7).
//
// The settings file lives in the IPC's private 0700 directory. The relay
// receives the socket and token-file paths as argv; nothing secret goes
// into claude's environment.
// The sensor bus (PLAN_FINAL §2): the same relay is registered for every
// event we consume. SessionStart/End → (re)bind; Stop → turn complete;
// UserPromptSubmit → user activity / cancel; Notification → dialog open;
// PreCompact → compaction in progress.
export const SENSOR_HOOKS = [
  'SessionStart',
  'SessionEnd',
  'Stop',
  'UserPromptSubmit',
  'Notification',
  'PreCompact',
];

export function writeHookSettings(dir, sockPath, tokenFile) {
  const cmd = [process.execPath, RELAY_PATH, sockPath, tokenFile].map(shellQuote).join(' ');
  const hookEntry = [{ hooks: [{ type: 'command', command: cmd }] }];
  const hooks = {};
  for (const name of SENSOR_HOOKS) hooks[name] = hookEntry;
  const settingsPath = path.join(dir, 'settings.json');
  fs.writeFileSync(settingsPath, JSON.stringify({ hooks }), { mode: 0o600 });
  return settingsPath;
}

export function instrumentationArgs(settingsPath) {
  return ['--settings', settingsPath];
}
