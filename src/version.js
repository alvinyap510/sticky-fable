import { execFile } from 'node:child_process';

// Version resolution + capability gate (PLAN_FINAL §2, round-3 condition 3).
// Resolved on every launch: claude updates independently of sticky-fable.
//
// Stage 1 has a single capability set, validated against claude 2.1.204.
// The registry shape exists so Stage 2 adapters (fallback schema, Stop hook,
// confirmation footprint, prompt detector) can be versioned independently.
export const CAPABILITIES = [
  {
    // Tested band: 2.1.x. Anything else runs unwatched (detector off) —
    // never guess an unverified schema (PLAN_FINAL A10).
    supports: (v) => v.major === 2 && v.minor === 1,
    sensors: true,
  },
];

export function parseVersion(text) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(text ?? '');
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3], raw: m[0] };
}

export function resolveVersion(claudePath, { timeoutMs = 10_000 } = {}) {
  return new Promise((resolve) => {
    execFile(claudePath, ['--version'], { timeout: timeoutMs }, (err, stdout) => {
      resolve(err ? null : parseVersion(stdout));
    });
  });
}

export function sensorsSupported(version) {
  if (!version) return false;
  return CAPABILITIES.some((c) => c.supports(version) && c.sensors);
}
