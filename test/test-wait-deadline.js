import assert from 'node:assert/strict';
import test from 'node:test';
import { getEventListeners } from 'node:events';
import { runInNewContext } from 'node:vm';
import timersPromises from 'node:timers/promises';
import { CdpController } from '../extension/agent/cdp/cdp-controller.js';
import { buildClearRefsScript, buildWaitProbeScript } from '../extension/agent/page-scripts/control.js';
import { buildFileInputScript } from '../extension/agent/page-scripts/upload.js';
import { MAX_FRAME_PROBES } from '../extension/agent/snapshot/snapshot-frames.js';

const tree = { frameTree: { frame: { id: 'main', url: 'https://example.com' }, childFrames: [{ frame: { id: 'child', url: 'https://example.com/child' } }] } };

test('wait probe finds a visible ref in a frame shadow root and detects its absence', () => {
  const button = {
    tagName: 'BUTTON',
    getBoundingClientRect: () => ({ width: 10, height: 10 }),
    checkVisibility: () => true,
  };
  const shadowRoot = {
    querySelector: (selector) => selector === '[data-agy-ref="7"]' ? button : null,
    querySelectorAll: () => [],
  };
  const child = { querySelectorAll: (selector) => selector === '*' ? [{ shadowRoot }] : [] };
  const document = { querySelectorAll: (selector) => selector === 'iframe, frame' ? [{ contentDocument: child }] : [] };
  assert.equal(runInNewContext(buildWaitProbeScript({ ref: 7 }), { document }).matched, true);
  assert.equal(runInNewContext(buildWaitProbeScript({ ref: 8, state: 'hidden' }), { document }).matched, true);
  assert.equal(runInNewContext(buildWaitProbeScript({ url: '/done' }), { location: { href: 'https://example.com/done' } }).detail, 'url contains /done');
});

test('clear refs visits each reachable root once despite cycles and inaccessible DOM queries', () => {
  const removed = [];
  const ref = { removeAttribute: (name) => removed.push(name) };
  const shadow = {
    querySelectorAll(selector) {
      if (selector === '[data-agy-ref],[data-agy-found]') return [ref];
      if (selector === 'iframe, frame') throw new Error('inaccessible frames');
      return [];
    },
  };
  const child = {
    shadowRoot: shadow,
    querySelectorAll(selector) {
      if (selector === 'iframe, frame') return [{ contentDocument: document }];
      return [];
    },
  };
  const document = {
    querySelectorAll(selector) {
      if (selector === '*') throw new Error('inaccessible descendants');
      if (selector === 'iframe, frame') {
        return [
          { get contentDocument() { throw new Error('inaccessible document'); } },
          { contentDocument: child },
          { contentDocument: child },
        ];
      }
      return [];
    },
  };
  shadow.shadowRoot = child;
  runInNewContext(buildClearRefsScript(), { document }, { timeout: 1000 });
  assert.deepEqual(removed, ['data-agy-ref', 'data-agy-found']);
});

test('upload resolves a file input despite a cyclic shadow root and a failing descendant query', () => {
  const input = { tagName: 'INPUT', type: 'file' };
  const control = { querySelectorAll: () => [] };
  control.shadowRoot = {
    shadowRoot: control,
    querySelectorAll(selector) {
      if (selector === '*') throw new Error('inaccessible descendants');
      return selector === 'input' ? [input] : [];
    },
  };
  const document = {
    querySelector: (selector) => selector === '[data-agy-ref="7"]' ? control : null,
    querySelectorAll: () => [],
  };
  assert.equal(runInNewContext(buildFileInputScript(7), { document }, { timeout: 1000 }), input);
});

function harness(t, respond) {
  const original = globalThis.chrome;
  const calls = [];
  globalThis.chrome = {
    runtime: {},
    debugger: {
      sendCommand(target, method, params, callback) {
        const call = { target, method, params, callback };
        calls.push(call);
        respond(call, calls);
      },
    },
  };
  t.after(() => { globalThis.chrome = original; });
  const ctl = new CdpController();
  ctl.session = { tabId: 1, target: { tabId: 1 } };
  return { ctl, calls };
}

function reply(call) {
  if (call.method === 'Page.getFrameTree') call.callback(tree);
  else if (call.method === 'Page.createIsolatedWorld') call.callback({ executionContextId: call.params.frameId === 'child' ? 2 : 1 });
  else if (call.method === 'DOM.getFrameOwner') call.callback({ backendNodeId: call.params.frameId });
  else if (call.method === 'DOM.resolveNode') call.callback({ object: { objectId: String(call.params.backendNodeId) } });
  else if (call.method === 'Runtime.callFunctionOn') call.callback({ result: { value: true } });
  else if (call.method === 'Runtime.releaseObject') call.callback({});
  else call.callback({ result: { value: { matched: false, present: false } } });
}

