// Notifier (PLAN_FINAL A9): conservative by default — BEL on detection plus
// an exit-time summary on stderr. OSC 9/777 and title flash are deliberately
// NOT implemented yet (opt-in, per-terminal validation pending). Direct
// terminal writes only; never a shell subprocess.
//
// Two channels (review finding M11):
//  - warn(): startup diagnostics, written immediately (TUI not yet running).
//  - note(): runtime diagnostics, deferred to the exit summary so they never
//    corrupt the live TUI. Only BEL is emitted while claude owns the screen.

// Terminal-facing sanitizer: anything printed that originated outside this
// program (env values, transcript fields) is stripped of control characters
// so it cannot inject escape sequences (review finding M11).
export function sanitize(value, max = 200) {
  return String(value).replace(/[^\x20-\x7E]/g, '?').slice(0, max);
}

const MAX_NOTES = 20;

export function createNotifier({ out = process.stderr } = {}) {
  const seen = [];
  const notes = [];

  function pushNote(message) {
    const clean = sanitize(message);
    // Dedupe + cap: repeated runtime diagnostics must not grow unbounded.
    if (notes.length >= MAX_NOTES || notes.includes(clean)) return;
    notes.push(clean);
  }

  return {
    fallbackDetected(summary) {
      seen.push(summary);
      // BEL: no visible characters, safe while the TUI owns the screen.
      out.write('\x07');
    },
    restoreVerified(target) {
      pushNote(`auto-restored model to ${target}`);
    },
    restoreFailed(target, reason) {
      pushNote(`could not auto-restore ${target ?? 'model'}: ${reason}`);
    },
    warn(message) {
      out.write(`sticky-fable: ${sanitize(message)}\n`);
    },
    note: pushNote,
    exitSummary() {
      const lines = [];
      if (seen.length > 0) {
        lines.push(`sticky-fable: ${seen.length} model fallback(s) detected during this wrapper run:`);
        for (const s of seen) {
          lines.push(`  ${sanitize(s.timestamp ?? '?', 32)}  ${sanitize(s.originalModel, 70)} -> ${sanitize(s.fallbackModel, 70)}`);
        }
        const last = seen[seen.length - 1];
        lines.push(
          '  The session may have continued on the fallback model.',
          `  Re-assert with: /model ${sanitize(last.originalModel, 70)}`,
        );
      }
      if (notes.length > 0) {
        lines.push(...notes.map((n) => `sticky-fable: ${n}`));
        notes.length = 0;
      }
      if (lines.length > 0) out.write(lines.join('\n') + '\n');
    },
    get count() {
      return seen.length;
    },
  };
}
