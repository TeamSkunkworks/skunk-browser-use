import assert from 'node:assert/strict';
import { test } from 'node:test';
import { summarize, statistics, formatSummary } from '../scripts/summarize-dev-log.js';

const event = (step, kind, seconds, extra = {}) => JSON.stringify({ runId: 'run', step, kind, attempt: 1, ts: new Date(Date.UTC(2026, 9, 18, 0, 0, seconds)).toISOString(), text: 'PRIVATE_CONTENT', ...extra });
const action = (step, seconds, name = 'click', extra = {}) => event(step, 'action', seconds, { data: { action: name, text: 'PRIVATE_CONTENT' }, ...extra });

test('classifies sessions and keeps missing timing values distinct from zero', async () => {
  const lines = [event(1, 'stdin.preamble', 0), event(1, 'stdin.observation', 1), event(1, 'reasoning', 2, { tokens: 42 }), action(1, 4, 'switch_tab'),
    event(2, 'stdin.preamble', 5), event(2, 'stdin.observation', 5), action(2, 9, 'click', { timings: { sessionMs: 0, modelMs: 4000 }, usage: { thinkingTokens: 20 } }),
    event(3, 'stdin.observation', 10), action(3, 12)];
  const result = await summarize(lines);
  assert.equal(result.groups.first.elapsedMs.median, 3000);
  assert.equal(result.groups.first.tokens.median, 42);
  assert.equal(result.groups.first.sessionMs.n, 0);
  assert.equal(result.groups.reanchor.sessionMs.median, 0);
  assert.equal(result.groups.reuse.elapsedMs.median, 2000);
  assert.equal(result.causes['previous:switch_tab (inferred)'], 1);
  assert.equal(result.totalMs, 9000);
  assert.equal(result.freshMs, 7000);
  assert.equal(result.freshSteps, 2);
  assert.ok(!formatSummary(result).includes('PRIVATE_CONTENT'));
});

test('excludes done, retries, missing observations and invalid timestamps', async () => {
  const result = await summarize(['{', 'null', event(1, 'stdin.observation', 0), action(1, 2, 'done'),
    event(2, 'stdin.observation', 3), event(2, 'stdin.retry', 4), action(2, 5),
    action(3, 6), event(4, 'stdin.observation', 7), action(4, 8, 'click', { attempt: 2 }),
    event(5, 'stdin.observation', 9), action(5, 10, 'click', { ts: 'bad' })]);
  assert.equal(result.malformed, 1);
  assert.equal(result.groups.reuse.steps, 0);
});

test('uses run boundaries, step gaps and since without losing earlier context', async () => {
  const lines = [event(1, 'stdin.preamble', 0), event(1, 'stdin.observation', 0), action(1, 1, 'navigate'),
    event(2, 'stdin.preamble', 2), event(2, 'stdin.observation', 2), action(2, 3),
    event(4, 'stdin.preamble', 4), event(4, 'stdin.observation', 4), action(4, 5),
    event(1, 'stdin.preamble', 6, { runId: 'other' }), event(1, 'stdin.observation', 6, { runId: 'other' }), action(1, 7, 'click', { runId: 'other' })];
  const result = await summarize(lines, { since: Date.UTC(2026, 9, 18, 0, 0, 2) });
  assert.equal(result.groups.first.steps, 1);
  assert.equal(result.causes['previous:navigate (inferred)'], 1);
  assert.equal(result.causes['origin-change/other (unknown)'], 1);
});

test('infers turn limit and calculates nearest-rank p90', async () => {
  const lines = [event(1, 'stdin.preamble', 0)];
  for (let step = 1; step <= 6; step++) {
    if (step === 6) lines.push(event(step, 'stdin.preamble', 12));
    lines.push(event(step, 'stdin.observation', step * 2), action(step, step * 2 + 1));
  }
  assert.equal((await summarize(lines)).causes['turn-limit (inferred)'], 1);
  assert.deepEqual(statistics([0, 10, 20, 30, null, -1]), { n: 4, median: 15, p90: 30, mean: 15 });
});

test('reports the inclusive 20 second median gap and filtered measurement period', async () => {
  for (const [delay, expected] of [[21, '이상'], [20, '미만']]) {
    const result = await summarize([
      event(2, 'stdin.preamble', 0), event(2, 'stdin.observation', 0), action(2, delay),
      event(3, 'stdin.observation', 30), action(3, 31), action(4, 59, 'done'),
    ]);
    assert.equal(result.medianGapMs, (delay - 1) * 1000);
    assert.deepEqual(result.period, { start: new Date(Date.UTC(2026, 9, 18, 0, 0, delay)).toISOString(), end: '2026-10-18T00:00:31.000Z' });
    assert.ok(formatSummary(result).includes('20초 기준 ' + expected));
  }
});

test('reports insufficient comparison samples and empty periods', async () => {
  const result = await summarize([event(1, 'stdin.observation', 0), action(1, 1)]);
  assert.equal(result.medianGapMs, null);
  assert.ok(formatSummary(result).includes('표본 부족'));
  const empty = await summarize([]);
  assert.equal(empty.period, null);
  assert.ok(formatSummary(empty).includes('UTC): N/A'));
});
