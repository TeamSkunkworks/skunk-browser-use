import assert from 'node:assert/strict';
import { test } from 'node:test';
import { summarizeHistoryPeriod } from '../extension/history/history-summary.js';
import { LIMIT_OUTCOME } from '../extension/shared/limit-outcomes.js';

const now = Date.UTC(2026, 10, 6, 12);
const day = 86400000;
const entry = (age, outcome, totalTokens, scheduled = false) => ({
  startedAt: now - age * day, outcome, totalTokens,
  hasTokens: totalTokens !== null, scheduled,
});

test('period boundaries, outcome counts and scheduled split use retained index records', () => {
  const entries = [
    entry(0, 'done', 100), entry(7, 'error', 300, true),
    entry(7 + 1 / day, 'stopped', 500), entry(30, 'paused', 700, true),
    entry(30 + 1 / day, 'done', 900), entry(-1 / day, 'done', 1000),
  ];
  const [week, interactive, scheduled] = summarizeHistoryPeriod(entries, 7, now);
  assert.deepEqual(week, {
    label: '전체', count: 2, outcomes: { done: 1, incomplete: 0, error: 1, stopped: 0, paused: 0, needs_confirm: 0 },
    totalTokens: 400, totalTokensPartial: false, tokenCount: 2, medianTokens: 200,
  });
  assert.equal(interactive.count, 1);
  assert.equal(interactive.totalTokens, 100);
  assert.equal(scheduled.count, 1);
  assert.equal(scheduled.outcomes.error, 1);
  const [month] = summarizeHistoryPeriod(entries, 30, now);
  assert.equal(month.count, 4);
  assert.deepEqual(month.outcomes, { done: 1, incomplete: 0, error: 1, stopped: 1, paused: 1, needs_confirm: 0 });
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

test('partial token samples mark the total and median as minimums only in their periods and groups', () => {
  const entries = [
    entry(0, 'done', 101),
    { ...entry(0, 'done', 0, true), totalTokensPartial: true },
    { ...entry(8, 'done', 150), totalTokensPartial: true },
    { ...entry(0, 'running', 999), totalTokensPartial: true },
    entry(0, 'error', null),
  ];
  const [all, interactive, scheduled] = summarizeHistoryPeriod(entries, 7, now);
  assert.equal(all.totalTokens, 101);
  assert.equal(all.medianTokens, 50.5);
  assert.equal(all.tokenCount, 2);
  assert.equal(all.totalTokensPartial, true);
  assert.equal(interactive.totalTokensPartial, false);
  assert.equal(scheduled.totalTokensPartial, true);
  assert.equal(summarizeHistoryPeriod(entries, 30, now)[1].totalTokensPartial, true);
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
  assert.deepEqual(all.outcomes, { done: 0, incomplete: 0, error: 0, stopped: 0, paused: 0, needs_confirm: 1 });
  assert.deepEqual(interactive.outcomes, { done: 0, incomplete: 0, error: 0, stopped: 0, paused: 0, needs_confirm: 1 });
});

test('paused_* limit outcomes are counted under paused while unknown outcomes fall back to error', () => {
  const limitOutcomes = Object.values(LIMIT_OUTCOME);
  const entries = [
    ...limitOutcomes.map((outcome, index) => entry(index * 0.1, outcome, null, index % 2 === 1)),
    entry(1, 'unexpected_outcome', null, false),
  ];
  const [all, interactive, scheduled] = summarizeHistoryPeriod(entries, 7, now);
  assert.equal(all.count, limitOutcomes.length + 1);
  assert.equal(all.outcomes.paused, limitOutcomes.length);
  assert.equal(all.outcomes.error, 1);
  assert.equal(interactive.outcomes.paused, Math.ceil(limitOutcomes.length / 2));
  assert.equal(interactive.outcomes.error, 1);
  assert.equal(scheduled.outcomes.paused, Math.floor(limitOutcomes.length / 2));
  assert.equal(scheduled.outcomes.error, 0);
});
