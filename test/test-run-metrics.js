import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accumulateBridgeMetrics, createStepMetric, describeTokenSuffix, formatTokenCount, metricsTableRows, summarizeRunMetrics, tokenUsageStatus } from '../extension/agent/run-metrics.js';
import { buildTurnRecord, RunHistoryStore, summarizeThread } from '../extension/history/run-history.js';
import { setLocale, t } from '../extension/shared/i18n.js';
import { BridgeClient } from '../extension/connection/bridge-client.js';
import { runConnectionDiagnostics } from '../extension/connection/connection-diagnostics.js';
import { AgentLoop, describeRunResult } from '../extension/agent/loop/agent-loop.js';
import { formatRunResult } from '../extension/mcp/mcp-panel.js';

test('partial usage survives retries, totals and history without manufacturing token counts', () => {
  const first = createStepMetric(1);
  const second = createStepMetric(2);
  accumulateBridgeMetrics(first, { usage: { inputTokens: 32, uncachedInputTokens: 25, cacheReadTokens: 5, cacheWriteTokens: 2, totalInputTokens: 32, outputTokens: 0, totalTokens: 32 } });
  accumulateBridgeMetrics(first, { usage: { inputTokens: 12, uncachedInputTokens: 7, cacheReadTokens: 2, cacheWriteTokens: 3, totalInputTokens: 12, totalTokens: 7 } });
  accumulateBridgeMetrics(second, { usage: { thinkingTokens: null } });

  assert.deepEqual(first.usage, { inputTokens: 44, uncachedInputTokens: 32, cacheReadTokens: 7, cacheWriteTokens: 5, totalInputTokens: 44, outputTokens: 0, totalTokens: 39 });
  assert.equal(second.usage, null);
  const steps = [first, second];
  const totals = summarizeRunMetrics(steps);
  assert.equal(totals.tokenReports, 1);
  assert.ok(!('thinkingTokens' in totals));
  const metrics = { steps, totals };
  const breakdown = '미캐시 입력: 32 · 캐시 읽기: 7 · 캐시 쓰기: 5 · 전체 입력: 44 · 출력: 0';
  const table = metricsTableRows(metrics);
  assert.deepEqual(table.tokenBreakdowns, [breakdown, '']);
  assert.equal(table.totalTokenBreakdown, breakdown);
  assert.deepEqual(table.body.map((row) => row.at(-1)), ['39', '–']);
  assert.equal(table.foot.at(-1), '39+');

  const record = buildTurnRecord({ metrics });
  assert.ok(!('thinkingTokens' in record.metrics.steps[0].usage));
  assert.equal(record.metrics.steps[0].usage.uncachedInputTokens, 32);
  assert.ok(!('thinkingTokens' in record.metrics.totals));
  assert.equal(second.usage, null);
});

test('MCP run results expose retries and query latency even when CLI usage is unreported', () => {
  const first = createStepMetric(1);
  const second = createStepMetric(2);
  accumulateBridgeMetrics(first, { retries: 2 });
  accumulateBridgeMetrics(first, { retries: 1 });
  accumulateBridgeMetrics(second, { retries: 2 });
  first.queryMs = 45;
  second.queryMs = 15;
  const result = formatRunResult({
    ok: false, outcome: 'stopped', metrics: summarizeRunMetrics([first, second], 105),
    agent: { backend: 'agy', model: 'example', effort: 'low' },
  });
  assert.equal(result.outcome, 'stopped');
  assert.equal(result.durationMs, 105);
  assert.equal(result.queryMs, 60);
  assert.equal(result.retries, 5);
  assert.equal(result.tokenUsageStatus, 'unreported');
  assert.equal(result.model, 'example');
  assert.equal(result.effort, 'low');
});

test('a real zero is shown and counted, but a missing total remains unavailable', () => {
  const step = createStepMetric(1);
  accumulateBridgeMetrics(step, { usage: { outputTokens: 0 } });
  const metrics = { steps: [step], totals: summarizeRunMetrics([step]) };
  const table = metricsTableRows(metrics);
  assert.equal(table.totalTokenBreakdown, '출력: 0');
  assert.equal(table.foot.at(-1), '–');
  assert.equal(summarizeThread({ turns: [{ metrics }] }).lastTurnTokens, null);

  accumulateBridgeMetrics(step, { usage: { totalTokens: 0 } });
  metrics.totals = summarizeRunMetrics([step]);
  assert.equal(metricsTableRows(metrics).foot.at(-1), '0+');
  assert.equal(summarizeThread({ turns: [{ metrics }] }).lastTurnTokens, 0);
});

test('token usage status distinguishes unreported, partial, explicit zero and complete runs', () => {
  const stepWith = (stepNumber, usage) => {
    const step = createStepMetric(stepNumber);
    if (usage) accumulateBridgeMetrics(step, { usage });
    return step;
  };
  const unreportedSteps = [stepWith(1), stepWith(2)];
  const unreported = summarizeRunMetrics(unreportedSteps);
  assert.equal(unreported.tokenUsageStatus, 'unreported');
  assert.equal(unreported.tokenReports, 0);
  assert.equal(unreported.tokenTotalReports, 0);
  assert.equal(unreported.totalTokens, undefined);
  assert.equal(describeTokenSuffix(unreported), '');
  assert.equal(metricsTableRows({ steps: unreportedSteps, totals: unreported }).foot.at(-1), '–');

  const partialSteps = [stepWith(1, { totalTokens: 10 }), stepWith(2)];
  const partial = summarizeRunMetrics(partialSteps);
  assert.equal(partial.tokenUsageStatus, 'partial');
  assert.equal(partial.tokenReports, 1);
  assert.equal(partial.tokenTotalReports, 1);
  assert.equal(partial.totalTokens, 10);
  assert.equal(describeTokenSuffix(partial), '10 토큰 이상');
  assert.equal(metricsTableRows({ steps: partialSteps, totals: partial }).foot.at(-1), '10+');

  const partialWithoutTotalSteps = [stepWith(1, { inputTokens: 5, outputTokens: 2 }), stepWith(2, { totalTokens: 7 })];
  const partialWithoutTotal = summarizeRunMetrics(partialWithoutTotalSteps);
  assert.equal(partialWithoutTotal.tokenUsageStatus, 'partial');
  assert.equal(partialWithoutTotal.tokenReports, 2);
  assert.equal(partialWithoutTotal.tokenTotalReports, 1);
  assert.equal(partialWithoutTotal.totalTokens, 7);
  assert.equal(describeTokenSuffix(partialWithoutTotal), '7 토큰 이상');

  const zeroSteps = [stepWith(1, { totalTokens: 0 }), stepWith(2, { totalTokens: 0 })];
  const zero = summarizeRunMetrics(zeroSteps);
  assert.equal(zero.tokenUsageStatus, 'zero');
  assert.equal(zero.tokenTotalReports, 2);
  assert.equal(zero.totalTokens, 0);
  assert.equal(describeTokenSuffix(zero), '0 토큰');
  assert.equal(metricsTableRows({ steps: zeroSteps, totals: zero }).foot.at(-1), '0');

  const completeSteps = [stepWith(1, { totalTokens: 10 }), stepWith(2, { totalTokens: 5 })];
  const complete = summarizeRunMetrics(completeSteps);
  assert.equal(complete.tokenUsageStatus, 'complete');
  assert.equal(complete.tokenTotalReports, 2);
  assert.equal(complete.totalTokens, 15);
  assert.equal(describeTokenSuffix(complete), '15 토큰');
  assert.equal(metricsTableRows({ steps: completeSteps, totals: complete }).foot.at(-1), '15');

  assert.equal(tokenUsageStatus({ steps: 2, tokenReports: 1, totalTokens: 9 }), 'partial');
  assert.equal(tokenUsageStatus({ steps: 2, tokenReports: 2, totalTokens: 7 }), 'partial');
  assert.equal(tokenUsageStatus({ steps: 2, tokenReports: 2, totalTokens: 0 }), 'partial');
  assert.equal(tokenUsageStatus({ totalTokens: 7 }), 'partial');
  assert.equal(tokenUsageStatus({ totalTokens: 0 }), 'partial');
  assert.equal(tokenUsageStatus({ steps: 0, tokenTotalReports: 1, totalTokens: 7 }), 'partial');
  assert.equal(tokenUsageStatus({ steps: 2, tokenTotalReports: 1, totalTokens: 9, tokenUsageStatus: 'complete' }), 'partial');
  assert.equal(tokenUsageStatus({ steps: 2, tokenTotalReports: 0, totalTokens: 9, tokenUsageStatus: 'complete' }), 'unreported');
  assert.equal(tokenUsageStatus({ tokenUsageStatus: 'complete', totalTokens: 9 }), 'complete');
  assert.equal(tokenUsageStatus({ steps: 2, tokenReports: 0 }), 'unreported');
  assert.equal(tokenUsageStatus(null), 'unreported');
});

