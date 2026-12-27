import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CliSession } from '../bridge/backends/agent-backends.js';
import { addUsage } from '../bridge/backends/agy-session.js';
import { accumulateBridgeMetrics, createStepMetric, metricsTableRows, summarizeRunMetrics } from '../extension/agent/run-metrics.js';
import { formatRunResult } from '../extension/mcp/mcp-panel.js';
import { isolateTempDir } from './test-helpers.js';

const firstAttempt = {
  inputTokens: 100,
  uncachedInputTokens: 46,
  cacheReadTokens: 24,
  cacheWriteTokens: 30,
  totalInputTokens: 100,
  outputTokens: 30,
  thinkingTokens: 4,
  totalTokens: 130,
};
const secondAttempt = {
  inputTokens: 150,
  uncachedInputTokens: 69,
  cacheReadTokens: 61,
  cacheWriteTokens: 20,
  totalInputTokens: 150,
  outputTokens: 20,
  thinkingTokens: 5,
  totalTokens: 170,
};
const summedAttempts = {
  inputTokens: 250,
  uncachedInputTokens: 115,
  cacheReadTokens: 85,
  cacheWriteTokens: 50,
  totalInputTokens: 250,
  outputTokens: 50,
  thinkingTokens: 9,
  totalTokens: 300,
};

test('retry totals preserve uncached, cache-write, and total-input sums when both attempts report them', () => {
  const summed = addUsage(firstAttempt, secondAttempt);
  assert.deepEqual(summed, summedAttempts);
  assert.equal(Object.hasOwn(summed, 'incomplete'), false);
});

test('a field reported by only one attempt stays out of trusted retry totals while the budget total remains', () => {
  const secondWithoutCacheWrite = { ...secondAttempt };
  delete secondWithoutCacheWrite.cacheWriteTokens;
  const summed = addUsage(firstAttempt, secondWithoutCacheWrite);
  assert.equal(Object.hasOwn(summed, 'cacheWriteTokens'), false);
  assert.equal(summed.uncachedInputTokens, 115);
  assert.equal(summed.totalInputTokens, 250);
  assert.equal(summed.totalTokens, 300);
  assert.equal(Object.hasOwn(summed, 'incomplete'), false);
  assert.deepEqual(addUsage(secondWithoutCacheWrite, firstAttempt), summed);
});

test('an explicitly reported zero stays present in retry totals', () => {
  const firstZero = {
    inputTokens: 100,
    uncachedInputTokens: 76,
    cacheReadTokens: 24,
    cacheWriteTokens: 0,
    totalInputTokens: 100,
    outputTokens: 30,
    thinkingTokens: 4,
    totalTokens: 130,
  };
  const secondZero = {
    inputTokens: 150,
    uncachedInputTokens: 130,
    cacheReadTokens: 20,
    cacheWriteTokens: 0,
    totalInputTokens: 150,
    outputTokens: 20,
    thinkingTokens: 5,
    totalTokens: 170,
  };
  const summed = addUsage(firstZero, secondZero);
  assert.equal(Object.hasOwn(summed, 'cacheWriteTokens'), true);
  assert.equal(summed.cacheWriteTokens, 0);
  assert.equal(summed.uncachedInputTokens, 206);
  assert.equal(summed.totalInputTokens, 250);
  assert.equal(summed.totalTokens, 300);
});

test('incomplete retry usage keeps confirmed extended fields without a budget total', () => {
  const incompleteFirst = {
    inputTokens: 10,
    uncachedInputTokens: 10,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalInputTokens: 10,
    outputTokens: 2,
    incomplete: true,
  };
  const summed = addUsage(incompleteFirst, secondAttempt);
  assert.equal(summed.incomplete, true);
  assert.equal(Object.hasOwn(summed, 'totalTokens'), false);
  assert.equal(summed.uncachedInputTokens, 79);
  assert.equal(summed.cacheWriteTokens, 20);
  assert.equal(summed.totalInputTokens, 160);

  const partial = addUsage({ inputTokens: 10, uncachedInputTokens: 10, outputTokens: 2, incomplete: true }, secondAttempt);
  assert.equal(partial.incomplete, true);
  assert.equal(Object.hasOwn(partial, 'totalTokens'), false);
  assert.equal(partial.uncachedInputTokens, 79);
  assert.equal(partial.cacheWriteTokens, 20);
  assert.equal(partial.totalInputTokens, 150);
});

