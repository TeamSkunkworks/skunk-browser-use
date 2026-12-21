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
    Date,
    performance: { now },
    setTimeout,
    clearTimeout,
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

for (const [timeoutMs, expected, end] of [[200, 'quiet', 159], [140, 'timeout', 140]]) {
  test(`late DOM redraw on a visible page ends in ${expected}`, async (t) => {
    const started = 1000;
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: started });
    const page = settlePage({ now: () => Date.now() - started });
    const cdp = new CdpController();
    cdp.withSession = (tabId, fn) => fn({ tabId });
    cdp.evaluate = async (_target, source) => page.evaluate(source);
    cdp.noteRequestStart('slow', 'XHR');

    let outcome;
    const pending = cdp.waitForSettle(1, { quietMs: 40, timeoutMs }).then((result) => { outcome = result; });
    const advance = async (elapsed) => {
      t.mock.timers.tick(started + elapsed - Date.now());
      await new Promise((resolve) => setImmediate(resolve));
    };

    await advance(0);
    await advance(40);
    await advance(80);
    cdp.noteRequestDone('slow');
    page.mutate(page.root);
    await advance(119);
    page.mutate(page.root);
    await advance(120);
    assert.equal(outcome, undefined, 'network quiet does not end settle immediately after the last redraw');

    await advance(end);
    assert.equal(outcome, expected);
    await pending;
    assert.equal(page.evaluate('window.__agySettleWatch'), undefined);
  });
}

for (const localName of ['iframe', 'frame']) {
  test(`same-origin ${localName} redraws and document replacement reset the DOM quiet window`, async () => {
    let now = 0;
    const childDocument = () => ({ nodeType: 9, querySelectorAll: () => [] });
    const frame = { localName, contentDocument: childDocument() };
    const unreadable = {
      localName: 'iframe',
      get contentDocument() { throw new Error('Frame unavailable'); },
    };
    const page = settlePage({ visibilityState: 'hidden', elements: [unreadable, frame], now: () => now });
    const cdp = new CdpController();
    cdp.withSession = (tabId, fn) => fn({ tabId });
    const ages = [];
    cdp.evaluate = async (_target, source) => {
      if (!source.includes('const idle = performance.now() - watch.at')) return page.evaluate(source);
      now = [0, 25, 50, 75, 100][ages.length];
      if (now === 25 || now === 75) page.mutate(frame.contentDocument);
      if (now === 50) frame.contentDocument = childDocument();
      const age = page.evaluate(source);
      ages.push(age);
      return age;
    };

    assert.equal(await cdp.waitForSettle(1, { quietMs: 20 }), 'quiet');
    assert.deepEqual(ages, [0, 0, 0, 0, 25]);
  });
}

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
