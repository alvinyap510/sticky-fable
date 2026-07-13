import { loadConfig } from './config.js';
import { resolveClaude } from './resolve-claude.js';
import { classify } from './classify.js';
import { createNotifier } from './notifier.js';
import { resolveVersion, sensorsSupported } from './version.js';
import { runSensed } from './sensed.js';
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

  return runSensed(claudePath, argv, { env, notifier });
}