test('blank frame probes admit shadow-only text and controls without exceeding the probe cap', async (t) => {
  function root({ hosts = [], control = null, textNodes = [] } = {}) {
    return {
      innerText: '',
      querySelector: (selector) => selector.split(', ').includes(control) ? {} : null,
      querySelectorAll: () => hosts,
      textNodes,
    };
  }
  const host = (options) => ({ shadowRoot: root(options) });
  const empty = root({ hosts: [host({ textNodes: [
    { nodeValue: '  ' },
    { nodeValue: ':host { display: block }', parentElement: { matches: (selector) => selector.includes('style') } },
  ] })] });
  const text = root({ hosts: [host({ hosts: [host({ textNodes: [{ nodeValue: 'Shadow text' }] })] })] });
  const button = root({ hosts: [host({ control: 'button' })] });
  const bodies = [empty, text, button, ...Array(MAX_FRAME_PROBES - 3).fill(empty), text];
  const childFrames = bodies.map((_, i) => ({ frame: { id: String(i), url: 'about:blank' } }));
  const { ctl, calls } = harness(t, (call) => {
    if (call.method === 'Page.getFrameTree') {
      call.callback({ frameTree: { ...tree.frameTree, childFrames } });
    } else if (call.method === 'Page.createIsolatedWorld') {
      call.callback({ executionContextId: Number(call.params.frameId) + 1 });
    } else if (call.method === 'Runtime.evaluate') {
      const document = {
        body: bodies[call.params.contextId - 1],
        createTreeWalker(shadowRoot) {
          const nodes = shadowRoot.textNodes.values();
          return { nextNode: () => nodes.next().value };
        },
      };
      call.callback({ result: { value: runInNewContext(call.params.expression, { document }) } });
    }
  });

  const result = await ctl.eachChildFrame({ tabId: 1 }, { concurrency: 1 }, async (_scope, meta) => meta.frameId);

  assert.deepEqual(result.results.map(({ value }) => value), ['1', '2']);
  assert.equal(result.uncertainBlankCount, 1);
  assert.equal(calls.filter(({ method }) => method === 'Runtime.evaluate').length, MAX_FRAME_PROBES);
});

for (const phase of ['frame tree', 'isolated world', 'probe', 'child tree', 'child world', 'child probe', 'context refresh', 'retry probe', 'child session tree']) {
  test(`wait deadline bounds ${phase} and ignores late callbacks`, { timeout: 3000 }, async (t) => {
    let blocked;
    let evaluations = 0;
    let trees = 0;
    let worlds = 0;
    const { ctl, calls } = harness(t, (call) => {
      if (call.method === 'Runtime.evaluate') evaluations += 1;
      if (call.method === 'Page.getFrameTree') trees += 1;
      if (call.method === 'Page.createIsolatedWorld') worlds += 1;
      const shouldBlock = {
        'frame tree': trees === 1,
        'isolated world': worlds === 1,
        probe: evaluations === 1,
        'child tree': trees === 2,
        'child world': worlds === 2,
        'child probe': evaluations === 2,
        'context refresh': trees === 2,
        'retry probe': evaluations === 2,
        'child session tree': Boolean(call.target.sessionId),
      }[phase];
      if (shouldBlock) {
        blocked = call;
        return;
      }
      if (['context refresh', 'retry probe'].includes(phase) && call.method === 'Runtime.evaluate' && evaluations === 1) {
        chrome.runtime.lastError = { message: 'Execution context was destroyed.' };
        call.callback();
        delete chrome.runtime.lastError;
        return;
      }
      reply(call);
    });
    if (phase === 'child session tree') ctl.childSessions.set('session', { type: 'iframe', sessionId: 'session', url: 'about:blank' });
    const abort = new AbortController();
    const started = Date.now();
    const args = ['context refresh', 'retry probe'].includes(phase) ? { ref: 1 } : { text: 'missing' };
    assert.deepEqual(await ctl.waitFor(1, { ...args, timeoutMs: 200, signal: abort.signal }), { ok: false, reason: 'timeout' });
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 180, `${phase}: ${elapsed}ms`);
    assert.ok(blocked, phase);
    assert.equal(ctl._dialogWaiters.size, 0);
    assert.equal(getEventListeners(abort.signal, 'abort').length, 0);
    const sent = calls.length;
    reply(blocked);
    await timersPromises.setTimeout(20);
    assert.equal(calls.length, sent, 'late success must not trigger another probe or scope refresh');
    chrome.runtime.lastError = { message: 'late failure' };
    blocked.callback();
    delete chrome.runtime.lastError;
    await timersPromises.setTimeout(0);
    assert.equal(ctl._dialogWaiters.size, 0);
  });
}

for (const frame of ['main', 'child']) {
  for (const reason of ['timeout', 'aborted']) {
    test(`MCP wait returns ${reason} while reading the ${frame} frame URL`, { timeout: 1000 }, async (t) => {
      const lookup = Promise.withResolvers();
      const checked = [];
      const mainUrl = 'https://example.com';
      const { ctl, calls } = harness(t, (call) => {
        if (call.params.expression !== 'location.href') return reply(call);
        if (call.params.contextId === (frame === 'main' ? 1 : 2)) {
          lookup.resolve(call);
        } else {
          call.callback({ result: { value: mainUrl } });
        }
      });
      const abort = new AbortController();
      const pending = ctl.waitFor(1, {
        text: 'missing',
        timeoutMs: reason === 'timeout' ? 200 : 15000,
        signal: abort.signal,
        sourceAllowed: (url) => {
          checked.push(url);
          return new URL(url).origin === mainUrl;
        },
      });
      const blocked = await lookup.promise;
      if (reason === 'aborted') abort.abort();
      assert.deepEqual(await pending, { ok: false, reason });
      assert.equal(ctl._dialogWaiters.size, 0);

      const sent = calls.length;
      const policyChecks = checked.length;
      const lateUrl = reason === 'aborted' ? mainUrl : 'https://outside.test';
      blocked.callback({ result: { value: lateUrl } });
      await timersPromises.setTimeout(0);
      assert.equal(calls.length, sent, 'late URL must not trigger another command');
      assert.equal(checked.length, policyChecks, 'late URL must not reach the host policy');
    });
  }
}

