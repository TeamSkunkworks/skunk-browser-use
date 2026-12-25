import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import timersPromises from 'node:timers/promises';
import { AgySession } from '../bridge/backends/agy-session.js';
import { PAUSE_ABORT_REASON } from '../bridge/backends/agent-process.js';
import { devLog, flushDevLog, resetDevLog, setDevLogWindowsRawWriterForTests } from '../bridge/core/dev-log.js';
import { BridgeClient } from '../extension/connection/bridge-client.js';
import { AgentLoop } from '../extension/agent/loop/agent-loop.js';

function createMockSession(runId = 'run-1') {
  const session = new AgySession({ runId });
  session.dead = false;
  session.proc = {
    stdin: {
      destroyed: false,
      write(_line, cb) {
        cb?.();
      },
    },
  };
  return session;
}

function resultLine(totalTokens, action = { type: 'done', message: 'ok' }) {
  return JSON.stringify({
    event: 'result',
    result: {
      status: 'SUCCESS',
      structured_output: { action },
      usage: { total_tokens: totalTokens },
    },
  });
}

test('paused agy query discards late action but attributes 40 then 30 tokens on resume', async () => {
  const session = createMockSession('run-1');
  const lateUsages = [];
  session.onDiscardedUsage = (usage, runId) => {
    lateUsages.push({ usage, runId });
  };

  const firstPromise = session.sendTurn([{ kind: 'message', text: 'first' }]);
  session.consumeLine(resultLine(100, { type: 'click', index: 1 }));
  const firstEvent = await firstPromise;
  assert.equal(session.readTurnUsage(firstEvent).totalTokens, 100);

  const pauseCtrl = new AbortController();
  const pausedPromise = session.sendTurn([{ kind: 'message', text: 'paused' }], pauseCtrl.signal);
  pauseCtrl.abort(PAUSE_ABORT_REASON);
  await assert.rejects(pausedPromise, { code: 'PAUSED' });

  session.consumeLine(resultLine(140, { type: 'click', index: 99 }));
  assert.equal(lateUsages.length, 1);
  assert.equal(lateUsages[0].usage.totalTokens, 40);
  assert.equal(lateUsages[0].runId, 'run-1');
  assert.equal(session.cumulativeUsage.totalTokens, 140);

  const resumedPromise = session.sendTurn([{ kind: 'message', text: 'resumed' }]);
  session.consumeLine(resultLine(170, { type: 'done', message: 'resumed-ok' }));
  const resumedEvent = await resumedPromise;
  assert.equal(resumedEvent.result.structured_output.action.message, 'resumed-ok');
  assert.equal(session.readTurnUsage(resumedEvent).totalTokens, 30);
});

test('paused agy query resolves abort immediately without late usage and attributes late usage to original run', async () => {
  const session = createMockSession('run-orig');
  const lateUsages = [];
  session.onDiscardedUsage = (usage, runId) => {
    lateUsages.push({ usage, runId });
  };

  const pauseCtrl = new AbortController();
  const pausedPromise = session.sendTurn([{ kind: 'message', text: 'paused' }], pauseCtrl.signal);
  pauseCtrl.abort(PAUSE_ABORT_REASON);
  await assert.rejects(pausedPromise, { code: 'PAUSED' });
  assert.equal(lateUsages.length, 0);

  session.runId = 'run-other';
  session.consumeLine(resultLine(40, { type: 'click', index: 2 }));
  assert.equal(lateUsages.length, 1);
  assert.equal(lateUsages[0].usage.totalTokens, 40);
  assert.equal(lateUsages[0].runId, 'run-orig');
});

