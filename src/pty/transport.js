// PTY transport abstraction (PLAN_FINAL §4, round-3 condition 7).
//
// The PTY backend is DELIBERATELY unselected: @lydell/node-pty vs node-pty
// awaits an installation + supply-chain review, and Stage 1 (notify-only)
// does not need a PTY at all — sensors ride on hooks + transcript tailing,
// and interactive sessions run with inherited stdio.
//
// Stage 2's actuator must code against this interface only. Adding a
// backend must not change any call site.

/**
 * @typedef {Object} PtySpawnOptions
 * @property {string} file           executable path (argument array spawn, never a shell)
 * @property {string[]} args
 * @property {string} [cwd]
 * @property {Record<string, string>} [env]
 * @property {number} [cols]
 * @property {number} [rows]
 *
 * @typedef {Object} PtyTransport
 * @property {(data: string | Uint8Array) => boolean} write
 *   returns false when the backend applies backpressure; caller must await drain
 * @property {(cb: (chunk: Buffer) => void) => () => void} onOutput
 *   returns an unsubscribe function
 * @property {(cols: number, rows: number) => void} resize
 * @property {(signal?: string) => void} kill
 * @property {Promise<{code: number|null, signal: string|null}>} exited
 *   settles exactly once, on exit or spawn error
 */

/** @param {PtySpawnOptions} _options @returns {PtyTransport} */
export function createPtyTransport(_options) {
  throw new Error(
    'sticky-fable: no PTY backend is bundled in this release (auto-restore is Stage 2). ' +
    'Interactive sessions run with inherited stdio.',
  );
}
