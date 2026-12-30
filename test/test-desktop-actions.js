import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDesktopController } from '../bridge/local/desktop-actions.js';

const target = { windowId: '42', imageWidth: 800, imageHeight: 600 };
const captured = {
  target,
  screenMeta: { ...target, width: 800, height: 600 },
  screenshot: { mimeType: 'image/jpeg', data: 'QUJD' },
  detail: 'Active window',
};

function mockDesktop(options = {}) {
  const requests = [];
  const controller = createDesktopController({
    platform: 'win32',
    execute: async (request) => {
      requests.push(request);
      return request.action === 'desktop_snapshot' ? captured : { detail: 'success' };
    },
    ...options,
  });
  return { controller, requests };
}

test('desktop input is bounded by a fresh, single-use desktop screenshot', async () => {
  const { controller, requests } = mockDesktop();
  const click = { action: 'desktop_click', x: 799, y: 599 };
  try {
    await assert.rejects(controller.run(click), /fresh desktop snapshot/);
    const snapshot = await controller.run({ action: 'desktop_snapshot' });
    assert.deepEqual(snapshot.screenshot, captured.screenshot);
    assert.equal(snapshot.target, undefined);
    await assert.rejects(controller.run({ ...click, x: 800 }), /outside/);
    await assert.rejects(controller.run({ ...click, y: -1 }), /outside/);
    await controller.run(click);
    assert.deepEqual(requests.at(-1), { ...click, target, button: 'left', count: 1 });
    await assert.rejects(controller.run(click), /fresh desktop snapshot/);
    await controller.run({ action: 'desktop_snapshot' });
    await assert.rejects(controller.run({ action: 'desktop_drag', x: 0, y: 0, toX: 20, toY: 600 }), /outside/);
    await controller.run({ action: 'desktop_type', text: '한글 테스트' });
    assert.equal(requests.at(-1).text, '한글 테스트');
  } finally {
    controller.dispose();
  }
});

test('desktop snapshots expire and are invalidated by another controller changing the desktop', async () => {
  let now = 0;
  const { controller: first } = mockDesktop({ now: () => now });
  const { controller: second } = mockDesktop();
  const key = { action: 'desktop_key', key: 'A', modifiers: ['ctrl'] };
  try {
    await first.run({ action: 'desktop_snapshot' });
    await second.run({ action: 'desktop_focus', id: '42' });
    await assert.rejects(first.run(key), /fresh desktop snapshot/);
    await first.run({ action: 'desktop_snapshot' });
    now += 5 * 60 * 1000 + 1;
    await assert.rejects(first.run(key), /fresh desktop snapshot/);
    await first.run({ action: 'desktop_snapshot' });
    await first.run({ action: 'desktop_list_windows' });
    await assert.rejects(first.run(key), /fresh desktop snapshot/);
  } finally {
    first.dispose();
    second.dispose();
  }
});

test('desktop controller refuses invalid launch targets, unsupported platforms and concurrent native actions', async () => {
  const unsupported = mockDesktop({ platform: 'linux' }).controller;
  await assert.rejects(unsupported.run({ action: 'desktop_snapshot' }), /only supported on Windows/);
  unsupported.dispose();
  const { promise, resolve } = Promise.withResolvers();
  const { controller: first } = mockDesktop({ execute: async () => promise });
  const { controller: second, requests } = mockDesktop();
  const active = first.run({ action: 'desktop_snapshot' });
  try {
    await assert.rejects(second.run({ action: 'desktop_list_windows' }), /Another desktop action/);
    first.dispose();
    resolve(captured);
    await assert.rejects(active, /aborted/);
    for (const text of ['cmd.exe /c test', '\\\\server\\share\\app.exe', 'C:\\app.exe:stream']) {
      await assert.rejects(second.run({ action: 'desktop_launch', text }), /local .exe/);
    }
    await second.run({ action: 'desktop_launch', text: 'notepad' });
    assert.equal(requests.at(-1).text, 'notepad');
    await assert.rejects(second.run({ action: 'desktop_focus', id: '-1' }), /Invalid desktop window id/);
  } finally {
    resolve(captured);
    first.dispose();
    second.dispose();
  }
});

test('native Windows desktop controller compiles and runs read-only desktop actions', { skip: process.platform !== 'win32' }, async () => {
  const controller = createDesktopController();
  try {
    let listed;
    try {
      listed = await controller.run({ action: 'desktop_list_windows' });
    } catch (err) {
      assert.match(err.message, /interactive Windows desktop|locked or unavailable/);
      return;
    }
    assert.equal(typeof listed.detail, 'string');
    assert.match(listed.detail, /Visible windows \(id and title\):|No visible windows found\./);
    try {
      const snapshot = await controller.run({ action: 'desktop_snapshot' });
      assert.equal(snapshot.screenshot.mimeType, 'image/jpeg');
      assert.ok(snapshot.screenshot.data.length > 0);
      assert.ok(snapshot.screenMeta.imageWidth >= 1 && snapshot.screenMeta.imageHeight >= 1);
    } catch (err) {
      assert.match(err.message, /No active window is available|outside the supported screen bounds|locked or unavailable|The active window changed/);
    }
  } finally {
    controller.dispose();
  }
});