test('devLog serializes usage for usage.late in both support and raw logs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devlog-late-usage-'));
  const supportPath = path.join(dir, 'dev.support.jsonl');
  const rawPath = path.join(dir, 'dev.raw.jsonl');
  const prevEnv = {
    AGY_BRIDGE_DEV: process.env.AGY_BRIDGE_DEV,
    AGY_BRIDGE_DEV_RAW: process.env.AGY_BRIDGE_DEV_RAW,
    AGY_BRIDGE_DEV_LOG: process.env.AGY_BRIDGE_DEV_LOG,
    AGY_BRIDGE_DEV_RAW_LOG: process.env.AGY_BRIDGE_DEV_RAW_LOG,
  };
  process.env.AGY_BRIDGE_DEV = '1';
  process.env.AGY_BRIDGE_DEV_RAW = '1';
  process.env.AGY_BRIDGE_DEV_LOG = supportPath;
  process.env.AGY_BRIDGE_DEV_RAW_LOG = rawPath;

  if (process.platform === 'win32') {
    setDevLogWindowsRawWriterForTests(async (file, serialized) => {
      fs.appendFileSync(file, serialized);
    });
  }
  try {
    devLog('late usage recorded', '', {
      kind: 'usage.late',
      runId: 'run-late-1',
      step: null,
      requestId: 'server_uuid_99',
      attempt: 2,
      data: { revives: 1, private: 'not for support logs' },
      usage: { inputTokens: 12, outputTokens: 28, totalTokens: 40 },
      usageUnit: 'per-turn',
      toConsole: false,
    });
    await flushDevLog();

    const supportEntries = fs.readFileSync(supportPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(supportEntries.at(-1)?.kind, 'usage.late');
    assert.equal(supportEntries.at(-1)?.step, null);
    assert.equal(supportEntries.at(-1)?.requestId, 'server_uuid_99');
    assert.equal(supportEntries.at(-1)?.attempt, 2);
    assert.deepEqual(supportEntries.at(-1)?.data, { revives: 1 });
    assert.deepEqual(supportEntries.at(-1)?.usage, { inputTokens: 12, outputTokens: 28, totalTokens: 40 });
    assert.equal(supportEntries.at(-1)?.usageUnit, 'per-turn');

    const deadline = Date.now() + 5000;
    let rawText = '';
    while (Date.now() < deadline) {
      try {
        rawText = fs.readFileSync(rawPath, 'utf8').trim();
        if (rawText) break;
      } catch {}
      await timersPromises.setTimeout(25);
    }
    const rawEntries = rawText.split('\n').map((line) => JSON.parse(line));
    assert.equal(rawEntries.at(-1)?.kind, 'usage.late');
    assert.equal(rawEntries.at(-1)?.step, null);
    assert.equal(rawEntries.at(-1)?.requestId, 'server_uuid_99');
    assert.equal(rawEntries.at(-1)?.attempt, 2);
    assert.equal(rawEntries.at(-1)?.data.revives, 1);
    assert.deepEqual(rawEntries.at(-1)?.usage, { inputTokens: 12, outputTokens: 28, totalTokens: 40 });
    assert.equal(rawEntries.at(-1)?.usageUnit, 'per-turn');
  } finally {
    await flushDevLog();
    setDevLogWindowsRawWriterForTests(null);
    resetDevLog();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
});

test('BridgeClient forwards late_usage messages to onLateUsage', async () => {
  const OriginalWebSocket = globalThis.WebSocket;
  let createdSocket = null;
  globalThis.WebSocket = class MockWebSocket {
    constructor() {
      createdSocket = this;
      this.readyState = 1;
      queueMicrotask(() => this.onopen?.());
    }
    close() {}
  };

  try {
    const client = new BridgeClient();
    const received = [];
    client.onLateUsage = (msg) => received.push(msg);
    await client.connect();
    createdSocket.onmessage({
      data: JSON.stringify({
        type: 'late_usage',
        runId: 'run-orig',
        usage: { totalTokens: 40 },
      }),
    });
    assert.deepEqual(received, [{
      type: 'late_usage',
      runId: 'run-orig',
      usage: { totalTokens: 40 },
    }]);
  } finally {
    globalThis.WebSocket = OriginalWebSocket;
  }
});

test('AgentLoop.recordLateUsage updates stepMetrics, totalTokens, finalMetricsRef, and emits metrics', () => {
  const emitted = [];
  const loop = new AgentLoop({
    onMetrics: (metrics) => emitted.push(metrics),
  });
  loop.currentStep = 1;
  loop.totalTokens = 100;
  loop.stepMetrics = [{ step: 1, usage: { totalTokens: 100 }, queueMs: 0, sessionMs: 0, modelMs: 0, toolMs: 0 }];
  loop.finalMetricsRef = {};

  loop.recordLateUsage({ totalTokens: 40 });

  assert.equal(loop.totalTokens, 140);
  assert.equal(loop.stepMetrics[0].usage.totalTokens, 140);
  assert.equal(loop.finalMetricsRef.totalTokens, 140);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].totals.totalTokens, 140);
});

test('aborted sendTurn invokes pre-registered onDiscardedUsage even when discarded result arrives before stdin write finishes', async () => {
  const session = new AgySession({ runId: 'run-delayed' });
  session.dead = false;
  let finishWrite = null;
  session.proc = {
    stdin: {
      destroyed: false,
      write(_line, cb) {
        finishWrite = cb;
      },
    },
  };
  const lateUsages = [];
  session.onDiscardedUsage = (usage, runId, step) => {
    lateUsages.push({ usage, runId, step });
  };

  const pauseCtrl = new AbortController();
  const pausedPromise = session.sendTurn(
    [{ kind: 'message', text: 'paused' }],
    pauseCtrl.signal,
    null,
    { runId: 'run-delayed', step: 3 },
  );
  pauseCtrl.abort(PAUSE_ABORT_REASON);

  session.consumeLine(resultLine(45, { type: 'click', index: 5 }));
  assert.equal(lateUsages.length, 1);
  assert.equal(lateUsages[0].usage.totalTokens, 45);
  assert.equal(lateUsages[0].runId, 'run-delayed');
  assert.equal(lateUsages[0].step, 3);

  finishWrite?.();
  await assert.rejects(pausedPromise, { code: 'PAUSED' });
});

