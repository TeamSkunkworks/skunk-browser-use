import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { devLog, flushDevLog, resetDevLog } from '../bridge/core/dev-log.js';
import { formatSummary, summarize } from '../scripts/summarize-dev-log.js';
import { AgentLoop } from '../extension/agent/loop/agent-loop.js';
import { BridgeClient } from '../extension/connection/bridge-client.js';
import { wsAuth } from './test-helpers.js';

process.env.AGY_BRIDGE_TOKEN ||= `agy-test-token-${process.pid}`;
const { closeAllSessions, startBridge } = await import('../bridge/server.js');

const script = path.resolve(import.meta.dirname, '..', 'scripts', 'summarize-dev-log.js');
const SECRET = 'SECRET_VALUE_1632';
const ts = (seconds) => new Date(Date.UTC(2026, 9, 18, 0, 0, seconds)).toISOString();
const line = (event) => JSON.stringify({ text: SECRET, ...event });
const query = (runId, requestId, kind, seconds, data, step = 1) => line({
  ts: ts(seconds), runId, requestId, kind, step, attempt: 1, ...(data ? { data } : {}),
});
const attempt = (runId, requestId, seconds, step = 1) => line({
  ts: ts(seconds), runId, requestId, kind: 'query.attempt', step, attempt: 1,
  backend: 'codex', model: 'gpt-5.4',
  usage: { totalTokens: 10, totalInputTokens: 10, inputTokens: 10, cacheWriteTokens: 0, outputTokens: 0, thinkingTokens: 0 },
  data: { revives: 0, success: true },
});
const runEnd = (runId, seconds, { step, ...data }) => line({
  ts: ts(seconds), runId, kind: 'run.end', step, data,
});

test('run usage separates bridge done acceptance from the panel final outcome', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-run-end-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'dev.jsonl');
  const lines = [
    query('normal', 'normal-q', 'query.start', 0, { phase: 'action' }, 2),
    attempt('normal', 'normal-q', 1, 2),
    query('normal', 'normal-q', 'query.result', 2, { success: true, done: true }, 2),
    line({ ts: ts(30), runId: 'normal', kind: 'run.end', data: { connectionLost: true } }),
    line({ ts: ts(40), runId: 'normal', kind: 'run.end', data: { outcome: 'done', steps: 2, endedAt: Date.parse(ts(10)) } }),
    line({ ts: ts(50), runId: 'normal', kind: 'run.end', data: { connectionLost: true } }),
    query('correction-stopped', 'first-done', 'query.start', 0, { phase: 'action' }, 3),
    attempt('correction-stopped', 'first-done', 1, 3),
    query('correction-stopped', 'first-done', 'query.result', 2, { success: true, done: true }, 3),
    query('correction-stopped', 'correction-q', 'query.start', 5, { phase: 'correction' }, 3),
    attempt('correction-stopped', 'correction-q', 6, 3),
    query('correction-stopped', 'correction-q', 'query.result', 7, { success: false }, 3),
    runEnd('correction-stopped', 8, { outcome: 'stopped', steps: 3, step: 3 }),
    query('limit', 'limit-q', 'query.start', 0, { phase: 'action' }, 1),
    attempt('limit', 'limit-q', 1, 1),
    query('limit', 'limit-q', 'query.result', 2, { success: true, done: false }, 1),
    runEnd('limit', 4, { outcome: 'paused_steps', steps: 1, step: 1 }),
    runEnd('no-query', 3, { outcome: 'needs_confirm', steps: 0, step: 0 }),
    runEnd('incomplete', 3, { outcome: 'incomplete', steps: 1, step: 1 }),
    query('failure', 'failure-q', 'query.start', 0, { phase: 'action' }, 1),
    query('failure', 'failure-q', 'query.result', 1, { success: false }, 1),
    runEnd('failure', 2, { outcome: 'error', steps: 1, step: 1, preQueryFailure: { stage: 'setup', code: 'unknown' } }),
    query('disconnected', 'disconnected-q', 'query.start', 0, { phase: 'action' }, 1),
    attempt('disconnected', 'disconnected-q', 1, 1),
    query('disconnected', 'disconnected-q', 'query.result', 2, { success: true, done: true }, 1),
    line({ ts: ts(5), runId: 'disconnected', kind: 'run.end', data: { connectionLost: true } }),
  ];
  fs.writeFileSync(file, lines.join('\n') + '\n');
  const output = execFileSync(process.execPath, [script, file, '--run-usage'], { encoding: 'utf8' });
  assert.match(output, /브리지 done 수락률: 42\.9% \(3\/7\)/);
  assert.match(output, /패널 최종 상태: 완료 1건, 중지 1건, 상한 1건, 확인 필요 1건, 실패 1건, 미완료 1건, 미확인 0건, 연결 상실 1건/);
  assert.match(output, /브라우저 실제 결과를 검증한 성공도 아닙니다/);
  assert.match(output, /^"normal" \| 예 \| 완료\(done\) \| 2 \| 2026-10-18T00:00:10\.000Z \| 100\.0% \(1\/1\)/m);
  assert.match(output, /^"correction-stopped" \| 예 \| 중지\(stopped\) \| 3 \| 2026-10-18T00:00:08\.000Z \| 50\.0% \(1\/2\)/m);
  assert.match(output, /^"limit" \| 아니요 \| 상한\(paused_steps\) \| 1 \|/m);
  assert.match(output, /^"no-query" \| 아니요 \| 확인 필요\(needs_confirm\) \| 0 \| 2026-10-18T00:00:03\.000Z \| N\/A \| 0 \| 0 \| 0$/m);
  assert.match(output, /^"incomplete" \| 아니요 \| 미완료\(incomplete\) \| 1 \|/m);
  assert.match(output, /^"failure" \| 아니요 \| 실패\(error\) \| 1 \|/m);
  assert.doesNotMatch(output, /첫 모델 질의 전 실패/);
  assert.match(output, /^"disconnected" \| 예 \| 연결 상실 \| N\/A \| N\/A \| 100\.0% \(1\/1\)/m);
  assert.doesNotMatch(output, new RegExp(SECRET));
});

