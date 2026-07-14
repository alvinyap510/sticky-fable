// SessionStart routing (PLAN_FINAL A2; Sol re-review HIGH-4). Pure decision
// function shared by the auto (runner) and notify (sensed) paths so their
// binding semantics cannot drift.
//
// Constrained by `source` so a stale or foreign SessionStart can never rebind
// BACKWARD onto a session we already left:
//   - compact : in-place compaction; NEVER a rebind (same file/session keeps
//               its tail offset, dedup, queue). A compact for anything else is
//               stale/foreign → ignore.
//   - startup : bind only while unbound, or re-bind our own session if the
//               first binding never took.
//   - clear/resume : the only forward transitions to a new/selected session.
//   - unknown : bind only if we have nothing yet (conservative).
//
// Returns one of:
//   { action: 'ignore' }
//   { action: 'bind' }            // first bind, no prior session to leave
//   { action: 'switch-bind' }     // leave the current session, then bind
export function routeSessionStart({ sessionId, transcriptPath, source }, current) {
  const boundNow = current.sessionId != null;
  const matchesCurrent = sessionId === current.sessionId && transcriptPath === current.path;

  if (source === 'compact') return { action: 'ignore' };

  if (source === 'startup') {
    if (!boundNow) return { action: 'bind' };
    if (matchesCurrent && !current.bound) return { action: 'bind' };
    return { action: 'ignore' };
  }

  if (source === 'clear' || source === 'resume') {
    if (matchesCurrent && current.bound) return { action: 'ignore' };
    return { action: boundNow ? 'switch-bind' : 'bind' };
  }

  // Unknown/unspecified source.
  return boundNow ? { action: 'ignore' } : { action: 'bind' };
}