test('wait polling stops without sending a probe at the deadline', { timeout: 2000 }, async (t) => {
  const { ctl, calls } = harness(t, reply);
  assert.deepEqual(await ctl.waitFor(1, { ref: 1, timeoutMs: 200 }), { ok: false, reason: 'timeout' });
  const sent = calls.length;
  await timersPromises.setTimeout(200);
  assert.equal(calls.length, sent, 'no command may be sent after the wait times out');
});

for (const phase of ['scope', 'probe', 'child probe', 'sleep']) {
  test(`aborting during ${phase} clears command and signal state`, { timeout: 2000 }, async (t) => {
    let blocked;
    let evaluations = 0;
    const { ctl, calls } = harness(t, (call) => {
      if (call.method === 'Runtime.evaluate') evaluations += 1;
      if ((phase === 'scope' && call.method === 'Page.getFrameTree')
        || (phase === 'probe' && evaluations === 1)
        || (phase === 'child probe' && evaluations === 2)) {
        blocked = call;
        return;
      }
      reply(call);
    });
    const abort = new AbortController();
    const pending = ctl.waitFor(1, { text: 'missing', timeoutMs: 1000, signal: abort.signal });
    await timersPromises.setTimeout(20);
    abort.abort();
    assert.deepEqual(await pending, { ok: false, reason: 'aborted' });
    assert.equal(ctl._dialogWaiters.size, 0);
    assert.equal(getEventListeners(abort.signal, 'abort').length, 0);
    const sent = calls.length;
    if (blocked) reply(blocked);
    await timersPromises.setTimeout(20);
    assert.equal(calls.length, sent);
  });
}

test('wait preserves successful, hidden, url, dialog, invalid and plain-duration outcomes', async (t) => {
  const { ctl } = harness(t, (call) => {
    if (call.method === 'Runtime.evaluate') call.callback({ result: { value: { matched: true, present: true, detail: 'matched' } } });
    else reply(call);
  });
  assert.deepEqual(await ctl.waitFor(1, { text: 'present' }), { ok: true, detail: 'visible' });
  assert.deepEqual(await ctl.waitFor(1, { ref: 1, state: 'hidden' }), { ok: true, detail: 'matched' });
  assert.deepEqual(await ctl.waitFor(1, { url: 'example.com' }), { ok: true, detail: 'matched' });
  ctl.pendingDialog = { type: 'alert', message: 'hello' };
  assert.equal((await ctl.waitFor(1, { text: 'present' })).reason, 'dialog_open');
  ctl.pendingDialog = null;
  assert.deepEqual(await ctl.waitFor(1, {}), { ok: false, reason: 'bad_wait' });
  assert.deepEqual(await ctl.waitFor(1, { timeoutMs: 200 }), { ok: true, detail: 'waited 200ms' });
});

test('wait hidden requires both text and ref to be hidden', async (t) => {
  let textVisible = true;
  let refVisible = false;
  const style = { display: 'block', visibility: 'visible' };
  const { ctl } = harness(t, (call) => {
    if (call.method !== 'Runtime.evaluate') return reply(call);
    const value = runInNewContext(call.params.expression, {
      document: {
        body: { nodeType: 1, tagName: 'BODY', childNodes: textVisible ? [{ nodeType: 3, textContent: 'Ready' }] : [] },
        querySelector: () => refVisible ? { getBoundingClientRect: () => ({ width: 20, height: 20 }) } : null,
        querySelectorAll: () => [],
      },
      getComputedStyle: () => style,
      window: { getComputedStyle: () => style },
    });
    call.callback({ result: { value } });
  });
  const conditions = { text: 'Ready', ref: 1, state: 'hidden', timeoutMs: 200 };
  assert.deepEqual(await ctl.waitFor(1, conditions), { ok: false, reason: 'timeout' });
  textVisible = false;
  refVisible = true;
  assert.deepEqual(await ctl.waitFor(1, conditions), { ok: false, reason: 'timeout' });
  refVisible = false;
  assert.deepEqual(await ctl.waitFor(1, conditions), { ok: true, detail: 'hidden' });
});

