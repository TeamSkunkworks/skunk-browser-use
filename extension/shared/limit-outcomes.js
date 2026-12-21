export const LIMIT_OUTCOME = Object.freeze({
  BUDGET: 'paused_budget',
  STEPS: 'paused_steps',
  TIME: 'paused_time',
  READ_CHUNKS: 'paused_read_chunks',
  STALL: 'paused_stall',
});

const LIMIT_OUTCOMES = new Set(Object.values(LIMIT_OUTCOME));

export function isLimitOutcome(outcome) {
  return LIMIT_OUTCOMES.has(outcome);
}

export function normalizeLimitOutcome(outcome) {
  return isLimitOutcome(outcome) ? 'paused' : outcome;
}
