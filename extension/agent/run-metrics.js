import { t } from '../shared/i18n.js';

const USAGE_KEYS = ['inputTokens', 'uncachedInputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalInputTokens', 'outputTokens', 'thinkingTokens', 'totalTokens'];
const TIMING_KEYS = ['snapshotMs', 'captureWaitMs', 'queryMs', 'queueMs', 'sessionMs', 'modelMs', 'actionMs', 'settleMs'];

function finiteOr(value, fallback = 0) {
  return Number.isFinite(value) ? value : fallback;
}

function addUsage(total, usage) {
  for (const key of USAGE_KEYS) {
    if (Number.isFinite(usage[key])) total[key] = (total[key] ?? 0) + usage[key];
  }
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
    tokenTotalMissing: false,
    pendingTokenQueries: 0,
  };
}

function hasIncompleteStepTokens(metric) {
  return Boolean(metric?.tokenTotalMissing || (Number.isFinite(metric?.pendingTokenQueries) && metric.pendingTokenQueries > 0));
}

function normalizeBridgeUsage(response) {
  const rawUsage = response?.usage;
  const hasUsage = Boolean(rawUsage && typeof rawUsage === 'object');
  const usage = hasUsage ? { ...rawUsage } : {};
  if (!Number.isFinite(usage.totalTokens)) {
    const alias = hasUsage ? rawUsage.total_tokens : response?.tokens;
    if (Number.isSafeInteger(alias) && alias >= 0) {
      usage.totalTokens = alias;
    }
  }
  if (!Number.isFinite(usage.totalTokens) && Number.isFinite(usage.minimumTotalTokens)) {
    usage.totalTokens = usage.minimumTotalTokens;
  }
  const supported = {};
  addUsage(supported, usage);
  const hasCompleteTotal = Number.isFinite(supported.totalTokens) && !rawUsage?.incomplete;
  return {
    usage: Object.keys(supported).length ? supported : null,
    tokenTotalMissing: !hasCompleteTotal,
  };
}

export function applyBridgeMetrics(metric, response) {
  const timings = response?.timings || {};
  metric.queueMs = finiteOr(timings.queueMs);
  metric.sessionMs = finiteOr(timings.sessionMs);
  metric.modelMs = finiteOr(timings.modelMs);
  metric.retries = finiteOr(response?.retries);
  const normalized = normalizeBridgeUsage(response);
  metric.tokenTotalMissing = normalized.tokenTotalMissing;
  if (normalized.usage) metric.usage = normalized.usage;
  else if (response?.usage && typeof response.usage === 'object') metric.usage = null;
}

export function accumulateBridgeMetrics(metric, response) {
  if (!metric) return;
  const timings = response?.timings;
  metric.queueMs += finiteOr(timings?.queueMs);
  metric.sessionMs += finiteOr(timings?.sessionMs);
  metric.modelMs += finiteOr(timings?.modelMs);
  metric.retries = finiteOr(metric.retries) + finiteOr(response?.retries);
  const normalized = normalizeBridgeUsage(response);
  if (normalized.tokenTotalMissing) {
    metric.missingTokenReports = (metric.missingTokenReports ?? 0) + 1;
    metric.tokenTotalMissing = true;
  }
  if (!normalized.usage) return;
  const total = metric.usage ||= {};
  addUsage(total, normalized.usage);
}

const TOKEN_USAGE_STATUSES = new Set(['unreported', 'partial', 'zero', 'complete']);

export function tokenUsageStatus(metrics) {
  if (!metrics || typeof metrics !== 'object') return 'unreported';
  if (!Number.isFinite(metrics.totalTokens)) return 'unreported';
  if (Number.isFinite(metrics.tokenTotalReports)) {
    if (metrics.tokenTotalReports <= 0) return 'unreported';
    if (metrics.tokenTotalIncomplete) return 'partial';
    if (!Number.isFinite(metrics.steps) || metrics.steps <= 0) return 'partial';
    if (metrics.tokenTotalReports < metrics.steps) return 'partial';
    return metrics.totalTokens === 0 ? 'zero' : 'complete';
  }
  if (Number.isFinite(metrics.tokenReports) && metrics.tokenReports <= 0) return 'unreported';
  if (TOKEN_USAGE_STATUSES.has(metrics.tokenUsageStatus)) return metrics.tokenUsageStatus;
  return 'partial';
}

