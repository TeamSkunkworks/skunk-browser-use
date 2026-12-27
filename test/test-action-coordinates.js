import assert from 'node:assert/strict';
import test from 'node:test';
import { extractAndValidateAction } from '../bridge/backends/agy-client.js';
import { CdpController } from '../extension/agent/cdp/cdp-controller.js';
import { buildHoverScript, buildResolveAndClickScript } from '../extension/agent/page-scripts/click.js';
import { CANCEL_MCP_MOUSE_ACTIVATION, STOP_MCP_ACTIVATION_GUARD } from '../extension/agent/page-scripts/mcp-activation.js';

test('coordinate validation rejects malformed structured, text and batch actions', () => {
  const actions = [
    { action: 'click_at', args: { x: '500px', y: '300px' }, reason: 'r' },
    { action: 'click_at', x: 'abc', y: 'NaN', reason: 'r' },
    { action: 'drag', ref: 3, toX: '10px', toY: 'x', reason: 'Perform drag' },
  ];
  for (const action of actions) {
    for (const input of [
      { structured_output: structuredClone(action) },
      JSON.stringify(action),
      { action: 'batch', actions: [structuredClone(action), { action: 'click', ref: 1 }] },
    ]) {
      assert.throws(() => extractAndValidateAction(input), /finite number/);
    }
  }
});

test('each supplied coordinate requires a finite number or nonblank numeric string', () => {
  for (const field of ['x', 'y', 'toX', 'toY']) {
    for (const value of [NaN, Infinity, -Infinity, 'Infinity', '1e309', '', '  ', null, false, true, [], [1], {}]) {
      const action = { action: 'drag', x: 0, y: 1, toX: 2, toY: 3, [field]: value };
      assert.throws(() => extractAndValidateAction(action), /needs /, `${field}: ${String(value)}`);
    }
  }
  assert.throws(() => extractAndValidateAction({ action: 'click', ref: 1, x: 'abc' }), /finite number/);
  const valid = { action: 'drag', x: 0, y: '-1.5', toX: ' 500 ', toY: '3e2' };
  assert.deepEqual(extractAndValidateAction(valid), { ...valid, reason: 'Perform drag' });
  assert.equal(extractAndValidateAction({ action: 'click', ref: 1 }).ref, 1);
  assert.deepEqual(extractAndValidateAction({ action: 'call_tool', tool: 'custom', args: { x: 'abc' } }).args, { x: 'abc' });
});

test('ref targets accept empty optional coordinates across input formats', () => {
  for (const value of [null, '', '  ']) {
    for (const action of [
      ...['click', 'double_click', 'right_click'].map((action) => ({ action, ref: 5, x: value, y: value })),
      { action: 'drag', ref: 1, toRef: 2, x: value, y: value, toX: value, toY: value },
      { action: 'drag', ref: 1, x: value, y: value, toX: 20, toY: 30 },
      { action: 'drag', x: 10, y: 15, toRef: 2, toX: value, toY: value },
    ]) {
      const { action: actionName, ...args } = action;
      for (const input of [
        structuredClone(action),
        { structured_output: structuredClone(action) },
        JSON.stringify(action),
        { action: 'batch', actions: [structuredClone(action), { action: 'click', ref: 1 }] },
        { action: actionName, args },
      ]) {
        const result = extractAndValidateAction(input);
        const normalized = result.action === 'batch' ? result.actions[0] : result;
        assert.equal(normalized.action, actionName);
        assert.equal(normalized.ref, action.ref);
        assert.equal(normalized.toRef, action.toRef);
        if (!action.ref) assert.deepEqual([normalized.x, normalized.y], [10, 15]);
        if (actionName === 'drag' && !action.toRef) {
          assert.deepEqual([normalized.toX, normalized.toY], [20, 30]);
        }
      }
    }
    for (const action of [
      { action: 'click_at', x: value, y: 10 },
      { action: 'click_at', x: 10, y: value },
      { action: 'click', x: value, y: value },
      { action: 'drag', ref: 1, toX: value, toY: value },
      { action: 'drag', x: value, y: value, toRef: 2 },
    ]) {
      assert.throws(() => extractAndValidateAction(action), /needs /);
    }
  }
});

