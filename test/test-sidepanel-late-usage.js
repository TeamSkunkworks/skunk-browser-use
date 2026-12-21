import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLateRunUsageRouter } from '../extension/ui/late-run-usage.js';

const usage = { totalTokens: 17 };
const message = (runId) => ({ runId, usage, step: 2, queryId: 'query-7' });

test('live usage stays routable while completed runs expire and leave the newest callbacks at capacity', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  const deliveries = [];
  const live = { runId: 'live', recordLateUsage: (...args) => deliveries.push(['live', ...args]) };
  const router = createLateRunUsageRouter({ activeRun: () => live, now: () => now });
  for (let i = 0; i <= 16; i += 1) {
    router.remember(`run-${i}`, (...args) => deliveries.push([i, ...args]));
  }

  router.record(message('run-0'));
  router.record(message('run-1'));
  router.record(message('run-16'));
  assert.deepEqual(deliveries, [[1, usage, 2, 'query-7'], [16, usage, 2, 'query-7']]);

  now += 30_000;
  router.record(message('run-16'));
  router.record(message('live'));
  assert.deepEqual(deliveries.slice(2), [['live', usage, 2, 'query-7']]);
});

test('expiry releases idle callbacks and clearing chat discards previously completed runs', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const deliveries = [];
  const router = createLateRunUsageRouter({ activeRun: () => null, now: () => 0 });
  router.remember('idle', () => deliveries.push('idle'));
  t.mock.timers.tick(30_000);
  router.record(message('idle'));

  router.remember('old-chat', () => deliveries.push('old-chat'));
  router.record(message('old-chat'));
  router.clear();
  router.remember('new-chat', () => deliveries.push('new-chat'));
  router.record(message('old-chat'));
  router.record(message('new-chat'));
  assert.deepEqual(deliveries, ['old-chat', 'new-chat']);
});
