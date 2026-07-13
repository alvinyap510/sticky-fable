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
