import assert from 'node:assert/strict';
import test from 'node:test';
import { CdpController } from '../extension/agent/cdp-controller.js';

test('external debugger detach notifies the panel once after clearing the session', async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  const detachListeners = new Set();
  globalThis.chrome = {
    runtime: {},
    debugger: {
      attach: async () => {},
      sendCommand: (_target, _method, _params, cb) => cb({}),
      onDetach: {
        addListener: (listener) => detachListeners.add(listener),
        removeListener: (listener) => detachListeners.delete(listener),
      },
    },
  };

  const tabId = 1;
  const controller = new CdpController();
  const changes = [];
  controller.onSessionChange = (id, attached) => {
    if (!attached) assert.equal(controller.session, null);
    changes.push([id, attached]);
  };
  await controller.beginSession(tabId);

  for (const listener of detachListeners) {
    listener({ tabId }, 'canceled_by_user');
  }
  assert.deepEqual(changes, [[tabId, true], [tabId, false]]);
  await controller.endSession();

  assert.deepEqual(changes, [[tabId, true], [tabId, false]]);
});

test('Inspector.targetCrashed rejects pending and subsequent commands without waiting for timeout', async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  const eventListeners = new Set();
  const pendingCallbacks = [];
  let commandCalls = 0;
  globalThis.chrome = {
    runtime: {},
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: (_target, method, _params, cb) => {
        commandCalls += 1;
        if (method === 'Runtime.evaluate') {
          pendingCallbacks.push(cb);
          return;
        }
        cb({ result: { value: 'ok' } });
      },
      onEvent: {
        addListener: (listener) => eventListeners.add(listener),
        removeListener: (listener) => eventListeners.delete(listener),
      },
      onDetach: { addListener() {}, removeListener() {} },
    },
  };

  const tabId = 1;
  const controller = new CdpController();
  controller.commandTimeoutMs = 5000;
  await controller.beginSession(tabId);

  const startedAt = Date.now();
  const inflight = controller.evaluate({ tabId }, 'location.href');

  for (const listener of eventListeners) {
    listener({ tabId, sessionId: 'child-oopif' }, 'Inspector.targetCrashed', {});
  }
  assert.equal(controller.sessionCrashed, false);

  for (const listener of eventListeners) {
    listener({ tabId }, 'Inspector.targetCrashed', { status: 'crashed', errorCode: 11 });
  }

  await assert.rejects(inflight, (err) => {
    assert.match(err.message, /탭 렌더러 충돌/);
    assert.doesNotMatch(err.message, /응답 시간 초과/);
    assert.equal(err.isTargetCrashed, true);
    return true;
  });
  assert.ok(Date.now() - startedAt < 1000);

  const callsBeforeSubsequent = commandCalls;
  await assert.rejects(
    controller.evaluate({ tabId }, '1 + 1'),
    (err) => /탭 렌더러 충돌/.test(err.message) && err.isTargetCrashed === true,
  );
  assert.equal(commandCalls, callsBeforeSubsequent);

  for (const listener of eventListeners) {
    listener({ tabId }, 'Inspector.targetReloadedAfterCrash', {});
  }
  assert.equal(controller.sessionCrashed, false);

  const evalPromise = controller.evaluate({ tabId }, '1 + 1');
  const cb = pendingCallbacks.pop();
  assert.ok(cb);
  cb({ result: { value: 2 } });
  assert.equal(await evalPromise, 2);

  await controller.endSession();
});
