import { OUTCOME_LABELS, outcomeLabel } from './run-history.js';
import { numberLocale, t } from '../shared/i18n.js';
import { normalizeLimitOutcome } from '../shared/limit-outcomes.js';

const DAY_MS = 86400000;

export function summarizeHistoryPeriod(entries, days, now = Date.now()) {
  const groups = ['all', 'interactive', 'scheduled'].map((key) => ({
    label: t(`history.group.${key}`), count: 0, outcomes: Object.fromEntries(Object.keys(OUTCOME_LABELS).map((outcome) => [outcome, 0])),
    totalTokens: 0, totalTokensPartial: false, tokenSamples: [],
  }));
  for (const entry of entries) {
    if (entry.outcome === 'running') continue;
    if (!(entry.startedAt >= now - days * DAY_MS && entry.startedAt <= now)) continue;
    const normalizedOutcome = normalizeLimitOutcome(entry.outcome);
    for (const group of [groups[0], groups[entry.scheduled ? 2 : 1]]) {
      group.count++;
      const outcomeKey = normalizedOutcome in group.outcomes ? normalizedOutcome : 'error';
      group.outcomes[outcomeKey]++;
      if (entry.hasTokens) {
        group.totalTokens += entry.totalTokens;
        if (entry.totalTokensPartial) group.totalTokensPartial = true;
        group.tokenSamples.push(entry.totalTokens);
      }
    }
  }
  return groups.map(({ tokenSamples, ...group }) => {
    tokenSamples.sort((a, b) => a - b);
    const middle = Math.floor(tokenSamples.length / 2);
    return {
      ...group,
      tokenCount: tokenSamples.length,
      medianTokens: tokenSamples.length
        ? (tokenSamples[middle] + tokenSamples[Math.floor((tokenSamples.length - 1) / 2)]) / 2
        : null,
    };
  });
}

export function renderHistorySummary(container, entries, settings, now = Date.now()) {
  const doc = container.ownerDocument;
  const node = (tag, text) => {
    const el = doc.createElement(tag);
    el.textContent = text;
    return el;
  };
  const number = (value) => value.toLocaleString(numberLocale(), { maximumFractionDigits: 1 });
  const children = [];
  for (const days of [7, 30]) {
    const table = doc.createElement('table');
    table.className = 'history-summary-table';
    table.append(node('caption', t('history.summary.caption', { days })));
    const head = doc.createElement('thead');
    const header = doc.createElement('tr');
    for (const label of [t('history.summary.colGroup'), t('history.summary.colOutcomes'), t('history.summary.colTokens')]) {
      const th = node('th', label);
      th.scope = 'col';
      header.append(th);
    }
    head.append(header);
    table.append(head);
    const body = doc.createElement('tbody');
    for (const group of summarizeHistoryPeriod(entries, days, now)) {
      const row = doc.createElement('tr');
      const title = node('th', t('history.summary.groupRuns', { label: group.label, count: number(group.count) }));
      title.scope = 'row';
      const outcomes = Object.keys(OUTCOME_LABELS).map((key) =>
        `${outcomeLabel(key)} ${group.count ? number(group.outcomes[key] / group.count * 100) + '%' : '—'}`);
      const formatTokens = (value) => group.totalTokensPartial
        ? t('history.summary.minimumTokens', { tokens: number(value) }) : number(value);
      const tokens = group.tokenCount
        ? `${formatTokens(group.totalTokens)} / ${formatTokens(group.medianTokens)}` : '— / —';
      row.append(title, node('td', outcomes.join(' · ')), node('td', t('history.summary.tokensReported', { tokens, reported: group.tokenCount, count: group.count })));
      body.append(row);
    }
    table.append(body);
    children.push(table);
  }
  const hint = node('p', t('history.summary.hint', { maxEntries: number(settings.maxEntries), maxDays: number(settings.maxDays) }));
  hint.className = 'row-hint';
  children.push(hint);
  container.replaceChildren(...children);
}