test('run usage shows N/A for the step count when the panel did not report it', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-run-end-steps-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'dev.jsonl');
  const lines = [
    query('resumed-disconnected', 'disconnected-q', 'query.start', 0, { phase: 'action' }, 42),
    attempt('resumed-disconnected', 'disconnected-q', 1, 42),
    query('resumed-disconnected', 'disconnected-q', 'query.result', 2, { success: true, done: false }, 42),
    query('resumed-legacy', 'legacy-q', 'query.start', 0, { phase: 'action' }, 42),
    attempt('resumed-legacy', 'legacy-q', 1, 42),
    query('resumed-legacy', 'legacy-q', 'query.result', 2, { success: true, done: true }, 42),
    runEnd('resumed-legacy', 5, { outcome: 'done', step: 42 }),
    query('resumed-panel', 'panel-q', 'query.start', 0, { phase: 'action' }, 42),
    attempt('resumed-panel', 'panel-q', 1, 42),
    query('resumed-panel', 'panel-q', 'query.result', 2, { success: true, done: true }, 42),
    runEnd('resumed-panel', 6, { outcome: 'done', steps: 2, step: 42 }),
  ];
  fs.writeFileSync(file, lines.join('\n') + '\n');
  const output = execFileSync(process.execPath, [script, file, '--run-usage'], { encoding: 'utf8' });
  assert.match(output, /^"resumed-disconnected" \| 아니요 \| 미확인 \| N\/A \| N\/A \| 100\.0% \(1\/1\)/m);
  assert.match(output, /^"resumed-legacy" \| 예 \| 완료\(done\) \| N\/A \| 2026-10-18T00:00:05\.000Z \|/m);
  assert.match(output, /^"resumed-panel" \| 예 \| 완료\(done\) \| 2 \| 2026-10-18T00:00:06\.000Z \|/m);
  assert.doesNotMatch(output, /\| 42 \|/);
});

test('run.end events do not change the first-attempt latency table', async () => {
  const base = [
    line({ ts: ts(0), runId: 'run', step: 1, kind: 'stdin.observation', attempt: 1 }),
    line({ ts: ts(2), runId: 'run', step: 1, kind: 'action', attempt: 1, data: { action: 'click' } }),
  ];
  const before = await summarize(base);
  const after = await summarize([...base, runEnd('run', 5, { outcome: 'done', steps: 1, step: 1 })]);
  assert.equal(formatSummary(after), formatSummary(before));
});

