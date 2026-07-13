import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RELAY_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'relay.js');

// Build the appended instrumentation arguments (PLAN_FINAL A7): a --settings
// file registering the relay for SessionStart/SessionEnd. Appended ONLY when
// the classifier confirmed the user passed no --settings of their own
// (merge semantics across repeated --settings are unverified — §7).
//
// The settings file lives in the IPC's private 0700 directory; the relay
// finds the socket via env, so the file contains no secrets.
export function writeHookSettings(dir) {
  // Quote with JSON.stringify: safe for paths with spaces; the command is
  // parsed by a POSIX shell.
  const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(RELAY_PATH)}`;
  const hookEntry = [{ hooks: [{ type: 'command', command: cmd }] }];
  const settings = {
    hooks: {
      SessionStart: hookEntry,
      SessionEnd: hookEntry,
    },
  };
  const settingsPath = path.join(dir, 'settings.json');
  fs.writeFileSync(settingsPath, JSON.stringify(settings), { mode: 0o600 });
  return settingsPath;
}

export function instrumentationArgs(settingsPath) {
  return ['--settings', settingsPath];
}
