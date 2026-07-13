# CLAUDE.md

## What this project is

**sticky-fable** — an npm-distributable wrapper around the `claude` CLI. It exists to solve one problem: when Fable 5's safety classifier flags a message, Claude Code falls back to Opus 4.8 **and stays there for the rest of the session** until a manual `/model`. On multi-hour long-horizon runs, this means hours of unflagged work silently running on the wrong model.

The product contract (revised after design review — see below):

> sticky-fable preserves normal Claude CLI behavior for supported interactive sessions, except for notifications and a single guarded restoration command after a detected refusal fallback.

Do not claim "byte-for-byte" transparency — a nested PTY genuinely alters TTY detection, signal handling, and output chunking. The wrapper consumes **zero** CLI flags; all arguments belong to `claude`.

## Repo layout

- `references/` — **gitignored** local reference material (design audits, paired-session IDs in `text_dump.md`, sample projects, screenshots). Never commit it, never treat it as part of the package. A paired Codex CLI session exists for second opinions — resume it headlessly with `codex exec resume <id>` using the ID in `references/text_dump.md`.
- Root — the publishable npm package.

## Execution modes (locked)

| Invocation | Behavior |
| --- | --- |
| Interactive TTY | PTY wrapper + detector + guarded auto-restore (or notify, per `STICKY_FABLE_MODE`) |
| Non-interactive / piped (`-p`, redirects, `update`, …) | Plain `spawn` with inherited stdio — no PTY, no injection |
| Transcript binding ambiguous | Degrade to notify-only; never inject into an unidentified session |
| Unrecognized claude version / event schema | Transparent passthrough + one concise warning |

## Locked-in design decisions

From research against the official repo (issues #67009, #74311) plus a GPT 5.6 Sol cross-review. Don't re-litigate without new evidence:

1. **Detection: transcript JSONL, not TUI scraping.** Claude Code emits a structured system event with subtype `model_refusal_fallback`. Tail the bound session transcript for that event. Never hardcode a guessed marker string — if a matcher must change, reproduce a real fallback first and copy the exact payload.
2. **Transcript binding must be exact.** Bind the child process to its one transcript file by session identity — never "most recently modified file in the project dir" (breaks under concurrent sessions, `--resume`/`--continue`, subagent transcripts). Tail from EOF at bind time so pre-existing fallback events never replay; deduplicate events by stable ID or fingerprint. If binding can't be established, force notify-only.
3. **Restore: PTY keystroke injection is the only path.** There is **no programmatic `/model`** — hooks can detect the fallback but cannot switch the model back. So the wrapper injects `/model <target>\r` into the PTY.
4. **Inject only at a *clean* prompt.** Two conditions, both required: the TUI is accepting input, AND no user input is pending. Prompt-readiness detection necessarily inspects terminal output — acknowledge it as the one version-sensitive component. **Input race rule:** any user keystroke/paste while a restoration is armed cancels it (notify instead). Never clear the line (no Ctrl-U) — never destroy a user draft.
5. **Restoration state machine:**
   ```text
   WATCHING → FALLBACK_PENDING → TURN_COMPLETE → CLEAN_PROMPT_READY → RESTORING → CONFIRMED | FAILED
   ```
   Rules: one pending restoration at a time; one injection attempt per fallback event; confirm the switch from a subsequent transcript/model-change event, never assume; no blind retries; child exit cancels all pending work.
6. **Reasserting Fable works.** The classifier scores per-message; after `/model`, the same session keeps running on Fable. The flagged turn itself already ran on Opus — out of scope, intentionally not "fixed."
7. **Restore only after fallback events.** A *manual* model switch by the user is respected — sticky-fable is not a continuous pinner and never fights explicit user choice.
8. **Configuration is environment-only.** `STICKY_FABLE_MODEL` (default `claude-fable-5`) and `STICKY_FABLE_MODE` (`auto` | `notify`). No wrapper CLI flags — `--model` and friends belong to `claude` (flag collision violates passthrough purity).

## Hard constraints

- **Passthrough purity.** Never intercept, rewrite, or filter anything flowing between the user and `claude` other than the single guarded injection above. If a feature requires breaking passthrough, it's out of scope.
- **This is not a safety bypass and must never become one.** It only automates what the user could do manually with `/model` — restoring model choice for subsequent unflagged messages. Do not add anything that retries, rewrites, or re-routes a flagged message.
- **Spawn hygiene:** spawn `claude` directly with an argument array — never through a shell. Validate `STICKY_FABLE_MODEL` (reject control characters) so config can't smuggle a second command into the injection. Resolve the real `claude` binary and skip self on PATH to prevent wrapper recursion.
- **Terminal & process fidelity:** restore terminal state on crash/signal; preserve the child's exit status and signal-derived exit semantics.
- **Privacy:** never log transcript contents — they may contain sensitive session data.
- **Robust tailing:** handle partial JSONL lines/truncated writes; combine fs watching with polling (watchers coalesce or drop events).
- **Naming/trademark:** the package name must not contain `claude` (Anthropic trademark). Keep the "unofficial, not affiliated with Anthropic" disclaimer in README and the npm package description.
- **Install experience:** `bin` entry with `#!/usr/bin/env node` shebang, `engines` field set. `node-pty` is the only native dependency — keep everything else pure JS. Verify prebuild coverage for the supported Node/platform matrix before promising toolchain-free install.

## Open questions (resolve before/while scaffolding)

- The exact transcript-binding algorithm: where candidate files live, how resumed sessions are identified, how subagent transcripts are excluded.
- The exact `model_refusal_fallback` payload and the model-change confirmation event — capture real samples before writing matchers.
- Behavior when a second fallback fires while a restoration is pending.

## Shelf-life awareness

anthropics/claude-code#67009 proposes a native `refusalFallback: "sticky" | "retry-only"` setting. If that ships, the core of this tool is obsolete. Before investing in major new features, check that issue's status.

## Conventions

- Commits: plain imperative subject lines.
- The default branch is `master`.
