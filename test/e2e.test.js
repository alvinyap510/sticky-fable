import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadPtyBackend, createPtyTransport } from '../src/pty/transport.js';
import { createHookIpc } from '../src/hooks/ipc.js';
import { writeHookSettings, instrumentationArgs } from '../src/hooks/inject.js';
import { createTailer } from '../src/transcript/tailer.js';
import { createPromptDetector } from '../src/pty/prompt-detector.js';
import { createDriver } from '../src/driver.js';
import { isEligibleFallback, summarizeFallback } from '../src/transcript/events.js';
import { makeRestoreTarget } from '../src/config.js';

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-claude', 'fake-claude-tui.js');

// Full Stage 2 loop over a REAL pty against the fake-claude TUI: hook binding →
// transcript fallback detection → clean-prompt gate → two-phase injection with
// the switch-confirmation dialog → transcript confirmation → MODEL_VERIFIED.
// Skips cleanly if the optional PTY backend is unavailable on this platform.
test('e2e: auto-restore drives a real PTY from fallback to verified', async () => {
  const backend = await loadPtyBackend();
  if (!backend) { console.log('  (skipped: no PTY backend on this platform)'); return; }

  fs.chmodSync(FAKE, 0o755);

  const target = 'claude-fable-5';
  const detector = createPromptDetector();
  const notes = [];
  const verified = [];
  const notifier = {
    fallbackDetected() {}, note: (m) => notes.push(m),
    restoreVerified: (t) => verified.push(t), restoreFailed: () => {}, exitSummary() {},
  };

  let pty;
  const driver = createDriver({
    now: () => Date.now(),
    delay: (ms) => new Promise((r) => setTimeout(r, ms)),
    write: (s) => pty.write(s),
    detector, notifier, restoreTarget: makeRestoreTarget(null),
    quiesceMs: 400,
  });

  let tailer = null;
  const seen = new Set();
  let boundSession = null;
  const ipc = createHookIpc({
    onWarn: () => {},
    onSessionStart({ sessionId, transcriptPath }) {
      boundSession = sessionId;
      driver.onBind(sessionId);
      tailer?.close();
      tailer = createTailer(transcriptPath, {
        pollMs: 100,
        onLine(line) {
          let evt; try { evt = JSON.parse(line); } catch { return; }
          driver.onTranscriptEvent(evt);
          if (!isEligibleFallback(evt) || evt.sessionId !== boundSession || seen.has(evt.uuid)) return;
          seen.add(evt.uuid);
          driver.onFallback(summarizeFallback(evt));
        },
        onError() {},
      });
    },
    onEvent({ name }) {
      if (name === 'Stop') driver.onTurnComplete();
      else if (name === 'UserPromptSubmit') { driver.onTurnStart(); driver.onUserActivity(); }
      else if (name === 'Notification') driver.setDialogOpen(true);
    },
  });

  const settingsPath = writeHookSettings(ipc.dir, ipc.sockPath, ipc.tokenFile);
  await ipc.listening;

  pty = createPtyTransport(backend, {
    file: process.execPath,
    args: [FAKE, ...instrumentationArgs(settingsPath)],
    env: { ...process.env, STICKY_FAKE_TARGET: target },
    cols: 120, rows: 32,
  });
  pty.onOutput((chunk) => {
    driver.onOutput(chunk);
    if (detector.isIdle()) driver.setDialogOpen(false);
  });

  let ticking = true;
  (async () => { while (ticking) { try { await driver.tick(); } catch {} await new Promise((r) => setTimeout(r, 60)); } })();

  // Wait for verification (or failure) up to a bounded time.
  const deadline = Date.now() + 12000;
  while (verified.length === 0 && driver.state !== 'FAILED' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }

  ticking = false;
  pty.write('\x04'); // Ctrl-D: let the fake exit
  try { await Promise.race([pty.exited, new Promise((r) => setTimeout(r, 2000))]); } catch {}
  tailer?.close();
  ipc.close();
  try { pty.kill(); } catch {}

  assert.deepEqual(verified, [target], `expected verified restore; notes=${JSON.stringify(notes)}`);
  assert.notEqual(driver.state, 'FAILED');
});