test('AgentLoop.recordLateUsage attributes late usage to original step even when next step is active', () => {
  const emitted = [];
  const loop = new AgentLoop({
    onMetrics: (metrics) => emitted.push(metrics),
  });
  const step1 = { step: 1, usage: { totalTokens: 100 }, queueMs: 0, sessionMs: 0, modelMs: 0, toolMs: 0 };
  const step2 = { step: 2, usage: { totalTokens: 20 }, queueMs: 0, sessionMs: 0, modelMs: 0, toolMs: 0 };
  loop.currentStep = 2;
  loop.totalTokens = 120;
  loop.stepMetric = step2;
  loop.stepMetrics = [step1, step2];
  loop.finalMetricsRef = {};

  loop.recordLateUsage({ totalTokens: 40 }, 1);

  assert.equal(loop.totalTokens, 160);
  assert.equal(step1.usage.totalTokens, 140);
  assert.equal(step2.usage.totalTokens, 20);
  assert.equal(loop.finalMetricsRef.totalTokens, 160);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].totals.totalTokens, 160);
});

test('AgentLoop.recordLateUsage updates tracked query response so pauseAfterQuery resumes without unmetered prompt', async () => {
  let confirmCalls = 0;
  const loop = new AgentLoop({
    maxTokens: 1000,
    onConfirmUnmetered: async () => {
      confirmCalls += 1;
      return false;
    },
  });
  loop.currentStep = 2;
  loop.stepMetric = { step: 2, usage: null, queueMs: 0, sessionMs: 0, modelMs: 0, toolMs: 0 };
  loop.stepMetrics = [loop.stepMetric];

  const query = loop.trackQueryAbort(new AbortController().signal);
  query.options.onSent('req_late_1');
  query.options.onAbortedResult({ usage: { inputTokens: 10, incomplete: true } });

  loop.enterPause = async () => {
    loop.recordLateUsage({ totalTokens: 55 }, 2, 'req_late_1');
  };

  const unavailable = await loop.pauseAfterQuery(null, query);
  assert.equal(unavailable, '');
  assert.equal(confirmCalls, 0);
  assert.equal(loop.queryTokenTotal(query.response), 55);
  assert.equal(loop.totalTokens, 55);
});

for (const abortedResult of ['before', 'after', 'never']) {
  test(`late complete usage settles finalized metrics when aborted result arrives ${abortedResult}`, () => {
    const loop = new AgentLoop();
    loop.currentStep = 1;
    const metric = loop.stepMetric = {
      step: 1, usage: { totalTokens: 10 }, queueMs: 0, sessionMs: 0, modelMs: 0,
    };
    loop.stepMetrics = [metric];
    loop.totalTokens = 10;
    const query = loop.trackQueryAbort(new AbortController().signal);
    query.options.onSent('paused');
    const abortResult = () => query.options.onAbortedResult({ id: 'paused', usage: { incomplete: true } });
    if (abortedResult === 'before') abortResult();
    const finalMetrics = loop.finalMetricsRef = loop.runMetrics();
    assert.equal(finalMetrics.tokenUsageStatus, 'partial');

    loop.recordLateUsage({ totalTokens: 45 }, 1, 'paused');
    if (abortedResult === 'after') abortResult();

    assert.equal(loop.totalTokens, 55);
    assert.equal(metric.pendingTokenQueries, 0);
    assert.equal(loop.queryTokenTotal(query.response), 45);
    assert.equal(finalMetrics.totalTokens, 55);
    assert.equal(finalMetrics.tokenUsageStatus, 'complete');
    assert.equal(Object.hasOwn(finalMetrics, 'tokenTotalIncomplete'), false);
  });
}

