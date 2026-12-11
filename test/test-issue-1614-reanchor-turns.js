import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CliSession } from '../bridge/agent-backends.js';
import { PAUSE_ABORT_REASON } from '../bridge/agent-process.js';
import { AgySession } from '../bridge/agy-session.js';
import { modelTurnCount, REANCHOR_TURN_LIMIT, shouldReanchor } from '../bridge/agy-session.js';
import { estimatedModelTurns, summarize } from '../scripts/summarize-dev-log.js';

function cliSession(request) {
  return new CliSession({ backend: 'codex', goal: 'Summarize the portal' }, {
    supportsImages: false,
    createTransport: () => ({ request, close() {} }),
  }, { path: 'fake-cli' });
}

const page = {
  url: 'https://portal.example.com/',
  step: 1,
  title: 'Portal',
  snapshotText: 'PORTAL_BODY',
  history: [],
};

function waitForAbort(signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

async function pauseDuring(request, modelTurns = 0) {
  let markStarted;
  const running = new Promise((resolve) => { markStarted = resolve; });
  const session = cliSession(async (prompt, opts) => {
    const result = request(prompt, opts);
    markStarted();
    return result;
  });
  await session.start();
  session.modelTurns = modelTurns;
  const controller = new AbortController();
  const pending = session.ask(page, controller.signal);
  return {
    session,
    pending,
    running,
    pause() { controller.abort(PAUSE_ABORT_REASON); },
  };
}

test('a paused CLI turn counts once after the prompt is committed and not before', async () => {
  const committed = await pauseDuring(async (_prompt, { signal, onPromptAccepted }) => {
    onPromptAccepted();
    await waitForAbort(signal);
  }, REANCHOR_TURN_LIMIT - 1);
  try {
    await committed.running;
    committed.pause();
    await assert.rejects(committed.pending);
    assert.equal(modelTurnCount(committed.session), REANCHOR_TURN_LIMIT);
    assert.equal(committed.session.turns, 0);
    assert.equal(committed.session.introduced, true);
    assert.equal(committed.session.dead, false);
    assert.equal(shouldReanchor(committed.session, page), true);
  } finally {
    await committed.session.close();
  }

  const early = await pauseDuring(async (_prompt, { signal }) => {
    await waitForAbort(signal);
  });
  try {
    await early.running;
    early.pause();
    await assert.rejects(early.pending);
    assert.equal(modelTurnCount(early.session), 0);
    assert.equal(early.session.introduced, false);
    assert.equal(shouldReanchor(early.session, page), false);
  } finally {
    await early.session.close();
  }
});

test('a CLI write that fails before acceptance leaves no prompt log', async () => {
  const session = cliSession(async () => { throw new Error('write failed'); });
  let logged = 0;
  session.logPrompt = () => { logged += 1; };
  await session.start();
  try {
    await assert.rejects(session.ask(page), /write failed/);
    assert.equal(logged, 0);
    assert.equal(session.modelTurns, 0);
    assert.equal(session.introduced, false);
  } finally {
    await session.close();
  }
});

test('agy writeMessage logs the prompt only after the write succeeds', async () => {
  const session = new AgySession({ goal: 'Summarize the portal', agyPath: 'agy' });
  const flushes = [];
  session.proc = {
    stdin: {
      write(_line, callback) { flushes.push(callback); },
      destroyed: false,
    },
    kill() {},
  };
  session.dead = false;
  let logged = 0;
  session.logPrompt = () => { logged += 1; };
  const parts = [{ kind: 'retry', text: 'prompt' }];
  const meta = { step: 1, attempt: 1 };
  const failed = session.writeMessage('prompt', parts, meta);
  const failure = assert.rejects(failed, /write failed/);
  flushes.shift()(new Error('write failed'));
  await failure;
  assert.equal(logged, 0);
  const succeeded = session.writeMessage('prompt', parts, meta);
  flushes.shift()();
  await succeeded;
  assert.equal(logged, 1);
});

test('a successful CLI turn still counts the committed prompt once', async () => {
  const session = cliSession(async (_prompt, { onPromptAccepted }) => {
    onPromptAccepted();
    onPromptAccepted();
    return { structuredOutput: { action: 'scroll', direction: 'down' } };
  });
  await session.start();
  try {
    const reply = await session.ask(page);
    assert.equal(reply.action.action, 'scroll');
    assert.equal(session.modelTurns, 1);
    assert.equal(session.turns, 1);
    assert.equal(shouldReanchor(session, page), false);
  } finally {
    await session.close();
  }
});

const event = (step, kind, seconds, extra = {}) => JSON.stringify({
  runId: 'run',
  step,
  kind,
  attempt: 1,
  ts: new Date(Date.UTC(2026, 9, 18, 0, 0, seconds)).toISOString(),
  ...extra,
});

const action = (step, seconds, name = 'click') => event(step, 'action', seconds, { data: { action: name } });

function answeredSteps(count) {
  const lines = [event(1, 'stdin.preamble', 0), event(1, 'stdin.observation', 0), action(1, 1)];
  for (let step = 2; step <= count; step += 1) {
    lines.push(event(step, 'stdin.observation', step), action(step, step));
  }
  return lines;
}

function mixedRetry(step, seconds) {
  return [
    event(step, 'rejected', seconds),
    event(step, 'stdin.retry', seconds, { written: false }),
    event(step, 'stdin.retry', seconds),
    action(step, seconds + 1),
  ];
}

function reanchor(step, seconds) {
  return [event(step, 'stdin.preamble', seconds), event(step, 'stdin.observation', seconds), action(step, seconds + 1)];
}

test('an unwritten stdin retry does not make reject plus success look like 3 turns', async () => {
  assert.equal(estimatedModelTurns({ rejected: 1, retries: 1, action: 'click' }), 2);

  const underLimit = await summarize([
    ...answeredSteps(7),
    ...mixedRetry(8, 40),
    ...reanchor(9, 50),
  ]);
  assert.equal(underLimit.causes['turn-limit (inferred)'], undefined);
  assert.equal(underLimit.causes['origin-change/other (unknown)'], 1);

  const atLimit = await summarize([
    ...answeredSteps(8),
    ...mixedRetry(9, 40),
    ...reanchor(10, 50),
  ]);
  assert.equal(atLimit.causes['turn-limit (inferred)'], 1);

  const unwrittenOnly = await summarize([
    ...answeredSteps(9),
    event(10, 'stdin.retry', 40, { written: false }),
    ...reanchor(11, 50),
  ]);
  assert.equal(unwrittenOnly.causes['turn-limit (inferred)'], undefined);
});