export function summarizeRunMetrics(steps, durationMs = 0) {
  const list = Array.isArray(steps) ? steps : [];
  const totals = { steps: list.length, durationMs: finiteOr(durationMs), tokenReports: 0, tokenTotalReports: 0, retries: 0 };
  for (const key of TIMING_KEYS) totals[key] = 0;
  for (const metric of list) {
    for (const key of TIMING_KEYS) totals[key] += finiteOr(metric[key]);
    totals.retries += finiteOr(metric.retries);
    if (hasIncompleteStepTokens(metric)) totals.tokenTotalIncomplete = true;
    if (!metric.usage) continue;
    totals.tokenReports += 1;
    if (Number.isFinite(metric.usage.totalTokens)) totals.tokenTotalReports += 1;
    addUsage(totals, metric.usage);
  }
  totals.tokenUsageStatus = tokenUsageStatus(totals);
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

function formatMinimumTokenCount(count) {
  const n = Math.max(0, Math.floor(finiteOr(count)));
  if (n < 1000) return String(n);
  if (n < 10000) return `${(Math.floor(n / 100) / 10).toFixed(1)}k`;
  if (n < 1000000) return `${Math.floor(n / 1000)}k`;
  return `${(Math.floor(n / 100000) / 10).toFixed(1)}M`;
}

export function formatSeconds(ms) {
  const value = finiteOr(ms);
  if (value <= 0) return '–';
  if (value < 100) return '<0.1s';
  return `${(value / 1000).toFixed(1)}s`;
}

export function describeTokenSuffix(metrics) {
  if (!metrics?.tokenReports || !Number.isFinite(metrics.totalTokens)) return '';
  return tokenUsageStatus(metrics) === 'partial'
    ? `${formatMinimumTokenCount(metrics.totalTokens)} 토큰 이상`
    : `${formatTokenCount(metrics.totalTokens)} 토큰`;
}

export function formatDuration(ms) {
  const total = Math.max(1, Math.round(finiteOr(ms) / 1000));
  if (total < 60) return `${total}초`;
  const seconds = total % 60;
  return seconds ? `${Math.floor(total / 60)}분 ${seconds}초` : `${Math.floor(total / 60)}분`;
}

export const METRICS_COLUMN_KEYS = [
  'metrics.step', 'metrics.snapshot', 'metrics.captureWait', 'metrics.query', 'metrics.startup',
  'metrics.model', 'metrics.action', 'metrics.wait', 'metrics.tokens',
];

function tokenBreakdown(usage) {
  if (!usage) return '';
  const fields = [];
  const hasExtendedUsage = Number.isFinite(usage.uncachedInputTokens)
    || Number.isFinite(usage.cacheWriteTokens)
    || Number.isFinite(usage.totalInputTokens);

  if (!hasExtendedUsage) {
    if (Number.isFinite(usage.inputTokens)) fields.push(t('metrics.inputTokens', { count: usage.inputTokens }));
    if (Number.isFinite(usage.outputTokens)) fields.push(t('metrics.outputTokens', { count: usage.outputTokens }));
    if (Number.isFinite(usage.thinkingTokens)) fields.push(t('metrics.thinkingTokens', { count: usage.thinkingTokens }));
    if (Number.isFinite(usage.cacheReadTokens)) fields.push(t('metrics.cacheReadTokens', { count: usage.cacheReadTokens }));
    return fields.join(' · ');
  }

  if (Number.isFinite(usage.uncachedInputTokens)) fields.push(t('metrics.uncachedInputTokens', { count: usage.uncachedInputTokens }));
  else if (Number.isFinite(usage.inputTokens)) fields.push(t('metrics.inputTokens', { count: usage.inputTokens }));
  if (Number.isFinite(usage.cacheReadTokens)) fields.push(t('metrics.cacheReadTokens', { count: usage.cacheReadTokens }));
  if (Number.isFinite(usage.cacheWriteTokens)) fields.push(t('metrics.cacheWriteTokens', { count: usage.cacheWriteTokens }));
  if (Number.isFinite(usage.totalInputTokens)) fields.push(t('metrics.totalInputTokens', { count: usage.totalInputTokens }));
  if (Number.isFinite(usage.outputTokens)) fields.push(t('metrics.outputTokens', { count: usage.outputTokens }));
  if (Number.isFinite(usage.thinkingTokens)) fields.push(t('metrics.thinkingTokens', { count: usage.thinkingTokens }));
  return fields.join(' · ');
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
      Number.isFinite(metric.usage?.totalTokens)
        ? hasIncompleteStepTokens(metric)
          ? `${formatMinimumTokenCount(metric.usage.totalTokens)}+`
          : formatTokenCount(metric.usage.totalTokens)
        : '–',
    ]),
    foot: [
      t('metrics.total'),
      formatSeconds(totals.snapshotMs),
      formatSeconds(totals.captureWaitMs),
      formatSeconds(totals.queryMs),
      formatSeconds(totals.sessionMs),
      formatSeconds(totals.modelMs),
      formatSeconds(totals.actionMs),
      formatSeconds(totals.settleMs),
      totals.tokenReports && Number.isFinite(totals.totalTokens)
        ? tokenUsageStatus(totals) === 'partial'
          ? `${formatMinimumTokenCount(totals.totalTokens)}+`
          : formatTokenCount(totals.totalTokens)
        : '–',
    ],
  };
}
