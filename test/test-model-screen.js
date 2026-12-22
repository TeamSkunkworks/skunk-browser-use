import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { modelScreenAllowed, modelScreenFrameFits, shouldSendModelFrame, MODEL_SCREEN_MAX_BYTES, MODEL_SCREEN_MAX_FRAMES_PER_RUN, MODEL_SCREEN_MAX_SIDE } from '../extension/agent/media/screen-capture.js';
import { CdpController } from '../extension/agent/cdp/cdp-controller.js';
import { AgySession } from '../bridge/backends/agy-session.js';

process.env.AGY_BRIDGE_TOKEN ||= `agy-test-token-${process.pid}`;
const { armStandbySession, claimStandbySession, setSessionFactory, resetSessionFactory } = await import('../bridge/server.js');

test('model screen capture needs an opt-in toggle, an image-capable scope and an unscheduled run', () => {
  assert.equal(modelScreenAllowed({ enabled: false, scope: 'full', isScheduled: false }), false);
  assert.equal(modelScreenAllowed({ enabled: true, scope: 'browser', isScheduled: false }), false);
  assert.equal(modelScreenAllowed({ enabled: true, scope: 'local-read', isScheduled: true }), false);
  assert.equal(modelScreenAllowed({ enabled: true, scope: 'local-read', isScheduled: false }), true);
  assert.equal(modelScreenAllowed({ enabled: true, scope: 'full', isScheduled: false }), true);
});

test('model frames are sent on every observation until the per-run cap', () => {
  assert.equal(shouldSendModelFrame({ enabled: true, framesSent: 0 }), true);
  assert.equal(shouldSendModelFrame({ enabled: true, framesSent: MODEL_SCREEN_MAX_FRAMES_PER_RUN - 1 }), true);
  assert.equal(shouldSendModelFrame({ enabled: true, framesSent: MODEL_SCREEN_MAX_FRAMES_PER_RUN }), false);
  assert.equal(shouldSendModelFrame({ enabled: false, framesSent: 0 }), false);
});

test('model frames over the byte cap are skipped', () => {
  assert.equal(modelScreenFrameFits(''), false);
  assert.equal(modelScreenFrameFits('QUJD'), true);
  const oversized = 'A'.repeat(Math.ceil(MODEL_SCREEN_MAX_BYTES * 4 / 3) + 8);
  assert.equal(modelScreenFrameFits(oversized), false);
});

test('standby with screen capture is claimed only by a run that also requests it', async () => {
  setSessionFactory((options) => ({
    ...options, proc: { exitCode: null }, dead: false, viewsImages: Boolean(options.screenToModel),
    async start() {},
    async close() { this.dead = true; },
  }));
  try {
    const plainWs = {};
    const plain = armStandbySession(plainWs, { scope: 'local-read', conversationId: 'c1' });
    assert.equal(await claimStandbySession(plainWs, { scope: 'local-read', conversationId: 'c1', screenToModel: true }), null);
    assert.equal(plain.dead, true);

    const screenWs = {};
    const screen = armStandbySession(screenWs, { scope: 'local-read', conversationId: 'c2', screenToModel: true });
    assert.equal(await claimStandbySession(screenWs, { scope: 'local-read', conversationId: 'c2', screenToModel: true }), screen);
    assert.equal(screen.dead, false);
    await screen.close();
  } finally {
    resetSessionFactory();
  }
});

