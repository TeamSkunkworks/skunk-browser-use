import assert from 'node:assert/strict';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { CdpController } from '../extension/agent/cdp/cdp-controller.js';

test('hidden settle scans for late shadow roots only when the DOM and network can settle', async () => {
  let scans = 0;
  let now = 0;
  const observed = new Set();
  const host = { shadowRoot: null };
  const root = { nodeType: 1, querySelectorAll: () => { scans++; return [host]; } };
  const context = createContext({
    window: {},
    document: {
      documentElement: root,
      visibilityState: 'hidden',
      addEventListener() {},
      removeEventListener() {},
    },
    performance: { now: () => now },
    MutationObserver: class {
      observe(node) { observed.add(node); }
      disconnect() {}
    },
  });
  const cdp = new CdpController();
  cdp.withSession = (tabId, fn) => fn({ tabId });
  const shadow = { nodeType: 11, querySelectorAll: () => [] };
  const pollTimes = [0, 100, 200, 210, 220];
  const reads = [];
  cdp.evaluate = async (_target, expression) => {
    now = pollTimes[reads.length] ?? 240;
    if (reads.length === 1) host.shadowRoot = shadow;
    const result = runInContext(expression, context);
    if (typeof result === 'number') reads.push([result, scans]);
    return result;
  };
  cdp.blockingRequestCount = () => Number(reads.length < 2);

  assert.equal(await cdp.waitForSettle(1, { quietMs: 20 }), 'quiet');
  assert.deepEqual(reads, [[0, 1], [100, 1], [0, 2], [10, 2], [20, 3]]);
  assert.ok(observed.has(shadow));
});