test('retry missing usage within a step marks run as partial', () => {
  const step1 = createStepMetric(1);
  accumulateBridgeMetrics(step1, { usage: { totalTokens: 10 } });
  accumulateBridgeMetrics(step1, {});
  const step2 = createStepMetric(2);
  accumulateBridgeMetrics(step2, { usage: { totalTokens: 5 } });
  const partialAfterRetry = summarizeRunMetrics([step1, step2]);
  assert.equal(partialAfterRetry.tokenUsageStatus, 'partial');
  assert.equal(partialAfterRetry.totalTokens, 15);

  const zeroStep = createStepMetric(1);
  accumulateBridgeMetrics(zeroStep, { usage: { totalTokens: 0 } });
  accumulateBridgeMetrics(zeroStep, { usage: { inputTokens: 5 } });
  const partialAfterZeroRetry = summarizeRunMetrics([zeroStep]);
  assert.equal(partialAfterZeroRetry.tokenUsageStatus, 'partial');
  assert.equal(partialAfterZeroRetry.totalTokens, 0);
});

test('partial minimum token display floors instead of rounding up', () => {
  const cases = [
    [1550, '1.5k 토큰 이상', '1.5k+'],
    [9999, '9.9k 토큰 이상', '9.9k+'],
    [999999, '999k 토큰 이상', '999k+'],
    [1299999, '1.2M 토큰 이상', '1.2M+'],
  ];
  for (const [totalTokens, expectedSuffix, expectedCell] of cases) {
    const totals = { steps: 2, tokenReports: 1, tokenTotalReports: 1, totalTokens, tokenUsageStatus: 'partial' };
    assert.equal(describeTokenSuffix(totals), expectedSuffix);
    assert.equal(metricsTableRows({ steps: [], totals }).foot.at(-1), expectedCell);
  }
});

test('step and total token details distinguish legacy input from confirmed uncached input', () => {

  const usage = { inputTokens: 42, outputTokens: 0, thinkingTokens: 7, cacheReadTokens: 2, cacheWriteTokens: 3, totalInputTokens: 47, totalTokens: 51 };
  const uncachedUsage = { ...usage, inputTokens: 47, uncachedInputTokens: 42 };
  const metrics = {
    steps: [{ step: 1, usage }, { step: 2, usage: uncachedUsage }, { step: 3, usage: null }],
    totals: { tokenReports: 1, ...uncachedUsage },
  };
  setLocale('en');
  try {
    const rows = metricsTableRows(metrics);
    const legacy = 'Input: 42 · Cache read: 2 · Cache write: 3 · Total input: 47 · Output: 0 · Thinking: 7';
    const confirmed = 'Uncached input: 42 · Cache read: 2 · Cache write: 3 · Total input: 47 · Output: 0 · Thinking: 7';
    assert.deepEqual(rows.tokenBreakdowns, [legacy, confirmed, '']);
    assert.equal(rows.totalTokenBreakdown, confirmed);
    assert.equal(rows.foot[0], 'Total');
  } finally {
    setLocale('ko');
  }
});

test('the token budget uses totalTokens rather than uncached input alone', async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  const tab = { id: 1, windowId: 1, url: 'https://example.com', title: 'Example', active: true };
  globalThis.chrome = {
    tabs: {
      get: async () => tab,
      query: async () => [tab],
      update: async () => tab,
    },
  };
  let queryCount = 0;
  const logs = [];
  const loop = new AgentLoop({
    cdpController: {
      async takeSnapshot() {
        return { url: tab.url, title: tab.title, visibleText: 'Hello', interactiveElements: [] };
      },
    },
    isScheduled: true,
    maxTokens: 130,
    onStepLog: (log) => logs.push(log),
  });
  const result = await loop.start({
    goal: 'Budget test',
    targetTabId: tab.id,
    vision: false,
    isScheduled: true,
    maxTokens: 130,
    bridgeClient: {
      async queryAction() {
        queryCount++;
        return {
          success: true,
          action: { action: 'click', ref: 1 },
          usage: {
            inputTokens: 46, cacheReadTokens: 24, cacheWriteTokens: 30, totalInputTokens: 100,
            outputTokens: 30, totalTokens: 130,
          },
        };
      },
      stop() {},
    },
  });
  assert.equal(result.success, false);
  assert.equal(queryCount, 1);
  assert.equal(loop.totalTokens, 130);
  assert.equal(loop.stepMetrics.at(-1).usage.inputTokens, 46);
  assert.equal(loop.stepMetrics.at(-1).usage.totalTokens, 130);
  assert.equal(logs.at(-1).status, '토큰 초과');
});

