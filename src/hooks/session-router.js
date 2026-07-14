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
// `seen` is the set of session ids we have already bound to at any point. It
// lets us reject a stale `clear` that would rebind BACKWARD: a genuine `clear`
// always mints a brand-new session id, so a `clear` whose target we have seen
// before is a late/duplicate delivery and is ignored (Sol re-review HIGH-4).
//
// Returns one of:
//   { action: 'ignore' }
//   { action: 'bind' }            // first bind, no prior session to leave
//   { action: 'switch-bind' }     // leave the current session, then bind
export function routeSessionStart({ sessionId, transcriptPath, source }, current, seen = new Set()) {
  const boundNow = current.sessionId != null;
  const matchesCurrent = sessionId === current.sessionId && transcriptPath === current.path;

  if (source === 'compact') return { action: 'ignore' };

  if (source === 'startup') {
    // Bind only when we have NOTHING yet. A duplicate startup while a tailer
    // already exists (bound OR still polling for a not-yet-created file) must be
    // ignored — rebuilding the tailer would re-seek EOF and could drop bind-gap
    // events (Sol re-review HIGH-4). The tailer retries on its own poll timer,
    // so a binding that "never took" needs no rebind here.
    return boundNow ? { action: 'ignore' } : { action: 'bind' };
  }

  if (source === 'clear') {
    if (matchesCurrent && current.bound) return { action: 'ignore' };
    // A real /clear target is always new; a seen id here is a stale delivery.
    if (seen.has(sessionId)) return { action: 'ignore' };
    return { action: boundNow ? 'switch-bind' : 'bind' };
  }

  if (source === 'resume') {
    if (matchesCurrent && current.bound) return { action: 'ignore' };
    // A resume targets an EXISTING session the user chose, so its id may well be
    // one we have seen; we cannot distinguish a legitimate re-resume from a
    // stale delivery by id alone (documented residual — needs ordered
    // corroboration). Forward transition to a different session.
    return { action: boundNow ? 'switch-bind' : 'bind' };
  }

  // Unknown/unspecified source.
  return boundNow ? { action: 'ignore' } : { action: 'bind' };
}
