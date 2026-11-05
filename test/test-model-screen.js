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

test('screen frames are numbered by the session, never by the client step, and capped per run', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'screen-turn-'));
  try {
    const session = new AgySession({ scope: 'local-read', screenToModel: true, agyPath: 'agy' });
    session.dir = dir;
    session.proc = {};
    session.writeAgentDefinition();
    session.exchange = async () => ({});
    const url = 'https://example.test/';
    const frame = (text) => ({ mimeType: 'image/jpeg', data: Buffer.from(text).toString('base64') });

    await session.turn({ step: '../../outside', url, history: [], screenshot: frame('one') });
    const shot = frame('two');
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
    assert.ok(files.every((name) => /^screen-\d+\.jpg$/.test(name)), `unexpected files: ${files}`);
    assert.equal(fs.readFileSync(path.join(dir, 'screen-1.jpg')).toString(), 'one');
    assert.equal(fs.readFileSync(path.join(dir, 'screen-2.jpg')).toString(), 'two');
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
