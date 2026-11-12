import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentLoop } from '../extension/agent/agent-loop.js';
import { captureReplayStep, normalizeReplayPath, replayGuard } from '../extension/agent/replay.js';
import { buildSettingsExport } from '../extension/settings-transfer.js';

const token = 's3cret-token';
const ordinaryUrl = 'https://app.example/inbox';
const target = { role: 'link', name: 'Continue', label: '', region: '["",null]', type: '', href: ordinaryUrl };
const guard = { url: ordinaryUrl, digest: 'a'.repeat(64) };
const path = () => ({ version: 1, steps: [{ before: { ...guard }, after: { ...guard }, action: { action: 'click' }, target: { ...target } }] });

for (const route of ['reset', 'reset-password', 'password/reset', 'verify', 'invite', 'magic-link', 'oauth', '%72eset', 'reset%2Fnested']) {
  test(`sensitive route ${route} is excluded from capture, guards and all exported URL positions`, async () => {
    const url = `https://app.example/${route}/${token}`;
    const snapshot = { url: ordinaryUrl, interactiveElements: [{ ref: 1, role: 'link', text: 'Continue', href: url }] };
    assert.equal(captureReplayStep(snapshot, { action: 'click', ref: 1 }, 0), null);
    assert.equal(captureReplayStep(snapshot, { action: 'navigate', url }, 0), null);
    assert.equal(await replayGuard({ ...snapshot, url }), null);
    for (const position of ['before', 'after', 'target', 'action']) {
      const replayPath = path();
      const step = replayPath.steps[0];
      if (position === 'target') step.target.href = url;
      else if (position === 'action') {
        step.action = { action: 'navigate', url };
        step.target = null;
      } else step[position].url = url;
      assert.equal(normalizeReplayPath(replayPath), null);
      const exported = buildSettingsExport({}, [{ command: '/task', prompt: 'Task', replayPath }]);
      assert.equal(Object.hasOwn(exported.shortcuts[0], 'replayPath'), false);
      assert.equal(JSON.stringify(exported).includes(token), false);
    }
  });
}

test('ordinary replay paths survive export and unknown replay metadata is discarded', () => {
  const replayPath = path();
  replayPath.steps[0].privateUrl = `https://app.example/reset/${token}`;
  const exported = buildSettingsExport({}, [{ command: '/task', prompt: 'Task', replayPath }]);
  assert.deepEqual(exported.shortcuts[0].replayPath, path());
  assert.equal(JSON.stringify(exported).includes(token), false);
});

test('clicking a reset link completes normally without retaining a replay path or exporting its token', async () => {
  for (const exposedHref of [true, false]) {
    let clicked = false;
    let query = 0;
    const url = `https://app.example/reset/${token}`;
    const tab = { id: 1, windowId: 1, url: ordinaryUrl, title: 'Inbox' };
    globalThis.chrome = { tabs: { get: async () => tab, query: async () => [tab] } };
    const cdp = {
      beginSession: async () => {},
      endSession: async () => {},
      takeSnapshot: async () => ({ url: clicked ? url : ordinaryUrl, title: 'Inbox', visibleText: clicked ? 'Reset password' : 'Ready', interactiveElements: clicked ? [] : [{ ref: 1, role: 'link', text: 'Continue', ...(exposedHref ? { href: url } : {}) }] }),
      click: async () => { clicked = true; return { ok: true }; },
    };
    const bridge = { queryAction: async () => ({ success: true, action: query++ === 0 ? { action: 'click', ref: 1 } : { action: 'done', message: 'Complete' } }), stop() {} };
    const result = await new AgentLoop({ cdpController: cdp }).start({ goal: 'Continue', targetTabId: 1, bridgeClient: bridge, vision: false });
    assert.equal(clicked, true);
    assert.equal(result.success, true);
    assert.equal(result.replayPath, null);
    const exported = buildSettingsExport({}, [{ command: '/task', prompt: 'Continue', replayPath: result.replayPath }]);
    assert.equal(JSON.stringify(exported).includes(token), false);
  }
});