test('aborted query delivers late action_result usage once without delaying abort', async () => {
  const OrigWebSocket = globalThis.WebSocket;
  const sent = [];
  let fakeWs;
  globalThis.WebSocket = class FakeWebSocket {
    static OPEN = 1;
    constructor() {
      this.readyState = 1;
      fakeWs = this;
      queueMicrotask(() => this.onopen?.());
    }
    send(raw) {
      sent.push(JSON.parse(raw));
    }
    close() {
      this.readyState = 3;
    }
  };

  try {
    const client = new BridgeClient();
    const ac = new AbortController();
    const lateResults = [];
    const queryPromise = client.queryAction(
      { goal: 'test', runId: 'run-1' },
      {
        signal: ac.signal,
        onAbortedResult: (msg) => lateResults.push(msg),
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 10));
    ac.abort('paused');
    await assert.rejects(queryPromise, (err) => err?.aborted === true);

    const queryMsg = sent.find((m) => m.type === 'query_action');
    assert.ok(queryMsg?.id);

    const latePayload = {
      type: 'action_result',
      id: queryMsg.id,
      success: false,
      aborted: true,
      usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
    };
    fakeWs.onmessage({ data: JSON.stringify(latePayload) });
    fakeWs.onmessage({ data: JSON.stringify(latePayload) });

    assert.equal(lateResults.length, 1);
    assert.deepEqual(lateResults[0].usage, { inputTokens: 120, outputTokens: 30, totalTokens: 150 });
  } finally {
    globalThis.WebSocket = OrigWebSocket;
  }
});

test('restoreStepState preserves reported usage and recordAbortedQueryMetrics avoids duplicates', () => {
  const emitted = [];
  const loop = new AgentLoop({
    onMetrics: (m) => emitted.push(m),
  });

  const backup = {
    currentStep: 0,
    stepMetricsLen: 0,
    lastSignature: '',
    lastExactSignature: '',
    stallActionKeys: [],
    consecutiveUnchangedSignatures: 0,
    consecutiveReadChunks: 0,
    repeatState: {},
    observeFailures: 0,
    observeFailureReason: '',
    lastElements: [],
    modelFrames: 0,
  };

  const reportedStep = createStepMetric(1);
  accumulateBridgeMetrics(reportedStep, { usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } });
  loop.currentStep = 1;
  loop.stepMetrics = [reportedStep];
  loop.stepMetric = reportedStep;
  loop.totalTokens = 120;

  loop.restoreStepState(backup);
  assert.equal(loop.stepMetrics.length, 1);
  assert.equal(loop.runMetrics().totalTokens, 120);

  const abortedStep = createStepMetric(2);
  const backup2 = { ...backup, currentStep: 1, stepMetricsLen: 1 };
  loop.currentStep = 2;
  loop.stepMetrics.push(abortedStep);
  loop.stepMetric = abortedStep;
  loop.restoreStepState(backup2);
  assert.equal(loop.stepMetrics.length, 1);

  loop.recordAbortedQueryMetrics(abortedStep, {
    usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 },
  });
  loop.recordAbortedQueryMetrics(abortedStep, {
    usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 },
  });

  assert.equal(loop.stepMetrics.length, 2);
  assert.equal(loop.runMetrics().totalTokens, 180);
  assert.equal(loop.totalTokens, 180);
  assert.ok(emitted.length >= 2);
});

test('aborted structured retry usage accumulates onto the prior response once', () => {
  const loop = new AgentLoop({ onMetrics() {} });
  const step = createStepMetric(1);
  accumulateBridgeMetrics(step, {
    timings: { queueMs: 4, sessionMs: 5, modelMs: 6 },
    usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
  });
  loop.stepMetrics = [step];
  loop.totalTokens = 120;
  const finalMetrics = { totalTokens: 0, tokenReports: 0 };
  loop.finalMetricsRef = finalMetrics;

  const retry = {
    id: 'req_retry',
    timings: { queueMs: 1, sessionMs: 2, modelMs: 3 },
    usage: { inputTokens: 40, outputTokens: 10, thinkingTokens: 3, totalTokens: 53 },
  };
  loop.recordAbortedQueryMetrics(step, retry);
  loop.recordAbortedQueryMetrics(step, { ...retry });

  assert.equal(loop.stepMetrics.length, 1);
  assert.equal(loop.stepMetrics[0], step);
  assert.deepEqual(step.usage, {
    inputTokens: 140,
    outputTokens: 30,
    thinkingTokens: 3,
    totalTokens: 173,
  });
  assert.equal(step.queueMs, 5);
  assert.equal(step.sessionMs, 7);
  assert.equal(step.modelMs, 9);
  assert.equal(loop.totalTokens, 173);
  assert.equal(loop.runMetrics().totalTokens, 173);
  assert.equal(loop.runMetrics().tokenReports, 1);
  assert.equal(finalMetrics.totalTokens, 173);
  assert.equal(finalMetrics.tokenReports, 1);
});

test('late retry preserves timings from a response without usage', () => {
  const loop = new AgentLoop();
  const step = createStepMetric(1);
  accumulateBridgeMetrics(step, { timings: { queueMs: 4, sessionMs: 5, modelMs: 6 } });
  loop.stepMetrics = [step];
  const retry = {
    id: 'req_retry',
    timings: { queueMs: 1, sessionMs: 2, modelMs: 3 },
    usage: { totalTokens: 53 },
  };
  loop.recordAbortedQueryMetrics(step, retry);
  loop.recordAbortedQueryMetrics(step, retry);

  const totals = loop.runMetrics();
  assert.equal(totals.queueMs, 5);
  assert.equal(totals.sessionMs, 7);
  assert.equal(totals.modelMs, 9);
  assert.equal(totals.totalTokens, 53);
});

test('aborted plan preview usage is recorded after restoring its step', async () => {
  const loop = new AgentLoop({ onConfirmPlan() {}, onMetrics() {} });
  const step = createStepMetric(1);
  loop.currentStep = 1;
  loop.stepMetric = step;
  loop.stepMetrics = [step];
  loop.isRunning = true;
  loop.runStartedAt = Date.now();
  loop.pendingAttachments = [];
  loop.lastResults = [];
  loop.pendingUserNote = '';

  let onAbortedResult;
  loop.bridgeClient = {
    queryAction(_params, { signal, onAbortedResult: callback }) {
      onAbortedResult = callback;
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { aborted: true })), { once: true });
      });
    },
  };
  loop.buildActionQuery = () => ({});

  const request = loop.requestPlanApproval({}, {}, '');
  assert.equal(loop.pause(), true);
  await request;
  loop.restoreStepState({
    currentStep: 0,
    stepMetricsLen: 0,
    lastSignature: '',
    lastExactSignature: '',
    stallActionKeys: [],
    consecutiveUnchangedSignatures: 0,
    consecutiveReadChunks: 0,
    repeatState: {},
    observeFailures: 0,
    observeFailureReason: '',
    lastElements: [],
    modelFrames: 0,
  });

  const lateResult = {
    id: 'req_plan',
    usage: { inputTokens: 60, outputTokens: 15, totalTokens: 75 },
  };
  onAbortedResult(lateResult);
  onAbortedResult(lateResult);

  assert.deepEqual(loop.stepMetrics, [step]);
  assert.deepEqual(step.usage, { inputTokens: 60, outputTokens: 15, totalTokens: 75 });
  assert.equal(loop.totalTokens, 75);
  assert.equal(loop.runMetrics().tokenReports, 1);
  assert.equal(loop.runMetrics().totalTokens, 75);
});

