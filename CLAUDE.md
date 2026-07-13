# CLAUDE.md

## What this project is

**sticky-fable** — an npm-distributable, transparent wrapper around the `claude` CLI. It exists to solve one problem: when Fable 5's safety classifier flags a message, Claude Code falls back to Opus 4.8 **and stays there for the rest of the session** until a manual `/model`. On multi-hour long-horizon runs, this means hours of unflagged work silently running on the wrong model.

The product contract:

- `sticky-fable <anything>` behaves byte-for-byte like `claude <anything>` (subcommands like `update`, flags, interactive mode, exit codes — everything passes through).
- The **only** added behavior is the auto-switch-back-to-Fable hook.

## Repo layout

- `references/` — **gitignored** local reference material (e.g. `acme-smart-home/`, screenshots). Never commit it, never treat it as part of the package.
- Root — the publishable npm package.

## Locked-in design decisions

These came out of research against the official repo (issues #67009, #74311). Don't re-litigate them without new evidence:

1. **Detection: transcript JSONL, not TUI scraping.** Claude Code emits a structured system event with subtype `model_refusal_fallback`. Tail the session transcript for that event. Never regex the rendered TUI output, and never hardcode a guessed marker string — if a matcher must change, reproduce a real fallback first and copy the exact payload.
2. **Restore: PTY keystroke injection is the only path.** There is **no programmatic `/model`** — hooks can detect the fallback but cannot switch the model back. So the wrapper runs `claude` under `node-pty` and injects `/model claude-fable-5\r`.
3. **Inject only at prompt-ready.** `/model` only lands cleanly when the TUI is at the input prompt. During a long agent turn, keystrokes injected mid-generation get eaten or buffered. Detect the idle/prompt state before injecting.
4. **Reasserting Fable works.** The classifier scores per-message; after `/model`, the same session keeps running on Fable. The flagged turn itself already ran on Opus — that's out of scope and intentionally not "fixed."
5. **`--notify-only` mode** degrades gracefully to detection + alert with zero keystroke injection, for users who don't want a wrapper typing into their session.
6. Pin target is configurable (`--model` / `STICKY_FABLE_MODEL`), defaulting to `claude-fable-5`.

## Hard constraints

- **Passthrough purity.** Never intercept, rewrite, or filter anything flowing between the user and `claude` other than the single injection above. If a feature requires breaking passthrough, it's out of scope.
- **This is not a safety bypass and must never become one.** It only automates what the user could do manually with `/model` — restoring model choice for subsequent unflagged messages. Do not add anything that retries, rewrites, or re-routes a flagged message.
- **Naming/trademark:** the package name must not contain `claude` (Anthropic trademark). Keep the "unofficial, not affiliated with Anthropic" disclaimer in README and the npm package description.
- **Install experience:** `bin` entry with `#!/usr/bin/env node` shebang, `engines` field set. `node-pty` is the only native dependency — keep everything else pure JS, and rely on prebuilds so `npx sticky-fable` works without a build toolchain.

## Shelf-life awareness

anthropics/claude-code#67009 proposes a native `refusalFallback: "sticky" | "retry-only"` setting. If that ships, the core of this tool is obsolete. Before investing in major new features, check that issue's status.

## Conventions

- Commits: plain imperative subject lines.
- The default branch is `master`.
