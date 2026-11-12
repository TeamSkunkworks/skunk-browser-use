import { OUTCOME_LABELS } from './run-history.js';

const DAY_MS = 86400000;

export function summarizeHistoryPeriod(entries, days, now = Date.now()) {
  const groups = ['전체', '대화형', '예약'].map((label) => ({
    label, count: 0, outcomes: { done: 0, error: 0, stopped: 0, paused: 0 },
    totalTokens: 0, tokenSamples: [],
  }));
  for (const entry of entries) {
    if (!(entry.startedAt >= now - days * DAY_MS && entry.startedAt <= now)) continue;
    for (const group of [groups[0], groups[entry.scheduled ? 2 : 1]]) {
      group.count++;
      const outcomeKey = entry.outcome === 'needs_confirm' ? 'paused' : (entry.outcome in group.outcomes ? entry.outcome : 'error');
      group.outcomes[outcomeKey]++;
      if (entry.hasTokens) {
        group.totalTokens += entry.totalTokens;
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
  const number = (value) => value.toLocaleString('ko-KR', { maximumFractionDigits: 1 });
  const children = [];
  for (const days of [7, 30]) {
    const table = doc.createElement('table');
    table.className = 'history-summary-table';
    table.append(node('caption', `최근 ${days}일`));
    const head = doc.createElement('thead');
    const header = doc.createElement('tr');
    for (const label of ['구분 / 실행 수', '결과별 비율', '토큰 합계 / 중앙값']) {
      const th = node('th', label);
      th.scope = 'col';
      header.append(th);
    }
    head.append(header);
    table.append(head);
    const body = doc.createElement('tbody');
    for (const group of summarizeHistoryPeriod(entries, days, now)) {
      const row = doc.createElement('tr');
      const title = node('th', `${group.label} ${number(group.count)}건`);
      title.scope = 'row';
      const outcomes = Object.entries(OUTCOME_LABELS).map(([key, label]) =>
        `${label} ${group.count ? number(group.outcomes[key] / group.count * 100) + '%' : '—'}`);
      const tokens = group.tokenCount
        ? `${number(group.totalTokens)} / ${number(group.medianTokens)}` : '— / —';
      row.append(title, node('td', outcomes.join(' · ')), node('td', `${tokens} (보고 ${group.tokenCount}/${group.count}건)`));
      body.append(row);
    }
    table.append(body);
    children.push(table);
  }
  const hint = node('p', `현재 보관 한도 ${number(settings.maxEntries)}개·${number(settings.maxDays)}일 안에 남아 있는 기록만 집계합니다(기본 100개·30일). 시작 시각 기준 최근 7×24시간·30×24시간이며, 대화 1개 또는 예약 기록 1개를 실행 1건으로 셉니다. 후속 턴의 토큰은 같은 대화에 합산하고 결과는 마지막 턴 기준입니다. 토큰 합계·실행당 중앙값은 토큰이 보고된 기록만 사용합니다. 삭제되거나 저장하지 않은 기록은 포함되지 않습니다.`);
  hint.className = 'row-hint';
  children.push(hint);
  container.replaceChildren(...children);
}