test('dispatchClick rejects invalid coordinates without issuing CDP commands', async () => {
  const calls = [];
  const controller = {
    async isPageHidden() { calls.push('visibility'); return true; },
    async sendCommand(...args) { calls.push(args); },
  };
  for (const value of [undefined, null, '', '  ', 'abc', '500px', NaN, Infinity, 'Infinity', true, [], {}]) {
    for (const [x, y] of [[value, 1], [1, value]]) {
      assert.deepEqual(await CdpController.prototype.dispatchClick.call(controller, {}, x, y), { ok: false, reason: 'bad_point' });
      assert.deepEqual(calls, []);
    }
  }
  const result = await CdpController.prototype.dispatchClick.call(controller, {}, '500.4', '300.6');
  assert.equal(result.ok, true);
  assert.deepEqual(calls.slice(1).map(([, method, params]) => [method, params.type, params.x, params.y]), [
    ['Input.dispatchMouseEvent', 'mousePressed', 500, 301],
    ['Input.dispatchMouseEvent', 'mouseReleased', 500, 301],
  ]);
  calls.length = 0;
  assert.equal((await CdpController.prototype.dispatchClick.call(controller, {}, 0, 0)).ok, true);
  assert.deepEqual(calls.slice(1).map(([, , params]) => [params.x, params.y]), [[0, 0], [0, 0]]);
});

test('dispatchClick on a visible page hovers the point once before pressing', async () => {
  const calls = [];
  const controller = {
    async isPageHidden() { return false; },
    async sendCommand(...args) { calls.push(args); },
  };
  const result = await CdpController.prototype.dispatchClick.call(controller, {}, 40.2, 50.8, { modifiers: ['shift'] });
  assert.equal(result.ok, true);
  assert.deepEqual(calls.map(([, method, params]) => [method, params.type, params.x, params.y, params.modifiers]), [
    ['Input.dispatchMouseEvent', 'mouseMoved', 40, 51, 8],
    ['Input.dispatchMouseEvent', 'mousePressed', 40, 51, 8],
    ['Input.dispatchMouseEvent', 'mouseReleased', 40, 51, 8],
  ]);
  calls.length = 0;
  const doubled = await CdpController.prototype.dispatchClick.call(controller, {}, 10, 20, { clickCount: 2 });
  assert.equal(doubled.ok, true);
  assert.deepEqual(calls.map(([, , params]) => params.type), [
    'mouseMoved', 'mousePressed', 'mouseReleased', 'mousePressed', 'mouseReleased',
  ]);
  assert.ok(calls.every(([, , params]) => params.x === 10 && params.y === 20));
});
test('dispatchClick revalidates after hover and skips mouse press when the target is denied', async () => {
  const calls = [];
  const controller = {
    async isPageHidden() { return false; },
    async sendCommand(...args) { calls.push(args); },
  };

  const result = await CdpController.prototype.dispatchClick.call(controller, {}, 40, 50, {
    resolvePoint: async ({ x, y }) => {
      calls.push([null, 'validate', { x, y }]);
      return { ok: false, reason: 'mcp_host_not_allowed' };
    },
  });

  assert.deepEqual(result, { ok: false, reason: 'mcp_host_not_allowed' });
  assert.deepEqual(calls.map(([, method, params]) => [method, params]), [
    ['Input.dispatchMouseEvent', { type: 'mouseMoved', x: 40, y: 50, modifiers: 0 }],
    ['validate', { x: 40, y: 50 }],
  ]);
});

test('hover rejects zero-sized targets in hidden tabs without dispatching events', () => {
  const events = [];
  const view = {};
  view.top = view;
  const doc = { visibilityState: 'hidden', defaultView: view, querySelector: () => el };
  const el = {
    ownerDocument: doc,
    style: {},
    animate: () => ({ cancel() {} }),
    dispatchEvent: (event) => events.push(event),
  };
  const runHover = new Function('document', 'MouseEvent', 'setTimeout', `return ${buildHoverScript(1)}`);

  for (const [width, height] of [[0, 0], [0, 20], [20, 0]]) {
    el.getBoundingClientRect = () => ({ x: 10, y: 20, width, height });
    assert.deepEqual(runHover(doc, class MouseEvent {}, () => {}), { ok: false, reason: 'not_visible' });
    assert.deepEqual(events, []);
  }
});