test('late aborted query metrics sync into final reply metrics and saved run history', async (t) => {
  const { RunHistoryStore } = await import('../extension/history/run-history.js');
  const data = {};
  let delayNextSettingsRead = false;
  const storage = {
    get: async (keys) => {
      if (delayNextSettingsRead && keys.includes('historyEnabled')) {
        delayNextSettingsRead = false;
        await new Promise((resolve) => setImmediate(resolve));
      }
      if (Array.isArray(keys)) {
        return Object.fromEntries(keys.map((k) => [k, data[k]]));
      }
      if (keys && typeof keys === 'object') {
        return Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, data[k] ?? v]));
      }
      return { [keys]: data[keys] };
    },
    set: async (entries) => Object.assign(data, entries),
    remove: async (keys) => {
      for (const k of Array.isArray(keys) ? keys : [keys]) delete data[k];
    },
  };
  const prevChrome = globalThis.chrome;
  globalThis.chrome = { storage: { local: storage } };
  const store = new RunHistoryStore();
  try {
  const startedAt = 1700000000000;
  let now = startedAt + 500;
  t.mock.method(Date, 'now', () => now);
  const thread = await store.recordTurn({
    turn: {
      goal: 'stop test',
      startedAt,
      endedAt: startedAt + 500,
      outcome: 'stopped',
      metrics: { steps: [], totals: { totalTokens: 0, tokenReports: 0 } },
    },
  });

  let emittedTotals;
  const loop = new AgentLoop({ cdpController: {}, onMetrics: ({ totals }) => { emittedTotals = totals; } });
  loop.runLoop = async () => {
    loop.runStartedAt = startedAt;
    return { success: false, outcome: 'stopped' };
  };
  const { metrics: finalMetrics } = await loop.start({});
  assert.equal(finalMetrics.durationMs, 500);
  now += 1000;
  const abortedStep = createStepMetric(1);
  loop.recordAbortedQueryMetrics(abortedStep, {
    timings: { queueMs: 4, sessionMs: 5, modelMs: 6 },
    usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
  });
  assert.equal(finalMetrics.totalTokens, 100);
  assert.equal(finalMetrics.tokenReports, 1);
  assert.equal(finalMetrics.durationMs, 500);
  assert.equal(finalMetrics.modelMs, 6);
  assert.equal(emittedTotals.durationMs, 500);

  delayNextSettingsRead = true;
  await Promise.all([
    store.updateTurnMetrics(thread.id, startedAt, {
      steps: [],
      totals: { totalTokens: 0, tokenReports: 0 },
    }),
    store.updateTurnMetrics(thread.id, startedAt, {
      steps: loop.stepMetrics,
      totals: finalMetrics,
    }),
  ]);
  const saved = await store.get(thread.id);
  assert.equal(saved.turns[0].metrics.totals.totalTokens, 100);
  assert.equal(saved.turns[0].metrics.totals.tokenReports, 1);
  assert.equal(saved.turns[0].metrics.totals.durationMs, 500);
  assert.equal(saved.turns[0].metrics.totals.modelMs, 6);
  } finally {
    globalThis.chrome = prevChrome;
  }
});

async function checkPausedQueryUsage(abortedResult, unavailableDetail) {
  const previousChrome = globalThis.chrome;
  const tab = { id: 1, windowId: 1, url: 'https://example.com', title: 'Example', active: true };
  globalThis.chrome = {
    tabs: {
      get: async () => tab,
      query: async () => [tab],
      update: async () => tab,
    },
  };
  let loop;
  let firstQueryStarted;
  const firstStarted = new Promise((resolve) => { firstQueryStarted = resolve; });
  let reportAbortedUsage;
  let queryCount = 0;
  const metricsEvents = [];
  const events = [];
  const bridgeClient = {
    queryAction(_params, { signal, onAbortedResult, onSent }) {
      onSent();
      events.push('query');
      queryCount++;
      if (queryCount > 1) {
        return Promise.resolve({
          success: true,
          action: { action: 'done', message: 'Finished' },
          usage: { outputTokens: 50, totalTokens: 50 },
        });
      }
      reportAbortedUsage = onAbortedResult;
      firstQueryStarted();
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('paused'), { aborted: true, reason: 'paused' }));
        }, { once: true });
      });
    },
  };
  loop = new AgentLoop({
    cdpController: {
      async takeSnapshot() {
        return { url: tab.url, title: tab.title, visibleText: 'Hello', interactiveElements: [] };
      },
    },
    onMetrics: (metrics) => metricsEvents.push(metrics),
    onStepLog(log) {
      if (log.action === 'budget_unavailable') events.push(log.status);
    },
    onStatusChange({ status, text }) {
      if (status === 'paused') events.push(text);
    },
    onPauseStateChange(state) {
      if (state !== 'paused') return;
      if (abortedResult && !events.includes('일시정지됨')) reportAbortedUsage(abortedResult);
      queueMicrotask(() => loop.resume());
    },
  });

  try {
    const resultPromise = loop.start({ goal: 'Test goal', targetTabId: 1, bridgeClient, vision: false, maxTokens: 200 });
    await firstStarted;
    assert.equal(loop.pause(), true);
    const result = await resultPromise;

    assert.equal(result.success, true);
    assert.deepEqual(events, unavailableDetail ? [
      'query',
      '일시정지됨',
      '예산 적용 불가',
      `토큰 예산 적용 불가: ${unavailableDetail} 예산 없이 계속하려면 재개하세요.`,
      'query',
    ] : ['query', '일시정지됨', 'query']);
    const expectedTokens = 50 + (abortedResult?.usage?.totalTokens ?? 0);
    assert.equal(result.metrics.steps, 1);
    assert.equal(result.metrics.tokenReports, 1);
    assert.equal(result.metrics.totalTokens, expectedTokens);
    const recordedSteps = metricsEvents.at(-1).steps;
    assert.equal(recordedSteps.length, 1);
    assert.equal(recordedSteps[0].step, 1);
    assert.equal(recordedSteps[0].usage.totalTokens, expectedTokens);
  } finally {
    globalThis.chrome = previousChrome;
  }
}

test('pause and resume reuses step metrics when the same step is queried again', () =>
  checkPausedQueryUsage({ id: 'paused-query', usage: { inputTokens: 100, totalTokens: 100 } }));

test('resuming a sent query without an abort result requires budget-unavailable confirmation', () =>
  checkPausedQueryUsage(undefined, 'CLI가 토큰 사용량을 보고하지 않았습니다.'));

test('resuming a sent query with partial abort usage requires budget-unavailable confirmation', () =>
  checkPausedQueryUsage({ id: 'paused-query', usage: { inputTokens: 100 } }, 'CLI가 토큰 사용량을 일부만 보고했습니다.'));