test('wait hidden does not succeed when the child frame tree is unavailable', async (t) => {
  const { ctl } = harness(t, (call) => {
    if (call.method === 'Page.getFrameTree') {
      chrome.runtime.lastError = { message: 'frame tree unavailable' };
      call.callback();
      delete chrome.runtime.lastError;
    } else {
      reply(call);
    }
  });
  ctl.scopeFor = async (target) => ({ target, contextId: undefined });

  assert.deepEqual(await ctl.textInChildFrames({ tabId: 1 }, 'Ready'), {
    present: false,
    unread: [],
    uncertainBlankCount: 0,
    frameTreeUnavailable: true,
  });
  assert.deepEqual(
    await ctl.waitFor(1, { text: 'Ready', state: 'hidden', timeoutMs: 200 }),
    { ok: false, reason: 'timeout' },
  );
});

test('wait matches the top-level URL and a child-frame ref', async (t) => {
  const { ctl } = harness(t, (call) => {
    if (call.method !== 'Runtime.evaluate') return reply(call);
    const child = call.params.contextId === 2;
    const value = runInNewContext(call.params.expression, {
      document: {
        querySelector: () => child ? { getBoundingClientRect: () => ({ width: 20, height: 20 }) } : null,
        querySelectorAll: () => [],
      },
      location: { href: child ? 'https://example.com/child' : 'https://example.com/done' },
      window: { getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) },
    });
    call.callback({ result: { value } });
  });
  const conditions = { ref: 1, frameId: 'child', timeoutMs: 200 };
  assert.deepEqual(await ctl.waitFor(1, { ...conditions, url: '/done' }), { ok: true, detail: 'visible' });
  assert.deepEqual(await ctl.waitFor(1, { ...conditions, url: '/child' }), { ok: false, reason: 'timeout' });
});

test('deadline clears all concurrent child probes before returning', { timeout: 2000 }, async (t) => {
  const blocked = [];
  const { ctl, calls } = harness(t, (call) => {
    if (call.method === 'Page.getFrameTree') {
      const expanded = structuredClone(tree);
      expanded.frameTree.childFrames.push({ frame: { id: 'second', url: 'https://example.com/second' } });
      call.callback(expanded);
    } else if (call.method === 'Page.createIsolatedWorld') {
      call.callback({ executionContextId: call.params.frameId === 'main' ? 1 : 2 });
    } else if (call.params.contextId === 2) {
      blocked.push(call);
    } else {
      reply(call);
    }
  });
  assert.deepEqual(await ctl.waitFor(1, { text: 'missing', timeoutMs: 200 }), { ok: false, reason: 'timeout' });
  assert.equal(blocked.length, 2);
  assert.equal(ctl._dialogWaiters.size, 0);
  const sent = calls.length;
  for (const call of blocked) reply(call);
  await timersPromises.setTimeout(20);
  assert.equal(calls.length, sent);
});

test('context loss can refresh the scope and match before the same deadline', async (t) => {
  let evaluations = 0;
  const { ctl, calls } = harness(t, (call) => {
    if (call.method !== 'Runtime.evaluate') return reply(call);
    evaluations += 1;
    if (evaluations === 1) {
      chrome.runtime.lastError = { message: 'Execution context was destroyed.' };
      call.callback();
      delete chrome.runtime.lastError;
    } else {
      call.callback({ result: { value: { matched: true, detail: 'visible' } } });
    }
  });
  assert.deepEqual(await ctl.waitFor(1, { ref: 1, timeoutMs: 200 }), { ok: true, detail: 'visible' });
  assert.equal(calls.filter((call) => call.method === 'Page.createIsolatedWorld').length, 2);
  assert.equal(ctl._dialogWaiters.size, 0);
});

test('a matching probe observed at the deadline returns timeout', async (t) => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const { ctl } = harness(t, (call) => {
    if (call.method === 'Runtime.evaluate') {
      now += 200;
      call.callback({ result: { value: { matched: true, detail: 'visible' } } });
    } else {
      reply(call);
    }
  });
  assert.deepEqual(await ctl.waitFor(1, { ref: 1, timeoutMs: 200 }), { ok: false, reason: 'timeout' });
  assert.equal(ctl._dialogWaiters.size, 0);
});

for (const phase of ['attach', 'detach']) {
  for (const outcome of ['timeout', 'aborted']) {
    test(`wait bounds ${phase} on ${outcome} and cleans up late attachment`, { timeout: 3000 }, async (t) => {
      const { ctl, calls } = harness(t, reply);
      ctl.session = null;
      const abort = new AbortController();
      const { promise: releasePromise, resolve: release } = Promise.withResolvers();
      const { promise: started, resolve: entered } = Promise.withResolvers();
      let detached = 0;
      chrome.debugger.attach = () => {
        if (phase !== 'attach') return Promise.resolve();
        entered();
        return releasePromise;
      };
      chrome.debugger.detach = () => {
        detached++;
        if (phase !== 'detach') return Promise.resolve();
        entered();
        return releasePromise;
      };
      ctl.scopeFor = async () => ({});
      ctl.evaluateScoped = async () => ({ matched: true });
      const waiting = ctl.waitFor(1, { ref: 1, timeoutMs: 200, signal: abort.signal });
      await started;
      if (outcome === 'aborted') abort.abort();
      const result = await waiting;
      assert.deepEqual(result, phase === 'detach'
        ? { ok: true, detail: 'matched' }
        : { ok: false, reason: outcome });
      release();
      await timersPromises.setTimeout(0);
      assert.equal(detached, 1);
      assert.equal(calls.length, 0);
      assert.equal(getEventListeners(abort.signal, 'abort').length, 0);
    });
  }
}

