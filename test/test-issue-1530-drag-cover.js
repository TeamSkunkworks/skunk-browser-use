import assert from 'node:assert/strict';
import test from 'node:test';
import { CdpController } from '../extension/agent/cdp/cdp-controller.js';

function recordingController() {
  const calls = [];
  const ctl = new CdpController();
  ctl.withSession = async (_tabId, fn) => fn({ tabId: 1 });
  ctl.isPageHidden = async () => false;
  ctl.evaluate = async () => ({ width: 1280, height: 720 });
  ctl.sendCommand = async (_target, method, params) => {
    calls.push({ method, params });
  };
  return { ctl, calls };
}

function mouseEvents(calls, type) {
  return calls.filter((call) => call.method === 'Input.dispatchMouseEvent' && call.params?.type === type);
}

test('ref drag presses the updated start after the handle moves during hover', async () => {
  const { ctl, calls } = recordingController();
  let resolves = 0;
  ctl.resolveRefPoint = async () => {
    resolves += 1;
    return resolves === 1 ? { ok: true, x: 10, y: 20 } : { ok: true, x: 18, y: 24 };
  };

  const result = await ctl.drag(1, { ref: 'e12', toX: 100, toY: 80 });

  assert.equal(result.ok, true);
  const pressed = mouseEvents(calls, 'mousePressed');
  assert.equal(pressed.length, 1);
  assert.deepEqual([pressed[0].params.x, pressed[0].params.y], [18, 24]);
  assert.equal(mouseEvents(calls, 'mouseMoved')[0].params.x, 10);
  assert.ok(!pressed.some((call) => call.params.x === 10 && call.params.y === 20));
});

test('ref drag does not press a point covered after hover', async () => {
  const { ctl, calls } = recordingController();
  let resolves = 0;
  ctl.resolveRefPoint = async () => {
    resolves += 1;
    return resolves === 1 ? { ok: true, x: 40, y: 50 } : { ok: false, reason: 'covered' };
  };

  const result = await ctl.drag(1, { ref: 'e12', toX: 100, toY: 80 });

  assert.deepEqual(result, { ok: false, reason: 'covered' });
  assert.equal(mouseEvents(calls, 'mousePressed').length, 0);
  assert.equal(mouseEvents(calls, 'mouseReleased').length, 0);
  assert.equal(calls.filter((call) => call.method === 'Input.dispatchDragEvent').length, 0);
  assert.equal(mouseEvents(calls, 'mouseMoved').length, 1);
  assert.deepEqual([mouseEvents(calls, 'mouseMoved')[0].params.x, mouseEvents(calls, 'mouseMoved')[0].params.y], [40, 50]);
});

test('ref drag stops after one start adjustment instead of chasing a moving handle', async () => {
  const { ctl, calls } = recordingController();
  let resolves = 0;
  ctl.resolveRefPoint = async () => {
    resolves += 1;
    return { ok: true, x: resolves * 7, y: 20 };
  };

  const result = await ctl.drag(1, { ref: 'e12', toX: 100, toY: 80 });

  assert.deepEqual(result, { ok: false, reason: 'covered' });
  assert.equal(mouseEvents(calls, 'mousePressed').length, 0);
  assert.equal(mouseEvents(calls, 'mouseReleased').length, 0);
});

test('coordinate drag still presses the requested start', async () => {
  const { ctl, calls } = recordingController();
  ctl.resolveRefPoint = async () => {
    throw new Error('coordinate drag must not re-resolve a ref');
  };

  const result = await ctl.drag(1, { x: 120, y: 80, toX: 200, toY: 160 });

  assert.equal(result.ok, true);
  const pressed = mouseEvents(calls, 'mousePressed');
  assert.equal(pressed.length, 1);
  assert.deepEqual([pressed[0].params.x, pressed[0].params.y], [120, 80]);
});

function dragEvents(calls) {
  return calls.filter((call) => call.method === 'Input.dispatchDragEvent');
}

