import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderHistorySummary, summarizeHistoryPeriod } from '../extension/history-summary.js';

const now = Date.UTC(2026, 10, 6, 12);
const day = 86400000;
const entry = (age, outcome, totalTokens, scheduled = false, tokenUsageStatus = 'complete') => ({
  startedAt: now - age * day, outcome, totalTokens,
  hasTokens: totalTokens !== null, scheduled,
  ...(totalTokens !== null ? { tokenUsageStatus } : {}),
});

test('period boundaries, outcome counts and scheduled split use retained index records', () => {
  const entries = [
    entry(0, 'done', 100), entry(7, 'error', 300, true),
    entry(7 + 1 / day, 'stopped', 500), entry(30, 'paused', 700, true),
    entry(30 + 1 / day, 'done', 900), entry(-1 / day, 'done', 1000),
  ];
  const [week, interactive, scheduled] = summarizeHistoryPeriod(entries, 7, now);
  assert.deepEqual(week, {
    label: '전체', count: 2, outcomes: { done: 1, error: 1, stopped: 0, paused: 0, needs_confirm: 0 },
    totalTokens: 400, tokenUsageStatus: 'complete', tokenCount: 2, medianTokens: 200,
  });
  assert.equal(interactive.count, 1);
  assert.equal(interactive.totalTokens, 100);
  assert.equal(scheduled.count, 1);
  assert.equal(scheduled.outcomes.error, 1);
  const [month] = summarizeHistoryPeriod(entries, 30, now);
  assert.equal(month.count, 4);
  assert.deepEqual(month.outcomes, { done: 1, error: 1, stopped: 1, paused: 1, needs_confirm: 0 });
  assert.equal(month.totalTokens, 1600);
  assert.equal(month.medianTokens, 400);
});

test('missing token reports are excluded while reported zero remains in the median', () => {
  const entries = [entry(1, 'done', 0), entry(2, 'error', null), entry(3, 'stopped', 80), entry(4, 'paused', 100)];
  const [all, , scheduled] = summarizeHistoryPeriod(entries, 7, now);
  assert.equal(all.count, 4);
  assert.equal(all.tokenCount, 3);
  assert.equal(all.totalTokens, 180);
  assert.equal(all.medianTokens, 80);
  assert.equal(scheduled.count, 0);
  assert.equal(scheduled.medianTokens, null);
  assert.equal(summarizeHistoryPeriod([entry(1, 'done', null)], 7, now)[0].medianTokens, null);
});

test('needs_confirm turns are counted under needs_confirm rather than paused or error', () => {
  const entries = [{
    startedAt: now - 3600000,
    outcome: 'needs_confirm',
    totalTokens: null,
    hasTokens: false,
    scheduled: false,
  }];
  const [all, interactive] = summarizeHistoryPeriod(entries, 1, now);
  assert.deepEqual(all.outcomes, { done: 0, error: 0, stopped: 0, paused: 0, needs_confirm: 1 });
  assert.deepEqual(interactive.outcomes, { done: 0, error: 0, stopped: 0, paused: 0, needs_confirm: 1 });
});

test('a partially reported record makes the period token total a minimum', () => {
  const entries = [
    entry(1, 'done', 100),
    entry(2, 'error', 300, true, 'partial'),
  ];
  const [all, interactive, scheduled] = summarizeHistoryPeriod(entries, 7, now);
  assert.equal(all.totalTokens, 400);
  assert.equal(all.medianTokens, 200);
  assert.equal(all.tokenUsageStatus, 'partial');
  assert.equal(interactive.tokenUsageStatus, 'complete');
  assert.equal(scheduled.tokenUsageStatus, 'partial');
  assert.equal(scheduled.totalTokens, 300);
});

test('legacy reported records without a token status and explicit zero records stay distinct', () => {
  const legacy = { startedAt: now - day, outcome: 'done', totalTokens: 100, hasTokens: true, scheduled: false };
  const [legacyAll] = summarizeHistoryPeriod([legacy], 7, now);
  assert.equal(legacyAll.tokenUsageStatus, 'partial');

  const zeroEntries = [entry(1, 'done', 0, false, 'zero'), entry(2, 'done', 0, false, 'zero')];
  const [zeroAll] = summarizeHistoryPeriod(zeroEntries, 7, now);
  assert.equal(zeroAll.totalTokens, 0);
  assert.equal(zeroAll.medianTokens, 0);
  assert.equal(zeroAll.tokenUsageStatus, 'zero');

  const [unreported] = summarizeHistoryPeriod([entry(1, 'done', null)], 7, now);
  assert.equal(unreported.totalTokens, 0);
  assert.equal(unreported.medianTokens, null);
  assert.equal(unreported.tokenUsageStatus, 'unreported');
});

test('rendered period tokens carry a minimum marker only for partial totals', () => {
  const createElement = () => {
    const element = {
      children: [],
      textContent: '',
      append(...children) { element.children.push(...children); },
      replaceChildren(...children) { element.children = children; },
    };
    return element;
  };
  const texts = [];
  const collect = (element) => {
    if (element.textContent) texts.push(element.textContent);
    for (const child of element.children || []) collect(child);
  };
  const container = { ownerDocument: { createElement }, replaceChildren(...children) { this.children = children; } };
  const entries = [entry(1, 'done', 100), entry(2, 'error', 300, true, 'partial')];
  renderHistorySummary(container, entries, { maxEntries: 100, maxDays: 30 }, now);
  collect(container);
  assert.ok(texts.some((text) => text.includes('100 / 100 (보고 1/1건)')), texts.join('\n'));
  assert.ok(!texts.some((text) => text.includes('100+')), texts.join('\n'));
  assert.ok(texts.some((text) => text.includes('300+ / 300+')), texts.join('\n'));
  assert.ok(texts.some((text) => text.includes('400+ / 200+')), texts.join('\n'));
  assert.ok(!texts.some((text) => text.includes('400 / 200')), texts.join('\n'));
});
