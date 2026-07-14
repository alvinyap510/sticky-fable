// PTY transport (PLAN_FINAL §4). Backend: @lydell/node-pty, selected after a
// smoke test (empty install scripts; per-platform prebuilt binaries as
// optionalDependencies for darwin/linux/win32 × x64/arm64). It is an OPTIONAL
// dependency: if it is absent or fails to load (unsupported platform, missing
// prebuild), loadPtyBackend() returns null and the caller degrades to
// inherited-stdio notify-only. Nothing else in the tree imports node-pty.

/**
 * @typedef {Object} PtySpawnOptions
 * @property {string} file
 * @property {string[]} args
 * @property {string} [cwd]
 * @property {Record<string,string>} [env]
 * @property {number} [cols]
 * @property {number} [rows]
 *
 * @typedef {Object} PtyTransport
 * @property {(data: string | Uint8Array) => void} write
 * @property {(cb: (chunk: string) => void) => () => void} onOutput  returns unsubscribe
 * @property {(cols: number, rows: number) => void} resize
 * @property {(signal?: string) => void} kill
 * @property {Promise<{exitCode: number, signal: number|null}>} exited
 */

// Resolved lazily so `import`ing this module never throws on a platform without
// a prebuilt binary.
export async function loadPtyBackend() {
  try {
    const mod = await import('@lydell/node-pty');
    return mod.default ?? mod;
  } catch {
    return null;
  }
}

/**
 * @param {any} backend  the resolved node-pty module (from loadPtyBackend)
 * @param {PtySpawnOptions} options
 * @returns {PtyTransport}
 */
export function createPtyTransport(backend, { file, args, cwd, env, cols = 80, rows = 24 }) {
  const child = backend.spawn(file, args, {
    name: env?.TERM || 'xterm-256color',
    cols,
    rows,
    cwd,
    env,
  });

  const listeners = new Set();
  child.onData((chunk) => {
    for (const cb of listeners) cb(chunk);
  });

  const exited = new Promise((resolve) => {
    child.onExit(({ exitCode, signal }) => resolve({ exitCode, signal: signal ?? null }));
  });

  return {
    // The PTY child is a session leader (node-pty calls setsid), so its pid is
    // also its process-group id: signalling -pid reaches the whole foreground
    // group, including tool subprocesses (Sol HIGH-5).
    pid: child.pid,
    write(data) {
      child.write(typeof data === 'string' ? data : Buffer.from(data).toString('utf8'));
    },
    onOutput(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    resize(c, r) {
      try { child.resize(c, r); } catch { /* child may have exited */ }
    },
    // Backpressure (review M14): pause reading from the pty when stdout is
    // congested, resume on drain. node-pty exposes pause/resume on the child.
    pause() { try { child.pause?.(); } catch { /* ignore */ } },
    resume() { try { child.resume?.(); } catch { /* ignore */ } },
    kill(signal) {
      try { child.kill(signal); } catch { /* already gone */ }
    },
    // Deliver a signal to the child's whole process GROUP (foreground job),
    // not just its leader — so job control and termination reach descendants
    // like an in-flight tool subprocess (Sol HIGH-5). Falls back to the leader
    // if the group send fails (e.g. the group is already gone).
    killGroup(signal) {
      const pid = child.pid;
      if (typeof pid === 'number' && pid > 1) {
        try { process.kill(-pid, signal); return; } catch { /* fall through */ }
      }
      try { child.kill(signal); } catch { /* already gone */ }
    },
    exited,
  };
}