test('support log records run.end outcome and steps without raw text', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-run-end-support-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'dev.jsonl');
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_LOG: file };
  resetDevLog();
  try {
    devLog({ kind: 'run.end', runId: 'run-1632', step: 2, data: { outcome: 'done', steps: 2, reason: SECRET, text: SECRET }, toConsole: false }, SECRET, undefined, env);
    devLog({ kind: 'run.end', runId: 'run-bad', step: 1, data: { outcome: SECRET, steps: '3', extra: SECRET }, toConsole: false }, SECRET, undefined, env);
    devLog({ kind: 'run.end', runId: 'run-unknown', data: { outcome: 'error', preQueryFailure: { stage: 'tab_lookup', code: SECRET, url: `https://example.com/${SECRET}` } }, toConsole: false }, SECRET, undefined, env);
    devLog({ kind: 'run.end', runId: 'run-bad-stage', data: { outcome: 'error', preQueryFailure: { stage: SECRET, code: 'tab_not_found' } }, toConsole: false }, SECRET, undefined, env);
    await flushDevLog();
    const text = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(text, new RegExp(SECRET));
    const events = text.trim().split('\n').map((entry) => JSON.parse(entry));
    assert.equal(events[0].kind, 'run.end');
    assert.equal(events[0].runId, 'run-1632');
    assert.ok(Number.isFinite(Date.parse(events[0].ts)));
    assert.deepEqual(events[0].data, { outcome: 'done', steps: 2 });
    assert.equal(events[1].data, undefined);
    assert.deepEqual(events[2].data, { outcome: 'error', preQueryFailure: { stage: 'tab_lookup', code: 'unknown' } });
    assert.deepEqual(events[3].data, { outcome: 'error' });
  } finally {
    resetDevLog();
  }
});

const fakeCdp = {
  async beginSession() { return 'token'; },
  async endSession() {},
  async takeSnapshot() {
    return { url: 'https://example.com', title: 'Ex', visibleText: 'hi', interactiveElements: [] };
  },
  async waitForSettle() {},
};

function withChrome(fn) {
  const previous = globalThis.chrome;
  const store = {};
  globalThis.chrome = {
    storage: {
      local: {
        async get(keys) {
          return Object.fromEntries([keys].flat().filter((key) => key in store).map((key) => [key, structuredClone(store[key])]));
        },
        async set(items) { Object.assign(store, structuredClone(items)); },
        async remove(keys) { for (const key of [keys].flat()) delete store[key]; },
        async clear() { for (const key of Object.keys(store)) delete store[key]; },
      },
    },
    tabs: {
      get: async (id) => ({ id, url: 'https://example.com', title: 'Ex' }),
      query: async () => [{ id: 1, url: 'https://example.com', active: true }],
    },
    tabGroups: {
      get: async () => ({ id: 1 }),
      update: async () => {},
    },
  };
  return Promise.resolve()
    .then(fn)
    .finally(() => { globalThis.chrome = previous; });
}

