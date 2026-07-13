# sticky-fable

> Keep long-running Claude Code sessions pinned to Fable 5 — automatically switch back when a safety-classifier fallback silently drops you onto Opus.

**Status:** pre-alpha. Design reviewed (Claude Fable 5 + GPT 5.6 Sol cross-review), implementation in progress.
**Unofficial** — not affiliated with or endorsed by Anthropic.

## The problem

When Claude Fable 5's safety classifier flags a single message, Claude Code retries that turn on Opus 4.8 — and then **stays on Opus for the remainder of the session** until you manually run `/model`. On a long-horizon run this is brutal: you come back hours later and discover everything since that one flagged message quietly ran on the wrong model.

This is confirmed, documented behavior, tracked by open feature requests in the official repo ([anthropics/claude-code#67009](https://github.com/anthropics/claude-code/issues/67009) — auto-restore the primary model after a refusal fallback, and [#74311](https://github.com/anthropics/claude-code/issues/74311) — configurable fallback targets). There is no native auto-restore today, and hooks can't do it either: **there is no programmatic `/model`**. A hook can detect the fallback, but it cannot switch the model back.

`sticky-fable` fills exactly that gap.

## What it does

`sticky-fable` wraps the `claude` CLI:

```sh
sticky-fable                  # interactive session, wrapped + watched
sticky-fable update           # passes through to `claude update`
sticky-fable -p "do a thing"  # passes through to `claude -p ...`
sticky-fable --resume         # you get the idea
```

**The contract:** sticky-fable preserves normal Claude CLI behavior for supported interactive sessions, except for notifications and a single guarded restoration command after a detected refusal fallback. All arguments belong to `claude` — the wrapper consumes none of them (its own config is environment-only, see below).

### Execution modes

| Invocation | Behavior |
| --- | --- |
| Interactive TTY | `claude` runs under a PTY with the fallback detector; guarded auto-restore (or notify, per config) |
| Non-interactive / piped (`-p`, redirects, subcommands like `update`) | Plain spawn with inherited stdio — no PTY, no injection, exact passthrough |
| Transcript binding ambiguous (concurrent sessions, unrecognized layout) | Detector degrades to **notify-only**; never injects into a session it can't positively identify |
| Unrecognized `claude` version / event schema | Transparent passthrough plus one concise warning |

### How restoration works

1. **Bind** to the exact session transcript JSONL for the wrapped process (by session identity, never by "most recently modified file"), and tail from EOF — pre-existing fallback events are never replayed.
2. **Detect** the structured `model_refusal_fallback` system event in the transcript — no TUI text scraping for detection.
3. **Wait for a clean prompt**: the TUI must be accepting input *and* no user input may be pending. If you type or paste anything while a restoration is armed, the restoration is cancelled and you get a notification instead — the wrapper will never submit, prepend to, or clear your draft.
4. **Inject** `/model <target>` exactly once per fallback event, then **confirm** the switch from the transcript. No blind retries: if confirmation doesn't appear, it reports uncertainty and stops.

```text
WATCHING → FALLBACK_PENDING → TURN_COMPLETE → CLEAN_PROMPT_READY → RESTORING → CONFIRMED | FAILED
```

The flagged turn itself already ran on Opus — that's unavoidable and out of scope. But because the classifier scores **per message**, reasserting Fable genuinely works: the rest of the session continues on Fable instead of silently drifting for hours. That's the whole value proposition — protecting the *next* several hours of unflagged work.

## Install

```sh
npm install -g sticky-fable   # or: npx sticky-fable
```

If the unscoped name is unavailable at publish time, this ships scoped (`@<handle>/sticky-fable`) — usage is identical.

## Configuration (environment-only)

`claude` owns every CLI flag — `--model` already means something to Claude Code, so the wrapper deliberately takes **no** flags of its own:

| Variable | Behavior |
| --- | --- |
| `STICKY_FABLE_MODEL` | Model to pin (default `claude-fable-5`) |
| `STICKY_FABLE_MODE` | `auto` (default: detect → guarded inject) or `notify` (detect → alert only, never inject) |

```sh
STICKY_FABLE_MODE=notify sticky-fable --resume
```

## Guarantees & non-goals

- Restoration triggers **only** on a detected fallback event. If *you* switch models with `/model`, sticky-fable respects that — it is not a continuous pinner and will not fight your choices.
- One injection attempt per fallback event; any pending user input cancels it; ambiguity degrades to notify-only. When safety can't be established, it tells you instead of typing.
- Transcript contents are never logged — they may contain sensitive session data.

## Caveats

- **Prompt-readiness detection is version-sensitive.** Fallback *detection* is structured JSONL, but knowing the TUI is at a clean prompt requires narrow inspection of terminal output — the one part of the wrapper that may need updating when Claude Code's TUI changes.
- **A nested PTY is not byte-for-byte transparent** (TTY detection, signal handling, output chunking can differ subtly). That's why non-interactive invocations bypass the PTY entirely.
- **`node-pty` is a native dependency.** Toolchain-free install depends on prebuilds covering your platform/Node combination; everything else is pure JS.
- **Shelf life:** [#67009](https://github.com/anthropics/claude-code/issues/67009) proposes a native `refusalFallback: "sticky" | "retry-only"` setting. If Anthropic ships native auto-restore, this tool's core reason to exist evaporates — subscribe to that issue.
- If your workload can be decomposed into discrete steps, a headless loop over `claude -p` with per-step model checks is even more robust than PTY injection. sticky-fable targets the case where you *can't* or *don't want to* decompose: one long interactive session.

## Disclaimer

This is an unofficial community tool, not affiliated with Anthropic. It does not bypass or defeat any safety behavior — the flagged message is still handled by Claude Code exactly as designed; sticky-fable only restores your model choice for subsequent, unflagged work, the same as manually typing `/model`.

## License

MIT
