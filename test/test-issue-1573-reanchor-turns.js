import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AgySession, modelTurnCount, REANCHOR_TURN_LIMIT, shouldReanchor } from '../bridge/backends/agy-session.js';

function scriptedAgySession(responses, { failWrites = [] } = {}) {
  const written = [];
  const session = new AgySession({ goal: 'Summarize the portal' });
  let writes = 0;
  session.proc = {
    stdin: {
      write(line, cb) {
        if (failWrites.includes(writes++)) {
          cb(new Error('write EPIPE'));
          return;
        }
        written.push(JSON.parse(line).message?.content || '');
        cb();
        const output = responses.shift();
        setImmediate(() => session.onData(JSON.stringify({
          event: 'result',
          result: { status: 'SUCCESS', structured_output: output },
        }) + '\n'));
      },
    },
  };
  return { session, written };
}

const askStep = (session, step) => session.ask({
  url: 'https://portal.example.com/',
  step,
  title: 'Portal',
  snapshotText: `PORTAL_BODY_${step}`,
  history: [],
});

test('10 valid turns without retries reach the reanchor limit at 10 model turns', async () => {
  assert.equal(REANCHOR_TURN_LIMIT, 10);
  const { session, written } = scriptedAgySession(
    Array.from({ length: REANCHOR_TURN_LIMIT }, () => ({ action: 'scroll', direction: 'down' })),
  );
  for (let step = 1; step <= REANCHOR_TURN_LIMIT; step++) {
    const reply = await askStep(session, step);
    assert.equal(reply.action.action, 'scroll');
    assert.equal(reply.attempt, 1);
    assert.equal(session.turns, step);
    assert.equal(session.modelTurns, step);
    assert.equal(shouldReanchor(session, { url: 'https://portal.example.com/' }), step >= REANCHOR_TURN_LIMIT);
  }
  assert.equal(written.length, REANCHOR_TURN_LIMIT);
});

test('format retries do not reach the reanchor limit before 10 valid answers', async () => {
  const responses = Array.from({ length: REANCHOR_TURN_LIMIT }, () => [
    { action: 'fly' }, { action: 'fly' }, { action: 'scroll', direction: 'down' },
  ]).flat();
  const { session, written } = scriptedAgySession(responses);
  for (let step = 1; step <= REANCHOR_TURN_LIMIT; step++) {
    const reply = await askStep(session, step);
    assert.equal(reply.action.action, 'scroll');
    assert.equal(reply.attempt, 3);
    assert.equal(session.turns, step);
    assert.equal(session.modelTurns, step * 3);
    assert.equal(shouldReanchor(session, { url: 'https://portal.example.com/' }), step === REANCHOR_TURN_LIMIT);
  }
  assert.equal(written.length, REANCHOR_TURN_LIMIT * 3);
});

test('a request that was never written does not count as a model turn', async () => {
  const { session, written } = scriptedAgySession([
    { action: 'scroll', direction: 'down' },
  ], { failWrites: [0] });
  const reply = await askStep(session, 1);
  assert.equal(reply.action.action, 'scroll');
  assert.equal(reply.attempt, 2);
  assert.equal(written.length, 1);
  assert.equal(session.turns, 1);
  assert.equal(session.modelTurns, 1);
  assert.equal(shouldReanchor(session, { url: 'https://portal.example.com/' }), false);
});

test('failed validation attempts count as model turns but not as valid turns', async () => {
  const { session, written } = scriptedAgySession([
    { action: 'fly' },
    { action: 'fly' },
    { action: 'fly' },
  ]);
  await assert.rejects(() => askStep(session, 1), /Failed to get valid action/);
  assert.equal(written.length, 3);
  assert.equal(session.turns, 0);
  assert.equal(session.modelTurns, 3);
  assert.equal(shouldReanchor(session, { url: 'https://portal.example.com/' }), false);
  assert.equal(shouldReanchor(session, { url: 'https://other.example.com/' }), true);
});

test('crossing the limit while correcting the format does not cut the correction short', async () => {
  const responses = [
    ...Array.from({ length: REANCHOR_TURN_LIMIT - 1 }, () => ({ action: 'scroll', direction: 'down' })),
    { action: 'fly' },
    { action: 'scroll', direction: 'down' },
  ];
  const { session } = scriptedAgySession(responses);
  for (let step = 1; step < REANCHOR_TURN_LIMIT; step++) await askStep(session, step);
  assert.equal(session.modelTurns, REANCHOR_TURN_LIMIT - 1);
  assert.equal(shouldReanchor(session, { url: 'https://portal.example.com/' }), false);

  const reply = await askStep(session, REANCHOR_TURN_LIMIT);
  assert.equal(reply.action.action, 'scroll');
  assert.equal(reply.attempt, 2);
  assert.equal(session.turns, REANCHOR_TURN_LIMIT);
  assert.equal(session.modelTurns, REANCHOR_TURN_LIMIT + 1);
  assert.equal(shouldReanchor(session, { url: 'https://portal.example.com/' }), true);
});

test('modelTurnCount prefers model turns and falls back to turns for plain session objects', () => {
  assert.equal(modelTurnCount({ modelTurns: 3, turns: 1 }), 3);
  assert.equal(modelTurnCount({ modelTurns: 0, turns: 5 }), 0);
  assert.equal(modelTurnCount({ turns: 4 }), 4);
  assert.equal(modelTurnCount({}), 0);
  assert.equal(modelTurnCount(null), 0);
});

test('origin changes reanchor only after a prompt has been written', () => {
  assert.equal(shouldReanchor(
    { modelTurns: REANCHOR_TURN_LIMIT, turns: 0, lastUrl: 'https://example.com/a' },
    { url: 'https://other.example.com/b' },
  ), true);
  assert.equal(shouldReanchor(
    { turns: 1, lastUrl: 'https://example.com/a#part' },
    { url: 'https://other.example.com/b' },
  ), true);
  assert.equal(shouldReanchor(
    { modelTurns: 0, turns: 0, lastUrl: 'https://example.com/a' },
    { url: 'https://other.example.com/b' },
  ), false);
});
