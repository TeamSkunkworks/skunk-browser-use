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
