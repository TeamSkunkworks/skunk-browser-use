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

function settlePage({ visibilityState = 'visible', elements = [], now }) {
  const root = { nodeType: 1, querySelectorAll: () => elements };
  const document = {
    documentElement: root,
    visibilityState,
    addEventListener() {},
    removeEventListener() {},
  };
  const observed = new Set();
  let notify;
  const context = createContext({
    window: {},
    document,
    performance: { now },
    MutationObserver: class {
      constructor(callback) { notify = callback; }
      observe(node) { observed.add(node); }
      disconnect() { observed.clear(); }
    },
  });
  return {
    root,
    evaluate: (source) => runInContext(source, context),
    mutate(target, container = target) {
      if (observed.has(container)) notify([{ type: 'childList', target, addedNodes: [] }]);
    },
  };
}

test('same-origin iframe redraws and document replacement reset the DOM quiet window', async () => {
  let now = 0;
  const childDocument = () => ({ nodeType: 9, querySelectorAll: () => [] });
  const iframe = { localName: 'iframe', contentDocument: childDocument() };
  const page = settlePage({ visibilityState: 'hidden', elements: [iframe], now: () => now });
  const cdp = new CdpController();
  cdp.withSession = (tabId, fn) => fn({ tabId });
  const ages = [];
  cdp.evaluate = async (_target, source) => {
    if (!source.includes('const idle = performance.now() - watch.at')) return page.evaluate(source);
    now = [0, 25, 50, 75, 100][ages.length];
    if (now === 25 || now === 75) page.mutate(iframe.contentDocument);
    if (now === 50) iframe.contentDocument = childDocument();
    const age = page.evaluate(source);
    ages.push(age);
    return age;
  };

  assert.equal(await cdp.waitForSettle(1, { quietMs: 20 }), 'quiet');
  assert.deepEqual(ages, [0, 0, 0, 0, 25]);
});

for (const keepRedrawing of [false, true]) {
  test(`visible OOPIF redraws ${keepRedrawing ? 'respect the settle cap' : 'delay settle until quiet'}`, async () => {
    let now = 0;
    const top = settlePage({ now: () => now });
    const child = settlePage({ now: () => now });
    const cdp = new CdpController();
    cdp.withSession = (tabId, fn) => fn({ tabId });
    cdp.childSessions.set('frame', { type: 'iframe', sessionId: 'frame' });
    cdp.childSessions.set('worker', { type: 'worker', sessionId: 'worker' });
    cdp.noteRequestStart('sse', 'EventSource');
    cdp.noteRequestStart('ws', 'WebSocket');
    const ages = [];
    const targets = new Set();
    cdp.evaluate = async ({ sessionId }, source) => {
      targets.add(sessionId);
      if (sessionId !== 'frame') return top.evaluate(source);
      if (!source.includes('const idle = performance.now() - watch.at')) return child.evaluate(source);
      now += 25;
      if (keepRedrawing || ages.length < 3) child.mutate({}, child.root);
      const age = child.evaluate(source);
      ages.push(age);
      return age;
    };

    const expected = keepRedrawing ? 'timeout' : 'quiet';
    assert.equal(await cdp.waitForSettle(1, { quietMs: 20, timeoutMs: keepRedrawing ? 150 : 1000 }), expected);
    assert.deepEqual(targets, new Set([undefined, 'frame']));
    if (keepRedrawing) assert.ok(ages.length > 0 && ages.every((age) => age === 0));
    else assert.deepEqual(ages, [0, 0, 0, 25]);
    assert.equal(top.evaluate('window.__agySettleWatch'), undefined);
    assert.equal(child.evaluate('window.__agySettleWatch'), undefined);
  });
}
