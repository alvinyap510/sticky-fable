// Environment-only configuration. The wrapper consumes zero CLI flags:
// the entire argv namespace belongs to `claude` (PLAN_FINAL A7/A10).

// Allowlist for model identifiers: rejects control characters, whitespace,
// and shell metacharacters so a configured value can never smuggle a second
// command into a future injection; permits variants like `claude-fable-5[1m]`.
export const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}(\[1m\])?$/;

export const MODES = new Set(['notify', 'auto']);

export function loadConfig(env = process.env) {
  const warnings = [];

  // `notify` stays the v0.2 default; `auto` enables guarded auto-restore when
  // a PTY backend is available (main.js degrades auto→notify if it is not).
  let mode = env.STICKY_FABLE_MODE ?? 'notify';
  if (!MODES.has(mode)) {
    warnings.push(`unknown STICKY_FABLE_MODE "${mode}", using "notify"`);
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

// Restore target (PLAN_FINAL A5): the fallback event's own originalModel by
// default (preserves [1m] variants), overridden by a validated
// STICKY_FABLE_MODEL. Returns null if nothing valid is available.
export function makeRestoreTarget(modelOverride) {
  return (originalModel) => {
    if (modelOverride && MODEL_PATTERN.test(modelOverride)) return modelOverride;
    if (typeof originalModel === 'string' && MODEL_PATTERN.test(originalModel)) return originalModel;
    return null;
  };
}
