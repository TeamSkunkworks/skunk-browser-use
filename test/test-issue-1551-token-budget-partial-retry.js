import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CliSession } from '../bridge/backends/agent-backends.js';
import { AgentLoop } from '../extension/agent/loop/agent-loop.js';
import { createStepMetric } from '../extension/agent/run-metrics.js';
import { isolateTempDir } from './test-helpers.js';

function createLoop(maxTokens = 100) {
  const stepLogs = [];
  const loop = new AgentLoop({
    goal: 'Test token budget',
    maxTokens,
    cdpController: {},
    onStepLog: (entry) => stepLogs.push(entry),
    onStatusChange: () => {},
    onMetrics: () => {},
  });
  return { loop, stepLogs };
}

test('partial retry usage reports unavailable warning while deducting confirmed tokens from remaining budget', async () => {
  isolateTempDir();
  const responses = [
    { text: '{"action":"shell","command":"echo fail"}', usage: { totalTokens: 60 } },
    { text: '{"action":"right_click","ref":2}', usage: null },
  ];
  const session = new CliSession({ backend: 'codex', goal: 'Test token budget' }, {
    createTransport: () => ({
      async request() {
        return responses.shift();
      },
      async close() {},
    }),
  }, {});

  try {
    await session.start();
    const result = await session.ask({
      url: 'https://example.test/',
      snapshotText: 'Example page',
      history: [],
      step: 1,
      remainingTokenBudget: 100,
    });

    assert.equal(result.usage.incomplete, true);
    assert.equal(Object.hasOwn(result.usage, 'totalTokens'), false);
    assert.equal(result.usage.minimumTotalTokens, 60);

    const { loop, stepLogs } = createLoop(100);
    const snapshot = { url: 'https://example.test/', title: 'Example', visibleText: 'hi', interactiveElements: [] };
    const response = { success: true, ...result };

    assert.equal(loop.queryTokenTotal(response), null);
    assert.deepEqual(loop.queryTokenAccounting(response), { confirmed: 60, complete: false });

    const unavailable = loop.recordQueryTokens(response, snapshot);
    assert.match(unavailable, /토큰 예산 적용 불가/);
    assert.equal(stepLogs.length, 1);
    assert.equal(stepLogs[0].action, 'budget_unavailable');
    assert.equal(loop.totalTokens, 60);
    assert.equal(loop.tokenBudgetReason(), '');

    const nextQuery = loop.buildActionQuery(snapshot, { consoleText: '', networkText: '' }, '', {});
    assert.equal(nextQuery.remainingTokenBudget, 40);
  } finally {
    await session.close();
  }
});

test('failed-only multi-retry query deducts confirmed tokens without double counting or inventing exact totals', async () => {
  isolateTempDir();
  const responses = [
    { text: '{"action":"shell","command":"echo 1"}', usage: { totalTokens: 60 } },
    { text: '{"action":"shell","command":"echo 2"}', usage: null },
    { text: '{"action":"shell","command":"echo 3"}', usage: { totalTokens: 15 } },
  ];
  const session = new CliSession({ backend: 'codex', goal: 'Test failed retries' }, {
    createTransport: () => ({
      async request() {
        return responses.shift();
      },
      async close() {},
    }),
  }, {});

  try {
    await session.start();
    let failedError = null;
    try {
      await session.ask({
        url: 'https://example.test/',
        snapshotText: 'Example page',
        history: [],
        step: 1,
        remainingTokenBudget: 100,
      });
    } catch (err) {
      failedError = err;
    }

    assert.ok(failedError);
    assert.equal(failedError.usage.incomplete, true);
    assert.equal(Object.hasOwn(failedError.usage, 'totalTokens'), false);
    assert.equal(failedError.usage.minimumTotalTokens, 75);
    assert.equal(failedError.reportedTokens, 75);

    const { loop, stepLogs } = createLoop(100);
    const snapshot = { url: 'https://example.test/', title: 'Example', visibleText: 'hi', interactiveElements: [] };
    const failedResponse = { success: false, error: failedError.message, usage: failedError.usage };

    const unavailable = loop.recordQueryTokens(failedResponse, snapshot);
    assert.equal(unavailable, '');
    assert.equal(stepLogs.length, 0);
    assert.equal(loop.totalTokens, 75);

    const nextQuery = loop.buildActionQuery(snapshot, { consoleText: '', networkText: '' }, '', {});
    assert.equal(nextQuery.remainingTokenBudget, 25);
  } finally {
    await session.close();
  }
});

test('confirmed partial usage reaching the budget triggers budget exhaustion', () => {
  const { loop } = createLoop(50);
  const snapshot = { url: 'https://example.test/', title: 'Example', visibleText: 'hi', interactiveElements: [] };
  loop.recordQueryTokens({
    success: true,
    usage: { minimumTotalTokens: 60, incomplete: true },
  }, snapshot);

  assert.equal(loop.totalTokens, 60);
  assert.match(loop.tokenBudgetReason(), /토큰 예산\(50\)에 도달했습니다/);
});

test('aborted and late partial usage deducts confirmed tokens without duplicate accounting', () => {
  const { loop } = createLoop(100);
  const stepMetric = createStepMetric(1);
  loop.stepMetric = stepMetric;

  const abortedMsg = { id: 'q-1', usage: { minimumTotalTokens: 35, incomplete: true } };
  loop.recordAbortedQueryMetrics(stepMetric, abortedMsg);
  loop.recordAbortedQueryMetrics(stepMetric, abortedMsg);
  assert.equal(loop.totalTokens, 35);

  loop.recordLateUsage({ minimumTotalTokens: 20, incomplete: true }, 1, 'q-2');
  assert.equal(loop.totalTokens, 55);
});
