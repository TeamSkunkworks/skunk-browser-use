const USAGE_KEYS = ['inputTokens', 'outputTokens', 'thinkingTokens', 'cacheReadTokens', 'totalTokens'];
const TIMING_KEYS = ['snapshotMs', 'captureWaitMs', 'queryMs', 'queueMs', 'sessionMs', 'modelMs', 'actionMs', 'settleMs'];

function finiteOr(value, fallback = 0) {
  return Number.isFinite(value) ? value : fallback;
}

export function createStepMetric(step) {
  return {
    step,
    snapshotMs: 0,
    captureWaitMs: 0,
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

export function accumulateBridgeMetrics(metric, response) {
  if (!metric) return;
  const extra = createStepMetric(metric.step);
  applyBridgeMetrics(extra, response);
  metric.queueMs += extra.queueMs;
  metric.sessionMs += extra.sessionMs;
  metric.modelMs += extra.modelMs;
  if (!extra.usage) return;
  if (!metric.usage) {
    metric.usage = extra.usage;
    return;
  }
  for (const key of USAGE_KEYS) metric.usage[key] += extra.usage[key];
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
  const thousands = Math.round(n / 1000);
  if (thousands < 1000) return `${thousands}k`;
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

export function formatDuration(ms) {
  const total = Math.max(1, Math.round(finiteOr(ms) / 1000));
  if (total < 60) return `${total}초`;
  const seconds = total % 60;
  return seconds ? `${Math.floor(total / 60)}분 ${seconds}초` : `${Math.floor(total / 60)}분`;
}

export const METRICS_COLUMNS = ['단계', '스냅샷', '캡처 대기', '질의', '기동', '모델', '실행', '대기', '토큰'];

function tokenBreakdown(usage) {
  if (!usage) return '';
  return `입력: ${finiteOr(usage.inputTokens)} · 출력: ${finiteOr(usage.outputTokens)} · 사고: ${finiteOr(usage.thinkingTokens)} · 캐시 읽기: ${finiteOr(usage.cacheReadTokens)}`;
}

export function metricsTableRows(metrics) {
  const totals = metrics?.totals || {};
  const steps = Array.isArray(metrics?.steps) ? metrics.steps : [];
  return {
    tokenBreakdowns: steps.map((metric) => tokenBreakdown(metric.usage)),
    totalTokenBreakdown: tokenBreakdown(totals.tokenReports ? totals : null),
    body: steps.map((metric) => [
      String(metric.step),
      formatSeconds(metric.snapshotMs),
      formatSeconds(metric.captureWaitMs),
      formatSeconds(metric.queryMs),
      formatSeconds(metric.sessionMs),
      formatSeconds(metric.modelMs),
      formatSeconds(metric.actionMs),
      formatSeconds(metric.settleMs),
      metric.usage ? formatTokenCount(metric.usage.totalTokens) : '–',
    ]),
    foot: [
      '합계',
      formatSeconds(totals.snapshotMs),
      formatSeconds(totals.captureWaitMs),
      formatSeconds(totals.queryMs),
      formatSeconds(totals.sessionMs),
      formatSeconds(totals.modelMs),
      formatSeconds(totals.actionMs),
      formatSeconds(totals.settleMs),
      totals.tokenReports ? formatTokenCount(totals.totalTokens) : '–',
    ],
  };
}
