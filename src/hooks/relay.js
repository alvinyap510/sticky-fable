#!/usr/bin/env node
// Hook relay: executed BY claude as a SessionStart/SessionEnd hook command.
// Reads the hook payload from stdin and forwards it over the wrapper's
// private unix socket. The socket path and token-file path arrive as argv
// (never via claude's environment — the token is readable only from the
// wrapper's 0700 directory). Must never block or fail claude: exit 0 on
// every path, hard 2s lifetime cap.
import fs from 'node:fs';
import net from 'node:net';

const [sock, tokenFile] = process.argv.slice(2);

setTimeout(() => process.exit(0), 2000).unref();

if (!sock || !tokenFile) process.exit(0);

let token;
try {
  token = fs.readFileSync(tokenFile, 'utf8');
} catch {
  process.exit(0);
}

const MAX_INPUT = 64 * 1024; // matches the wrapper's IPC message cap

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  input += d;
  if (input.length > MAX_INPUT) process.exit(0);
});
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