for (const { name, planTokens, decision, queries, total, success, legacyUsage } of [
  { name: 'at the budget', planTokens: 100, queries: [true], total: 100, success: false },
  { name: 'over the budget with a bare token total', planTokens: 101, queries: [true], total: 101, success: false, legacyUsage: true },
  { name: 'approved', planTokens: 60, decision: 'approve', queries: [true, false], total: 110, success: true },
  { name: 'rejected', planTokens: 60, decision: 'reject', queries: [true], total: 60, success: false },
  { name: 'paused and replanned', planTokens: 40, decision: 'pause', queries: [true, true, false], total: 130, success: true },
]) {
  test(`plan preview ${name} accounts for every reported query once`, async (t) => {
    const previousChrome = globalThis.chrome;
    t.after(() => { globalThis.chrome = previousChrome; });
    const tab = { id: 1, windowId: 1, url: 'https://example.com', title: 'Example', active: true };
    globalThis.chrome = {
      tabs: { get: async () => tab, query: async () => [tab], update: async () => tab },
    };
    const sent = [];
    const logs = [];
    const previews = [];
    let panelMetrics;
    const loop = new AgentLoop({
      cdpController: {
        async takeSnapshot() {
          return { url: tab.url, title: tab.title, visibleText: 'Hello', interactiveElements: [] };
        },
      },
      onMetrics(metrics) { panelMetrics = metrics; },
      onStepLog(log) { logs.push(log); },
      onPauseStateChange(state) {
        if (state === 'paused') queueMicrotask(() => loop.resume());
      },
    });
    const result = await loop.start({
      goal: 'Test goal',
      targetTabId: tab.id,
      vision: false,
      maxTokens: 100,
      previewPlanBeforeRun: true,
      onConfirmPlan() {
        previews.push(panelMetrics.totals.totalTokens);
        if (decision === 'pause' && previews.length === 1) {
          assert.equal(loop.pause(), true);
          return 'paused';
        }
        return decision === 'reject' ? 'reject' : 'approve';
      },
      bridgeClient: {
        async queryAction({ planOnly }) {
          sent.push(Boolean(planOnly));
          return planOnly
            ? { success: true, action: { action: 'plan', goalSummary: 'Test goal' }, ...(legacyUsage ? { tokens: planTokens } : { usage: { totalTokens: planTokens } }) }
            : { success: true, action: { action: 'done', message: 'Finished' }, usage: { totalTokens: 50 } };
        },
      },
    });
    assert.deepEqual(sent, queries);
    assert.equal(result.success, success);
    assert.deepEqual(previews, !decision ? [] : decision === 'pause' ? [planTokens, planTokens * 2] : [planTokens]);
    assert.equal(panelMetrics.totals.totalTokens, total);
    assert.equal(buildTurnRecord({ metrics: panelMetrics }).metrics.totals.totalTokens, total);
    assert.equal(result.metrics.totalTokens, total);
    if (!decision) {
      assert.equal(result.outcome, 'paused_budget');
      assert.match(result.reason, /토큰 예산\(100\)/);
      assert.ok(logs.some(({ action }) => action === 'budget'));
    }
  });
}

test('incomplete usage without cache totals pauses as budget_unavailable while preserving confirmed fields', async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  const tab = { id: 1, windowId: 1, url: 'https://example.com', title: 'Example', active: true };
  globalThis.chrome = {
    tabs: { get: async () => tab, query: async () => [tab], update: async () => tab },
  };
  const logs = [];
  let panelMetrics;
  const loop = new AgentLoop({
    cdpController: {
      async takeSnapshot() {
        return { url: tab.url, title: tab.title, visibleText: 'Hello', interactiveElements: [] };
      },
    },
    isScheduled: true,
    maxTokens: 100,
    onMetrics(metrics) { panelMetrics = metrics; },
    onStepLog(log) { logs.push(log); },
  });
  const result = await loop.start({
    goal: 'Incomplete usage test',
    targetTabId: tab.id,
    vision: false,
    isScheduled: true,
    maxTokens: 100,
    bridgeClient: {
      async queryAction() {
        return {
          success: true,
          action: { action: 'click', ref: 1 },
          usage: { inputTokens: 10, uncachedInputTokens: 10, outputTokens: 2, incomplete: true },
        };
      },
      stop() {},
    },
  });
  assert.equal(result.success, false);
  assert.equal(loop.totalTokens, 0);
  assert.ok(logs.some((log) => log.action === 'budget_unavailable' && log.reason.includes('CLI가 토큰 사용량을 일부만 보고했습니다.')));
  const table = metricsTableRows(panelMetrics);
  assert.equal(table.tokenBreakdowns[0], '미캐시 입력: 10 · 출력: 2');
  assert.equal(table.foot.at(-1), '–');
});

test('accumulateBridgeMetrics normalizes tokens, total_tokens, and incomplete usage', () => {
  const bareStep = createStepMetric(1);
  accumulateBridgeMetrics(bareStep, { tokens: 5 });
  assert.equal(bareStep.usage?.totalTokens, 5);
  assert.equal(bareStep.tokenTotalMissing, false);

  const snakeStep = createStepMetric(2);
  accumulateBridgeMetrics(snakeStep, { usage: { total_tokens: 8 } });
  assert.equal(snakeStep.usage?.totalTokens, 8);
  assert.equal(snakeStep.tokenTotalMissing, false);

  const incompleteStep = createStepMetric(3);
  accumulateBridgeMetrics(incompleteStep, { usage: { inputTokens: 4, totalTokens: 6, incomplete: true } });
  assert.equal(incompleteStep.tokenTotalMissing, true);
  assert.equal(summarizeRunMetrics([bareStep, snakeStep, incompleteStep]).tokenUsageStatus, 'partial');
});

test('AgentLoop normalizes bare tokens and total_tokens across standard runs and structured retries', async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  const tab = { id: 1, windowId: 1, url: 'https://example.com', title: 'Example', active: true };
  globalThis.chrome = {
    tabs: { get: async () => tab, query: async () => [tab], update: async () => tab },
  };

  const bareLoop = new AgentLoop({
    cdpController: {
      async takeSnapshot() {
        return { url: tab.url, title: tab.title, visibleText: 'Hello', interactiveElements: [] };
      },
    },
  });
  const bareResult = await bareLoop.start({
    goal: 'Bare tokens run',
    targetTabId: tab.id,
    vision: false,
    bridgeClient: {
      async queryAction() {
        return { success: true, action: { action: 'done', message: 'Done' }, tokens: 5 };
      },
    },
  });
  assert.equal(bareResult.success, true);
  assert.equal(bareResult.metrics.totalTokens, 5);
  assert.equal(bareResult.metrics.tokenUsageStatus, 'complete');

  let callCount = 0;
  const retryLoop = new AgentLoop({
    cdpController: {
      async takeSnapshot() {
        return { url: tab.url, title: tab.title, visibleText: 'Hello', interactiveElements: [] };
      },
    },
  });
  const retryResult = await retryLoop.start({
    goal: 'Structured retry alias run',
    targetTabId: tab.id,
    vision: false,
    resultSchema: { fields: { answer: { type: 'string', required: true } } },
    bridgeClient: {
      async queryAction() {
        callCount += 1;
        if (callCount === 1) {
          return {
            success: true,
            action: { action: 'done', message: 'invalid' },
            usage: { totalTokens: 10 },
          };
        }
        return {
          success: true,
          action: { action: 'done', data: { answer: 'ok' } },
          usage: { total_tokens: 5 },
        };
      },
    },
  });
  assert.equal(retryResult.success, true);
  assert.equal(retryResult.metrics.totalTokens, 15);
  assert.equal(retryResult.metrics.tokenUsageStatus, 'complete');
});

