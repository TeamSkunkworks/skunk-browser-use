import assert from 'node:assert/strict';
import test from 'node:test';
import { CdpController } from '../extension/agent/cdp-controller.js';

test('frame owner script context preserves transformed geometry without fallback', async () => {
  const ctl = new CdpController();
  const commandOptions = { deadline: Date.now() + 1000, signal: new AbortController().signal };
  const calls = [];
  const frameContext = {
    x: 12.5,
    y: -3,
    scaleX: 1.25,
    scaleY: 0.75,
    clip: { left: 10, right: 110, top: -5, bottom: 75, collapsed: false },
  };
  ctl.sendCommand = async (_target, method, params, timeoutMs, options) => {
    calls.push({ method, params, timeoutMs, options });
    if (method === 'DOM.getFrameOwner') return { backendNodeId: 1 };
    if (method === 'DOM.resolveNode') return { object: { objectId: 'owner' } };
    if (method === 'Runtime.callFunctionOn') return { result: { value: frameContext } };
    return {};
  };

  const local = await ctl.localFrameContext({ tabId: 1 }, 'inner', commandOptions);

  assert.deepEqual(local, frameContext);
  assert.ok(calls.some((call) => call.method === 'Runtime.callFunctionOn' && call.params.returnByValue));
  assert.ok(!calls.some((call) => call.method === 'DOM.getBoxModel'));
  assert.ok(calls.every((call) => call.options === commandOptions));
});
for (const failure of ['DOM.resolveNode', 'Runtime.callFunctionOn', 'missing clip']) {
  test(`frame geometry fallback preserves its box and parent clip after ${failure}`, async () => {
    const ctl = new CdpController();
    ctl.sendCommand = async (_target, method) => {
      if (method === failure) throw new Error('owner script unavailable');
      if (method === 'DOM.getFrameOwner') return { backendNodeId: 1 };
      if (method === 'DOM.resolveNode') return { object: { objectId: 'owner' } };
      if (method === 'DOM.getBoxModel') return { model: { content: [5, 6, 105, 6, 105, 86, 5, 86], width: 100, height: 80 } };
      return {};
    };
    const local = await ctl.localFrameContext({ tabId: 1 }, 'inner');
    assert.deepEqual(local, {
      x: 5, y: 6,
      clip: { left: 5, right: 105, top: 6, bottom: 86, collapsed: false },
      clippingUnknown: true,
    });
    ctl.localFrameContext = async (_target, id) => id === 'outer'
      ? { x: 30, y: 40, clip: { left: 30, right: 100, top: 40, bottom: 80, collapsed: true } }
      : local;
    const parents = new Map([['top', ''], ['outer', 'top'], ['inner', 'outer'], ['nested', 'inner']]);
    const contexts = new Map();
    const inner = await ctl.frameContext({ tabId: 1 }, 'inner', parents, contexts);
    assert.deepEqual(inner, {
      x: 35, y: 46,
      clip: { left: 35, right: 100, top: 46, bottom: 80, collapsed: true },
      clippingUnknown: true,
    });
    const nested = await ctl.frameContext({ tabId: 1 }, 'nested', parents, contexts);
    assert.equal(nested.clippingUnknown, true);
    assert.equal(nested.clip.collapsed, true);
    assert.equal(nested.clip.right, 100);
    assert.equal(nested.clip.bottom, 80);
  });
}

test('missing owner geometry reports unread frames while retaining partial frame content', async () => {
  const ctl = new CdpController();
  ctl.sendCommand = async () => { throw new Error('owner unavailable'); };
  const local = await ctl.localFrameContext({ tabId: 1 }, 'inner');
  assert.deepEqual(local, { x: 0, y: 0, clippingUnknown: true });
  const url = 'https://frame.example/';
  ctl.eachChildFrame = async () => ({
    visited: 1, unread: [],
    frameParents: new Map([['top', ''], ['inner', 'top']]),
    results: [{ value: { scope: { target: { tabId: 1 }, contextId: 2 }, meta: { frameId: 'inner', url }, refBases: [] } }],
  });
  ctl.evaluate = async () => ({ interactiveElements: [], visibleText: 'Readable frame text' });
  const snapshot = { url: 'https://parent.example/', viewport: { width: 800, height: 600 }, interactiveElements: [] };
  await ctl.collectChildFrames({ tabId: 1 }, snapshot);
  assert.deepEqual(snapshot.unreadFrames, [url]);
  assert.ok(snapshot.overflowNote.includes(url));
  assert.ok(snapshot.visibleText.includes('Readable frame text'));
});

test('an unavailable ancestor clip remains unknown through a successful child owner script', async () => {
  const ctl = new CdpController();
  ctl.localFrameContext = async (_target, id) => id === 'outer'
    ? { x: 10, y: 20, clippingUnknown: true }
    : { x: 5, y: 6, clip: { left: 5, right: 105, top: 6, bottom: 86, collapsed: false } };
  const context = await ctl.frameContext({}, 'inner', new Map([['top', ''], ['outer', 'top'], ['inner', 'outer']]), new Map());
  assert.equal(context.clippingUnknown, true);
  assert.deepEqual(context.clip, { left: 15, right: 115, top: 26, bottom: 106, collapsed: false });
});