for (const abortedResult of ['before', 'after', 'never']) {
  test(`completed run accepts late usage for the original query when aborted result arrives ${abortedResult}`, () => {
    const metrics = [];
    const loop = new AgentLoop({ onMetrics: ({ totals }) => metrics.push(totals) });
    loop.currentStep = 1;
    loop.stepMetric = { step: 1, usage: { totalTokens: 10 }, queueMs: 0, sessionMs: 0, modelMs: 0 };
    loop.stepMetrics.push(loop.stepMetric);
    const query = loop.trackQueryAbort(new AbortController().signal);
    query.options.onSent('original');
    const abortResult = () => query.options.onAbortedResult({ id: 'original', usage: { incomplete: true } });
    if (abortedResult === 'before') abortResult();

    loop.currentStep = 2;
    loop.stepMetric = { step: 2, usage: { totalTokens: 20 }, queueMs: 0, sessionMs: 0, modelMs: 0 };
    loop.stepMetrics.push(loop.stepMetric);
    const finalMetrics = loop.finalMetricsRef = loop.runMetrics();
    assert.equal(finalMetrics.tokenUsageStatus, 'partial');

    const record = loop.createLateUsageHandler();
    record({ totalTokens: 40 }, 2, 'original');
    if (abortedResult === 'after') abortResult();

    assert.deepEqual(loop.stepMetrics.map((metric) => metric.usage.totalTokens), [50, 20]);
    assert.equal(finalMetrics.totalTokens, 70);
    assert.equal(finalMetrics.tokenUsageStatus, 'complete');
    assert.equal(metrics.at(-1).totalTokens, 70);
  });
}

test('late usage only clears the missing report for its own query', () => {
  const loop = new AgentLoop();
  loop.currentStep = 1;
  const metric = loop.stepMetric = { step: 1, usage: null, queueMs: 0, sessionMs: 0, modelMs: 0 };
  loop.stepMetrics = [metric];
  for (const id of ['first', 'second']) {
    const query = loop.trackQueryAbort(new AbortController().signal);
    query.options.onSent(id);
    query.options.onAbortedResult({ id, usage: { incomplete: true } });
  }
  loop.finalMetricsRef = loop.runMetrics();

  loop.recordLateUsage({ totalTokens: 30 }, 1, 'second');
  assert.equal(loop.finalMetricsRef.tokenUsageStatus, 'partial');
  loop.recordLateUsage({ totalTokens: 25 }, 1, 'first');
  assert.equal(loop.finalMetricsRef.tokenUsageStatus, 'complete');
  assert.equal(loop.finalMetricsRef.totalTokens, 55);
});

test('AgySession.ask preserves client queryId separately from server requestId for late_usage', async () => {
  const session = new AgySession({ runId: 'run_client_id' });
  session.proc = { exitCode: null, stdin: { writable: true } };
  session.writeMessage = () => Promise.resolve();

  let confirmCalls = 0;
  const loop = new AgentLoop({
    maxTokens: 1000,
    onConfirmUnmetered: async () => {
      confirmCalls += 1;
      return false;
    },
  });
  loop.currentStep = 2;
  loop.stepMetric = { step: 2, usage: null, queueMs: 0, sessionMs: 0, modelMs: 0, toolMs: 0 };
  loop.stepMetrics = [loop.stepMetric];

  const query = loop.trackQueryAbort(new AbortController().signal);
  query.options.onSent('ws_req_42');
  query.options.onAbortedResult({ usage: { inputTokens: 10, incomplete: true } });

  let forwardedPayload = null;
  const client = new BridgeClient();
  client.onLateUsage = (payload) => {
    forwardedPayload = payload;
    loop.recordLateUsage(payload.usage, payload.step, payload.queryId);
  };

  let discardedOrigin;
  session.onDiscardedUsage = (usage, runId, step, queryId, origin) => {
    discardedOrigin = origin;
    client.onLateUsage({
      type: 'late_usage',
      runId,
      step,
      queryId,
      usage,
    });
  };

  const ac = new AbortController();
  const askPromise = session.ask(
    {
      id: 'ws_req_42',
      requestId: 'server_uuid_99',
      step: 2,
      runId: 'run_client_id',
      url: 'https://example.com',
      goal: 'test',
    },
    ac.signal,
    { revives: 1 },
  );
  await timersPromises.setTimeout(0);
  ac.abort(PAUSE_ABORT_REASON);
  await assert.rejects(askPromise, { code: 'PAUSED' });

  session.consumeLine(resultLine(45, { type: 'done', message: 'ok' }));

  assert.equal(forwardedPayload?.queryId, 'ws_req_42');
  assert.equal(forwardedPayload?.step, 2);
  assert.equal(discardedOrigin?.requestId, 'server_uuid_99');
  assert.equal(discardedOrigin?.attempt, 1);
  assert.equal(discardedOrigin?.revives, 1);
  const unavailable = await loop.pauseAfterQuery(null, query);
  assert.equal(unavailable, '');
  assert.equal(confirmCalls, 0);
  assert.equal(loop.queryTokenTotal(query.response), 45);
});