test('recordAbortedQueryMetrics marks missing usage from an aborted retry as partial without duplicating timings', () => {
  const loop = new AgentLoop({ onMetrics() {} });
  const step = createStepMetric(1);
  accumulateBridgeMetrics(step, {
    timings: { queueMs: 2, sessionMs: 3, modelMs: 4 },
    usage: { totalTokens: 10 },
  });
  loop.stepMetrics = [step];
  loop.totalTokens = 10;
  const finalMetrics = { ...loop.runMetrics() };
  loop.finalMetricsRef = finalMetrics;

  const missingRetry = { id: 'req_retry_missing', timings: { modelMs: 3 }, success: false };
  loop.recordAbortedQueryMetrics(step, missingRetry);
  loop.recordAbortedQueryMetrics(step, { ...missingRetry });

  assert.equal(step.tokenTotalMissing, true);
  assert.equal(step.modelMs, 7);
  assert.equal(loop.runMetrics().tokenUsageStatus, 'partial');
  assert.equal(finalMetrics.tokenUsageStatus, 'partial');
  assert.equal(finalMetrics.totalTokens, 10);
});

test('late aborted structured retry without usage updates finalMetrics and onMetrics to partial', async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  const tab = { id: 1, windowId: 1, url: 'https://example.com', title: 'Example', active: true };
  globalThis.chrome = {
    tabs: { get: async () => tab, query: async () => [tab], update: async () => tab },
  };

  let callCount = 0;
  let reportAbortedRetry;
  let retryStarted;
  const retryReady = new Promise((resolve) => { retryStarted = resolve; });
  const emittedTotals = [];
  const loop = new AgentLoop({
    cdpController: {
      async takeSnapshot() {
        return { url: tab.url, title: tab.title, visibleText: 'Hello', interactiveElements: [] };
      },
    },
    onMetrics: ({ totals }) => emittedTotals.push(totals),
  });

  const runPromise = loop.start({
    goal: 'Aborted retry missing usage',
    targetTabId: tab.id,
    vision: false,
    resultSchema: { fields: { answer: { type: 'string', required: true } } },
    bridgeClient: {
      queryAction(_params, { signal, onAbortedResult, onSent }) {
        onSent?.();
        callCount += 1;
        if (callCount === 1) {
          return Promise.resolve({
            success: true,
            action: { action: 'done', message: 'invalid' },
            usage: { totalTokens: 10 },
          });
        }
        reportAbortedRetry = onAbortedResult;
        retryStarted();
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            reject(Object.assign(new Error('stopped'), { aborted: true, outcome: 'stopped' }));
          }, { once: true });
        });
      },
    },
  });

  await retryReady;
  loop.stop();
  const result = await runPromise;
  assert.equal(result.metrics.totalTokens, 10);
  assert.equal(result.metrics.tokenUsageStatus, 'partial');
  const mcpResult = formatRunResult(describeRunResult(result));
  assert.equal(mcpResult.totalTokens, 10);
  assert.equal(mcpResult.tokenUsageStatus, 'partial');

  reportAbortedRetry({ id: 'req_late_missing', success: false, error: 'aborted' });
  assert.equal(result.metrics.totalTokens, 10);
  assert.equal(result.metrics.tokenUsageStatus, 'partial');
  assert.equal(emittedTotals.at(-1).tokenUsageStatus, 'partial');
  assert.equal(mcpResult.tokenUsageStatus, 'partial');
});

test('late aborted structured retry with usage updates partial MCP result to complete', async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  const tab = { id: 1, windowId: 1, url: 'https://example.com', title: 'Example', active: true };
  globalThis.chrome = {
    tabs: { get: async () => tab, query: async () => [tab], update: async () => tab },
  };

  let callCount = 0;
  let reportAbortedRetry;
  let retryStarted;
  const retryReady = new Promise((resolve) => { retryStarted = resolve; });
  const emittedTotals = [];
  const loop = new AgentLoop({
    cdpController: {
      async takeSnapshot() {
        return { url: tab.url, title: tab.title, visibleText: 'Hello', interactiveElements: [] };
      },
    },
    onMetrics: ({ totals }) => emittedTotals.push(totals),
  });

  const runPromise = loop.start({
    goal: 'Aborted retry with late usage',
    targetTabId: tab.id,
    vision: false,
    resultSchema: { fields: { answer: { type: 'string', required: true } } },
    bridgeClient: {
      queryAction(_params, { signal, onAbortedResult, onSent }) {
        onSent?.();
        callCount += 1;
        if (callCount === 1) {
          return Promise.resolve({
            success: true,
            action: { action: 'done', message: 'invalid' },
            usage: { totalTokens: 10 },
          });
        }
        reportAbortedRetry = onAbortedResult;
        retryStarted();
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            reject(Object.assign(new Error('stopped'), { aborted: true, outcome: 'stopped' }));
          }, { once: true });
        });
      },
    },
  });

  await retryReady;
  loop.stop();
  const result = await runPromise;
  assert.equal(result.metrics.totalTokens, 10);
  assert.equal(result.metrics.tokenUsageStatus, 'partial');
  const mcpResult = formatRunResult(describeRunResult(result));
  assert.equal(mcpResult.totalTokens, 10);
  assert.equal(mcpResult.tokenUsageStatus, 'partial');

  reportAbortedRetry({ id: 'req_late_usage', success: false, usage: { totalTokens: 5 } });
  assert.equal(result.metrics.totalTokens, 15);
  assert.equal(result.metrics.tokenUsageStatus, 'complete');
  assert.equal(tokenUsageStatus(result.metrics), 'complete');
  assert.equal(emittedTotals.at(-1).tokenUsageStatus, 'complete');
});