test('hover in a hidden iframe with a collapsed axis dispatches finite client coordinates', () => {
  const events = [];
  const runHover = new Function('document', 'MouseEvent', 'setTimeout', `return ${buildHoverScript(1)}`);
  function MouseEvent(type, { clientX, clientY }) {
    Object.assign(this, { type, clientX, clientY });
  }

  for (const rect of [
    { x: 50, y: 60, width: 0, height: 100 },
    { x: 50, y: 60, width: 100, height: 0 },
  ]) {
    const parentView = { getComputedStyle: () => ({}) };
    parentView.top = parentView;
    const frame = {
      ownerDocument: { defaultView: parentView },
      offsetWidth: 100,
      offsetHeight: 100,
      getBoundingClientRect: () => rect,
    };
    const doc = {
      defaultView: { frameElement: frame, top: parentView },
      visibilityState: 'hidden',
      querySelector: () => el,
    };
    const el = {
      ownerDocument: doc,
      style: {},
      animate: () => ({}),
      getBoundingClientRect: () => ({ x: 10, y: 20, width: 20, height: 30 }),
      dispatchEvent: ({ type, clientX, clientY }) => events.push([type, clientX, clientY]),
    };
    events.length = 0;
    assert.equal(runHover(doc, MouseEvent, () => {}).ok, true);
    assert.deepEqual(events, [['mouseover', 20, 35], ['mouseenter', 20, 35]]);
  }
});

test('hover hits a target through deeply nested open shadow roots', () => {
  const view = {};
  view.top = view;
  const doc = { visibilityState: 'visible', defaultView: view };
  const button = {
    tagName: 'BUTTON',
    ownerDocument: doc,
    animate: () => ({}),
    getBoundingClientRect: () => ({ x: 20, y: 30, width: 40, height: 20 }),
  };
  let root = {
    elementFromPoint: () => button,
    querySelector: (selector) => selector === '[data-agy-ref="1"]' ? button : null,
    querySelectorAll: () => [],
  };
  for (let depth = 0; depth < 18; depth++) {
    const host = { shadowRoot: root };
    root = {
      elementFromPoint: () => host,
      querySelector: () => null,
      querySelectorAll: (selector) => selector === '*' ? [host] : [],
    };
  }
  Object.assign(doc, root);

  const runHover = new Function('document', `return ${buildHoverScript(1)}`);
  assert.deepEqual(runHover(doc), { ok: true, x: 40, y: 40, frameOffsetApplied: false });
});

test('click and hover project and inverse-project scaled iframe points with negative offsets', () => {
  const childHits = [];
  const parentHits = [];
  const parentView = { getComputedStyle: () => ({}) };
  parentView.top = parentView;
  let frame;
  let el;
  const parentDoc = {
    defaultView: parentView,
    elementFromPoint: (x, y) => {
      parentHits.push([x, y]);
      return frame;
    },
  };
  frame = {
    ownerDocument: parentDoc,
    offsetWidth: 100,
    offsetHeight: 100,
    getBoundingClientRect: () => ({ x: -12.5, y: -8.25, width: 150, height: 150 }),
  };
  const doc = {
    defaultView: { frameElement: frame, top: parentView, getComputedStyle: () => ({}) },
    visibilityState: 'visible',
    querySelector: () => el,
    elementFromPoint: (x, y) => {
      childHits.push([x, y]);
      return el;
    },
  };
  el = {
    tagName: 'BUTTON',
    ownerDocument: doc,
    animate: () => ({ cancel() {} }),
    getAttribute: () => null,
    getBoundingClientRect: () => ({ x: 20, y: 10, width: 21, height: 16 }),
  };

  const runClick = new Function('document', `return ${buildResolveAndClickScript(1, { sessionFrameDepth: 1 })}`);
  const runHover = new Function('document', `return ${buildHoverScript(1, { sessionFrameDepth: 1 })}`);
  const expectedLocal = [(33 + 12.5) / 1.5, (19 + 8.25) / 1.5];

  assert.deepEqual(runClick(doc), { ok: true, x: 33, y: 19, frameOffsetApplied: true });
  assert.deepEqual(runHover(doc), { ok: true, x: 33, y: 19, frameOffsetApplied: true });
  assert.deepEqual(childHits, [expectedLocal, expectedLocal]);
  assert.deepEqual(parentHits, [[33, 19], [33, 19]]);

  const runClickMismatch = new Function('document', `return ${buildResolveAndClickScript(1, { sessionFrameDepth: 0 })}`);
  const runHoverMismatch = new Function('document', `return ${buildHoverScript(1, { sessionFrameDepth: 0 })}`);
  assert.deepEqual(runClickMismatch(doc), { ok: false, reason: 'frame_coordinates_unavailable' });
  assert.deepEqual(runHoverMismatch(doc), { ok: false, reason: 'frame_coordinates_unavailable' });
});

