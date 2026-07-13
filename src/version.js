import { execFile } from 'node:child_process';

// Version resolution + capability gate (PLAN_FINAL §2, round-3 condition 3).
// Resolved on every launch: claude updates independently of sticky-fable.
//
// Policy: never guess an unverified schema (PLAN_FINAL A10, review finding
// H8). Sensors run only on versions whose hook + transcript behavior has
// been validated against fixtures. Everything else runs unwatched — unless
// the user explicitly opts in with STICKY_FABLE_ALLOW_UNTESTED=1
// (environment-only config, consistent with A7).
// Each entry has been empirically validated against real transcripts/TUI:
//   2.1.204 — original round-2 validation (23 real fallback events).
//   2.1.207 — Stage-2 gate validation on 2026-07-14 (references/gate-findings.md):
//             fallback schema, /model footprint, assistant model, SessionStart,
//             Stop/UserPromptSubmit hooks, and the cached-switch dialog geometry.
export const TESTED_VERSIONS = new Set(['2.1.204', '2.1.207']);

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

// Detector/notify compatibility: may be relaxed with STICKY_FABLE_ALLOW_UNTESTED
// for schema experimentation (notify-only carries no injection risk).
export function sensorsSupported(version, env = process.env) {
  if (!version) return false;
  if (TESTED_VERSIONS.has(version.raw)) return true;
  return env.STICKY_FABLE_ALLOW_UNTESTED === '1';
}

// Actuator compatibility (auto-injection): version-sensitive prompt/dialog
// parsing must be exactly validated (review H9). The detector escape hatch
// does NOT enable it; a separate, explicitly dangerous override is required.
export function actuatorSupported(version, env = process.env) {
  if (!version) return false;
  if (TESTED_VERSIONS.has(version.raw)) return true;
  return env.STICKY_FABLE_DANGEROUSLY_ALLOW_UNTESTED_ACTUATOR === '1';
}
