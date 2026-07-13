import fs from 'node:fs';

// Incremental JSONL tailer (PLAN_FINAL hard constraint "robust tailing").
//
// - Starts at EOF: pre-existing events are never replayed (A2).
// - fs.watch AND polling: watchers coalesce or drop events.
// - Partial lines: bytes after the last newline stay buffered until the
//   writer completes the line.
// - Recovery: size < offset or inode change means truncation/replacement —
//   reopen and seek EOF (never replay), surfacing the event to the caller.
export function createTailer(filePath, {
  onLine,
  onRecovery = () => {},
  onError = () => {},
  pollMs = 500,
  setInterval: setIntervalFn = setInterval,
  clearInterval: clearIntervalFn = clearInterval,
}) {
  let fd = null;
  let ino = null;
  let offset = 0;
  let remainder = '';
  let watcher = null;
  let timer = null;
  let reading = false;
  let closed = false;

  function open(seekEnd) {
    fd = fs.openSync(filePath, 'r');
    const st = fs.fstatSync(fd);
    ino = st.ino;
    offset = seekEnd ? st.size : 0;
    remainder = '';
  }

  function reopen(reason) {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try {
      open(true);
      onRecovery(reason);
    } catch (err) {
      onError(err);
    }
  }

  function drain() {
    if (reading || closed) return;
    reading = true;
    try {
      let st;
      try {
        st = fs.statSync(filePath);
      } catch (err) {
        // File missing: transient during replacement; keep polling.
        onError(err);
        return;
      }
      if (st.ino !== ino) return reopen('replaced');
      if (st.size < offset) return reopen('truncated');
      while (st.size > offset) {
        const len = Math.min(st.size - offset, 1 << 16);
        const buf = Buffer.alloc(len);
        const read = fs.readSync(fd, buf, 0, len, offset);
        if (read <= 0) break;
        offset += read;
        remainder += buf.toString('utf8', 0, read);
        let nl;
        while ((nl = remainder.indexOf('\n')) !== -1) {
          const line = remainder.slice(0, nl);
          remainder = remainder.slice(nl + 1);
          if (line.trim() !== '') onLine(line);
        }
      }
    } finally {
      reading = false;
    }
  }

  try {
    open(true);
  } catch (err) {
    onError(err);
    return { close() {}, failed: true };
  }

  try {
    watcher = fs.watch(filePath, { persistent: false }, drain);
    watcher.on('error', () => { /* polling covers watcher loss */ });
  } catch { /* polling covers platforms where watch fails */ }
  timer = setIntervalFn(drain, pollMs);
  timer.unref?.();

  return {
    failed: false,
    close() {
      closed = true;
      watcher?.close();
      if (timer) clearIntervalFn(timer);
      try { fs.closeSync(fd); } catch { /* ignore */ }
    },
  };
}
