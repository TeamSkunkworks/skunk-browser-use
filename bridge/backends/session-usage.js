const USAGE_FIELDS = [
  ['inputTokens', 'input_tokens'],
  ['outputTokens', 'output_tokens'],
  ['thinkingTokens', 'thinking_tokens'],
  ['cacheReadTokens', 'cache_read_tokens'],
];
const USAGE_KEYS = [...USAGE_FIELDS.map(([name]) => name), 'uncachedInputTokens', 'cacheWriteTokens', 'totalInputTokens', 'totalTokens'];

export const isTokenCount = (value) => Number.isSafeInteger(value) && value >= 0;

export function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const usage = {};
  for (const [key, source] of USAGE_FIELDS) {
    if (isTokenCount(raw[source])) usage[key] = raw[source];
  }
  const total = isTokenCount(raw.total_tokens)
    ? raw.total_tokens
    : (isTokenCount(usage.inputTokens) && isTokenCount(usage.outputTokens) && isTokenCount(usage.thinkingTokens)
      ? usage.inputTokens + usage.outputTokens + usage.thinkingTokens
      : undefined);
  if (isTokenCount(total)) usage.totalTokens = total;
  return Object.keys(usage).length ? usage : null;
}

export function addUsage(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  const totalsTrusted = Number.isFinite(a.totalTokens) && Number.isFinite(b.totalTokens) && !a.incomplete && !b.incomplete;
  const sum = {};
  for (const key of USAGE_KEYS) {
    const left = Number.isFinite(a[key]);
    const right = Number.isFinite(b[key]);
    if (left && right) sum[key] = a[key] + b[key];
    else if (!totalsTrusted && (left || right) && key !== 'totalTokens') sum[key] = (left ? a[key] : 0) + (right ? b[key] : 0);
  }
  if (!totalsTrusted) {
    delete sum.totalTokens;
    const leftTotal = Number.isFinite(a.minimumTotalTokens) ? a.minimumTotalTokens : a.totalTokens;
    const rightTotal = Number.isFinite(b.minimumTotalTokens) ? b.minimumTotalTokens : b.totalTokens;
    if (Number.isFinite(leftTotal) || Number.isFinite(rightTotal)) {
      sum.minimumTotalTokens = (Number.isFinite(leftTotal) ? leftTotal : 0) + (Number.isFinite(rightTotal) ? rightTotal : 0);
    }
    sum.incomplete = true;
  }
  return sum;
}

export function usageSincePrevious(session, cumulative) {
  if (!cumulative) return null;
  const previous = session.cumulativeUsage;
  if (!previous) {
    const gaps = {};
    for (const key of USAGE_KEYS) {
      if (key !== 'totalTokens' && !Number.isFinite(cumulative[key])) gaps[key] = true;
    }
    session.usageFieldGaps = Object.keys(gaps).length ? gaps : null;
    session.cumulativeUsage = cumulative;
    return cumulative;
  }
  const gaps = session.usageFieldGaps ||= {};
  const delta = {};
  const next = { ...previous };
  for (const key of USAGE_KEYS) {
    if (!Number.isFinite(cumulative[key])) {
      if (key !== 'totalTokens' && Number.isFinite(previous[key])) gaps[key] = true;
      continue;
    }
    next[key] = cumulative[key];
    if (key !== 'totalTokens' && gaps[key]) {
      delete gaps[key];
      continue;
    }
    delta[key] = Number.isFinite(previous[key]) && cumulative[key] >= previous[key]
      ? cumulative[key] - previous[key]
      : cumulative[key];
  }
  session.cumulativeUsage = next;
  return Object.keys(delta).length ? delta : null;
}