test('nested OOPIF ref clicks use the child session and never fall back to the main tab', async () => {
  const controller = new CdpController();
  const main = { tabId: 7 };
  const child = { ...main, sessionId: 'oopif' };
  const action = { ref: 1, frameId: 'inner', sessionId: child.sessionId };
  const events = [];
  let childFrames = [{ frame: { id: action.frameId } }];
  controller.withSession = async (_tabId, work) => work(main);
  controller.sendCommand = async (target, method, params) => {
    assert.deepEqual(target, child);
    switch (method) {
      case 'Page.createIsolatedWorld':
        assert.equal(params.frameId, action.frameId);
        return { executionContextId: 11 };
      case 'Page.getFrameTree':
        return { frameTree: { frame: { id: 'oopif-root' }, childFrames } };
      case 'Runtime.evaluate':
        if (params.expression === 'document.visibilityState') return { result: { value: 'visible' } };
        assert.equal(params.contextId, 11);
        return { result: { value: { ok: true, x: 95, y: 65, frameOffsetApplied: true } } };
      case 'Input.dispatchMouseEvent':
        events.push([params.type, params.x, params.y]);
        return {};
      default:
        assert.fail(`Unexpected CDP command: ${method}`);
    }
  };

  assert.equal((await controller.click(main.tabId, action)).ok, true);
  assert.deepEqual(events, [
    ['mouseMoved', 95, 65],
    ['mousePressed', 95, 65],
    ['mouseReleased', 95, 65],
  ]);

  events.length = 0;
  childFrames = [];
  assert.deepEqual(await controller.click(main.tabId, action), { ok: false, reason: 'frame_coordinates_unavailable' });
  assert.deepEqual(events, []);
});

