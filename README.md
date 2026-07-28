# sticky-fable

> Know the moment a long-running Claude Code session silently drops off your chosen model — and, in opt-in auto mode, switch it back automatically.

**Status:** default is **notify-only** — it detects safety-classifier model fallbacks and alerts you. Automatic restoration (Stage 2) is **implemented and opt-in** via `STICKY_FABLE_MODE=auto`: it has been validated end-to-end against the real `claude` CLI (2.1.207) on macOS, but the default stays notify until the full platform + terminal matrix (Linux, more terminals) is covered.
**Unofficial** — not affiliated with or endorsed by Anthropic.

## The problem

When Claude Fable 5's safety classifier flags a single message, Claude Code retries that turn on Opus 4.8 — and then **stays on Opus for the remainder of the session** until you manually run `/model`. On a long-horizon run this is brutal: you come back hours later and discover everything since that one flagged message quietly ran on the wrong model.

This is confirmed, documented behavior, tracked by open feature requests in the official repo ([anthropics/claude-code#67009](https://github.com/anthropics/claude-code/issues/67009) — auto-restore the primary model after a refusal fallback, and [#74311](https://github.com/anthropics/claude-code/issues/74311) — configurable fallback targets). There is no native auto-restore today, and a plain hook can't fix it: **there is no programmatic `/model`**.

`sticky-fable` tells you the moment it happens instead of hours later.

## What v0 does

`sticky-fable` wraps the `claude` CLI:

```sh
sticky-fable                  # interactive session, watched
sticky-fable update           # passes through to `claude update`
sticky-fable -p "do a thing"  # passes through to `claude -p ...`
sticky-fable --resume         # you get the idea
```

**The contract:** sticky-fable preserves normal Claude CLI behavior, adding only detection, notification, and (in `auto` mode) a single guarded `/model` restoration after a detected fallback. In the default notify mode `claude` runs with your terminal directly attached (inherited stdio, **no PTY, zero runtime dependencies**); `auto` mode runs it under a PTY via the **optional** `@lydell/node-pty` dependency (absent or unloadable → auto degrades to notify). The wrapper never consumes or rewrites your arguments; it appends one narrowly scoped instrumentation argument (a `--settings` file registering session-binding hooks) and only when you passed no `--settings` of your own.

### Execution modes

| Invocation | Behavior |
| --- | --- |
| Interactive TTY (macOS/Linux), notify mode | `claude` runs with inherited stdio + the fallback detector attached (no PTY) |
| Interactive TTY (macOS/Linux), auto mode | `claude` runs under a PTY so the guarded `/model` restoration can type at a clean prompt |
| Non-interactive / piped (`-p`, redirects, subcommands, `--` present) | Direct inherited-stdio passthrough — no instrumentation at all |
| Windows | Direct passthrough + one warning (detector and ConPTY support deferred); requires a native `claude` executable — `.cmd`-only installs are rejected with a clear error |
| User passed `--settings` / `--bare` / `--safe-mode` | Direct passthrough + one warning (these disable or collide with the sensor hooks — repeated `--settings` is last-wins, so ours can't coexist with yours) |
| Inside another Claude Code session | Direct passthrough + one warning — a nested `claude` writes no persisted transcript, so detection can't bind |
| Older/unrecognized `claude` version | Any parseable version ≥ 2.0.0 is watched (detection is read-only + schema-validated, so it can only miss, never misfire; auto degrades to notify if the TUI differs). Below 2.0.0, or a non-standard `--version` string, runs plain passthrough (`STICKY_FABLE_FORCE_WATCH=1` forces it; `STICKY_FABLE_NO_WATCH=1` disables watching entirely) |

### How detection works

1. **Bind:** an injected `SessionStart`/`SessionEnd` hook reports the session's exact transcript path over a private, token-authenticated unix socket (0700 directory; nothing secret enters claude's environment). Binding follows session transitions — `/clear` and in-TUI `/resume` swap transcript files and the wrapper re-binds; compaction correctly does **not** re-bind.
2. **Tail:** the transcript JSONL is tailed from EOF (pre-existing events never replay) with watcher+polling, partial-line and split-UTF-8 handling, truncation/replacement recovery, and descriptor-level safety checks (`O_NOFOLLOW`, regular user-owned file) at every open.
3. **Detect:** a structured `model_refusal_fallback` event (schema captured from real transcripts) that passes the full eligibility predicate — main session, `trigger: "refusal"`, `direction: "retry"`, session-ID match, valid UUID, deduplicated — triggers a terminal bell immediately.
4. **Report:** when the session ends, a summary lists every fallback (timestamp, `originalModel → fallbackModel`) and the exact `/model` command to re-assert. Notifications carry model IDs and timestamps only — never message content or refusal explanations.

Because the classifier scores **per message**, re-asserting your model genuinely works: after `/model`, the same session keeps running on it. v0 makes sure you know *when* to do that; Stage 2 does it for you.

## Automatic restoration (Stage 2 — implemented, opt-in)

Set `STICKY_FABLE_MODE=auto` to enable it. `claude` runs under a PTY (via the optional `@lydell/node-pty` dependency; if it can't load, auto degrades to notify). On a detected fallback, at a provably clean prompt (empty input box, drained message queue, no dialogs, full quiescence) the wrapper performs a guarded, echo-verified two-phase `/model` injection restoring the exact `originalModel` the fallback displaced (so a `[1m]` session returns to 1M context), confirms the switch from the transcript, and never blindly retries.

Validated end-to-end against real `claude` 2.1.207 on macOS (`references/gate-findings.md`), including the real cached-conversation "Switch model?" dialog (geometry and its ~4.5s render latency), a safe stranded-text rollback on echo failure, and autonomous confirmation while you are away (the `<local-command-stdout>` success event verifies the switch without needing a new turn). Auto **attempts** the restore on any watched version and safely degrades to notify if the TUI markers don't match (the injector only submits after an exact echo; the screen model fails closed). It also degrades to notify if the PTY backend is unavailable. The default stays `notify` until the full end-to-end path is validated across Linux and additional terminals.

## Install

Supported: **macOS and Linux, Node ≥ 22** (Windows: passthrough only, no detection yet).

```sh
npm install -g sticky-fable   # or: npx sticky-fable
```

Notify mode has zero runtime dependencies. Auto mode uses one **optional** dependency (`@lydell/node-pty`) that ships per-platform prebuilt binaries with no install script — nothing compiles at install time, and if it is unavailable the wrapper still installs and runs (auto degrades to notify). If the unscoped name is unavailable at publish time, this ships scoped — the installed command is still `sticky-fable`, though the install/`npx` invocation becomes `@<handle>/sticky-fable`.

## Configuration (environment-only)

`claude` owns every CLI flag, so the wrapper takes none of its own:

| Variable | Behavior |
| --- | --- |
| `STICKY_FABLE_MODE` | `notify` (default). `auto` enables guarded auto-restore (needs a working PTY backend; degrades to notify with a warning otherwise, and to notify if a version's TUI doesn't match). |
| `STICKY_FABLE_MODEL` | Explicit restore-target override (else the fallback's own `originalModel` is restored). Validated against a strict allowlist pattern (permits forms like `claude-fable-5[1m]`). |
| `STICKY_FABLE_NO_WATCH` | Set to `1` to disable watching entirely (pure passthrough) on any version. |
| `STICKY_FABLE_FORCE_WATCH` | Set to `1` to force watching even when the version can't be parsed, or when the environment looks like a nested Claude Code session. |

## Guarantees & non-goals

- Detection only fires on eligible fallback events in *your* bound session; ambiguity means it stays quiet rather than guessing.
- Notifications are conservative: terminal bell + exit-time summary, written directly to the terminal (no shell subprocesses, no desktop-notification helpers). Runtime diagnostics are deferred to the exit summary so the live TUI is never corrupted.
- Transcript contents are never logged — model IDs, timestamps, and event UUIDs only.
- Not a safety bypass: the flagged message is handled by Claude Code exactly as designed. This tool (now and in Stage 2) only concerns your model choice for *subsequent, unflagged* work — the same as typing `/model` yourself.

## Caveats

- **Version compatibility is by safe degradation, not an allowlist.** Detection reads the transcript JSONL (not the screen) and strictly validates every fallback event, so it works across versions and can only miss on a schema change, never misfire. Auto-restore attempts the `/model` injection on any watched version and falls back to notify if the TUI markers don't match. Versions validated end-to-end so far: 2.1.204, 2.1.207.
- **Shelf life:** [#67009](https://github.com/anthropics/claude-code/issues/67009) proposes a native `refusalFallback: "sticky" | "retry-only"` setting. If Anthropic ships native auto-restore, this tool's reason to exist evaporates — subscribe to that issue.
- If your workload can be decomposed into discrete steps, a headless loop over `claude -p` with per-step model checks is even more robust. sticky-fable targets the indivisible long interactive session.

## License

MIT
