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
 * @typedef {Object} PtyTransport
 * @property {(data: string) => void} write   raw bytes to the child's input
 * @property {(cb: (chunk: Buffer) => void) => void} onOutput
 * @property {(cols: number, rows: number) => void} resize
 * @property {() => void} kill
 * @property {Promise<{code: number|null, signal: string|null}>} exited
 */

export function createPtyTransport() {
  throw new Error(
    'sticky-fable: no PTY backend is bundled in this release (auto-restore is Stage 2). ' +
    'Interactive sessions run with inherited stdio.',
  );
}