test('OOPIF subtrees keep parent and frame order when CDP responds in reverse', async () => {
  const ctl = new CdpController();
  const frame = (id) => ({ id, url: `https://frames.example/${id}` });
  const sessions = ['first', 'second'];
  ctl.childSessions = new Map(sessions.map((id) => [id, { ...frame(id), sessionId: id, type: 'iframe' }]));
  ctl.sendCommand = async (_target, method) => method === 'Page.getFrameTree'
    ? { frameTree: { frame: frame('top') } }
    : { executionContextId: 1 };
  const secondTreeReady = Promise.withResolvers();
  ctl.childFrameTree = async ({ sessionId }) => {
    if (sessionId === 'first') await secondTreeReady.promise;
    else setImmediate(secondTreeReady.resolve);
    return {
      frame: frame(sessionId),
      childFrames: ['b', 'a'].map((suffix) => ({ frame: frame(`${sessionId}-${suffix}`) })),
    };
  };
  const bases = new Map();
  ctl.readSnapshotFrame = async (_target, job) => {
    const id = job.meta.frameId || job.meta.sessionId;
    bases.set(id, job.refBases[0]);
    job.inner = { visibleText: `content:${id}` };
  };
  const snapshot = { url: 'https://parent.example/', interactiveElements: [] };
  await ctl.collectChildFrames({ tabId: 1 }, snapshot);
  const expected = ['first', 'second', 'first-b', 'first-a', 'second-b', 'second-a'];
  assert.deepEqual([...snapshot.visibleText.matchAll(/^content:(.+)$/gm)].map((match) => match[1]), expected);
  assert.deepEqual([...bases.keys()].sort((a, b) => bases.get(a) - bases.get(b)), expected);
});

test('same-origin nested OOPIF without a frame hint contributes its document and descendants', async () => {
  const ctl = new CdpController();
  const topUrl = 'https://top.example/';
  const frame = (id) => ({ id, url: `${topUrl}${id}` });
  const outer = { id: 'outer', url: 'https://outer.example/' };
  const nested = frame('nested');
  ctl.childSessions = new Map([
    ['outer-session', { ...outer, type: 'iframe', sessionId: 'outer-session' }],
    ['nested-session', { ...nested, type: 'iframe', sessionId: 'nested-session', parentSessionId: 'outer-session' }],
  ]);
  const trees = new Map([
    [undefined, { frame: frame('top') }],
    ['outer-session', { frame: outer }],
    ['nested-session', { frame: nested, childFrames: [{ frame: frame('descendant') }] }],
  ]);
  ctl.sendCommand = async ({ sessionId }, method) => method === 'Page.getFrameTree'
    ? { frameTree: trees.get(sessionId) }
    : { executionContextId: 1 };
  ctl.readSnapshotFrame = async (_target, job) => {
    const id = job.meta.frameId || job.meta.ownerFrameId;
    job.inner = {
      visibleText: `content:${id}`,
      interactiveElements: [{ ref: job.refBases[0] + 1, text: `button:${id}` }],
    };
  };
  const snapshot = { url: topUrl, crossOriginFrames: [], interactiveElements: [] };
  await ctl.collectChildFrames({ tabId: 1 }, snapshot);
  assert.deepEqual([...snapshot.visibleText.matchAll(/^content:(.+)$/gm)].map((match) => match[1]), [
    'outer', 'nested', 'descendant',
  ]);
  assert.deepEqual(snapshot.interactiveElements.map(({ text, sessionId, frameId }) => [text, sessionId, frameId]), [
    ['button:outer', 'outer-session', undefined],
    ['button:nested', 'nested-session', undefined],
    ['button:descendant', 'nested-session', 'descendant'],
  ]);
});

for (const outcome of ['failure', 'timeout', 'ref retry']) {
  test(`same-origin child content is collected once after OOPIF parent ${outcome}`, async () => {
    const ctl = new CdpController();
    const target = { tabId: 1 };
    const sessionId = 'oopif';
    const outerUrl = 'https://frame.example/';
    const childUrl = `${outerUrl}child`;
    const marker = 'Same-origin child text';
    ctl.eachChildFrame = async (_target, _options, visit) => ({
      visited: 2,
      unread: [],
      frameParents: new Map([['outer', 'top'], ['child', 'outer']]),
      results: [
        { value: await visit({ target: { ...target, sessionId } }, { ownerFrameId: 'outer', sessionId, url: outerUrl }) },
        { value: await visit({ target: { ...target, sessionId }, contextId: 2 }, { frameId: 'child', sessionId, url: childUrl }) },
      ],
    });
    ctl.frameContext = async () => ({ x: 0, y: 0 });
    ctl.evaluate = async (_target, expression, { contextId }) => expression === 'Boolean(window.frameElement)' && contextId === 2;
    ctl.readDomSnapshot = async (scope, { refBase, refBases }) => {
      if (!scope.contextId) {
        if (outcome === 'failure') throw new Error('parent read failed');
        if (outcome === 'timeout') return new Promise(() => {});
        if (refBases.length === 1) return { refBlocksRequired: 2 };
      }
      return { visibleText: marker, interactiveElements: [{ ref: refBase + 1, text: 'Child button' }] };
    };
    const snapshot = { url: 'https://top.example/', interactiveElements: [] };
    await ctl.collectChildFrames(target, snapshot);
    assert.equal(snapshot.visibleText.split(marker).length - 1, 1);
    const parentRead = outcome === 'ref retry';
    assert.deepEqual(snapshot.interactiveElements.map(({ text, frameId }) => ({ text, frameId })), [
      { text: 'Child button', frameId: parentRead ? undefined : 'child' },
    ]);
    assert.equal(snapshot.frameReadIncomplete, parentRead ? undefined : true);
    assert.deepEqual(snapshot.unreadFrames, parentRead ? undefined : [outerUrl]);
  });
}
