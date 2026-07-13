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

// Privacy (PLAN_FINAL A10): only these fields may ever reach logs or
// notifications. Never content, never apiRefusalExplanation.
export function summarizeFallback(evt) {
  return {
    uuid: evt.uuid,
    timestamp: evt.timestamp,
    originalModel: evt.originalModel,
    fallbackModel: evt.fallbackModel,
  };
}
