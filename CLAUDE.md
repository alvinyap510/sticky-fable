# CLAUDE.md

## What this project is

**sticky-fable** — an npm-distributable wrapper around the `claude` CLI. It exists to solve one problem: when Fable 5's safety classifier flags a message, Claude Code falls back to Opus 4.8 **and stays there for the rest of the session** until a manual `/model`. On multi-hour long-horizon runs, this means hours of unflagged work silently running on the wrong model.

**End goal: distribution via npm** (`npm install -g sticky-fable` / `npx sticky-fable`, toolchain-free on supported platforms).

The product contract:

> sticky-fable preserves normal Claude CLI behavior for supported interactive sessions, except for notifications and a single guarded restoration command after a detected refusal fallback.

Do not claim "byte-for-byte" transparency — a nested PTY genuinely alters TTY detection, signal handling, and output chunking. Non-interactive paths are "direct inherited-stdio passthrough," not "exact passthrough."

## Authoritative design document

**`references/PLAN_FINAL.md` is the authoritative, full design** (gitignored — local only). It synthesizes three review rounds, including empirical validation against real transcripts at claude CLI 2.1.204 (captured `model_refusal_fallback` payload, transcript layout, hook payloads, queue events) and a full Stage-2 empirical gate run at 2.1.207 (`references/gate-findings.md` — also gitignored). This file is the summary; when they disagree, PLAN_FINAL wins. Round-2/round-3 audit sources live in the session scratchpad and `references/`.

**Stage 2 status (2026-07-14):** implemented AND empirically gate-validated at claude 2.1.207 on macOS. Three real blockers were found live and fixed: (1) the cached-switch dialog matcher window was too narrow for the real dialog geometry; (2) `dialogWaitMs` was shorter than the real ~4.5s dialog render latency; (3) MODEL_VERIFIED required a following assistant turn that never comes when the user is AFK — now `<local-command-stdout>` success verifies. A nested-Claude-Code guard was added (a nested child writes no persisted transcript). Default stays `notify`; `auto` is opt-in until the Linux + multi-terminal matrix is covered. See `references/gate-findings.md`.

## Repo layout

- `references/` — **gitignored** local material: `PLAN_FINAL.md`, audit outputs, paired-session IDs in `text_dump.md` (a paired Codex CLI session exists for second opinions — `codex exec resume <id>`), sample projects. Never commit it; never include it in the npm package.
- Root — the publishable npm package.

## Execution modes (locked)

| Invocation | Behavior |
| --- | --- |
| Interactive TTY (macOS/Linux, Node ≥ 22) | PTY wrapper + detector; `STICKY_FABLE_MODE` = `notify` (default) or `auto` |
| Non-interactive / piped / known or unknown subcommands | Direct inherited-stdio spawn — no PTY, no injection |
| Windows (v0) | Direct inherited-stdio spawn + one warning (ConPTY deferred). A native `claude.exe` works; a `.cmd`-only install is rejected with a clear error (spawning `.cmd` without a shell is refused per CVE-2024-27980 hardening) rather than silently shelled out. |
| Transcript binding ambiguous | Notify-only; never inject into an unidentified session |
| Unrecognized claude version / schema | Auto-injection disabled (detection off if schema unrecognized), one warning, child proceeds normally |

## Locked-in design decisions (summary — details in PLAN_FINAL)