function html5DragController() {
  const calls = [];
  const ctl = new CdpController();
  ctl.withSession = async (_tabId, fn) => fn({ tabId: 1 });
  ctl.isPageHidden = async () => false;
  ctl.evaluate = async () => ({ width: 1280, height: 720 });
  ctl.sendCommand = async (_target, method, params) => {
    calls.push({ method, params });
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseMoved' && params.buttons === 1) {
      ctl.dragIntercept = { sessionId: '', data: { items: [], dragOperationsMask: 1 } };
    }
  };
  return { ctl, calls };
}

test('toRef drag dispatches html5 drag events at the updated destination after layout shift', async () => {
  const { ctl, calls } = html5DragController();
  let endChecks = 0;
  ctl.resolveRefPoint = async (_target, { ref, scroll, settled }) => {
    if (ref === 'e1') return { ok: true, x: 20, y: 30 };
    if (ref === 'e2') {
      endChecks += 1;
      if (endChecks === 1) return { ok: true, x: 200, y: 100 };
      assert.equal(scroll, false);
      assert.equal(settled, true);
      return { ok: true, x: 340, y: 160 };
    }
    throw new Error(`unexpected ref: ${ref}`);
  };

  const result = await ctl.drag(1, { ref: 'e1', toRef: 'e2' });

  assert.equal(result.ok, true);
  assert.match(result.detail, /340,160/);
  assert.deepEqual(
    dragEvents(calls).map(({ params }) => [params.type, params.x, params.y]),
    [
      ['dragEnter', 340, 160],
      ['dragOver', 340, 160],
      ['drop', 340, 160],
    ],
  );
  const released = mouseEvents(calls, 'mouseReleased');
  assert.equal(released.length, 1);
  assert.deepEqual([released[0].params.x, released[0].params.y, released[0].params.buttons], [340, 160, 0]);
  assert.equal(calls.filter((call) => call.method === 'Input.cancelDragging').length, 0);
});

test('toRef drag cancels safely and releases button when destination is covered after dragstart', async () => {
  const { ctl, calls } = html5DragController();
  let endChecks = 0;
  ctl.resolveRefPoint = async (_target, { ref }) => {
    if (ref === 'e1') return { ok: true, x: 20, y: 30 };
    endChecks += 1;
    return endChecks === 1 ? { ok: true, x: 200, y: 100 } : { ok: false, reason: 'covered' };
  };

  const result = await ctl.drag(1, { ref: 'e1', toRef: 'e2' });

  assert.deepEqual(result, { ok: false, reason: 'covered' });
  assert.equal(dragEvents(calls).length, 0);
  assert.equal(calls.filter((call) => call.method === 'Input.cancelDragging').length, 1);
  const released = mouseEvents(calls, 'mouseReleased');
  assert.equal(released.length, 1);
  assert.equal(released[0].params.buttons, 0);
});

test('toRef drag cancels safely after one destination adjustment if target keeps moving', async () => {
  const { ctl, calls } = html5DragController();
  let endChecks = 0;
  ctl.resolveRefPoint = async (_target, { ref }) => {
    if (ref === 'e1') return { ok: true, x: 20, y: 30 };
    endChecks += 1;
    return { ok: true, x: 150 + endChecks * 40, y: 100 };
  };

  const result = await ctl.drag(1, { ref: 'e1', toRef: 'e2' });

  assert.deepEqual(result, { ok: false, reason: 'covered' });
  assert.equal(dragEvents(calls).length, 0);
  assert.equal(calls.filter((call) => call.method === 'Input.cancelDragging').length, 1);
  const released = mouseEvents(calls, 'mouseReleased');
  assert.equal(released.length, 1);
  assert.equal(released[0].params.buttons, 0);
});

