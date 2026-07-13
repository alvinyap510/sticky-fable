#!/usr/bin/env node
// Hook relay: executed BY claude as a SessionStart/SessionEnd hook command.
// Reads the hook payload from stdin and forwards it, with the shared secret,
// over the wrapper's private unix socket. Must never block or fail claude:
// exit 0 on every path, hard 2s lifetime cap.
import net from 'node:net';

const sock = process.env.STICKY_FABLE_SOCK;
const token = process.env.STICKY_FABLE_TOKEN;

setTimeout(() => process.exit(0), 2000).unref();

if (!sock || !token) process.exit(0);

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  let payload;
  try {
    payload = JSON.parse(input);
  } catch {
    process.exit(0);
  }
  const conn = net.createConnection(sock, () => {
    conn.end(JSON.stringify({ token, payload }) + '\n');
  });
  conn.on('error', () => process.exit(0));
  conn.on('close', () => process.exit(0));
});
process.stdin.on('error', () => process.exit(0));
