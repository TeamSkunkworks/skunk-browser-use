import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { flushDevLog, resetDevLog } from '../bridge/core/dev-log.js';
import { drainSessionWork, resetSessionFactory, setSessionFactory } from '../bridge/core/session-registry.js';
import { createWsConnectionHandler } from '../bridge/core/ws-connection.js';

function createFakeWs() {
  const ws = new EventEmitter();
  ws.readyState = WebSocket.OPEN;
  ws.send = (raw) => ws.emit('reply', JSON.parse(raw));
  return ws;
}

function sendMessage(ws, message) {
  return new Promise((resolve) => {
    const id = message.id || `req-${Math.random().toString(36).slice(2)}`;
    const onReply = (reply) => {
      if (reply.id !== id && reply.runId !== message.runId) return;
      ws.off('reply', onReply);
      resolve(reply);
    };
    ws.on('reply', onReply);
    ws.emit('message', JSON.stringify({ id, ...message }));
  });
}

function readLogEvents(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test('endedRuns is isolated per WebSocket connection for end_run cleanup, logging, and close', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-2213-'));
  const logFile = path.join(dir, 'dev.jsonl');
  const prevDev = process.env.AGY_BRIDGE_DEV;
  const prevDevLog = process.env.AGY_BRIDGE_DEV_LOG;
  process.env.AGY_BRIDGE_DEV = '1';
  process.env.AGY_BRIDGE_DEV_LOG = logFile;
  resetDevLog();

  const closedSessions = [];
  let sessionSeq = 0;
  setSessionFactory((options) => {
    const sessionId = ++sessionSeq;
    return {
      ...options,
      turns: 0,
      async start() {},
      async ask() {
        return { action: { action: 'done', message: `ok-${sessionId}` }, attempt: 1 };
      },
      async close() {
        closedSessions.push(sessionId);
      },
    };
  });

  const handleConnection = createWsConnectionHandler({
    isShuttingDown: () => false,
    reportShutdownFailure: assert.fail,
    bridgeIdentityFields: () => ({}),
  });
  const wsA = createFakeWs();
  const wsB = createFakeWs();
  handleConnection(wsA);
  handleConnection(wsB);
  const wsC = createFakeWs();
  handleConnection(wsC);

  t.after(async () => {
    wsA.readyState = WebSocket.CLOSED;
    wsB.readyState = WebSocket.CLOSED;
    wsA.emit('close');
    wsB.emit('close');
    wsC.readyState = WebSocket.CLOSED;
    wsC.emit('close');
    await drainSessionWork();
    await flushDevLog();
    resetDevLog();
    resetSessionFactory();
    if (prevDev === undefined) delete process.env.AGY_BRIDGE_DEV;
    else process.env.AGY_BRIDGE_DEV = prevDev;
    if (prevDevLog === undefined) delete process.env.AGY_BRIDGE_DEV_LOG;
    else process.env.AGY_BRIDGE_DEV_LOG = prevDevLog;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  assert.equal((await sendMessage(wsA, { type: 'query_action', runId: 'dup-1', backend: 'agy', step: 1, scope: 'browser' })).success, true);
  assert.equal((await sendMessage(wsB, { type: 'query_action', runId: 'dup-1', backend: 'agy', step: 1, scope: 'browser' })).success, true);

  assert.equal((await sendMessage(wsA, { type: 'end_run', runId: 'dup-1', outcome: 'done', steps: 1 })).type, 'end_run_ack');
  assert.equal((await sendMessage(wsB, { type: 'end_run', runId: 'dup-1', outcome: 'stopped', steps: 2 })).type, 'end_run_ack');
  assert.equal((await sendMessage(wsB, { type: 'end_run', runId: 'dup-1', outcome: 'error', steps: 3 })).type, 'end_run_ack');
  await flushDevLog();

  assert.deepEqual(closedSessions, [1, 2]);
  const endEvents1 = readLogEvents(logFile).filter((e) => e.kind === 'run.end' && e.runId === 'dup-1');
  assert.equal(endEvents1.length, 2);
  assert.deepEqual(endEvents1.map((e) => e.data?.outcome), ['done', 'stopped']);

  for (let index = 0; index < 2001; index++) {
    assert.equal((await sendMessage(wsA, { type: 'end_run', runId: `fifo-${index}` })).type, 'end_run_ack');
    if (index % 100 === 0) await flushDevLog();
  }
  await flushDevLog();
  assert.equal((await sendMessage(wsB, { type: 'end_run', runId: 'dup-1', outcome: 'error' })).type, 'end_run_ack');
  await flushDevLog();
  assert.equal(readLogEvents(logFile).filter((e) => e.kind === 'run.end' && e.runId === 'dup-1').length, 2);

  const preQueryEnd = {
    type: 'end_run', runId: 'pre-query', outcome: 'error',
    preQueryFailure: { stage: 'setup', code: 'unknown' },
  };
  const endA = { ...preQueryEnd, endId: crypto.randomUUID() };
  const endB = { ...preQueryEnd, endId: crypto.randomUUID(), preQueryFailure: { stage: 'tab_lookup', code: 'tab_not_found' } };
  assert.equal((await sendMessage(wsA, endA)).type, 'end_run_ack');
  assert.equal((await sendMessage(wsB, endB)).type, 'end_run_ack');
  assert.equal((await sendMessage(wsC, endA)).type, 'end_run_ack');
  await flushDevLog();
  assert.deepEqual(readLogEvents(logFile).filter((e) => e.kind === 'run.end' && e.runId === 'pre-query')
    .map((e) => e.data.preQueryFailure), [endA.preQueryFailure, endB.preQueryFailure]);

  const legacyEnd = { ...preQueryEnd, runId: 'legacy-pre-query' };
  assert.equal((await sendMessage(wsA, legacyEnd)).type, 'end_run_ack');
  assert.equal((await sendMessage(wsB, legacyEnd)).type, 'end_run_ack');
  await flushDevLog();
  assert.equal(readLogEvents(logFile).filter((e) => e.kind === 'run.end' && e.runId === legacyEnd.runId).length, 2);

  const unownedEnd = { ...preQueryEnd, runId: 'unowned-then-owned' };
  assert.equal((await sendMessage(wsA, unownedEnd)).type, 'end_run_ack');
  assert.equal((await sendMessage(wsB, { type: 'query_action', runId: unownedEnd.runId, backend: 'agy', step: 1, scope: 'browser' })).success, true);
  const ownedEnd = { type: 'end_run', runId: unownedEnd.runId, outcome: 'done', endId: crypto.randomUUID() };
  assert.equal((await sendMessage(wsB, ownedEnd)).type, 'end_run_ack');
  assert.equal((await sendMessage(wsC, ownedEnd)).type, 'end_run_ack');
  await flushDevLog();
  assert.deepEqual(readLogEvents(logFile).filter((e) => e.kind === 'run.end' && e.runId === unownedEnd.runId)
    .map((e) => e.data.outcome), ['error', 'done']);

  const computerQuery = { type: 'query_action', runId: 'computer-run', backend: 'agy', step: 1, scope: 'computer', screenToModel: true };
  assert.equal((await sendMessage(wsA, computerQuery)).success, true);
  assert.equal((await sendMessage(wsA, { type: 'end_run', runId: computerQuery.runId, outcome: 'done' })).type, 'end_run_ack');
  const rejected = await sendMessage(wsA, computerQuery);
  assert.equal(rejected.success, false);
  assert.equal(rejected.error, 'Computer Use requires an active run ID');
  assert.equal((await sendMessage(wsB, computerQuery)).success, true);
  assert.equal((await sendMessage(wsB, { type: 'end_run', runId: computerQuery.runId, outcome: 'done' })).type, 'end_run_ack');

  assert.equal((await sendMessage(wsA, { type: 'query_action', runId: 'dup-2', backend: 'agy', step: 1, scope: 'browser' })).success, true);
  assert.equal((await sendMessage(wsA, { type: 'end_run', runId: 'dup-2', outcome: 'done', steps: 1 })).type, 'end_run_ack');
  assert.equal((await sendMessage(wsB, { type: 'query_action', runId: 'dup-2', backend: 'agy', step: 1, scope: 'browser' })).success, true);
  wsB.readyState = WebSocket.CLOSED;
  wsB.emit('close');
  await drainSessionWork();
  await flushDevLog();

  const endEvents2 = readLogEvents(logFile).filter((e) => e.kind === 'run.end' && e.runId === 'dup-2');
  assert.equal(endEvents2.length, 2);
  assert.equal(endEvents2[0].data?.outcome, 'done');
  assert.equal(endEvents2[1].data?.connectionLost, true);

  assert.equal((await sendMessage(wsC, ownedEnd)).type, 'end_run_ack');
  assert.equal((await sendMessage(wsC, legacyEnd)).type, 'end_run_ack');
  assert.equal((await sendMessage(wsC, { type: 'query_action', runId: legacyEnd.runId, backend: 'agy', step: 1, scope: 'browser' })).success, true);
  assert.equal((await sendMessage(wsC, { type: 'end_run', runId: legacyEnd.runId, outcome: 'done' })).type, 'end_run_ack');
  await flushDevLog();
  assert.deepEqual(readLogEvents(logFile).filter((e) => e.kind === 'run.end' && e.runId === legacyEnd.runId)
    .map((e) => e.data.outcome), ['error', 'error', 'done']);
  assert.deepEqual(readLogEvents(logFile).filter((e) => e.kind === 'run.end' && e.runId === ownedEnd.runId)
    .map((e) => e.data.outcome), ['error', 'done']);
});
