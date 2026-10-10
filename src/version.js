import { execFile } from 'node:child_process';

// Version resolution + capability policy.
//
// COMPATIBILITY PHILOSOPHY: sticky-fable aims to work across Claude Code
// versions, not just an exact allowlist. Safety comes from RUNTIME mechanisms,
// not from a version gate:
//
//   - Detection is READ-ONLY and every fallback event is strictly schema-
//     validated (transcript/events.js). A version whose transcript schema
//     differs simply produces NO detection (a miss), never a false one — so
//     running detection on any version is safe, and it is fully TUI-independent
//     (it reads the JSONL, not the screen).
//
//   - The actuator is SAFE BY CONSTRUCTION: the two-phase injector only sends a
//     carriage return after seeing the EXACT `/model <target>` echo on the input
//     line; the screen model fails CLOSED on any op it does not understand; and
//     CLEANUP proves the prompt clean (dismissing any dialog) before releasing
//     input. On a version whose TUI differs, the echo never matches, or the
//     switch dialog is never recognized — so the injection aborts and degrades
//     to notify. It cannot strand the terminal.
//
// Therefore the gate is PERMISSIVE with graceful degradation, not a hard
// allowlist. The only hard floor is a minimum version below which the hook +
// `--settings` instrumentation itself is assumed absent (there we run plain
// passthrough so we never append an unsupported flag to an ancient claude).

// Versions whose hooks + transcript + fallback schema (and, for auto, the TUI
// dialog geometry) have been EMPIRICALLY validated. Used for messaging and the
// eventual "auto becomes the default" decision — NOT as a hard gate.
export const VALIDATED_VERSIONS = new Set(['2.1.204', '2.1.207']);

// Minimum version at which the injected `--settings` hook channel + transcript
// JSONL are assumed to exist. Below this we do not instrument (plain passthrough)
// so an unsupported `--settings` can never break an old claude.
const MIN_INSTRUMENTABLE = { major: 2, minor: 0, patch: 0 };

export function parseVersion(text) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(text ?? '');
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3], raw: m[0] };
}

// SIGKILL (not the default SIGTERM) so a hung/uncooperative child that ignores
// SIGTERM is still hard-killed at the timeout — otherwise the callback never
// fires and startup would hang forever (Sol verification MEDIUM).
const PROBE_OPTS = { timeout: 10_000, killSignal: 'SIGKILL' };

export function resolveVersion(claudePath, { timeoutMs = PROBE_OPTS.timeout, env = process.env } = {}) {
  return new Promise((resolve) => {
    // `env` carries the recursion-depth marker so that if `claude` is a shim
    // that re-invokes sticky-fable, the probe subprocess is ALSO depth-bounded
    // (Sol verification BLOCKER-2) — not just the main spawn paths.
    execFile(claudePath, ['--version'], { ...PROBE_OPTS, timeout: timeoutMs, env }, (err, stdout) => {
      resolve(err ? null : parseVersion(stdout));
    });
  });
}

// DEFINITIVELY check that this claude binary accepts the `--settings` flag we
// append for the hook channel — by reading its own `--help`. This is what makes
// instrumentation safe on ANY build (Sol verification HIGH): a version number
// is not proof (an enterprise shim can print `Acme gateway 3.5.9`, or a future
// major could drop the flag). If `--help` doesn't advertise `--settings`, we run
// plain passthrough so we never break startup with an unsupported flag. Returns
// false conservatively if help can't be read.
export function settingsFlagSupported(claudePath, { timeoutMs = PROBE_OPTS.timeout, env = process.env } = {}) {
  return new Promise((resolve) => {
    execFile(claudePath, ['--help'], { ...PROBE_OPTS, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, env }, (_err, stdout, stderr) => {
      const help = `${stdout ?? ''}${stderr ?? ''}`;
      if (!help) return resolve(false);
      // Match a real OPTION line for `--settings`: at the start of a (trimmed)
      // line, optionally after a short-flag alias like `-s, `, then `--settings`
      // followed by a value/`=`/`,`/end. Rejects `--settings-sources` (a
      // different flag — `-` is a \b, so a bare \b would false-match) and prose
      // mentions (Sol verification HIGH; audit finding 7c allows the `-s, ` form).
      resolve(/^\s*(?:-\w,\s*)?--settings(?:[=,\s]|$)/m.test(help));
    });
  });
}

function atLeast(v, min) {
  if (!v) return false;
  if (v.major !== min.major) return v.major > min.major;
  if (v.minor !== min.minor) return v.minor > min.minor;
  return v.patch >= min.patch;
}

// Sensors (detection + notify). Enabled on any PARSEABLE version at/above the
// instrumentable floor — those are known to accept the appended `--settings`
// hook channel (Anthropic changelog: `--settings` since 1.0.61, SessionStart
// since 1.0.62; any 2.x has both). An UNPARSEABLE / null version (a non-standard
// `--version`, e.g. an enterprise shim or a build that lacks the flag) is NOT
// instrumented: appending `--settings` to a CLI that rejects it would make
// claude exit with no session (Sol audit HIGH). Such a version runs plain
// passthrough; the user can force it with STICKY_FABLE_FORCE_WATCH=1 if they
// know the flag is supported. STICKY_FABLE_NO_WATCH=1 always opts out.
export function sensorsSupported(version, env = process.env) {
  if (env.STICKY_FABLE_NO_WATCH === '1') return false;
  if (!version) return env.STICKY_FABLE_FORCE_WATCH === '1';
  return atLeast(version, MIN_INSTRUMENTABLE);
}

// Actuator (auto injection). Same reach as sensors: the injector's echo
// verification, the fail-closed screen model, and CLEANUP make it safe on
// unvalidated versions — it degrades to notify on any TUI mismatch. Auto is
// still opt-in via STICKY_FABLE_MODE=auto.
export function actuatorSupported(version, env = process.env) {
  return sensorsSupported(version, env);
}

// Has the running version been empirically validated end-to-end? Drives the
// informational note and (later) whether auto may be the DEFAULT rather than
// opt-in. Not a capability gate.
export function isValidatedVersion(version) {
  return !!version && VALIDATED_VERSIONS.has(version.raw);
}

// Capability adapter selector: the version-sensitive TUI markers to use. Today
// every known version shares one marker set (prompt-detector's DEFAULT_MARKERS),
// so this returns `{}` (use defaults). It is the single seam to add a per-version
// marker override when a future release changes the strings — an unknown version
// gets the latest-known markers and, if they are wrong, auto fails CLOSED to
// notify (see prompt-detector). Returns options spreadable into
// createPromptDetector.
export function capabilityFor(_version) {
  return {}; // default markers for all known versions
}