test('toRef drag cancels safely when destination moves to another frame session after dragstart', async () => {
  const { ctl, calls } = html5DragController();
  let endChecks = 0;
  ctl.resolveRefPoint = async (_target, { ref }) => {
    if (ref === 'e1') return { ok: true, x: 20, y: 30, inputTarget: { tabId: 1 } };
    endChecks += 1;
    return endChecks === 1
      ? { ok: true, x: 200, y: 100, inputTarget: { tabId: 1 } }
      : { ok: true, x: 200, y: 100, inputTarget: { tabId: 1, sessionId: 'child-frame' } };
  };

  const result = await ctl.drag(1, { ref: 'e1', toRef: 'e2' });

  assert.deepEqual(result, { ok: false, reason: 'cross_frame_drag' });
  assert.equal(dragEvents(calls).length, 0);
  assert.equal(calls.filter((call) => call.method === 'Input.cancelDragging').length, 1);
  const released = mouseEvents(calls, 'mouseReleased');
  assert.equal(released.length, 1);
  assert.equal(released[0].params.buttons, 0);
});

test('non-html5 toRef drag releases button and returns failure when destination vanishes', async () => {
  const { ctl, calls } = recordingController();
  let endChecks = 0;
  ctl.resolveRefPoint = async (_target, { ref }) => {
    if (ref === 'e1') return { ok: true, x: 20, y: 30 };
    endChecks += 1;
    return endChecks === 1 ? { ok: true, x: 200, y: 100 } : { ok: false, reason: 'out_of_view' };
  };

  const result = await ctl.drag(1, { ref: 'e1', toRef: 'e2' });

  assert.deepEqual(result, { ok: false, reason: 'out_of_view' });
  assert.equal(dragEvents(calls).length, 0);
  assert.equal(calls.filter((call) => call.method === 'Input.cancelDragging').length, 0);
  const released = mouseEvents(calls, 'mouseReleased');
  assert.equal(released.length, 1);
  assert.equal(released[0].params.buttons, 0);
});

test('toRef html5 drag cancels dragging and releases button when resolveEnd throws', async () => {
  const { ctl, calls } = html5DragController();
  const resolveError = new Error('dialog opened during resolveEnd');
  let endChecks = 0;
  ctl.resolveRefPoint = async (_target, { ref }) => {
    if (ref === 'e1') return { ok: true, x: 20, y: 30 };
    endChecks += 1;
    if (endChecks === 1) return { ok: true, x: 200, y: 100 };
    throw resolveError;
  };

  await assert.rejects(() => ctl.drag(1, { ref: 'e1', toRef: 'e2' }), (err) => err === resolveError);

  assert.equal(dragEvents(calls).length, 0);
  assert.equal(calls.filter((call) => call.method === 'Input.cancelDragging').length, 1);
  const released = mouseEvents(calls, 'mouseReleased');
  assert.equal(released.length, 1);
  assert.equal(released[0].params.buttons, 0);
  const interceptCalls = calls.filter((call) => call.method === 'Input.setInterceptDrags');
  assert.equal(interceptCalls.at(-1)?.params?.enabled, false);
});

test('toRef html5 drag preserves the original error when cancelDragging also fails', async () => {
  const { ctl, calls } = html5DragController();
  const baseSend = ctl.sendCommand;
  ctl.sendCommand = async (target, method, params) => {
    if (method === 'Input.cancelDragging') {
      calls.push({ method, params });
      throw new Error('cancel failed');
    }
    return baseSend(target, method, params);
  };
  const resolveError = new Error('timeout during resolveEnd');
  let endChecks = 0;
  ctl.resolveRefPoint = async (_target, { ref }) => {
    if (ref === 'e1') return { ok: true, x: 20, y: 30 };
    endChecks += 1;
    if (endChecks === 1) return { ok: true, x: 200, y: 100 };
    throw resolveError;
  };

  await assert.rejects(() => ctl.drag(1, { ref: 'e1', toRef: 'e2' }), (err) => err === resolveError);

  assert.equal(calls.filter((call) => call.method === 'Input.cancelDragging').length, 1);
  const released = mouseEvents(calls, 'mouseReleased');
  assert.equal(released.length, 1);
  assert.equal(released[0].params.buttons, 0);
});
