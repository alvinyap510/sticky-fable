# sticky-fable

> Keep long-running Claude Code sessions pinned to Fable 5 — automatically switch back when a safety-classifier fallback silently drops you onto Opus.

**Status:** pre-alpha, design locked, implementation in progress.
**Unofficial** — not affiliated with or endorsed by Anthropic.

## The problem

When Claude Fable 5's safety classifier flags a single message, Claude Code retries that turn on Opus 4.8 — and then **stays on Opus for the remainder of the session** until you manually run `/model`. On a long-horizon run this is brutal: you come back hours later and discover everything since that one flagged message quietly ran on the wrong model.

This is confirmed, documented behavior, tracked by open feature requests in the official repo ([anthropics/claude-code#67009](https://github.com/anthropics/claude-code/issues/67009) — auto-restore the primary model after a refusal fallback, and [#74311](https://github.com/anthropics/claude-code/issues/74311) — configurable fallback targets). There is no native auto-restore today, and hooks can't do it either: **there is no programmatic `/model`**. A hook can detect the fallback, but it cannot switch the model back.

`sticky-fable` fills exactly that gap.

## What it does

`sticky-fable` is a **transparent wrapper** around the `claude` CLI. Every command, flag, and subcommand passes straight through unchanged:

```sh
sticky-fable                  # interactive session, exactly like `claude`
sticky-fable update           # passes through to `claude update`
sticky-fable -p "do a thing"  # passes through to `claude -p ...`
sticky-fable --resume         # you get the idea
```

The **one** behavioral difference: when the session falls back off Fable, sticky-fable notices and switches it back.

### How it works

1. Spawns `claude` inside a PTY and forwards your terminal 1:1 (stdin, output, resizes, exit codes).
2. Watches the session transcript JSONL for the structured system event with subtype `model_refusal_fallback` — no fragile TUI text scraping.
3. Waits until the TUI is back at the input prompt (injecting mid-generation gets keystrokes eaten), then injects `/model claude-fable-5` to restore Fable.

The flagged turn itself already ran on Opus — that's unavoidable. But because the classifier scores **per message**, reasserting Fable genuinely works: the rest of the session continues on Fable instead of silently drifting for hours. That's the whole value proposition — protecting the *next* several hours of unflagged work.

## Install

```sh
npm install -g sticky-fable   # or: npx sticky-fable
```

If the unscoped name is unavailable at publish time, this ships scoped (`@<handle>/sticky-fable`) — usage is identical.

## Modes & configuration

| Option | Behavior |
| --- | --- |
| (default) | Detect fallback → auto-inject `/model` to restore Fable |
| `--notify-only` | Detect and alert (terminal bell / notification), never inject keystrokes |
| `--model <id>` / `STICKY_FABLE_MODEL` | Model to pin (default `claude-fable-5`) |

## Caveats

- **PTY injection is inherently timing-sensitive.** The wrapper only injects at prompt-ready, but a live agent turn can hold the prompt for a long time; restoration happens at the next idle point, not instantly.
- **`node-pty` is a native dependency.** Prebuilt binaries cover common platforms; everything else is pure JS.
- **Shelf life:** [#67009](https://github.com/anthropics/claude-code/issues/67009) proposes a native `refusalFallback: "sticky" | "retry-only"` setting. If Anthropic ships native auto-restore, this tool's core reason to exist evaporates — subscribe to that issue.
- If your workload can be decomposed into discrete steps, a headless loop over `claude -p` with per-step model checks is even more robust than PTY injection. sticky-fable targets the case where you *can't* or *don't want to* decompose: one long interactive session.

## Disclaimer

This is an unofficial community tool, not affiliated with Anthropic. It does not bypass or defeat any safety behavior — the flagged message is still handled by Claude Code exactly as designed; sticky-fable only restores your model choice for subsequent, unflagged work, the same as manually typing `/model`.

## License

MIT