test('screen frames are numbered by the session, never by the client step, and capped per run', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'screen-turn-'));
  try {
    const session = new AgySession({ scope: 'local-read', screenToModel: true, agyPath: 'agy' });
    session.dir = dir;
    session.proc = {};
    await session.writeAgentDefinition();
    const url = 'https://example.test/';
    const frame = (text, mimeType = 'image/jpeg') => ({ mimeType, data: Buffer.from(text).toString('base64') });
    const first = { step: '../../outside', url, history: [], screenshot: frame('one', 'image/png') };
    session.exchange = async () => { throw new Error('write failed'); };
    await assert.rejects(session.turn(first), /write failed/);
    assert.equal(session.screenFrames, 0);

    session.exchange = async (_parts, _signal, onWritten) => { onWritten(); };
    await session.turn(first);
    assert.equal(session.screenFrames, 1);
    const shot = frame('two', 'image/webp');
    await session.turn({ step: 2, url, history: [], screenshot: shot });
    await session.turn({ step: 2, url, history: [], previousError: 'retry', screenshot: shot });
    assert.equal(session.screenFrames, 2, 'a retried turn with the same frame is not counted again');
    for (let i = 3; i <= MODEL_SCREEN_MAX_FRAMES_PER_RUN; i += 1) {
      await session.turn({ step: i, url, history: [], screenshot: frame(`${i}`) });
    }
    await assert.rejects(
      session.turn({ step: 99, url, history: [], screenshot: frame('extra') }),
      /limit reached/,
    );
    const files = fs.readdirSync(dir).filter((name) => name.startsWith('screen-'));
    assert.equal(files.length, MODEL_SCREEN_MAX_FRAMES_PER_RUN);
    assert.equal(fs.readFileSync(path.join(dir, 'screen-1.png')).toString(), 'one');
    assert.equal(fs.readFileSync(path.join(dir, 'screen-2.webp')).toString(), 'two');
    assert.equal(fs.readFileSync(path.join(dir, 'screen-3.jpg')).toString(), '3');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('screen frame is rejected when the session cannot view images', async () => {
  const session = new AgySession({ scope: 'browser', agyPath: 'agy' });
  session.proc = {};
  session.exchange = async () => ({});
  await assert.rejects(
    session.turn({ step: 1, url: 'https://example.test/', history: [], screenshot: { mimeType: 'image/jpeg', data: 'QUJD' } }),
    /Screen capture requires/,
  );
});

test('captureModelShot scales clip by devicePixelRatio so physical output stays within MODEL_SCREEN_MAX_SIDE', async () => {
  const calls = [];
  const ctl = new CdpController();
  ctl.session = { tabId: 7, target: { tabId: 7 } };
  let metricsResponse = {
    cssVisualViewport: { pageX: 0, pageY: 2000, clientWidth: 1280, clientHeight: 800 },
    visualViewport: { clientWidth: 1280, clientHeight: 800 },
  };
  let dprResponse = Promise.resolve({ result: { value: 2 } });
  ctl.sendCommand = async (_target, method, params) => {
    calls.push({ method, params });
    if (method === 'Page.getLayoutMetrics') return metricsResponse;
    if (method === 'Runtime.evaluate') return dprResponse;
    if (method === 'Page.captureScreenshot') return { data: 'shot-data' };
    throw new Error(`Unexpected method: ${method}`);
  };

  const shot = await ctl.captureModelShot(7);
  assert.equal(shot, 'shot-data');
  const captureCall = calls.find((call) => call.method === 'Page.captureScreenshot');
  assert.deepEqual(captureCall.params.clip, {
    x: 0,
    y: 2000,
    width: 1280,
    height: 800,
    scale: MODEL_SCREEN_MAX_SIDE / 1280,
  });

  calls.length = 0;
  metricsResponse = {
    cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 800 },
    visualViewport: { clientWidth: 2560, clientHeight: 1600 },
  };
  dprResponse = Promise.reject(new Error('eval failed'));
  await ctl.captureModelShot(7);
  const fallbackCall = calls.find((call) => call.method === 'Page.captureScreenshot');
  assert.equal(fallbackCall.params.clip.scale, MODEL_SCREEN_MAX_SIDE / 1280);

  calls.length = 0;
  metricsResponse = {
    cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 400, clientHeight: 300 },
    visualViewport: { clientWidth: 400, clientHeight: 300 },
  };
  dprResponse = Promise.resolve({ result: { value: 2 } });
  await ctl.captureModelShot(7);
  const smallCall = calls.find((call) => call.method === 'Page.captureScreenshot');
  assert.equal(smallCall.params.clip.scale, 2);
});