for (const phase of ['install response', 'install execution', 'read', 'stop']) {
  test(`hidden settle releases the next step when ${phase} stalls`, { timeout: 2000 }, async (t) => {
    const window = {};
    const document = {
      documentElement: { nodeType: 1, querySelectorAll: () => [] },
      visibilityState: 'hidden',
      addEventListener() {},
      removeEventListener() {},
    };
    const page = { window, document, performance, MutationObserver: class {
      observe() {}
      disconnect() {}
    } };
    const execute = ({ params }) => runInNewContext(params.expression, page);
    let release;
    let nextInstalled;
    const { ctl } = harness(t, (call) => {
      const { expression } = call.params;
      const stage = expression.includes('const root = document.documentElement') ? 'install'
        : expression.includes('const idle = performance.now() - watch.at') ? 'read'
          : expression.includes('watch.obs.disconnect()') ? 'stop' : 'visibility';
      const replyValue = (value) => call.callback({ result: { value } });
      if (!release && (phase === stage || phase.startsWith(`${stage} `))) {
        if (phase === 'install response') {
          const value = execute(call);
          release = () => replyValue(value);
        } else {
          release = () => replyValue(execute(call));
        }
      } else {
        replyValue(execute(call));
        if (stage === 'install') nextInstalled?.resolve(window.__agySettleWatch);
      }
    });
    ctl.commandTimeoutMs = 1000;
    const started = performance.now();
    assert.equal(await ctl.waitForSettle(1, { timeoutMs: 400, quietMs: 20 }), 'timeout');
    assert.ok(performance.now() - started < 900);
    assert.equal(typeof release, 'function');
    if (phase !== 'stop') assert.equal(window.__agySettleWatch, undefined);

    nextInstalled = Promise.withResolvers();
    const previousWatch = window.__agySettleWatch;
    const next = ctl.waitForSettle(1, { timeoutMs: 500, quietMs: 20 });
    const activeWatch = await nextInstalled.promise;
    release();
    assert.equal(window.__agySettleWatch, activeWatch);
    assert.notEqual(activeWatch, previousWatch);
    assert.equal(await next, 'quiet');
    assert.equal(window.__agySettleWatch, undefined);
  });
}

function hostElement({ display = 'block', visibility = 'visible', closedDetails = false } = {}) {
  const body = { tagName: 'BODY', parentElement: null, children: [] };
  const details = { tagName: 'DETAILS', open: !closedDetails, parentElement: body, children: [] };
  details.children = [{ tagName: 'SUMMARY', parentElement: details }];
  return {
    tagName: 'IFRAME',
    nodeType: 1,
    style: { display, visibility },
    parentElement: closedDetails ? details : body,
    getBoundingClientRect: () => ({ width: 240, height: 160, top: 0, left: 0, right: 240, bottom: 160 }),
  };
}

function childDocumentReads(calls) {
  return calls.filter((call) => (
    (call.method === 'Runtime.evaluate' && (call.target.sessionId || call.params.contextId === 2 || call.params.contextId === 3))
    || (call.method === 'Page.createIsolatedWorld' && call.params.frameId !== 'main')
  ));
}

function leafDocumentReads(calls) {
  return calls.filter((call) => (
    (call.method === 'Runtime.evaluate' && call.params.contextId === 3)
    || (call.method === 'Page.createIsolatedWorld' && call.params.frameId === 'leaf')
  ));
}

