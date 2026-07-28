import { loadConfig, makeRestoreTarget } from './config.js';
import { resolveClaude } from './resolve-claude.js';
import { classify } from './classify.js';
import { createNotifier } from './notifier.js';
import { resolveVersion, settingsFlagSupported, sensorsSupported, actuatorSupported, isValidatedVersion, capabilityFor } from './version.js';
import { runSensed } from './sensed.js';
import { runPty } from './pty/runner.js';
import { spawnMirrored, ACTIVE_ENV } from './spawn-utils.js';

// A nested Claude Code run (where the child claude writes no persisted
// transcript) is signalled by the markers Claude Code exports to the
// subprocesses it spawns. Presence-with-a-non-empty-value is the uniform test —
// an empty string is treated as unset.
//
// DELIBERATELY EXCLUDED: `CLAUDE_CODE_SSE_PORT`. That is the editor/IDE
// integration port, exported into ORDINARY interactive terminals by Claude
// Code's shell integration — a fresh `claude` there writes a transcript
// normally (empirically verified). Treating it as "nested" was a false positive
// that blocked watching in legitimate IDE terminals.
const NESTED_MARKERS = [
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_BRIDGE_SESSION_ID',
];
export function isNestedClaudeCode(env = process.env) {
  // Explicit override: the user asserts this is a real, transcript-writing
  // session (escape hatch for any future false positive).
  if (env.STICKY_FABLE_FORCE_WATCH === '1') return false;
  return NESTED_MARKERS.some((k) => typeof env[k] === 'string' && env[k] !== '');
}

export async function main(argv, env = process.env) {
  const notifier = createNotifier();
  const config = loadConfig(env);
  for (const w of config.warnings) notifier.warn(w);

  const claudePath = resolveClaude(env);

  // Nested invocation (alias/PATH shadowing): degrade to plain passthrough
  // rather than stacking wrappers.
  if (env[ACTIVE_ENV]) {
    return spawnMirrored(claudePath, argv, env);
  }

  const { mode, reason } = classify(argv, {});
  if (mode === 'plain') {
    // Warn only when the user plausibly expected watching (interactive-ish
    // shapes); stay silent for subcommands, --help, pipes.
    if (reason.includes('unwatched') || reason.startsWith('win32')) {
      notifier.warn(reason);
    }
    return spawnMirrored(claudePath, argv, { ...env, [ACTIVE_ENV]: '1' });
  }

  // Interactive session, but running INSIDE another Claude Code session (e.g.
  // launched from Claude Code's own terminal): the child claude then behaves as
  // a nested session and does NOT persist a normal transcript, so sensors could
  // never bind and detection would silently never fire. Empirically confirmed
  // at 2.1.207 (references/gate-findings.md). Degrade to plain passthrough with
  // one warning instead of pretending to watch. (Plain passthrough already
  // exited above, so this only warns when we WOULD have tried to sense.)
  if (isNestedClaudeCode(env)) {
    notifier.warn(
      'looks like a nested Claude Code session; the child would write no persisted ' +
      'transcript, so fallback detection is unavailable. Running unwatched. ' +
      'If this is actually a normal terminal, set STICKY_FABLE_FORCE_WATCH=1 to watch anyway.',
    );
    return spawnMirrored(claudePath, argv, { ...env, [ACTIVE_ENV]: '1' });
  }

  // Version policy (permissive, safe-by-degradation — see version.js). Sensors
  // run on any version at/above the instrumentable floor; below it (or when the
  // user opts out) we run plain passthrough. We ALSO confirm the running claude
  // actually accepts `--settings` (from its own --help) before appending it —
  // so an odd build/shim/future major can never break startup with an
  // unsupported flag (Sol verification HIGH). Both probes run in parallel.
  const [version, hasSettingsFlag] = await Promise.all([
    resolveVersion(claudePath),
    settingsFlagSupported(claudePath),
  ]);
  if (!sensorsSupported(version, env)) {
    notifier.warn(
      `claude version ${version?.raw ?? 'unknown'} predates the hook/transcript support this needs; running unwatched`,
    );
    return spawnMirrored(claudePath, argv, { ...env, [ACTIVE_ENV]: '1' });
  }
  if (!hasSettingsFlag) {
    notifier.warn(
      "this claude build does not expose the `--settings` flag the hook channel needs; running unwatched",
    );
    return spawnMirrored(claudePath, argv, { ...env, [ACTIVE_ENV]: '1' });
  }
  // On a version we have not empirically validated end-to-end, note that
  // detection is schema-validated (safe) and auto degrades to notify if the TUI
  // differs — but do NOT disable it. Detection is read-only and can't misfire.
  if (!isValidatedVersion(version)) {
    notifier.note(
      `claude ${version?.raw ?? 'unknown'} is not in the validated set; ` +
      'running with schema-validated detection (auto-restore degrades to notify if the TUI differs)',
    );
  }

  // auto mode: run under a PTY so the driver can inject `/model` at a clean
  // prompt and auto-confirm the switch dialog. Safe on unvalidated versions —
  // the injector's echo-verify, the fail-closed screen model, and CLEANUP make
  // it degrade to notify on any TUI mismatch rather than misfire. If the PTY
  // backend can't load (unsupported platform / missing prebuild), degrade to
  // inherited-stdio notify-only.
  if (config.mode === 'auto' && actuatorSupported(version, env)) {
    const restoreTarget = makeRestoreTarget(config.modelOverride);
    const capability = capabilityFor(version); // version-sensitive TUI markers (default today)
    const result = await runPty(claudePath, argv, { env, notifier, restoreTarget, capability });
    if (result !== null) return result;
    notifier.warn('PTY backend unavailable; running in notify-only mode');
  }

  return runSensed(claudePath, argv, { env, notifier });
}
