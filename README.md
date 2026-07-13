# sticky-fable

> Keep long-running Claude Code sessions on the model you chose — automatically restore it when a safety-classifier fallback silently drops you onto Opus.

**Status:** pre-alpha. Design validated through three review rounds (Claude Fable 5 + GPT 5.6 Sol cross-review, including empirical validation against real Claude Code transcripts). Stage 1 scaffold approved; auto-restoration is gated behind integration tests and ships **off by default**.
**Unofficial** — not affiliated with or endorsed by Anthropic.

## The problem

When Claude Fable 5's safety classifier flags a single message, Claude Code retries that turn on Opus 4.8 — and then **stays on Opus for the remainder of the session** until you manually run `/model`. On a long-horizon run this is brutal: you come back hours later and discover everything since that one flagged message quietly ran on the wrong model.

This is confirmed, documented behavior, tracked by open feature requests in the official repo ([anthropics/claude-code#67009](https://github.com/anthropics/claude-code/issues/67009) — auto-restore the primary model after a refusal fallback, and [#74311](https://github.com/anthropics/claude-code/issues/74311) — configurable fallback targets). There is no native auto-restore today, and hooks can't do it alone: **there is no programmatic `/model`**. A hook can detect the fallback, but it cannot switch the model back.

`sticky-fable` fills exactly that gap.

## What it does

`sticky-fable` wraps the `claude` CLI:

```sh
sticky-fable                  # interactive session, wrapped + watched
sticky-fable update           # passes through to `claude update`
sticky-fable -p "do a thing"  # passes through to `claude -p ...`
sticky-fable --resume         # you get the idea
```

**The contract:** sticky-fable preserves normal Claude CLI behavior for supported interactive sessions, except for notifications and a single guarded restoration command after a detected refusal fallback. It never consumes or rewrites your arguments (its own config is environment-only); it may append narrowly scoped instrumentation arguments (session binding / sensor hooks) with a documented collision policy.

### Execution modes

| Invocation | Behavior |
| --- | --- |
| Interactive TTY (macOS/Linux) | `claude` runs under a PTY with the fallback detector; notify (default) or guarded auto-restore |
| Non-interactive / piped (`-p`, redirects, known subcommands, unknown shapes) | Direct inherited-stdio passthrough — no PTY, no injection |
| Windows (v0) | Direct inherited-stdio passthrough + one warning; PTY support deferred pending ConPTY validation |
| Transcript binding ambiguous | Detector degrades to **notify-only**; never injects into a session it can't positively identify |
| Unrecognized `claude` version / event schema | Auto-injection disabled (detection off too if the schema itself is unrecognized); one concise warning; `claude` proceeds normally |

### How restoration works

1. **Bind** to the exact session transcript JSONL by session identity (delivered by a session-start sensor hook; never "most recently modified file"), tailing from EOF — pre-existing fallback events are never replayed. Binding follows session transitions: `/clear` and in-TUI `/resume` swap transcript files, and the wrapper re-binds and cancels any pending restoration.
2. **Detect** the structured `model_refusal_fallback` system event in the transcript (schema captured from real transcripts — no TUI text scraping, no guessed markers). An event is eligible only if it's in the main transcript, `trigger` is `"refusal"`, `direction` is `"retry"`, and it displaced the model being restored.
3. **Wait for a clean prompt** — all of: the TUI is accepting input, the input box is empty, the message queue is drained, output is fully quiescent, and no dialog (permission prompt, picker, plan approval) is open. If you type or paste anything first, the restoration is cancelled and you get a notification instead — the wrapper will never submit, prepend to, or clear your draft.
4. **Restore** the model the fallback displaced (`originalModel` from the event itself — so a `claude-fable-5[1m]` session goes back to 1M context, not a downgraded default) via a two-phase injection: write `/model <target>` with no Enter, verify the exact echo in the terminal output, only then send Enter. One attempt per fallback event.
5. **Verify**: command accepted (the `/model` command's structured transcript footprint) and model actually in use (the next assistant message's model field). No blind retries — on timeout or mismatch it stops and notifies.

```text
WATCHING → FALLBACK_PENDING → TURN_COMPLETE → CLEAN_PROMPT_READY → RESTORING
         → COMMAND_ACCEPTED → MODEL_VERIFIED | FAILED
(+ regress edges: new activity/dialog/compaction → back to pending; session switch → re-bind → WATCHING; child suspend/exit → cancel)
```

The flagged turn itself already ran on Opus — that's unavoidable and out of scope. But because the classifier scores **per message**, restoring the model genuinely works: the rest of the session continues on your chosen model instead of silently drifting for hours. That's the whole value proposition — protecting the *next* several hours of unflagged work.

## Install

Supported in v0: **macOS and Linux, Node ≥ 22.** (Windows installs fine but runs in passthrough-only mode for now.)

```sh
npm install -g sticky-fable   # or: npx sticky-fable
```

If the unscoped name is unavailable at publish time, this ships scoped — the installed command is still `sticky-fable`, though the install/`npx` invocation becomes `@<handle>/sticky-fable`.

## Configuration (environment-only)

`claude` owns every CLI flag — `--model` already means something to Claude Code, so the wrapper deliberately takes **no** flags of its own:

| Variable | Behavior |
| --- | --- |
| `STICKY_FABLE_MODE` | `notify` (default: detect → alert, never inject) or `auto` (detect → guarded restore). `auto` becomes the default only after the supported-matrix integration tests pass. |
| `STICKY_FABLE_MODEL` | Explicit restore-target override. Default: the fallback event's own `originalModel`. Validated against a strict allowlist pattern (permits forms like `claude-fable-5[1m]`; rejects control characters/whitespace; length-capped). |
| `STICKY_FABLE_ALLOW_UNTESTED` | Set to `1` to run the detector on a `claude` version outside the tested allowlist. Default: untested versions run unwatched (detection off) — the tool never guesses an unverified transcript schema. |

```sh
STICKY_FABLE_MODE=auto sticky-fable --resume
```

## Guarantees & non-goals

- Restoration triggers **only** on a detected fallback event that displaced the restore target. If *you* switch models with `/model`, sticky-fable respects that — it is not a continuous pinner and will not fight your choices.
- One injection attempt per fallback event; any pending user input cancels it; ambiguity degrades to notify-only. When safety can't be established, it tells you instead of typing.
- Notifications are conservative by default (terminal bell + exit-time summary); richer desktop notifications are opt-in until validated per terminal.
- Transcript contents are never logged — they may contain sensitive session data.

## Caveats

- **Clean-prompt detection is version-sensitive.** Fallback *detection* is structured JSONL and most session signals come from hooks, but knowing the input box is idle and empty requires narrow inspection of terminal output — the one component that may need updating when Claude Code's TUI changes. Unknown versions disable injection automatically.
- **A nested PTY is not byte-for-byte transparent** (TTY detection, signal handling, output chunking can differ subtly). That's why non-interactive invocations bypass the PTY entirely.
- **The PTY layer is the only native dependency**, pinned exactly and kept behind an abstraction. Toolchain-free install depends on prebuilds for your platform; Linux coverage is a selection criterion for the PTY package (plain `node-pty` ships no Linux prebuilds).
- **Shelf life:** [#67009](https://github.com/anthropics/claude-code/issues/67009) proposes a native `refusalFallback: "sticky" | "retry-only"` setting. If Anthropic ships native auto-restore, this tool's core reason to exist evaporates — subscribe to that issue.
- If your workload can be decomposed into discrete steps, a headless loop over `claude -p` with per-step model checks is even more robust than PTY injection. sticky-fable targets the case where you *can't* or *don't want to* decompose: one long interactive session.

## Disclaimer

This is an unofficial community tool, not affiliated with Anthropic. It does not bypass or defeat any safety behavior — the flagged message is still handled by Claude Code exactly as designed; sticky-fable only restores your model choice for subsequent, unflagged work, the same as manually typing `/model`.

## License

MIT