function frameWaitHarness(t, { sameOrigin = false, crossOrigin = false, host = {}, childReadable = true, childPresent = false, ownerUnknown = false, nestedSame = false, nestedCross = false, midHost = {}, leafHost = {}, xoHost = null, leafPresent = true, refElement } = {}) {
  const hosts = {};
  if (!ownerUnknown) {
    if (sameOrigin) hosts.child = hostElement(host);
    if (crossOrigin) hosts['xo-frame'] = hostElement(xoHost ?? host);
    if (nestedSame) {
      hosts.mid = hostElement(midHost);
      hosts.leaf = hostElement(leafHost);
    }
    if (nestedCross) {
      hosts['xo-frame'] = hostElement(xoHost ?? host);
      hosts.leaf = hostElement(leafHost);
    }
  }
  const calls = [];
  const original = globalThis.chrome;
  globalThis.chrome = {
    runtime: {},
    debugger: {
      sendCommand(target, method, params, callback) {
        const call = { target, method, params, callback };
        calls.push(call);
        if (method === 'Page.getFrameTree') {
          if (target.sessionId) {
            callback({
              frameTree: {
                frame: { id: 'xo-frame', url: 'https://other.example/embed', parentId: 'main', securityOrigin: 'https://other.example' },
                ...(nestedCross ? { childFrames: [{ frame: { id: 'leaf', url: 'https://other.example/leaf', parentId: 'xo-frame', securityOrigin: 'https://other.example' } }] } : {}),
              },
            });
            return;
          }
          callback({
            frameTree: {
              frame: { id: 'main', url: 'https://example.com', securityOrigin: 'https://example.com' },
              childFrames: nestedSame
                ? [{ frame: { id: 'mid', url: 'https://example.com/mid', parentId: 'main', securityOrigin: 'https://example.com' }, childFrames: [{ frame: { id: 'leaf', url: 'https://example.com/leaf', parentId: 'mid', securityOrigin: 'https://example.com' } }] }]
                : sameOrigin ? [{ frame: { id: 'child', url: 'https://example.com/child', parentId: 'main', securityOrigin: 'https://example.com' } }] : [],
            },
          });
          return;
        }
        if (method === 'Page.createIsolatedWorld') {
          if (!childReadable && params.frameId === 'child') {
            chrome.runtime.lastError = { message: 'Cannot find frame' };
            callback();
            delete chrome.runtime.lastError;
            return;
          }
          callback({ executionContextId: params.frameId === 'leaf' ? 3 : (params.frameId === 'child' || params.frameId === 'mid') ? 2 : 1 });
          return;
        }
        if (method === 'DOM.getFrameOwner') {
          const ownerSession = nestedCross && params.frameId === 'leaf' ? 'xo' : '';
          callback((target.sessionId || '') === ownerSession && hosts[params.frameId] ? { backendNodeId: params.frameId } : {});
          return;
        }
        if (method === 'DOM.resolveNode') {
          callback({ object: { objectId: params.backendNodeId } });
          return;
        }
        if (method === 'Runtime.callFunctionOn') {
          const value = runInNewContext(`(${params.functionDeclaration}).call(host)`, {
            host: hosts[params.objectId],
            window: { getComputedStyle: (el) => el.style },
          });
          callback({ result: { value } });
          return;
        }
        if (method === 'Runtime.releaseObject') {
          callback({});
          return;
        }
        if (method === 'Runtime.evaluate') {
          const child = Boolean(target.sessionId) || params.contextId === 2 || params.contextId === 3;
          if (child && !childReadable) {
            chrome.runtime.lastError = { message: 'Execution context was destroyed.' };
            callback();
            delete chrome.runtime.lastError;
            return;
          }
          if (refElement) {
            const location = { href: child ? 'https://other.example/embed' : 'https://example.com' };
            const value = runInNewContext(params.expression, {
              document: { querySelector: (selector) => child && selector === '[data-agy-ref="1"]' ? refElement : null },
              window: { getComputedStyle: (el) => el.style },
              location,
            });
            callback({ result: { value } });
            return;
          }
          const present = params.contextId === 3
            ? leafPresent
            : nestedSame && params.contextId === 2
              ? false
              : nestedCross && target.sessionId && !params.contextId
                ? false
                : child && childPresent;
          callback({ result: { value: present ? { present: true, matched: true } : { present: false, matched: false, urlMatched: true } } });
          return;
        }
        callback({});
      },
    },
  };
  t.after(() => { globalThis.chrome = original; });
  const ctl = new CdpController();
  ctl.session = { tabId: 1, target: { tabId: 1 } };
  if (crossOrigin) ctl.childSessions.set('xo', { type: 'iframe', sessionId: 'xo', url: 'https://other.example/embed' });
  return { ctl, calls, hosts };
}

for (const origin of ['same-origin', 'cross-origin']) {
  const crossOrigin = origin === 'cross-origin';
  const host = crossOrigin ? { closedDetails: true } : { display: 'none', visibility: 'visible' };

  test(`hidden ${origin} iframe text is not visible`, { timeout: 2000 }, async (t) => {
    const { ctl, calls } = frameWaitHarness(t, { sameOrigin: !crossOrigin, crossOrigin, host, childPresent: true });
    assert.deepEqual(await ctl.waitFor(1, { text: 'Ready', timeoutMs: 200 }), { ok: false, reason: 'timeout' });
    assert.equal(childDocumentReads(calls).length, 0);
    assert.ok(calls.some((call) => call.method === 'Runtime.callFunctionOn'));
    assert.deepEqual(await ctl.waitFor(1, { text: 'Ready', state: 'hidden', timeoutMs: 1000 }), { ok: true, detail: 'hidden' });
  });

  test(`shown ${origin} iframe text still counts as visible`, { timeout: 2000 }, async (t) => {
    const { ctl } = frameWaitHarness(t, { sameOrigin: !crossOrigin, crossOrigin, childPresent: true });
    assert.deepEqual(await ctl.waitFor(1, { text: 'Ready', timeoutMs: 1000 }), { ok: true, detail: 'visible' });
    assert.deepEqual(await ctl.waitFor(1, { text: 'Ready', state: 'hidden', timeoutMs: 200 }), { ok: false, reason: 'timeout' });
  });
}

