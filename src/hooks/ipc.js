import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

// Secure hook IPC (PLAN_FINAL round-3 condition 4): a per-process unix
// socket in a mode-0700 mkdtemp directory, a random shared token checked in
// constant time, strict payload validation, and stale-hook rejection after
// close. The relay (src/hooks/relay.js) is the only intended client.

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_START_SOURCES = new Set(['startup', 'resume', 'clear', 'compact']);
const MAX_MESSAGE_BYTES = 64 * 1024;

export function createHookIpc({ onSessionStart, onSessionEnd, onWarn = () => {} }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sticky-fable-'));
  const sockPath = path.join(dir, 'hook.sock');
  const token = crypto.randomBytes(32).toString('hex');
  const tokenBuf = Buffer.from(token);
  let closed = false;

  const server = net.createServer((conn) => {
    let buf = '';
    conn.setEncoding('utf8');
    conn.on('data', (d) => {
      buf += d;
      if (buf.length > MAX_MESSAGE_BYTES) conn.destroy();
    });
    conn.on('end', () => handleMessage(buf));
    conn.on('error', () => { /* relay never needs a reply */ });
  });

  function handleMessage(raw) {
    if (closed) return; // stale hook after shutdown
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return onWarn('hook IPC: discarded unparseable message');
    }
    const claimed = Buffer.from(String(msg?.token ?? ''));
    if (claimed.length !== tokenBuf.length || !crypto.timingSafeEqual(claimed, tokenBuf)) {
      return onWarn('hook IPC: rejected message with bad token');
    }
    const p = msg.payload;
    if (!p || typeof p !== 'object') return;

    if (p.hook_event_name === 'SessionStart') {
      if (
        typeof p.session_id !== 'string' || !UUID_PATTERN.test(p.session_id) ||
        typeof p.transcript_path !== 'string' || !path.isAbsolute(p.transcript_path) ||
        !SESSION_START_SOURCES.has(p.source)
      ) {
        return onWarn('hook IPC: rejected malformed SessionStart payload');
      }
      // Correlate path to session identity: the transcript file must be
      // named for the session that claims it (67/67 empirically).
      if (path.basename(p.transcript_path) !== `${p.session_id}.jsonl`) {
        return onWarn('hook IPC: transcript_path/session_id mismatch, ignoring');
      }
      onSessionStart({
        sessionId: p.session_id,
        transcriptPath: p.transcript_path,
        source: p.source,
      });
    } else if (p.hook_event_name === 'SessionEnd') {
      onSessionEnd?.({ sessionId: p.session_id });
    }
    // Any other event type: ignore (forward-compatible).
  }

  const listening = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(sockPath, () => resolve());
  });

  return {
    dir,
    sockPath,
    token,
    listening,
    close() {
      closed = true;
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