test('agent loop reports the panel outcome to the bridge on done, correction stop, stop without queries, and failure', async () => {
  await withChrome(async () => {
    const ended = [];
    let queries = 0;
    const doneLoop = new AgentLoop({ cdpController: fakeCdp, onStepLog() {}, onStatusChange() {} });
    const doneResult = await doneLoop.start({
      goal: 'finish', targetTabId: 1, runId: 'run-done-1632',
      bridgeClient: {
        endRun(runId, info) { ended.push({ runId, ...info }); },
        async queryAction() { queries++; return { success: true, action: { action: 'done', message: 'ok' } }; },
      },
    });
    assert.equal(doneResult.success, true);
    assert.equal(queries, 1);
    assert.deepEqual(ended, [{ runId: 'run-done-1632', outcome: 'done', step: 1, steps: 1 }]);

    let correctionLoop;
    let correctionQueries = 0;
    const correctionEnded = [];
    const correctionClient = {
      endRun(runId, info) { correctionEnded.push({ runId, ...info }); },
      async queryAction() {
        correctionQueries++;
        if (correctionQueries === 1) return { success: true, action: { action: 'done', message: { title: 123 } } };
        correctionLoop.stop();
        return { success: true, action: { action: 'done', message: '{"title":"ok"}' } };
      },
    };
    correctionLoop = new AgentLoop({ cdpController: fakeCdp, onStepLog() {}, onStatusChange() {} });
    const correctionResult = await correctionLoop.start({
      goal: 'Extract title', targetTabId: 1, runId: 'run-correction-1632',
      resultSchema: { fields: { title: { type: 'string', required: true } } },
      bridgeClient: correctionClient,
    });
    assert.equal(correctionQueries, 2);
    assert.equal(correctionResult.success, false);
    assert.equal(correctionResult.outcome, 'stopped');
    assert.deepEqual(correctionEnded, [{ runId: 'run-correction-1632', outcome: 'stopped', step: 1, steps: 1 }]);

    let stoppedQueries = 0;
    const stoppedEnded = [];
    const stoppedLoop = new AgentLoop({ cdpController: fakeCdp, onStepLog() {}, onStatusChange() {} });
    const stoppedResult = await stoppedLoop.start({
      goal: 'stopped before execution', targetTabId: 1, runId: 'run-stopped-1632',
      onStarted: () => stoppedLoop.stop(),
      bridgeClient: {
        endRun(runId, info) { stoppedEnded.push({ runId, ...info }); },
        async queryAction() { stoppedQueries++; return { success: true, action: { action: 'done', message: 'ok' } }; },
      },
    });
    assert.equal(stoppedQueries, 0);
    assert.equal(stoppedResult.success, false);
    assert.equal(stoppedResult.outcome, 'stopped');
    assert.deepEqual(stoppedEnded, [{ runId: 'run-stopped-1632', outcome: 'stopped', step: 0, steps: 0 }]);

    const failureEnded = [];
    const failureLoop = new AgentLoop({ cdpController: fakeCdp, onStepLog() {}, onStatusChange() {} });
    const failureResult = await failureLoop.start({
      goal: 'fail', targetTabId: 1, runId: 'run-failure-1632',
      bridgeClient: {
        endRun(runId, info) { failureEnded.push({ runId, ...info }); },
        async queryAction() { return { success: false, error: 'boom' }; },
      },
    });
    assert.equal(failureResult.success, false);
    assert.equal(failureResult.outcome, 'error');
    assert.deepEqual(failureEnded, [{ runId: 'run-failure-1632', outcome: 'error', step: 1, steps: 1 }]);
  });
});

test('client resends only unacknowledged run metadata to the same endpoint', async (t) => {
  const sockets = [];
  const originalWebSocket = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = originalWebSocket; });
  globalThis.WebSocket = class {
    static OPEN = 1;
    readyState = 0;
    sent = [];
    failSend = false;
    constructor() { sockets.push(this); }
    send(raw) {
      if (this.failSend) throw new Error('send failed');
      this.sent.push(JSON.parse(raw));
    }
    open() { this.readyState = 1; this.onopen(); }
    close() { this.readyState = 3; this.onclose?.(); }
    receive(data) { this.onmessage({ data: JSON.stringify(data) }); }
  };
  const client = new BridgeClient();
  async function connect() {
    const connected = client.connect();
    const socket = sockets.at(-1);
    socket.open();
    await connected;
    return socket;
  }

  const first = await connect();
  first.failSend = true;
  client.endRun('failed-send', { outcome: 'stopped' });
  first.close();
  const earliest = Date.now();
  client.endRun('offline', {
    outcome: 'error', step: 3, steps: 2, goal: SECRET, command: SECRET,
    preQueryFailure: { stage: 'setup', code: 'unknown', message: SECRET },
  });
  client.endRun('offline', { outcome: 'done' });

  const endRuns = (socket) => socket.sent.filter((message) => message.type === 'end_run');
  const second = await connect();
  const secondEndRuns = endRuns(second);
  const [failedSend, offline] = secondEndRuns;
  assert.equal(secondEndRuns.length, 2);
  assert.equal(failedSend.runId, 'failed-send');
  assert.equal(failedSend.outcome, 'stopped');
  assert.notEqual(failedSend.endId, offline.endId);
  assert.match(offline.endId, /^[\da-f-]{36}$/i);
  assert.ok(offline.endedAt >= earliest && offline.endedAt <= Date.now());
  assert.deepEqual(offline, {
    type: 'end_run', runId: 'offline', endId: offline.endId, endedAt: offline.endedAt, outcome: 'error', step: 3, steps: 2,
    preQueryFailure: { stage: 'setup', code: 'unknown' },
  });
  second.receive({ type: 'end_run_ack', runId: 'failed-send' });
  second.close();

  const third = await connect();
  assert.deepEqual(endRuns(third), [offline]);
  third.receive({ type: 'end_run_ack', runId: 'offline' });
  third.close();
  const fourth = await connect();
  assert.deepEqual(endRuns(fourth), []);
  fourth.close();
  client.endRun('old-endpoint', { outcome: 'done' });
  client.setPort(8766);
  assert.deepEqual(endRuns(await connect()), []);
});

