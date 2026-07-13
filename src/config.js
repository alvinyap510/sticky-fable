// Environment-only configuration. The wrapper consumes zero CLI flags:
// the entire argv namespace belongs to `claude` (PLAN_FINAL A7/A10).

// Allowlist for model identifiers: rejects control characters, whitespace,
// and shell metacharacters so a configured value can never smuggle a second
// command into a future injection; permits variants like `claude-fable-5[1m]`.
export const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}(\[1m\])?$/;

export const MODES = new Set(['notify', 'auto']);

export function loadConfig(env = process.env) {
  const warnings = [];

  let mode = env.STICKY_FABLE_MODE ?? 'notify';
  if (!MODES.has(mode)) {
    warnings.push(`unknown STICKY_FABLE_MODE "${mode}", using "notify"`);
    mode = 'notify';
  }
  // Stage 1 is non-actuating: auto-restore is not built yet, so `auto`
  // degrades to notify until the Stage 2 gates pass (PLAN_FINAL §6).
  if (mode === 'auto') {
    warnings.push('auto-restore is not available in this release; running in notify mode');
    mode = 'notify';
  }

  let modelOverride = null;
  if (env.STICKY_FABLE_MODEL !== undefined && env.STICKY_FABLE_MODEL !== '') {
    if (MODEL_PATTERN.test(env.STICKY_FABLE_MODEL)) {
      modelOverride = env.STICKY_FABLE_MODEL;
    } else {
      warnings.push(`STICKY_FABLE_MODEL "${env.STICKY_FABLE_MODEL}" fails validation, ignoring`);
    }
  }

  return { mode, modelOverride, warnings };
}
