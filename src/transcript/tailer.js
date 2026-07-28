import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

// Longest line we will buffer. A transcript line beyond this is discarded
// through its next newline (one deferred warning) instead of growing memory
// without bound.
const MAX_LINE_BYTES = 1 << 20;

// Incremental JSONL tailer (PLAN_FINAL hard constraint "robust tailing").
//
// - Starts at EOF: pre-existing events are never replayed (A2).
// - fs.watch AND polling: watchers coalesce or drop events.
// - Partial lines: bytes after the last newline stay buffered; multibyte
//   UTF-8 split across read boundaries is handled by StringDecoder.
// - Recovery: size < offset or inode change means truncation/replacement —
//   reopen (re-attaching the watcher) and seek EOF, never replay. Open or
//   read failures put the tailer in an unbound state that keeps retrying on
//   the poll timer; it never crashes the wrapper and never permanently dies.
export function createTailer(filePath, {
  onLine,
  onRecovery = () => {},
  onError = () => {},
  // When the caller knows this is a fresh session (SessionStart source
  // startup/clear), read the first bind from offset 0 so a bind-gap fallback is
  // not missed. Default preserves the prior behavior (infer from whether the
  // file existed when watching began).
  readFromStart = null,
  pollMs = 500,
  setInterval: setIntervalFn = setInterval,
  clearInterval: clearIntervalFn = clearInterval,
}) {
  let fd = null;
  let ino = null;
  let offset = 0;
  let decoder = null;
  let remainder = '';
  let skippingOversized = false;
  let watcher = null;
  let timer = null;
  let draining = false;
  let closed = false;
  let firstBindDone = false;
  // Set when a POST-bind read fails (EBADF etc.) and we had to unbind: the next
  // reopen seeks EOF and may skip events written before it, so it must surface a
  // recovery/sensor-gap rather than rebind silently (Sol re-review HIGH-2). Not
  // set for the expected initial ENOENT wait (no binding yet, nothing missed).
  let pendingRecoveryReason = null;

  // Did the transcript already exist when we started watching? A file that is
  // created AFTER we begin watching is a brand-new session file: everything in
  // it is post-bind, so we must read it from offset 0 or a fast first fallback
  // written in the bind gap is lost (Sol HIGH-2). A file that ALREADY existed
  // (e.g. an in-TUI /resume to a prior session) is seeked to EOF so its history
  // never replays.
  let existedAtStart = false;
  try { existedAtStart = fs.statSync(filePath).isFile(); } catch { /* absent */ }

  function attachWatcher() {
    watcher?.close();
    watcher = null;
    try {
      watcher = fs.watch(filePath, { persistent: false }, drain);
      watcher.on('error', () => { /* polling covers watcher loss */ });
    } catch { /* polling covers platforms/moments where watch fails */ }
  }

  function unbind() {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    fd = null;
    ino = null;
    decoder = null;
    remainder = '';
    skippingOversized = false;
  }

  // Safety is validated on the OPENED DESCRIPTOR at every (re)open — no
  // check-to-use gap: O_NOFOLLOW refuses symlinks at open time, and fstat
  // of the descriptor (not the path) must show a regular file owned by the
  // current user (review round 2, H3).
  function tryOpen(reason) {
    unbind();
    let st;
    try {
      const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
      fd = fs.openSync(filePath, flags);
      st = fs.fstatSync(fd);
    } catch (err) {
      unbind();
      onError(err);
      return false; // stay unbound; poll timer retries (incl. not-yet-created files)
    }
    const uid = process.getuid?.();
    if (!st.isFile() || (uid !== undefined && st.uid !== uid)) {
      unbind();
      onError(new Error('transcript is not a regular user-owned file'));
      return false;
    }
    ino = st.ino;
    // First-bind offset baseline. A `resume` (readFromStart === false) ALWAYS
    // seeks EOF so a prior transcript's history never replays. For a fresh
    // startup/clear session (readFromStart === true) or an unspecified source,
    // read from 0 ONLY IF the file did not already exist when we began watching:
    // in practice the transcript does not exist at SessionStart (it appears at
    // the first turn), so this reads a genuinely-new file from the start and
    // catches a bind-gap fallback — while the existedAtStart guard still refuses
    // to replay content that predated our watch in the unexpected pre-existing
    // case (audit finding 4: a pre-existing file is treated conservatively).
    const startFromZero = readFromStart === false ? false : !existedAtStart;
    offset = (!firstBindDone && startFromZero) ? 0 : st.size;
    firstBindDone = true;
    decoder = new StringDecoder('utf8');
    attachWatcher();
    if (reason) onRecovery(reason);
    return true;
  }

  function emitLines(chunk) {
    remainder += chunk;
    let nl;
    while ((nl = remainder.indexOf('\n')) !== -1) {
      const line = remainder.slice(0, nl);
      remainder = remainder.slice(nl + 1);
      if (skippingOversized) {
        skippingOversized = false; // discarded through the newline
        continue;
      }
      if (line.trim() !== '') onLine(line);
    }
    if (remainder.length > MAX_LINE_BYTES) {
      remainder = '';
      if (!skippingOversized) {
        skippingOversized = true;
        // Dropping a whole transcript line is a genuine SENSOR GAP (the line
        // could be a fallback or a queue-operation) — surface it via onRecovery
        // so the owner cancels pending work and resets queue balance, rather
        // than onError which the auto runner ignores (Sol audit HIGH-5).
        onRecovery('oversized line discarded (possible sensor gap)');
      }
    }
  }

  function drain() {
    if (draining || closed) return;
    draining = true;
    try {
      if (fd === null) {
        // A pending recovery reason (from a post-bind read failure) is surfaced
        // on THIS reopen so the owner learns a gap may have occurred. Keep the
        // reason until a reopen actually SUCCEEDS — a transient reopen failure
        // must not lose the gap signal (Sol re-review HIGH-2).
        if (tryOpen(pendingRecoveryReason)) pendingRecoveryReason = null;
        return;
      }
      let st;
      try {
        st = fs.statSync(filePath);
      } catch {
        return; // transient (replacement in progress); keep current binding
      }
      if (st.ino !== ino) return void tryOpen('replaced');
      if (st.size < offset) return void tryOpen('truncated');
      while (st.size > offset) {
        const len = Math.min(st.size - offset, 1 << 16);
        const buf = Buffer.alloc(len);
        const read = fs.readSync(fd, buf, 0, len, offset);
        if (read <= 0) break;
        offset += read;
        emitLines(decoder.write(buf.subarray(0, read)));
      }
    } catch (err) {
      onError(err);
      pendingRecoveryReason = 'read-error'; // reopen will surface a sensor gap
      unbind(); // e.g. EBADF; rebind at EOF on the next tick
    } finally {
      draining = false;
    }
  }

  tryOpen(null);
  timer = setIntervalFn(drain, pollMs);
  timer.unref?.();

  return {
    get bound() {
      return fd !== null;
    },
    close() {
      closed = true;
      watcher?.close();
      if (timer) clearIntervalFn(timer);
      unbind();
    },
  };
}