test('metricsTableRows marks incomplete step token cells with floored + suffix', () => {
  const missingStep = createStepMetric(1);
  accumulateBridgeMetrics(missingStep, { usage: { totalTokens: 10 } });
  accumulateBridgeMetrics(missingStep, { success: false });
  const missingTable = metricsTableRows({ steps: [missingStep], totals: summarizeRunMetrics([missingStep]) });
  assert.equal(missingTable.body[0][8], '10+');
  assert.equal(missingTable.foot[8], '10+');

  const flooredMissingStep = createStepMetric(1);
  accumulateBridgeMetrics(flooredMissingStep, { usage: { totalTokens: 1550 } });
  accumulateBridgeMetrics(flooredMissingStep, { success: false });
  const flooredMissingTable = metricsTableRows({
    steps: [flooredMissingStep],
    totals: summarizeRunMetrics([flooredMissingStep]),
  });
  assert.equal(flooredMissingTable.body[0][8], '1.5k+');
  assert.equal(flooredMissingTable.foot[8], '1.5k+');

  const pendingStep = createStepMetric(1);
  accumulateBridgeMetrics(pendingStep, { usage: { totalTokens: 1550 } });
  pendingStep.pendingTokenQueries = 1;
  const pendingTable = metricsTableRows({ steps: [pendingStep], totals: summarizeRunMetrics([pendingStep]) });
  assert.equal(pendingTable.body[0][8], '1.5k+');
  assert.equal(pendingTable.foot[8], '1.5k+');
});

function createMemoryStorage() {
  const data = {};
  return {
    storage: {
      local: {
        get: async (keys) => {
          if (keys == null) return { ...data };
          if (Array.isArray(keys)) return Object.fromEntries(keys.map((k) => [k, data[k]]));
          if (typeof keys === 'object') {
            return Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, data[k] ?? v]));
          }
          return { [keys]: data[keys] };
        },
        set: async (entries) => Object.assign(data, entries),
        remove: async (keys) => {
          for (const k of Array.isArray(keys) ? keys : [keys]) delete data[k];
        },
      },
    },
  };
}

async function diagnoseBatchTokens(historyStore, tokenBudget) {
  const result = await runConnectionDiagnostics({
    bridgeClient: { isConnected: () => true, token: 'tok' },
    connect: async () => true,
    fetchBridgeToken: async () => ({ ok: true, token: 'tok' }),
    extensionId: 'ext-1',
    checkStatus: async () => ({ available: true, authenticated: true, path: '/bin/agy', models: ['m1'] }),
    historyStore,
    backend: 'agy',
    tokenBudget,
  });
  return Object.fromEntries(result.rows().map((entry) => [entry.key, entry]));
}

test('late batch row usage updates row detail, batch total, and connection diagnostics without double-counting', async (ctx) => {
  const prevChrome = globalThis.chrome;
  ctx.after(() => { globalThis.chrome = prevChrome; });
  globalThis.chrome = createMemoryStorage();
  const store = new RunHistoryStore();
  const baseNow = 1700000000000;
  const tokenBudget = 500;
  const budgetLabel = formatTokenCount(tokenBudget);

  const child1 = await store.recordTurn({
    threadId: null,
    batchMeta: { batchId: 'b_late', rowIndex: 1, totalRows: 3, input: 'row1' },
    turn: {
      goal: 'row1',
      startedAt: baseNow,
      endedAt: baseNow + 1000,
      outcome: 'done',
      result: 'ok1',
      stepCount: 1,
      steps: [],
      metrics: { steps: [], totals: { totalTokens: 120, tokenReports: 1, tokenTotalReports: 1, steps: 1 } },
    },
    now: baseNow + 1000,
  });
  const child2StartedAt = baseNow + 1200;
  const child2 = await store.recordTurn({
    threadId: null,
    batchMeta: { batchId: 'b_late', rowIndex: 2, totalRows: 3, input: 'row2' },
    turn: {
      goal: 'row2',
      startedAt: child2StartedAt,
      endedAt: baseNow + 2000,
      outcome: 'stopped',
      result: '',
      stepCount: 1,
      steps: [],
      metrics: { steps: [], totals: { totalTokens: 0, tokenReports: 0, tokenTotalReports: 0, steps: 1 } },
    },
    now: baseNow + 2000,
  });
  const parent = await store.recordBatch({
    batchId: 'b_late',
    goal: '/run · 3',
    command: '/run',
    totalRows: 3,
    rows: [
      { index: 1, input: 'row1', status: 'done', outcome: 'done', result: 'ok1', stepCount: 1, totalTokens: 120, hasTokens: true, threadId: child1.id },
      { index: 2, input: 'row2', status: 'stopped', outcome: 'stopped', result: '', stepCount: 1, totalTokens: 0, hasTokens: false, threadId: child2.id },
      { index: 3, input: 'row3', status: 'cancelled', outcome: 'stopped', result: '', stepCount: 0, totalTokens: 0, hasTokens: false, threadId: null },
    ],
    outcome: 'stopped',
    createdAt: baseNow,
    now: baseNow + 2500,
  });

  const beforeDiag = await diagnoseBatchTokens(store, tokenBudget);
  assert.equal(beforeDiag.budget.state, 'skip');
  assert.equal(beforeDiag.budget.value, t('diag.budget.noUsage', { budget: budgetLabel }));
  assert.ok(beforeDiag.usage.value.includes('120'));

  const partialNoTotalStep = createStepMetric(1);
  accumulateBridgeMetrics(partialNoTotalStep, { usage: { inputTokens: 80, outputTokens: 20 } });
  const partialNoTotalMetrics = { steps: [partialNoTotalStep], totals: summarizeRunMetrics([partialNoTotalStep]) };
  await store.updateTurnMetrics(child2.id, child2StartedAt, partialNoTotalMetrics, baseNow + 3000);

  const afterPartialNoTotalList = await store.list();
  assert.equal(afterPartialNoTotalList[0].totalTokens, 120);
  assert.equal(afterPartialNoTotalList[0].lastTurnTokens, null);
  const afterPartialNoTotalParent = await store.get(parent.id);
  assert.equal(afterPartialNoTotalParent.batch.rows[1].hasTokens, false);
  assert.equal(afterPartialNoTotalParent.batch.rows[1].totalTokens, 0);
  assert.equal(afterPartialNoTotalParent.updatedAt, baseNow + 2500);
  const partialNoTotalDiag = await diagnoseBatchTokens(store, tokenBudget);
  assert.equal(partialNoTotalDiag.budget.state, 'skip');

  const step1 = createStepMetric(1);
  accumulateBridgeMetrics(step1, { usage: { inputTokens: 180, outputTokens: 70, totalTokens: 250 } });
  const step2 = createStepMetric(2);
  accumulateBridgeMetrics(step2, { usage: { inputTokens: 40 } });
  const latePartialMetrics = { steps: [step1, step2], totals: summarizeRunMetrics([step1, step2]) };

  await store.updateTurnMetrics(child2.id, child2StartedAt, latePartialMetrics, baseNow + 4000);
  await Promise.all([
    store.updateTurnMetrics(child2.id, child2StartedAt, latePartialMetrics, baseNow + 5000),
    store.updateTurnMetrics(child2.id, child2StartedAt, latePartialMetrics, baseNow + 6000),
  ]);

  const savedChild2 = await store.get(child2.id);
  const savedParent = await store.get(parent.id);
  const listAfterLate = await store.list();
  const diagAfterLate = await diagnoseBatchTokens(store, tokenBudget);

  assert.equal(savedChild2.turns[0].metrics.totals.totalTokens, 250);
  assert.equal(savedParent.batch.rows[1].hasTokens, true);
  assert.equal(savedParent.batch.rows[1].totalTokens, 250);
  assert.equal(savedParent.updatedAt, baseNow + 2500);
  assert.equal(listAfterLate[0].totalTokens, 370);
  assert.equal(listAfterLate[0].lastTurnTokens, 250);
  assert.equal(listAfterLate[0].durationMs, 2500);
  assert.equal(diagAfterLate.budget.state, 'skip');
  assert.equal(diagAfterLate.budget.value, '최근 수동 실행 마지막 턴 최소 250 / 현재 예산 500 토큰');
  assert.equal(diagAfterLate.usage.value, '전체 최소 370 토큰 · 중지');

  const extraStep = createStepMetric(2);
  accumulateBridgeMetrics(extraStep, { usage: { inputTokens: 150, outputTokens: 50, totalTokens: 200 } });
  const updatedMetrics = { steps: [step1, extraStep], totals: summarizeRunMetrics([step1, extraStep]) };
  await store.updateTurnMetrics(child2.id, child2StartedAt, updatedMetrics, baseNow + 7000);

  const listAfterAdd = await store.list();
  const diagAfterAdd = await diagnoseBatchTokens(store, tokenBudget);
  assert.equal(listAfterAdd[0].totalTokens, 570);
  assert.equal(listAfterAdd[0].lastTurnTokens, 450);
  assert.equal(diagAfterAdd.budget.state, 'warn');
  assert.equal(diagAfterAdd.budget.value, t('diag.budget.used', { used: '450', budget: budgetLabel }));
  assert.equal(diagAfterAdd.usage.value, '전체 570 토큰 · 중지');
});