test('unreadable shown child frames stay unread instead of visible', { timeout: 2000 }, async (t) => {
  const { ctl } = frameWaitHarness(t, { sameOrigin: true, crossOrigin: true, childReadable: false, childPresent: true });
  assert.deepEqual(await ctl.textInChildFrames({ tabId: 1 }, 'Ready'), {
    present: false,
    unread: ['https://example.com/child', 'https://other.example/embed'],
    uncertainBlankCount: 0,
    frameTreeUnavailable: false,
  });
  assert.deepEqual(await ctl.waitFor(1, { text: 'Ready', timeoutMs: 200 }), { ok: false, reason: 'timeout' });
  const hidden = await ctl.waitFor(1, { text: 'Ready', state: 'hidden', timeoutMs: 1000 });
  assert.equal(hidden.ok, true);
  assert.deepEqual(hidden.unreadFrames, ['https://example.com/child', 'https://other.example/embed']);
  assert.match(hidden.detail, /읽지 못한 프레임/);
  assert.notEqual(hidden.detail, 'visible');
});

test('unknown host visibility stays unread instead of visible', { timeout: 2000 }, async (t) => {
  const { ctl, calls } = frameWaitHarness(t, { sameOrigin: true, ownerUnknown: true, childPresent: true });
  assert.deepEqual(await ctl.textInChildFrames({ tabId: 1 }, 'Ready'), {
    present: false,
    unread: ['https://example.com/child'],
    uncertainBlankCount: 0,
    frameTreeUnavailable: false,
  });
  assert.equal(childDocumentReads(calls).length, 0);
  assert.deepEqual(await ctl.waitFor(1, { text: 'Ready', timeoutMs: 200 }), { ok: false, reason: 'timeout' });
  const hidden = await ctl.waitFor(1, { text: 'Ready', state: 'hidden', timeoutMs: 1000 });
  assert.equal(hidden.ok, true);
  assert.deepEqual(hidden.unreadFrames, ['https://example.com/child']);
  assert.match(hidden.detail, /읽지 못한 프레임/);
});

test('hidden same-origin mid frame hides nested leaf text', { timeout: 2000 }, async (t) => {
  const { ctl, calls } = frameWaitHarness(t, { nestedSame: true, midHost: { display: 'none' }, leafPresent: true });
  assert.deepEqual(await ctl.waitFor(1, { text: 'Ready', timeoutMs: 200 }), { ok: false, reason: 'timeout' });
  assert.equal(childDocumentReads(calls).length, 0);
  assert.deepEqual(await ctl.waitFor(1, { text: 'Ready', state: 'hidden', timeoutMs: 1000 }), { ok: true, detail: 'hidden' });
});

test('hidden leaf inside shown cross-origin frame is not visible', { timeout: 2000 }, async (t) => {
  const { ctl, calls } = frameWaitHarness(t, { crossOrigin: true, nestedCross: true, leafHost: { display: 'none' }, leafPresent: true });
  assert.deepEqual(await ctl.waitFor(1, { text: 'Ready', timeoutMs: 200 }), { ok: false, reason: 'timeout' });
  assert.equal(leafDocumentReads(calls).length, 0);
  assert.deepEqual(await ctl.waitFor(1, { text: 'Ready', state: 'hidden', timeoutMs: 1000 }), { ok: true, detail: 'hidden' });
});

test('shown leaf inside cross-origin frame still counts as visible', { timeout: 2000 }, async (t) => {
  const { ctl } = frameWaitHarness(t, { crossOrigin: true, nestedCross: true, leafPresent: true });
  assert.deepEqual(await ctl.waitFor(1, { text: 'Ready', timeoutMs: 1000 }), { ok: true, detail: 'visible' });
});

for (const [label, frames, scope, hiddenHost] of [
  ['same-origin', { sameOrigin: true }, { frameId: 'child' }, 'child'],
  ['cross-origin', { crossOrigin: true }, { sessionId: 'xo' }, 'xo-frame'],
  ['nested same-origin', { nestedSame: true }, { frameId: 'leaf' }, 'mid'],
  ['nested cross-origin', { crossOrigin: true, nestedCross: true }, { sessionId: 'xo', frameId: 'leaf' }, 'xo-frame'],
]) {
  test(`ref wait follows the ${label} iframe owner visibility`, { timeout: 3000 }, async (t) => {
    const refElement = { ...hostElement(), tagName: 'BUTTON' };
    const { ctl, hosts } = frameWaitHarness(t, { ...frames, refElement });
    const args = { ref: 1, ...scope, url: 'https://example.com', timeoutMs: 200 };
    assert.deepEqual(await ctl.waitFor(1, args), { ok: true, detail: 'visible' });

    hosts[hiddenHost].style.visibility = 'hidden';
    assert.deepEqual(await ctl.waitFor(1, args), { ok: false, reason: 'timeout' });
    assert.deepEqual(await ctl.waitFor(1, { ...args, state: 'hidden' }), { ok: true, detail: 'hidden' });
    assert.deepEqual(await ctl.waitFor(1, { ...args, url: '/not-here', state: 'hidden' }), { ok: false, reason: 'timeout' });

    const visibleWait = ctl.waitFor(1, { ...args, timeoutMs: 1000 });
    await timersPromises.setTimeout(50);
    hosts[hiddenHost].style.visibility = 'visible';
    assert.deepEqual(await visibleWait, { ok: true, detail: 'visible' });
  });
}