test('a retried CLI turn preserves extended usage in the final result and step metrics', async () => {
  isolateTempDir();
  const responses = [
    { text: '{"action":"shell","command":"echo test"}', usage: firstAttempt },
    { text: '{"action":"right_click","ref":2}', usage: secondAttempt },
  ];
  const session = new CliSession({ backend: 'codex', goal: 'Select the product' }, {
    createTransport: () => ({
      async request() {
        return responses.shift();
      },
      async close() {},
    }),
  }, {});
  try {
    await session.start();
    const result = await session.ask({ url: 'https://example.test/', snapshotText: 'A product page', history: [], step: 1 });
    assert.equal(result.attempt, 2);
    assert.deepEqual(result.usage, summedAttempts);

    const metric = createStepMetric(1);
    accumulateBridgeMetrics(metric, { usage: result.usage });
    assert.deepEqual(metric.usage, summedAttempts);
    const rows = metricsTableRows({ steps: [metric], totals: { tokenReports: 1, ...summedAttempts } });
    assert.match(rows.tokenBreakdowns[0], /미캐시 입력: 115/);
    assert.match(rows.tokenBreakdowns[0], /캐시 쓰기: 50/);
    assert.match(rows.tokenBreakdowns[0], /전체 입력: 250/);
    assert.equal(rows.totalTokenBreakdown, rows.tokenBreakdowns[0]);
  } finally {
    await session.close();
  }
});

test('retry usage retains observed totals through the bridge and MCP without trusting the budget total', async () => {
  isolateTempDir();
  for (const attempts of [
    [{ totalTokens: 10 }, null],
    [null, { totalTokens: 10 }],
    [{ totalTokens: 0 }, null],
    [{ totalTokens: 10 }, null, { totalTokens: 5 }],
    [null, null],
  ]) {
    const responses = attempts.map((usage, index) => ({
      text: index === attempts.length - 1
        ? '{"action":"right_click","ref":2}'
        : '{"action":"shell","command":"echo test"}',
      usage,
    }));
    const session = new CliSession({ backend: 'codex', goal: 'Select the product' }, {
      createTransport: () => ({
        async request() { return responses.shift(); },
        async close() {},
      }),
    }, {});
    try {
      await session.start();
      const result = await session.ask({ url: 'https://example.test/', snapshotText: 'A product page', history: [], step: 1 });
      const reported = attempts.filter((usage) => usage !== null);
      const minimum = reported.reduce((sum, usage) => sum + usage.totalTokens, 0);
      assert.equal(result.usage.incomplete, true);
      assert.equal(Object.hasOwn(result.usage, 'totalTokens'), false);
      assert.equal(result.usage.minimumTotalTokens, reported.length ? minimum : undefined);
      const metric = createStepMetric(1);
      accumulateBridgeMetrics(metric, result);
      const totals = summarizeRunMetrics([metric]);
      const mcp = formatRunResult({ ok: true, metrics: totals });
      assert.equal(mcp.totalTokens, minimum);
      assert.equal(mcp.tokenUsageStatus, reported.length ? 'partial' : 'unreported');
      assert.equal(mcp.tokenTotalReports, reported.length ? 1 : 0);
    } finally {
      await session.close();
    }
  }
});

test('a completed CLI request retains usage when aborted before its result is returned', async () => {
  isolateTempDir();
  const controller = new AbortController();
  const session = new CliSession({ backend: 'codex', goal: 'Select the product' }, {
    createTransport: () => ({
      async request() {
        controller.abort();
        return { text: '{"action":"snapshot"}', usage: firstAttempt };
      },
      async close() {},
    }),
  }, {});
  try {
    await session.start();
    await assert.rejects(session.sendTurn([{ text: 'test' }], controller.signal, undefined, {}, {}, {}), (err) => {
      assert.deepEqual(err.usage, firstAttempt);
      return true;
    });
  } finally {
    await session.close();
  }
});
