import { loadConfig, makeRestoreTarget } from './config.js';
import { resolveClaude } from './resolve-claude.js';
import { classify } from './classify.js';
import { createNotifier } from './notifier.js';
import { resolveVersion, sensorsSupported, actuatorSupported } from './version.js';
import { runSensed } from './sensed.js';
import { runPty } from './pty/runner.js';
import { spawnMirrored, ACTIVE_ENV } from './spawn-utils.js';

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

  // Unknown claude version/schema: injection would be Stage 2's concern;
  // for sensors the rule is "never guess an unverified schema" — run
  // unwatched with one warning (PLAN_FINAL A10).
  const version = await resolveVersion(claudePath);
  if (!sensorsSupported(version, env)) {
    notifier.warn(
      `claude version ${version?.raw ?? 'unknown'} is untested with this release; running unwatched`,
    );
    return spawnMirrored(claudePath, argv, { ...env, [ACTIVE_ENV]: '1' });
  }

  // auto mode: run under a PTY so the driver can inject `/model` at a clean
  // prompt. Requires an EXACT-validated version for the version-sensitive
  // prompt/dialog parsing (review H9); an untested version stays notify-only.
  // If the PTY backend can't load (unsupported platform / missing prebuild),
  // degrade to inherited-stdio notify-only.
  if (config.mode === 'auto') {
    if (!actuatorSupported(version, env)) {
      notifier.warn(
        `auto-restore needs a validated claude version (have ${version?.raw ?? 'unknown'}); running notify-only`,
      );
    } else {
      const restoreTarget = makeRestoreTarget(config.modelOverride);
      const result = await runPty(claudePath, argv, { env, notifier, restoreTarget });
      if (result !== null) return result;
      notifier.warn('PTY backend unavailable; running in notify-only mode');
    }
  }

  return runSensed(claudePath, argv, { env, notifier });
}