for (const stalledMethod of ['Page.getFrameTree', 'DOM.getFrameOwner']) {
  test(`ref wait returns timeout when ${stalledMethod} stalls during frame visibility check`, { timeout: 2000 }, async (t) => {
    const refElement = { ...hostElement(), tagName: 'BUTTON' };
    const { ctl, calls } = frameWaitHarness(t, { sameOrigin: true, refElement });
    const sendCommand = chrome.debugger.sendCommand;
    chrome.debugger.sendCommand = (target, method, params, callback) => {
      if (method === stalledMethod && calls.some((call) => call.method === 'Runtime.evaluate')) return;
      sendCommand(target, method, params, callback);
    };
    ctl.commandTimeoutMs = 25;

    assert.deepEqual(await ctl.waitFor(1, { ref: 1, frameId: 'child', timeoutMs: 1000 }), { ok: false, reason: 'timeout' });
  });
}

test('concurrent host lookups for one frame share a single owner query', { timeout: 2000 }, async (t) => {
  const { ctl, calls } = frameWaitHarness(t, { sameOrigin: true });
  const cache = new Map();
  const [first, second] = await Promise.all([
    ctl.cachedFrameHostShown([{ tabId: 1 }], 'child', {}, cache),
    ctl.cachedFrameHostShown([{ tabId: 1 }], 'child', {}, cache),
  ]);
  assert.equal(first, true);
  assert.equal(second, true);
  assert.equal(calls.filter((call) => call.method === 'DOM.getFrameOwner' && call.params.frameId === 'child').length, 1);
});

test('wait probe redacts sensitive body text and ignores inert subtrees', () => {
  const style = { display: 'block', visibility: 'visible', opacity: '1' };
  const textNode = (textContent) => ({ nodeType: 3, textContent });
  const el = (tagName, childNodes, { inert = false, modal = false, label = '' } = {}) => {
    const node = {
      nodeType: 1,
      tagName,
      inert,
      childNodes,
      hasAttribute: (name) => name === 'inert' && inert,
      getAttribute: (name) => name === 'aria-modal' && modal ? 'true' : name === 'aria-label' ? label : null,
      matches: (selector) => (selector === 'dialog:modal' && modal) || (selector === '[aria-modal="true"]' && modal),
      getBoundingClientRect: () => ({ width: 100, height: 40, left: 0, top: 0, right: 100, bottom: 40 }),
      checkVisibility: () => true,
    };
    for (const child of childNodes) child.parentElement = node;
    return node;
  };
  const makeDoc = (body, modals = []) => {
    const doc = {
      body,
      documentElement: { clientWidth: 100, clientHeight: 40 },
      querySelectorAll: (selector) => selector === 'dialog, [aria-modal="true"]' ? modals : [],
    };
    doc.defaultView = { getComputedStyle: () => style, innerWidth: 100, innerHeight: 40 };
    return doc;
  };
  const runProbe = (doc, text) => runInNewContext(buildWaitProbeScript({ text }), {
    document: doc,
    window: doc.defaultView,
    getComputedStyle: () => style,
  });

  const secretBody = el('BODY', [
    el('P', [textNode('sk_live_1234567890abcdef')]),
    el('P', [textNode('Password: Hunter2-Secret!')]),
    el('DIV', [textNode('inert hidden text')], { inert: true }),
    el('P', [textNode('visible text')]),
  ]);
  const secretDoc = makeDoc(secretBody);
  assert.equal(runProbe(secretDoc, 'sk_live_1234567890abcdef').matched, false);
  assert.equal(runProbe(secretDoc, 'Hunter2-Secret!').matched, false);
  assert.equal(runProbe(secretDoc, 'inert hidden text').matched, false);
  assert.equal(runProbe(secretDoc, 'visible text').matched, true);

  const inertModal = el('DIALOG', [textNode('inert native modal text')], { inert: true, modal: true });
  const inertModalDoc = makeDoc(el('BODY', [inertModal]), [inertModal]);
  assert.equal(runProbe(inertModalDoc, 'inert native modal text').matched, false);

  const sensitiveControl = el('PROGRESS', [
    el('DIV', [el('BUTTON', [textNode('inert action text')])], { inert: true }),
    el('BUTTON', [textNode('visible action text')]),
  ], { label: 'Password' });
  const controlDoc = makeDoc(el('BODY', [sensitiveControl]));
  assert.equal(runProbe(controlDoc, 'inert action text').matched, false);
  assert.equal(runProbe(controlDoc, 'visible action text').matched, true);

  const modal = el('DIALOG', [
    el('P', [textNode('sk_live_1234567890abcdef')]),
    el('DIV', [textNode('inert modal text')], { inert: true }),
    el('P', [textNode('modal visible text')]),
  ], { modal: true });
  const modalBody = el('BODY', [
    el('P', [textNode('outside modal text')]),
    el('DIV', [modal], { inert: true }),
  ]);
  const modalDoc = makeDoc(modalBody, [modal]);
  assert.equal(runProbe(modalDoc, 'outside modal text').matched, false);
  assert.equal(runProbe(modalDoc, 'sk_live_1234567890abcdef').matched, false);
  assert.equal(runProbe(modalDoc, 'inert modal text').matched, false);
  assert.equal(runProbe(modalDoc, 'modal visible text').matched, true);
});