test('a denied post-press MCP click cancels activation in the main tab, child session and popup before release', async () => {
  const controller = new CdpController();
  const main = { tabId: 7 };
  const child = { tabId: 7, sessionId: 'child' };
  const popup = { tabId: 8 };
  const frames = [
    { owner: main, frameId: 'main', contextId: 11 },
    { owner: child, frameId: 'child', contextId: 12 },
    { owner: popup, frameId: 'popup', contextId: 13 },
  ];
  const events = [];
  const armed = new Set();
  const stopTargets = new Map();
  controller.session = { tabId: main.tabId, target: main };
  controller._boundEvent = () => {};
  controller.childSessions.set(child.sessionId, { type: 'iframe', sessionId: child.sessionId });
  controller.popupTabs.add(popup.tabId);
  controller.sendCommand = async (owner, method, params) => {
    switch (method) {
      case 'Fetch.enable':
        return {};
      case 'Page.getFrameTree': {
        const { frameId } = frames.find((frame) =>
          frame.owner.tabId === owner.tabId && frame.owner.sessionId === owner.sessionId);
        return { frameTree: { frame: { id: frameId } } };
      }
      case 'Page.createIsolatedWorld':
        return { executionContextId: frames.find(({ frameId }) => frameId === params.frameId).contextId };
      case 'Runtime.evaluate': {
        if (params.expression === 'document.visibilityState') return { result: { value: 'hidden' } };
        const { owner: expected } = frames.find(({ contextId }) => contextId === params.contextId);
        assert.deepEqual(owner, expected);
        if (params.expression === CANCEL_MCP_MOUSE_ACTIVATION) {
          events.push(['cancel', owner, params.contextId]);
          armed.add(params.contextId);
        }
        if (params.expression === STOP_MCP_ACTIVATION_GUARD) stopTargets.set(params.contextId, owner);
        return { result: { value: params.expression !== STOP_MCP_ACTIVATION_GUARD } };
      }
      case 'Input.dispatchMouseEvent':
        events.push([params.type, owner, params.buttons]);
        if (params.type === 'mouseReleased') assert.equal(armed.size, frames.length);
        return {};
      default:
        assert.fail(`Unexpected CDP command: ${method}`);
    }
  };

  const denied = { ok: false, reason: 'mcp_host_not_allowed' };
  const result = await controller.withMcpActivationPolicy(main.tabId, ['example.com'], () =>
    controller.dispatchClick(main, 40, 50, {
      guardRelease: true,
      resolvePoint: async (point) => {
        if (events.length) {
          events.push(['deny']);
          return denied;
        }
        return { ok: true, ...point };
      },
    }));

  assert.deepEqual(result, denied);
  assert.deepEqual(events, [
    ['mousePressed', main, 1],
    ['deny'],
    ...frames.map(({ owner, contextId }) => ['cancel', owner, contextId]),
    ['mouseReleased', main, 0],
  ]);
  for (const [event, target, contextId] of events) {
    if (event === 'cancel') assert.strictEqual(stopTargets.get(contextId), target);
  }
});

test('nested OOPIF hover reuses its fetched frameTree without calling verifyScopedSource', async () => {
  const controller = new CdpController();
  const main = { tabId: 7 };
  const child = { ...main, sessionId: 'oopif' };
  const action = { ref: 1, frameId: 'inner', sessionId: child.sessionId };
  const events = [];
  let frameTreeCalls = 0;
  let childFrames = [{ frame: { id: action.frameId, parentId: 'oopif-root' } }];
  controller.withSession = async (_tabId, work) => work(main);
  controller.verifyScopedSource = async () => {
    assert.fail('hover must not call verifyScopedSource');
  };
  controller.sendCommand = async (target, method, params) => {
    assert.deepEqual(target, child);
    switch (method) {
      case 'Page.createIsolatedWorld':
        return { executionContextId: params.frameId === action.frameId ? 11 : 12 };
      case 'Page.getFrameTree':
        frameTreeCalls += 1;
        return { frameTree: { frame: { id: 'oopif-root' }, childFrames } };
      case 'Runtime.evaluate':
        assert.equal(params.contextId, 11);
        return { result: { value: { ok: true, x: 10, y: 20, outerFrameDepth: 0 } } };
      case 'DOM.getFrameOwner':
        assert.equal(params.frameId, action.frameId);
        return { backendNodeId: 42 };
      case 'DOM.resolveNode':
        assert.equal(params.backendNodeId, 42);
        assert.equal(params.executionContextId, 12);
        return { object: { objectId: 'iframe-owner' } };
      case 'Runtime.callFunctionOn':
        assert.equal(params.objectId, 'iframe-owner');
        return { result: { value: { x: 30, y: 40, depth: 0, atTop: true } } };
      case 'Runtime.releaseObject':
        assert.equal(params.objectId, 'iframe-owner');
        return {};
      case 'Input.dispatchMouseEvent':
        events.push([params.type, params.x, params.y]);
        return {};
      default:
        assert.fail(`Unexpected CDP command: ${method}`);
    }
  };

  assert.deepEqual(await controller.hover(main.tabId, action), { ok: true, x: 10, y: 20 });
  assert.equal(frameTreeCalls, 1);
  assert.deepEqual(events, [['mouseMoved', 10, 20]]);

  events.length = 0;
  childFrames = [];
  assert.deepEqual(await controller.hover(main.tabId, action), { ok: false, reason: 'frame_coordinates_unavailable' });
  assert.equal(frameTreeCalls, 2);
  assert.deepEqual(events, []);
});