test('recordBatch preserves child metrics updated after row completion', async (ctx) => {
  const prevChrome = globalThis.chrome;
  ctx.after(() => { globalThis.chrome = prevChrome; });
  globalThis.chrome = createMemoryStorage();
  const store = new RunHistoryStore();
  const baseNow = 1700000100000;

  const child = await store.recordTurn({
    threadId: null,
    batchMeta: { batchId: 'b_stale', rowIndex: 1, totalRows: 1, input: 'row1' },
    turn: {
      goal: 'row1',
      startedAt: baseNow,
      endedAt: baseNow + 500,
      outcome: 'done',
      result: 'ok',
      stepCount: 1,
      steps: [],
      metrics: { steps: [], totals: { totalTokens: 100, tokenReports: 1, tokenTotalReports: 1, steps: 1 } },
    },
    now: baseNow + 500,
  });

  await store.updateTurnMetrics(child.id, baseNow, {
    steps: [],
    totals: { totalTokens: 160, tokenReports: 1, tokenTotalReports: 1, steps: 2 },
  }, baseNow + 700);

  const parent = await store.recordBatch({
    batchId: 'b_stale',
    goal: '/run · 1',
    command: '/run',
    totalRows: 1,
    rows: [
      { index: 1, input: 'row1', status: 'done', outcome: 'done', result: 'ok', stepCount: 1, totalTokens: 100, hasTokens: true, threadId: child.id },
    ],
    outcome: 'done',
    createdAt: baseNow,
    now: baseNow + 1000,
  });

  const savedParent = await store.get(parent.id);
  const list = await store.list();
  assert.equal(savedParent.batch.rows[0].totalTokens, 160);
  assert.equal(list[0].totalTokens, 160);
  assert.equal(list[0].lastTurnTokens, 160);
  assert.equal(list[0].totalTokensPartial, true);
  assert.equal(list[0].lastTurnTokensPartial, true);
});

test('late token usage updates totals without changing recency order or retention baseline', async (ctx) => {
  const prevChrome = globalThis.chrome;
  ctx.after(() => { globalThis.chrome = prevChrome; });
  globalThis.chrome = createMemoryStorage();
  const store = new RunHistoryStore();
  const baseNow = 1700000200000;
  const dayMs = 86400000;
  const tokenBudget = 1000;

  const runA = await store.recordTurn({
    turn: {
      goal: 'run A',
      startedAt: baseNow,
      endedAt: baseNow + 1000,
      outcome: 'done',
      result: 'ok A',
      stepCount: 1,
      steps: [],
      metrics: { steps: [], totals: { totalTokens: 100, tokenReports: 1, tokenTotalReports: 1, steps: 1 } },
    },
    now: baseNow + 1000,
  });

  const runB = await store.recordTurn({
    turn: {
      goal: 'run B',
      startedAt: baseNow + 1500,
      endedAt: baseNow + 2000,
      outcome: 'done',
      result: 'ok B',
      stepCount: 1,
      steps: [],
      metrics: { steps: [], totals: { totalTokens: 300, tokenReports: 1, tokenTotalReports: 1, steps: 1 } },
    },
    now: baseNow + 2000,
  });

  await store.updateTurnMetrics(runA.id, baseNow, {
    steps: [],
    totals: { totalTokens: 250, tokenReports: 1, tokenTotalReports: 1, steps: 1 },
  }, baseNow + 5000);

  const savedA = await store.get(runA.id);
  const savedB = await store.get(runB.id);
  const afterLate = await store.list();
  assert.deepEqual(afterLate.map((entry) => entry.id), [runB.id, runA.id]);
  assert.equal(savedA.updatedAt, baseNow + 1000);
  assert.equal(savedB.updatedAt, baseNow + 2000);
  assert.equal(afterLate[1].updatedAt, baseNow + 1000);
  assert.equal(afterLate[1].totalTokens, 250);
  assert.equal(afterLate[1].lastTurnTokens, 250);

  const diagAfterLate = await diagnoseBatchTokens(store, tokenBudget);
  assert.ok(diagAfterLate.usage.value.includes('300'));
  assert.ok(diagAfterLate.budget.value.includes('300'));

  await globalThis.chrome.storage.local.set({ historyMaxDays: 1 });
  await store.prune(baseNow + 1000 + dayMs + 1);
  const afterPrune = await store.list();
  assert.deepEqual(afterPrune.map((entry) => entry.id), [runB.id]);

  const runC = await store.recordTurn({
    turn: {
      goal: 'run C',
      startedAt: baseNow + 5500,
      endedAt: baseNow + 6000,
      outcome: 'done',
      result: 'ok C',
      stepCount: 1,
      steps: [],
      metrics: { steps: [], totals: { totalTokens: 500, tokenReports: 1, tokenTotalReports: 1, steps: 1 } },
    },
    now: baseNow + 6000,
  });

  const afterNewRun = await store.list();
  assert.deepEqual(afterNewRun.map((entry) => entry.id), [runC.id, runB.id]);
  const diagAfterNewRun = await diagnoseBatchTokens(store, tokenBudget);
  assert.ok(diagAfterNewRun.usage.value.includes('500'));
  assert.ok(diagAfterNewRun.budget.value.includes('500'));
});

