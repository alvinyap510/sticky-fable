// Notifier (PLAN_FINAL A9): conservative by default — BEL on detection plus
// an exit-time summary on stderr. OSC 9/777 and title flash are deliberately
// NOT implemented yet (opt-in, per-terminal validation pending). Direct
// terminal writes only; never a shell subprocess.
export function createNotifier({ out = process.stderr } = {}) {
  const seen = [];

  return {
    fallbackDetected(summary) {
      seen.push(summary);
      // BEL: no visible characters, safe while the TUI owns the screen.
      out.write('\x07');
    },
    warn(message) {
      out.write(`sticky-fable: ${message}\n`);
    },
    exitSummary() {
      if (seen.length === 0) return;
      const lines = [`sticky-fable: ${seen.length} model fallback(s) detected this session:`];
      for (const s of seen) {
        lines.push(`  ${s.timestamp ?? '?'}  ${s.originalModel} -> ${s.fallbackModel}`);
      }
      const last = seen[seen.length - 1];
      lines.push(
        '  The session may have continued on the fallback model.',
        `  Re-assert with: /model ${last.originalModel}`,
      );
      out.write(lines.join('\n') + '\n');
    },
    get count() {
      return seen.length;
    },
  };
}