test('bridge records late run ends once and preserves private-safe pre-query failure diagnostics', { timeout: 10000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-run-end-bridge-'));
  const file = path.join(dir, 'dev.jsonl');
  const previous = {
    AGY_BRIDGE_DEV: process.env.AGY_BRIDGE_DEV,
    AGY_BRIDGE_DEV_LOG: process.env.AGY_BRIDGE_DEV_LOG,
    AGY_BRIDGE_DEV_RAW: process.env.AGY_BRIDGE_DEV_RAW,
  };
  process.env.AGY_BRIDGE_DEV = '1';
  process.env.AGY_BRIDGE_DEV_LOG = file;
  delete process.env.AGY_BRIDGE_DEV_RAW;
  resetDevLog();
  const readEvents = () => {
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
      .map((entry) => JSON.parse(entry));
  };
  let bridge;
  let ws;
  t.after(async () => {
    ws?.terminate();
    await closeAllSessions();
    if (bridge) await new Promise((resolve) => bridge.server.close(resolve));
    resetDevLog();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  bridge = await startBridge(0);
  async function open() {
    ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/`, wsAuth(bridge.token));
    await once(ws, 'open');
  }
  async function exchange(message) {
    const response = once(ws, 'message');
    ws.send(JSON.stringify(message));
    const [raw] = await response;
    return JSON.parse(raw.toString());
  }
  async function disconnect() {
    const closed = once(ws, 'close');
    ws.close();
    await closed;
  }
  await open();
  for (const runId of ['bridge-run', 'panel-closed']) {
    const result = await exchange({ type: 'query_action', id: `q-${runId}`, backend: 'agy', runId, attachments: [{}] });
    assert.equal(result.type, 'action_result');
    assert.equal(result.success, false);
  }
  await disconnect();

  const end = { type: 'end_run', runId: 'bridge-run', outcome: 'stopped', endedAt: Date.now(), step: 3, steps: 3, reason: SECRET, text: SECRET };
  const ack = { type: 'end_run_ack', runId: 'bridge-run' };
  await open();
  assert.deepEqual(await exchange(end), ack);
  await disconnect();
  await open();
  assert.deepEqual(await exchange({ ...end, outcome: 'done' }), ack);
  const client = new BridgeClient();
  client.ws = ws;
  let queries = 0;
  client.queryAction = async () => { queries++; throw new Error('Unexpected query'); };
  const cases = [
    { id: 'closed-tab', stage: 'tab_lookup', code: 'tab_not_found', closed: true },
    {
      id: 'denied-debugger', stage: 'debugger_attach', code: 'debugger_attach_failed',
      cdp: { async beginSession() { throw new Error(`Cannot attach to this target: ${SECRET}`); } },
    },
    {
      id: 'failed-observation', stage: 'initial_observation', code: 'observation_failed',
      cdp: { async takeSnapshot() { throw new Error(`Snapshot failed: ${SECRET}`); } },
    },
    { id: 'failed-setup', stage: 'setup', code: 'unknown', onStarted() { throw new Error(SECRET); } },
  ];
  for (const { id, closed, cdp, onStarted } of cases) {
    const response = once(ws, 'message');
    await withChrome(async () => {
      if (closed) {
        globalThis.chrome.tabs.get = async () => { throw new Error(`No tab with id: ${SECRET}`); };
        globalThis.chrome.tabs.query = async () => [];
      }
      const loop = new AgentLoop({ cdpController: { ...fakeCdp, ...cdp }, onStepLog() {}, onStatusChange() {} });
      const result = loop.start({
        goal: SECRET, targetTabId: 1, runId: id, bridgeClient: client, maxConsecutiveFailures: 1, onStarted,
      });
      if (closed || onStarted) await assert.rejects(result);
      else assert.equal((await result).outcome, 'error');
    });
    const [raw] = await response;
    assert.deepEqual(JSON.parse(raw.toString()), { type: 'end_run_ack', runId: id });
  }
  assert.equal(queries, 0);
  assert.deepEqual(await exchange({ type: 'end_run', runId: 'legacy-run' }), { type: 'end_run_ack', runId: 'legacy-run' });

  await flushDevLog();
  const events = readEvents();
  const ends = events.filter((entry) => entry.kind === 'run.end');
  assert.equal(ends.length, 4 + cases.length);
  assert.deepEqual(ends.filter(({ data }) => data?.connectionLost).map(({ runId, data }) => ({ runId, data })), [
    { runId: 'bridge-run', data: { connectionLost: true } },
    { runId: 'panel-closed', data: { connectionLost: true } },
  ]);
  const stopped = ends.find((entry) => entry.runId === 'bridge-run' && !entry.data?.connectionLost);
  assert.equal(stopped.step, 3);
  assert.deepEqual(stopped.data, { endedAt: end.endedAt, outcome: 'stopped', steps: 3 });
  assert.ok(Number.isFinite(Date.parse(stopped.ts)));
  const legacy = ends.find((entry) => entry.runId === 'legacy-run');
  assert.equal(legacy.data, undefined);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), new RegExp(SECRET));
  const output = execFileSync(process.execPath, [script, file, '--run-usage'], { encoding: 'utf8' });
  const rows = output.split(/\r?\n/);
  for (const { id, stage, code, onStarted } of cases) {
    assert.deepEqual(events.filter((entry) => entry.runId === id).map((entry) => entry.kind), ['run.end']);
    const { endedAt, ...data } = ends.find((entry) => entry.runId === id).data;
    assert.ok(Number.isSafeInteger(endedAt) && endedAt > 0);
    assert.deepEqual(data, {
      outcome: 'error', steps: onStarted ? 0 : 1, preQueryFailure: { stage, code },
    });
    assert.ok(rows.includes(`"${id}" | ${stage} | ${code}`));
    const runRow = rows.find((row) => row.startsWith(`"${id}" | 아니요 | 실패(error) | `));
    assert.deepEqual(runRow?.split(' | ').slice(-4), ['N/A', '0', '0', '0']);
  }
  assert.doesNotMatch(output, /브라우저 액션:|SECRET_VALUE_1632/);

  await t.test('bridge retains the 2000 most recently inserted run ends in FIFO order', async () => {
    const capacity = 2000;
    async function endRun(index, outcome) {
      const runId = `fifo-${index}`;
      assert.deepEqual(await exchange({ type: 'end_run', runId, outcome }), { type: 'end_run_ack', runId });
    }

    await endRun(0, 'stopped');
    await endRun(1, 'stopped');
    for (let index = 2; index < capacity; index++) {
      await endRun(index);
      if (index % 100 === 0) await flushDevLog();
    }
    await disconnect();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await open();

    for (const runId of [undefined, '', ' \t ', 123]) {
      ws.send(JSON.stringify({ type: 'end_run', runId }));
    }
    assert.equal((await exchange({ type: 'ping' })).type, 'pong');
    await endRun(0, 'done');
    await endRun(capacity);
    await endRun(1, 'done');
    await endRun(0, 'error');

    await flushDevLog();
    const fifoEnds = readEvents().filter(({ kind, runId }) => kind === 'run.end' && (runId === 'fifo-0' || runId === 'fifo-1'));
    assert.deepEqual(fifoEnds.map(({ runId, data }) => [runId, data.outcome]), [
      ['fifo-0', 'stopped'],
      ['fifo-1', 'stopped'],
      ['fifo-0', 'error'],
    ]);
  });
});
