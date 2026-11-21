import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgySession } from '../bridge/agy-session.js';

const LARGE_PARTS = [{ kind: 'message', text: 'x'.repeat(256 * 1024) }];
const META = { step: 1, attempt: 1 };

function stalledSession({ silenceLimitMs = 60_000 } = {}) {
  const writes = [];
  const flushes = [];
  const session = new AgySession({ goal: '재현', agyPath: 'agy' });
  session.proc = {
    stdin: {
      write(line, cb) {
        writes.push(line);
        flushes.push(cb);
      },
      end() {},
      destroyed: false,
    },
    kill() {},
  };
  session.dead = false;
  session.silenceLimitMs = silenceLimitMs;
  return { session, writes, flushes };
}

async function releaseStdin(flushes) {
  while (flushes.length) flushes.shift()();
  await new Promise((resolve) => setImmediate(resolve));
}

async function collectUnhandled(run) {
  const reasons = [];
  const onUnhandled = (reason) => reasons.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    await run();
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  return reasons;
}

const resultLine = (message) => JSON.stringify({
  event: 'result',
  result: { status: 'SUCCESS', structured_output: { action: 'done', message } },
}) + '\n';

test('abort while stdin is stalled rejects exchange without an unhandled rejection', { timeout: 5000 }, async () => {
  const { session, writes, flushes } = stalledSession();
  const controller = new AbortController();
  let written = false;
  const unhandled = await collectUnhandled(async () => {
    const exchange = session.exchange(LARGE_PARTS, controller.signal, () => { written = true; }, META);
    controller.abort();
    await assert.rejects(exchange, { code: 'AGY_SESSION_ABORTED' });
  });
  assert.deepEqual(unhandled, []);
  assert.equal(writes.length, 1);
  await releaseStdin(flushes);
  assert.equal(written, false);
});

test('silence timeout while stdin is stalled rejects exchange without an unhandled rejection', { timeout: 5000 }, async () => {
  const { session, flushes } = stalledSession({ silenceLimitMs: 20 });
  const unhandled = await collectUnhandled(async () => {
    await assert.rejects(session.exchange(LARGE_PARTS, undefined, undefined, META), { code: 'AGY_SESSION_TIMEOUT' });
  });
  assert.deepEqual(unhandled, []);
  await releaseStdin(flushes);
});

test('stale result from an aborted stalled turn is discarded and the next turn gets its own result', { timeout: 5000 }, async () => {
  const { session, flushes } = stalledSession();
  const controller = new AbortController();
  const aborted = session.exchange(LARGE_PARTS, controller.signal, undefined, META);
  controller.abort();
  await assert.rejects(aborted, { code: 'AGY_SESSION_ABORTED' });
  await releaseStdin(flushes);

  const next = session.exchange([{ kind: 'message', text: 'next' }], undefined, undefined, META);
  await releaseStdin(flushes);
  session.onData(resultLine('stale'));
  session.onData(resultLine('fresh'));
  const { action } = await next;
  assert.equal(action.message, 'fresh');
});