1. **Sensors: injected hooks + transcript JSONL tailing; TUI parsing minimized.** Hooks provide session start/re-bind (with absolute `transcript_path`), turn completion, user-activity cancel, and dialog-open signals. The transcript tail provides fallback events, queue balance, `/model` command footprints, and per-message model fields. The only TUI-parsed state is "input box idle/empty + no dialog," via an incremental parser with versioned fixtures — never per-chunk regex, never guessed markers.
2. **Binding is dynamic and exact.** Bind by session identity at start; **re-bind on session transitions** (`/clear`, in-TUI `/resume` swap transcript files). Compaction stays in the same file/session: preserve tail offset, dedup, and queue state — do **not** blindly rebind or reset on a compact signal unless session identity or path actually changed. Tail from EOF at bind; dedup events by their `uuid`, scoped per session. Ambiguity → notify-only. Layered degradation: hook binding → `--session-id` + computed path (caveat: breaks under custom `CLAUDE_CONFIG_DIR` or symlinked cwd — hook path is authoritative) → notify-only.
3. **Restoration: two-phase, echo-verified PTY injection** (there is no programmatic `/model`). Write `/model <target>` with **no** CR; require the exact echo in PTY output; only then send `\r`. Single-shot `/model X\r` is known-unsafe (slash-popup swallowing, draft submission). On mismatch/timeout: stop, notify; auto mode cannot ship until the stranded-text outcome is proven safe (Stage 2 gate).
4. **Clean-prompt gate — five conditions, all required:** TUI accepting input; input box empty; message queue drained (track `queue-operation` balance); N-ms full quiescence (no transcript appends, no output deltas); no dialog open. Any user keystroke/paste cancels a pending restoration (input classifier distinguishes human bytes from terminal auto-responses). Never clear the line — never destroy a user draft.
5. **Confirmation is two-tier — there is NO model-change event** (verified empirically): `COMMAND_ACCEPTED` = post-injection `local_command` transcript event for `/model` with matching args; `MODEL_VERIFIED` = next assistant event's `message.model == target` (excluding the `<synthetic>` placeholder; another model there = `FAILED`). No blind retries.
6. **Eligibility predicate:** main transcript only, `isSidechain === false`, `trigger === "refusal"`, `direction === "retry"`, valid event `uuid`, and the fallback displaced the restore target. **Restore target = the event's own `originalModel`** (preserves `[1m]` variants); `STICKY_FABLE_MODEL` is an explicit override (allowlist-validated, length-capped). Manual model switches by the user are always respected — never a continuous pinner.
7. **State machine** with regress edges: `WATCHING → FALLBACK_PENDING → TURN_COMPLETE → CLEAN_PROMPT_READY → RESTORING → COMMAND_ACCEPTED → MODEL_VERIFIED | FAILED`; new activity/dialog/compaction regress to pending; session switch → re-bind → WATCHING; child suspension (SIGTSTP) or exit cancels pending work. Concurrent fallbacks coalesce into one pending restoration (latest `originalModel`); after `FAILED` → notify-only for the session remainder.
8. **Configuration is environment-only.** `STICKY_FABLE_MODE` (`notify` default in v0; `auto` becomes default only after Stage 2 gates pass) and `STICKY_FABLE_MODEL` (override). No wrapper CLI flags — `claude` owns the flag namespace.
9. **Notifier: BEL + exit-time summary by default**; OSC 9/777 desktop notifications and title flash are opt-in until terminal-tested. Direct terminal writes only — no shell subprocesses, no stdout corruption of the TUI.

## Hard constraints

- **Argument policy (supersedes the old "passthrough purity" wording):** never *consume, rewrite, or filter* user arguments or I/O; the wrapper MAY *append* narrowly scoped instrumentation arguments (session binding, sensor hooks) with an explicit collision policy (e.g., user-supplied `--settings`) and a degradation path (`--bare`/`--safe-mode` disable hooks → degrade per the binding ladder). Instrumentation must never change conversational behavior.
- **This is not a safety bypass and must never become one.** It only automates what the user could do manually with `/model` — restoring model choice for subsequent unflagged messages. Do not add anything that retries, rewrites, or re-routes a flagged message.
- **Hook IPC:** hook→wrapper communication uses an authenticated per-process channel (restrictive permissions, payload validation, per-session correlation, stale-hook rejection, cleanup). Honest scope: the token authenticates against other local users and the network and frames messages; it is **not** a defense against a same-uid process (claude's own tool subprocesses run as that uid and can already read transcripts / write the PTY). Do not claim it isolates the wrapper from claude's descendants.
- **Spawn hygiene:** spawn `claude` directly with an argument array — never through a shell. Validate `STICKY_FABLE_MODEL` via allowlist + length cap. Resolve the real `claude` binary and skip self on PATH to prevent wrapper recursion.
- **Terminal & process fidelity:** restore terminal state on crash/signal; preserve the child's exit status and signal-derived exit semantics.
- **Privacy:** never log transcript contents — including the fallback event's `apiRefusalExplanation`/content fields. Logs/notifications carry only subtype, timestamps, model IDs, uuids.
- **Robust tailing:** partial JSONL lines, truncated writes, watcher+polling, and recovery for `size < offset` / inode change / rename.
- **Testability:** injected clock/scheduler and dependency seams everywhere (tailer, locator, PTY transport, arbiter, prompt detector, notifier, version resolver). A fake-claude harness precedes the real actuator; CI never triggers real safety fallbacks; fixtures are synthetic/redacted only.
- **Naming/trademark:** package name must not contain `claude`. Keep the "unofficial, not affiliated with Anthropic" disclaimer in README and package description.
- **Packaging:** `bin` + `#!/usr/bin/env node`, `engines.node >= 22`, restrictive `files` allowlist (no CLAUDE.md, no references/, no real fixtures), **no install/postinstall scripts**, PTY dependency pinned exactly and kept behind an abstraction until the supply-chain review selects it, provenance publishing + 2FA, test from the packed tarball. **Do not publish an empty placeholder** — claim the name with the first functional notify-only release.

## Open questions

Live list: **PLAN_FINAL.md §7.** (Binding, confirmation, and second-fallback policy are resolved — do not reopen.)

## Shelf-life awareness

anthropics/claude-code#67009 proposes a native `refusalFallback: "sticky" | "retry-only"` setting. If that ships, the core of this tool is obsolete. Before investing in major new features, check that issue's status.

## Conventions

- Commits: plain imperative subject lines.
- The default branch is `master`.
