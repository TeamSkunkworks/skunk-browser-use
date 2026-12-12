import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgySession } from '../bridge/agy-session.js';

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
  pauseCtrl.abort('pause');
  await assert.rejects(pausedPromise, { code: 'AGY_SESSION_ABORTED' });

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
  pauseCtrl.abort('pause');
  await assert.rejects(pausedPromise, { code: 'AGY_SESSION_ABORTED' });
  assert.equal(lateUsages.length, 0);

  session.runId = 'run-other';
  session.consumeLine(resultLine(40, { type: 'click', index: 2 }));
  assert.equal(lateUsages.length, 1);
  assert.equal(lateUsages[0].usage.totalTokens, 40);
  assert.equal(lateUsages[0].runId, 'run-orig');
});
