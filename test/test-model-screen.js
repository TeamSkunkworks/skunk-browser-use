import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { modelScreenAllowed, modelScreenFrameFits, shouldSendModelFrame, MODEL_SCREEN_MAX_BYTES, MODEL_SCREEN_MAX_FRAMES_PER_RUN } from '../extension/agent/screen-capture.js';
import { armStandbySession, claimStandbySession, setSessionFactory, resetSessionFactory } from '../bridge/server.js';
import { AgySession } from '../bridge/agy-session.js';

test('model screen capture needs an opt-in toggle, an image-capable scope and an unscheduled run', () => {
  assert.equal(modelScreenAllowed({ enabled: false, scope: 'full', isScheduled: false }), false);
  assert.equal(modelScreenAllowed({ enabled: true, scope: 'browser', isScheduled: false }), false);
  assert.equal(modelScreenAllowed({ enabled: true, scope: 'local-read', isScheduled: true }), false);
  assert.equal(modelScreenAllowed({ enabled: true, scope: 'local-read', isScheduled: false }), true);
  assert.equal(modelScreenAllowed({ enabled: true, scope: 'full', isScheduled: false }), true);
});

test('model frames are sent only on page change and stop at the per-run cap', () => {
  assert.equal(shouldSendModelFrame({ enabled: true, framesSent: 0, signature: 'a', lastSignature: '' }), true);
  assert.equal(shouldSendModelFrame({ enabled: true, framesSent: 1, signature: 'a', lastSignature: 'a' }), false);
  assert.equal(shouldSendModelFrame({ enabled: true, framesSent: 1, signature: 'b', lastSignature: 'a' }), true);
  assert.equal(shouldSendModelFrame({ enabled: true, framesSent: MODEL_SCREEN_MAX_FRAMES_PER_RUN, signature: 'c', lastSignature: 'b' }), false);
  assert.equal(shouldSendModelFrame({ enabled: false, framesSent: 0, signature: 'a', lastSignature: '' }), false);
});

test('model frames over the byte cap are skipped', () => {
  assert.equal(modelScreenFrameFits(''), false);
  assert.equal(modelScreenFrameFits('QUJD'), true);
  const oversized = 'A'.repeat(Math.ceil(MODEL_SCREEN_MAX_BYTES * 4 / 3) + 8);
  assert.equal(modelScreenFrameFits(oversized), false);
});

test('standby with screen capture is claimed only by a run that also requests it', async (t) => {
  setSessionFactory((options) => ({
    ...options, proc: { exitCode: null }, dead: false, viewsImages: Boolean(options.screenToModel),
    async start() {},
    async close() { this.dead = true; },
  }));
  try {
    const plainWs = {};
    const plain = armStandbySession(plainWs, { scope: 'local-read', conversationId: 'c1' });
    assert.equal(claimStandbySession(plainWs, { scope: 'local-read', conversationId: 'c1', screenToModel: true }), null);
    assert.equal(plain.dead, true);

    const screenWs = {};
    const screen = armStandbySession(screenWs, { scope: 'local-read', conversationId: 'c2', screenToModel: true });
    assert.equal(claimStandbySession(screenWs, { scope: 'local-read', conversationId: 'c2', screenToModel: true }), screen);
    assert.equal(screen.dead, false);
    await screen.close();
  } finally {
    resetSessionFactory();
  }
});

test('screen frame is written into the session folder and named in the observation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'screen-turn-'));
  try {
    const session = new AgySession({ scope: 'local-read', screenToModel: true, agyPath: 'agy' });
    session.dir = dir;
    session.proc = {};
    session.writeAgentDefinition();
    assert.equal(session.viewsImages, true);
    let parts;
    session.exchange = async (value) => {
      parts = value;
      return {};
    };
    const data = Buffer.from('jpeg-bytes').toString('base64');
    await session.turn({ step: 3, url: 'https://example.test/', history: [], screenshot: { mimeType: 'image/jpeg', data } });
    assert.equal(fs.readFileSync(path.join(dir, 'screen-step-3.jpg')).toString(), 'jpeg-bytes');
    assert.match(parts.at(-1).text, /screen-step-3\.jpg/);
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
