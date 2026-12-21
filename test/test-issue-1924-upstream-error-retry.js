import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { AgentSessionError } from '../bridge/backends/agent-session-error.js';
import { AgySession } from '../bridge/backends/agy-session.js';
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

async function withDevLog(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-1924-log-'));
  const logPath = path.join(dir, 'dev.jsonl');
  const prevDev = process.env.AGY_BRIDGE_DEV;
  const prevLog = process.env.AGY_BRIDGE_DEV_LOG;
  process.env.AGY_BRIDGE_DEV = '1';
  process.env.AGY_BRIDGE_DEV_LOG = logPath;
  resetDevLog();
  try {
    const readEntries = async () => {
      await flushDevLog();
      return fs.readFileSync(logPath, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    };
    await fn(readEntries);
  } finally {
    if (prevDev === undefined) delete process.env.AGY_BRIDGE_DEV;
    else process.env.AGY_BRIDGE_DEV = prevDev;
    if (prevLog === undefined) delete process.env.AGY_BRIDGE_DEV_LOG;
    else process.env.AGY_BRIDGE_DEV_LOG = prevLog;
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('failed to start conversation ends the session immediately without stdin.retry', async () => {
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
    (err) => err instanceof AgentSessionError && err.code === 'AGENT_SESSION_ENDED' && /failed to start conversation/i.test(err.message),
  );
  assert.equal(sent.length, 1);
  assert.equal(sent[0].some((part) => part.kind === 'retry'), false);
});

test('upstream 503 with a whitespace-only response resends full observation and logs model_error', async () => {
  await withDevLog(async (readEntries) => {
    const { session, sent } = createFakeSession([
      {
        result: {
          status: 'ERROR',
          response: ' \t\r\n ',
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

    const entries = await readEntries();
    const failedAttempt = entries.find((entry) => entry.kind === 'query.attempt' && entry.attempt === 1);
    assert.ok(failedAttempt);
    assert.equal(failedAttempt.data.success, false);
    assert.equal(failedAttempt.data.errorType, 'model_error');
  });
});

test('Agy model timing stays nonnegative for successful and failed turns if the clock moves back', async (t) => {
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  const { session } = createFakeSession([
    { event: 'result', result: { status: 'SUCCESS', response: '{"action":"done","message":"OK"}' } },
    { event: 'result', result: { status: 'ERROR', error: 'failed to start conversation' } },
  ]);
  const sendTurn = session.sendTurn;
  session.sendTurn = (...args) => {
    now -= 10;
    return sendTurn(...args);
  };

  assert.equal((await session.ask(BASE_PARAMS)).timings.modelMs, 0);
  await assert.rejects(session.ask(BASE_PARAMS), { code: 'AGENT_SESSION_ENDED', modelMs: 0 });
});

test('upstream 503 retry disables resultSchema reuse and compactText on resent observation', async () => {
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
  session.introduced = true;
  session.lastUrl = BASE_PARAMS.url;
  const params = {
    ...BASE_PARAMS,
    step: 2,
    history: [{ step: 1, action: 'click', ok: true }],
    resultSchema: {
      fields: { status: { type: 'string', required: true } },
    },
  };
  await session.ask(params);
  assert.equal(sent.length, 2);
  const firstObservation = sent[0].find((part) => part.kind === 'observation')?.text || '';
  const secondObservation = sent[1].find((part) => part.kind === 'observation')?.text || '';
  assert.match(firstObservation, /Visible text is limited to \d+ characters while you stay on this page\./);
  assert.equal(/Visible text is limited to \d+ characters while you stay on this page\./.test(secondObservation), false);
  assert.equal(/use the same JSON result schema already given/i.test(secondObservation), false);
  assert.match(secondObservation, /This result schema replaces any earlier result schema\./);
});

test('upstream TIMEOUT status error uses timeout code and bypasses validation retry', async () => {
  await withDevLog(async (readEntries) => {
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
    await assert.rejects(
      session.ask(BASE_PARAMS),
      (err) => /Failed to get valid action from agy after 3 attempts/.test(err.message)
        && err.code === 'TIMEOUT'
        && err.upstreamError === true,
    );
    assert.equal(sent.length, 3);
    for (const parts of sent) {
      assert.equal(parts.some((part) => part.kind === 'retry'), false);
    }

    const entries = await readEntries();
    const failedAttempts = entries.filter((entry) => entry.kind === 'query.attempt');
    assert.equal(failedAttempts.length, 3);
    for (const entry of failedAttempts) {
      assert.equal(entry.data.success, false);
      assert.equal(entry.data.errorType, 'timeout');
    }
  });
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
