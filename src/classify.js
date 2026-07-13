// Invocation classifier (PLAN_FINAL §2, subagent F12).
//
// PTY-wrap / attach sensors ONLY when confidently interactive. Anything
// else — subcommands, -p, redirected stdio, unknown shapes, win32 — gets
// direct inherited-stdio passthrough with no instrumentation.

// Maintained per claude release; captured from claude 2.1.204 --help.
export const KNOWN_SUBCOMMANDS = new Set([
  'agents',
  'auth',
  'auto-mode',
  'doctor',
  'gateway',
  'install',
  'mcp',
  'plugin',
  'plugins',
  'project',
  'setup-token',
  'ultrareview',
  'update',
  'upgrade',
]);

// Flags that disable or conflict with hook-based sensors: --settings would
// collide with our injected settings file (merge semantics unverified —
// PLAN_FINAL §7), and --bare/--safe-mode disable hooks entirely.
const SENSOR_CONFLICTS = new Set(['--settings', '--bare', '--safe-mode']);

const PASSTHROUGH_FLAGS = new Set(['-p', '--print', '-h', '--help', '-v', '--version']);

// Equals-form flags that must also trigger their word-form behavior
// (review finding H7: `--settings=x.json` bypassed collision detection).
const SENSOR_CONFLICT_PREFIXES = ['--settings='];

/**
 * @returns {{ mode: 'sensed'|'plain', reason: string }}
 *   'sensed' = interactive session with hook sensors + transcript detector.
 *   'plain'  = direct inherited-stdio spawn, no instrumentation.
 */
export function classify(argv, {
  platform = process.platform,
  stdinIsTTY = process.stdin.isTTY,
  stdoutIsTTY = process.stdout.isTTY,
} = {}) {
  if (platform === 'win32') {
    return { mode: 'plain', reason: 'win32 (ConPTY support deferred; passthrough only)' };
  }
  if (!stdinIsTTY || !stdoutIsTTY) {
    return { mode: 'plain', reason: 'non-interactive stdio' };
  }
  for (const arg of argv) {
    // Appending instrumentation after a user's `--` would land it in
    // positional/prompt space (review finding H7): run plain for Stage 1.
    if (arg === '--') {
      return { mode: 'plain', reason: '`--` delimiter present; running unwatched' };
    }
    if (PASSTHROUGH_FLAGS.has(arg)) {
      return { mode: 'plain', reason: `flag ${arg}` };
    }
    if (SENSOR_CONFLICTS.has(arg) || SENSOR_CONFLICT_PREFIXES.some((p) => arg.startsWith(p))) {
      return { mode: 'plain', reason: `${arg.split('=')[0]} conflicts with sensor hooks; running unwatched` };
    }
  }
  // Subcommands are recognized only in first position. A first token like
  // `claude --verbose update` misclassifies as interactive; claude then runs
  // the subcommand under our sensors, which is harmless (sensors just never
  // bind). Accepted for Stage 1.
  const first = argv[0];
  if (first && !first.startsWith('-') && KNOWN_SUBCOMMANDS.has(first)) {
    return { mode: 'plain', reason: `subcommand ${first}` };
  }
  return { mode: 'sensed', reason: 'interactive TTY session' };
}
