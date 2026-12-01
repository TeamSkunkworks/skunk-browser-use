import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accumulateBridgeMetrics, applyBridgeMetrics, createStepMetric, metricsTableRows, summarizeRunMetrics } from '../extension/agent/run-metrics.js';
import { buildTurnRecord, summarizeThread } from '../extension/run-history.js';
import { setLocale } from '../extension/i18n.js';
import { BridgeClient } from '../extension/bridge-client.js';
import { AgentLoop } from '../extension/agent/agent-loop.js';

test('partial usage survives retries, totals and history without manufacturing token counts', () => {
  const first = createStepMetric(1);
  const second = createStepMetric(2);
  applyBridgeMetrics(first, { usage: { inputTokens: 25, outputTokens: 0, totalTokens: 25 } });
  accumulateBridgeMetrics(first, { usage: { inputTokens: 7, cacheReadTokens: 2, totalTokens: 7 } });
  applyBridgeMetrics(second, { usage: { thinkingTokens: null } });

  assert.deepEqual(first.usage, { inputTokens: 32, outputTokens: 0, totalTokens: 32, cacheReadTokens: 2 });
  assert.equal(second.usage, null);
  const steps = [first, second];
  const totals = summarizeRunMetrics(steps);
  assert.equal(totals.tokenReports, 1);
  assert.ok(!('thinkingTokens' in totals));
  const metrics = { steps, totals };
  const breakdown = '입력: 32 · 출력: 0 · 캐시 읽기: 2';
  const table = metricsTableRows(metrics);
  assert.deepEqual(table.tokenBreakdowns, [breakdown, '']);
  assert.equal(table.totalTokenBreakdown, breakdown);
  assert.deepEqual(table.body.map((row) => row.at(-1)), ['32', '–']);
  assert.equal(table.foot.at(-1), '32');

  const record = buildTurnRecord({ metrics });
  assert.ok(!('thinkingTokens' in record.metrics.steps[0].usage));
  assert.ok(!('thinkingTokens' in record.metrics.totals));
});

test('a real zero is shown and counted, but a missing total remains unavailable', () => {
  const step = createStepMetric(1);
  applyBridgeMetrics(step, { usage: { outputTokens: 0 } });
  const metrics = { steps: [step], totals: summarizeRunMetrics([step]) };
  const table = metricsTableRows(metrics);
  assert.equal(table.totalTokenBreakdown, '출력: 0');
  assert.equal(table.foot.at(-1), '–');
  assert.equal(summarizeThread({ turns: [{ metrics }] }).lastTurnTokens, null);

  accumulateBridgeMetrics(step, { usage: { totalTokens: 0 } });
  metrics.totals = summarizeRunMetrics([step]);
  assert.equal(metricsTableRows(metrics).foot.at(-1), '0');
  assert.equal(summarizeThread({ turns: [{ metrics }] }).lastTurnTokens, 0);
});

test('step and total token details follow the current display language', () => {
  const usage = { inputTokens: 42, outputTokens: 0, thinkingTokens: 7, cacheReadTokens: 2, totalTokens: 51 };
  const metrics = {
    steps: [{ step: 1, usage }, { step: 2, usage: null }],
    totals: { tokenReports: 1, ...usage },
  };
  setLocale('en');
  try {
    const rows = metricsTableRows(metrics);
    const expected = 'Input: 42 · Output: 0 · Thinking: 7 · Cache read: 2';
    assert.deepEqual(rows.tokenBreakdowns, [expected, '']);
    assert.equal(rows.totalTokenBreakdown, expected);
    assert.equal(rows.foot[0], 'Total');
  } finally {
    setLocale('ko');
  }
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
  applyBridgeMetrics(reportedStep, { usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } });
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
