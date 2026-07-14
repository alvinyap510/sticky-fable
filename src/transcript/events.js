import { MODEL_PATTERN } from '../config.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const FALLBACK_SUBTYPE = 'model_refusal_fallback';

// Eligibility predicate (PLAN_FINAL A5, round-3 condition): every clause
// required. Schema captured empirically at claude 2.1.204.
export function isEligibleFallback(evt) {
  return (
    !!evt &&
    evt.type === 'system' &&
    evt.subtype === FALLBACK_SUBTYPE &&
    evt.isSidechain === false &&
    evt.trigger === 'refusal' &&
    evt.direction === 'retry' &&
    typeof evt.uuid === 'string' &&
    UUID_PATTERN.test(evt.uuid) &&
    typeof evt.originalModel === 'string' &&
    MODEL_PATTERN.test(evt.originalModel) &&
    typeof evt.fallbackModel === 'string' &&
    MODEL_PATTERN.test(evt.fallbackModel)
  );
}

const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T[0-9:.]+Z?$/;

// Privacy (PLAN_FINAL A10): only these fields may ever reach logs or
// notifications. Never content, never apiRefusalExplanation. The timestamp
// is shape-validated since it gets printed to a terminal.
export function summarizeFallback(evt) {
  return {
    uuid: evt.uuid,
    timestamp: TIMESTAMP_PATTERN.test(evt.timestamp ?? '') ? evt.timestamp : null,
    originalModel: evt.originalModel,
    fallbackModel: evt.fallbackModel,
  };
}

// --- /model confirmation (PLAN_FINAL A1, CORRECTED by 2.1.204 capture) ---
//
// The injected `/model <target>` is NOT a `local_command` system event. It is
// a `user`-type event whose message.content string carries the command markup,
// followed by a sibling `user` event with <local-command-stdout> (success) or
// <local-command-stderr> (failure).

function userContentString(evt) {
  const c = evt?.message?.content;
  return typeof c === 'string' ? c : null;
}

// COMMAND_ACCEPTED half: is this the `/model <target>` command echo event?
export function isModelCommandEvent(evt, target) {
  const c = userContentString(evt);
  if (!c || evt.type !== 'user') return false;
  if (!c.includes('<command-name>/model</command-name>')) return false;
  const m = /<command-args>\s*([^<]*?)\s*<\/command-args>/.exec(c);
  return !!m && m[1] === target;
}

// The success stdout claude writes for an accepted `/model`, e.g.
// "<local-command-stdout>Set model to [1mFable 5[22m and saved as your default
// for new sessions</local-command-stdout>" (captured real at 2.1.204/2.1.207).
// Requiring this exact shape — not merely ANY local-command stdout — stops an
// unrelated local-command output from falsely confirming a switch that was
// actually rejected screen-only (Sol HIGH-1).
const MODEL_SET_STDOUT = /<local-command-stdout>[^<]*\bSet model to\b/i;

// The stdout/stderr sibling: distinguishes accepted from rejected. Only a
// genuine "Set model to …" stdout counts as success.
export function modelCommandOutcome(evt) {
  const c = userContentString(evt);
  if (!c || evt.type !== 'user') return null;
  if (c.includes('<local-command-stderr>')) return 'error';
  if (MODEL_SET_STDOUT.test(c)) return 'ok';
  return null;
}

// MODEL_VERIFIED half: an assistant event actually running on the target model.
// The `<synthetic>` placeholder (error/placeholder messages) is never a verify.
export function assistantModel(evt) {
  if (evt?.type !== 'assistant') return null;
  const model = evt?.message?.model;
  if (typeof model !== 'string' || model === '<synthetic>') return null;
  return model;
}

// --- queue balance for the clean-prompt gate (PLAN_FINAL A3) ---
// enqueue: +1; dequeue/remove/popAll: drain. popAll clears everything.
export function queueDelta(evt, currentBalance) {
  if (evt?.type !== 'queue-operation') return currentBalance;
  switch (evt.operation) {
    case 'enqueue': return currentBalance + 1;
    case 'dequeue':
    case 'remove': return Math.max(0, currentBalance - 1);
    case 'popAll': return 0;
    default: return currentBalance;
  }
}
