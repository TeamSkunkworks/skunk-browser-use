import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { AgySession, AgySessionError } from '../bridge/backends/agy-session.js';
import { classifySupportError, flushDevLog, resetDevLog, supportErrorType } from '../bridge/core/dev-log.js';

const BASE_PARAMS = {
  requestId: 'req-1924',
  step: 1,
  url: 'https://example.test/',
  title: 'Example',
  snapshotText: 'Hello world',
  interactiveElements: [{ ref: 1, role: 'button', name: 'Continue' }],
  history: [],
};

function createFakeSession(events) {
  const session = new AgySession({ goal: 'Test upstream error handling', agyPath: 'agy' });
  const sent = [];
  session.proc = { exitCode: null, killed: false };
  session.dead = false;
  session.sendTurn = async (parts, _signal, onWritten) => {
    sent.push(parts);
    onWritten?.();
    const next = events.shift();
    assert.ok(next, 'unexpected extra turn');
    return next;
  };
  return { session, sent };
}

test('failed to start conversation throws AgySessionError immediately without stdin.retry', async () => {
  const { session, sent } = createFakeSession([
    {
      result: {
        status: 'ERROR',
        error: 'failed to start conversation: backend returned an empty conversation id',
      },
    },
  ]);
  await assert.rejects(
    session.ask(BASE_PARAMS),
    (err) => err instanceof AgySessionError && err.code === 'AGY_SESSION_ENDED' && /failed to start conversation/i.test(err.message),
  );
  assert.equal(sent.length, 1);
  assert.equal(sent[0].some((part) => part.kind === 'retry'), false);
});

test('upstream 503 error resends full observation instead of stdin.retry and logs model_error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-1924-log-'));
  const logPath = path.join(dir, 'dev.jsonl');
  const prevDev = process.env.AGY_BRIDGE_DEV;
  const prevLog = process.env.AGY_BRIDGE_DEV_LOG;
  process.env.AGY_BRIDGE_DEV = '1';
  process.env.AGY_BRIDGE_DEV_LOG = logPath;
  resetDevLog();
  try {
    const { session, sent } = createFakeSession([
      {
        result: {
          status: 'ERROR',
          error: 'Our servers are experiencing high traffic right now. (UNAVAILABLE (code 503): No capacity available)',
        },
      },
      {
        event: 'result',
        result: {
          status: 'SUCCESS',
          structured_output: { action: 'done', message: 'ok' },
        },
      },
    ]);
    const response = await session.ask(BASE_PARAMS);
    assert.equal(response.attempt, 2);
    assert.deepEqual(response.action, { action: 'done', message: 'ok', reason: 'ok' });
    assert.equal(sent.length, 2);
    assert.equal(sent[1].some((part) => part.kind === 'retry'), false);
    const secondObservation = sent[1].find((part) => part.kind === 'observation')?.text || '';
    assert.equal(/failed validation/i.test(secondObservation), false);
    assert.equal(/unchanged since step/i.test(secondObservation), false);
    assert.match(secondObservation, /Hello world/);
    assert.match(secondObservation, /Continue/);

    await flushDevLog();
    const entries = fs.readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const failedAttempt = entries.find((entry) => entry.kind === 'query.attempt' && entry.attempt === 1);
    assert.ok(failedAttempt);
    assert.equal(failedAttempt.data.success, false);
    assert.equal(failedAttempt.data.errorType, 'model_error');
  } finally {
    if (prevDev === undefined) delete process.env.AGY_BRIDGE_DEV;
    else process.env.AGY_BRIDGE_DEV = prevDev;
    if (prevLog === undefined) delete process.env.AGY_BRIDGE_DEV_LOG;
    else process.env.AGY_BRIDGE_DEV_LOG = prevLog;
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upstream TIMEOUT status error uses timeout code and bypasses validation retry', async () => {
  const { session, sent } = createFakeSession([
    {
      result: {
        status: 'TIMEOUT',
      },
    },
    {
      result: {
        status: 'TIMEOUT',
      },
    },
    {
      result: {
        status: 'TIMEOUT',
      },
    },
  ]);
  await assert.rejects(session.ask(BASE_PARAMS), /Failed to get valid action from agy after 3 attempts/);
  assert.equal(sent.length, 3);
  for (const parts of sent) {
    assert.equal(parts.some((part) => part.kind === 'retry'), false);
  }
});

test('supportErrorType classifies upstream 503 and conversation init messages as model_error', () => {
  const convErr = 'failed to start conversation: backend returned an empty conversation id';
  const capacityErr = 'Our servers are experiencing high traffic right now. (UNAVAILABLE (code 503): No capacity available)';
  assert.equal(classifySupportError(convErr), 'model_error');
  assert.equal(classifySupportError(capacityErr), 'model_error');
  assert.equal(supportErrorType(new Error(convErr)), 'model_error');
  assert.equal(supportErrorType(new Error(capacityErr)), 'model_error');
  assert.equal(supportErrorType(Object.assign(new Error('opaque upstream error'), { code: 'MODEL_ERROR' })), 'model_error');
});
