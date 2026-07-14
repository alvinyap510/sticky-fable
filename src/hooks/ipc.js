import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

// Hook IPC (PLAN_FINAL round-3 condition 4): a per-process unix socket in a
// mode-0700 mkdtemp directory. The shared token lives in a 0600 file inside
// that directory and is passed to the relay as an argv path (not via claude's
// environment, so it does not leak through `env`-dumping tools or the
// transcript). Payloads are strictly validated; messages after close are
// rejected as stale; every non-SessionStart hook is session-correlated by the
// runner before it can mutate driver state.
//
// Threat model (honest scope, Sol HIGH-4): the token authenticates the socket
// against OTHER local users and the network, and frames/validates messages. It
// is NOT a defense against a process running as the SAME uid as claude —
// mode-0600 does not stop a same-uid reader, and claude's own tool subprocesses
// run as that uid. A same-uid adversary can already read every transcript and
// write to the PTY directly, so it is strictly more capable than this channel;
// we do not claim to defend against it. Do not describe this as isolating the
// wrapper from claude's descendants.

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_START_SOURCES = new Set(['startup', 'resume', 'clear', 'compact']);
const MAX_MESSAGE_BYTES = 64 * 1024;
const MAX_CONNECTIONS = 8;
const CONN_IDLE_TIMEOUT_MS = 3000;

export function createHookIpc({ onSessionStart, onSessionEnd, onEvent, onWarn = () => {} }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sticky-fable-'));
  const sockPath = path.join(dir, 'hook.sock');
  const token = crypto.randomBytes(32).toString('hex');
  const tokenBuf = Buffer.from(token);
  const tokenFile = path.join(dir, 'hook.token');
  fs.writeFileSync(tokenFile, token, { mode: 0o600 });

  const connections = new Set();
  let closed = false;
  let warnedBadToken = false;
  let warnedMalformed = false;

  const server = net.createServer((conn) => {
    if (closed || connections.size >= MAX_CONNECTIONS) {
      conn.destroy();
      return;
    }
    connections.add(conn);
    conn.setTimeout(CONN_IDLE_TIMEOUT_MS, () => conn.destroy());
    let buf = '';
    conn.setEncoding('utf8');
    conn.on('data', (d) => {
      buf += d;
      if (buf.length > MAX_MESSAGE_BYTES) conn.destroy();
    });
    conn.on('end', () => handleMessage(buf));
    conn.on('error', () => { /* relay never needs a reply */ });
    conn.on('close', () => connections.delete(conn));
  });

  function handleMessage(raw) {
    if (closed) return; // stale hook after shutdown
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      // Unauthenticated input must not generate unbounded diagnostics.
      if (!warnedMalformed) {
        warnedMalformed = true;
        onWarn('hook IPC: discarded unparseable message');
      }
      return;
    }
    const claimed = Buffer.from(String(msg?.token ?? ''));
    if (claimed.length !== tokenBuf.length || !crypto.timingSafeEqual(claimed, tokenBuf)) {
      if (!warnedBadToken) {
        warnedBadToken = true;
        onWarn('hook IPC: rejected message with bad token');
      }
      return;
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
      // Correlate path to session identity (filename == sessionId, 67/67
      // empirically). Existence is NOT required here: at session start the
      // transcript may not have been written yet, and the tailer waits for
      // it. File-safety validation (regular, user-owned, non-symlink)
      // happens at every open, on the opened descriptor, so there is no
      // check-to-use gap.
      if (path.basename(p.transcript_path) !== `${p.session_id}.jsonl`) {
        return onWarn('hook IPC: transcript_path/session_id mismatch, ignoring');
      }
      onSessionStart({
        sessionId: p.session_id,
        transcriptPath: p.transcript_path,
        source: p.source,
      });
    } else if (p.hook_event_name === 'SessionEnd') {
      onSessionEnd?.({ sessionId: p.session_id, reason: typeof p.reason === 'string' ? p.reason : null });
    }
    // Forward every authenticated hook to the generic sensor sink (Stop,
    // UserPromptSubmit, Notification, PreCompact, and the two above). The
    // driver decides what to do; unknown names are naturally ignored.
    if (typeof p.hook_event_name === 'string') {
      onEvent?.({ name: p.hook_event_name, sessionId: p.session_id ?? null, raw: p });
    }
  }

  const listening = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(sockPath, () => resolve());
  });

  return {
    dir,
    sockPath,
    tokenFile,
    listening,
    // Best-effort and non-throwing: cleanup must never mask the original
    // error or suppress the exit summary (review round 2, M4).
    close() {
      if (closed) return;
      closed = true;
      for (const conn of connections) {
        try { conn.destroy(); } catch { /* ignore */ }
      }
      connections.clear();
      try { server.close(); } catch { /* ignore */ }
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}
