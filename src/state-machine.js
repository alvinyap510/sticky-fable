// Restoration state machine (PLAN_FINAL A8). Stage 1 is non-actuating, so
// only WATCHING/FALLBACK_PENDING are exercised (notify bookkeeping); the
// full state set and transition table are defined now so Stage 2's actuator
// implements against a fixed shape instead of inventing one.
export const States = Object.freeze({
  WATCHING: 'WATCHING',
  FALLBACK_PENDING: 'FALLBACK_PENDING',
  TURN_COMPLETE: 'TURN_COMPLETE',
  CLEAN_PROMPT_READY: 'CLEAN_PROMPT_READY',
  RESTORING: 'RESTORING',
  COMMAND_ACCEPTED: 'COMMAND_ACCEPTED',
  // A submitted restoration ended WITHOUT a positive MODEL_VERIFIED (timeout,
  // rejection, cancel, sensor gap). Input stays blocked here while we dismiss
  // any late switch dialog and prove a stable clean prompt, so the actuator can
  // never leave a modal open with input flowing (Sol re-review BLOCKER-1). Only
  // then does it settle to WATCHING (cancelled) or FAILED.
  CLEANUP: 'CLEANUP',
  MODEL_VERIFIED: 'MODEL_VERIFIED',
  FAILED: 'FAILED',
});

// Legal transitions, including the regress edges from round 3. Anything not
// listed is a bug. SESSION_SWITCH re-binds and lands in WATCHING from any
// state; CHILD_EXIT and CHILD_SUSPEND cancel from any state.
export const Transitions = Object.freeze({
  [States.WATCHING]: [States.FALLBACK_PENDING],
  [States.FALLBACK_PENDING]: [States.TURN_COMPLETE, States.FAILED],
  [States.TURN_COMPLETE]: [States.CLEAN_PROMPT_READY, States.FALLBACK_PENDING],
  [States.CLEAN_PROMPT_READY]: [States.RESTORING, States.FALLBACK_PENDING],
  [States.RESTORING]: [States.COMMAND_ACCEPTED, States.CLEANUP, States.FAILED],
  [States.COMMAND_ACCEPTED]: [States.MODEL_VERIFIED, States.CLEANUP, States.FAILED],
  // Cleanup proves the screen clean, then settles to the intended outcome.
  [States.CLEANUP]: [States.WATCHING, States.FAILED],
  [States.MODEL_VERIFIED]: [States.WATCHING],
  // After FAILED: notify-only for the session remainder (no injection loops).
  [States.FAILED]: [],
});

export const GLOBAL_EVENTS = Object.freeze({
  SESSION_SWITCH: States.WATCHING, // cancel pending, re-bind, reset dedup
  CHILD_EXIT: null, //   cancel everything
  CHILD_SUSPEND: null, // cancel pending work while stopped
});
