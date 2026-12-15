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
