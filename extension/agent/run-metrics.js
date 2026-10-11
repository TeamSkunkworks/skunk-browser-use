const USAGE_KEYS = ['inputTokens', 'outputTokens', 'thinkingTokens', 'cacheReadTokens', 'totalTokens'];
const TIMING_KEYS = ['snapshotMs', 'queryMs', 'queueMs', 'sessionMs', 'modelMs', 'actionMs', 'settleMs'];

function finiteOr(value, fallback = 0) {
  return Number.isFinite(value) ? value : fallback;
}

export function createStepMetric(step) {
  return {
    step,
    snapshotMs: 0,
    queryMs: 0,
    queueMs: 0,
    sessionMs: 0,
    modelMs: 0,
    actionMs: 0,
    settleMs: 0,
    usage: null,
  };
}

export function applyBridgeMetrics(metric, response) {
  const timings = response?.timings || {};
  metric.queueMs = finiteOr(timings.queueMs);
  metric.sessionMs = finiteOr(timings.sessionMs);
  metric.modelMs = finiteOr(timings.modelMs);
  const usage = response?.usage;
  if (usage && typeof usage === 'object') {
    metric.usage = {};
    for (const key of USAGE_KEYS) metric.usage[key] = finiteOr(usage[key]);
  }
}

export function summarizeRunMetrics(steps, durationMs = 0) {
  const list = Array.isArray(steps) ? steps : [];
  const totals = { steps: list.length, durationMs: finiteOr(durationMs), tokenReports: 0 };
  for (const key of USAGE_KEYS) totals[key] = 0;
  for (const key of TIMING_KEYS) totals[key] = 0;
  for (const metric of list) {
    for (const key of TIMING_KEYS) totals[key] += finiteOr(metric[key]);
    if (!metric.usage) continue;
    totals.tokenReports += 1;
    for (const key of USAGE_KEYS) totals[key] += finiteOr(metric.usage[key]);
  }
  return totals;
}

export function formatTokenCount(count) {
  const n = Math.max(0, Math.round(finiteOr(count)));
  if (n < 1000) return String(n);
  if (n < 10000) return `${(n / 1000).toFixed(1)}k`;
  if (n < 1000000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1000000).toFixed(1)}M`;
}

export function formatSeconds(ms) {
  const value = finiteOr(ms);
  if (value <= 0) return '–';
  if (value < 100) return '<0.1s';
  return `${(value / 1000).toFixed(1)}s`;
}

export function describeTokenSuffix(metrics) {
  if (!metrics || !metrics.tokenReports || !metrics.totalTokens) return '';
  return `${formatTokenCount(metrics.totalTokens)} 토큰`;
}
