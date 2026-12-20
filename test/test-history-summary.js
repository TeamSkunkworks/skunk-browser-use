import assert from 'node:assert/strict';
import { test } from 'node:test';
import { summarizeHistoryPeriod } from '../extension/history/history-summary.js';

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
    totalTokens: 400, tokenCount: 2, medianTokens: 200,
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
