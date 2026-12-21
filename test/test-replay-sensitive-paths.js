import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentLoop } from '../extension/agent/loop/agent-loop.js';
import { captureReplayStep, normalizeReplayPath, replayGuard, buildReplayScript } from '../extension/agent/replay.js';
import { buildSettingsExport } from '../extension/settings/settings-transfer.js';
import { SchedulerManager } from '../extension/schedule/scheduler.js';
import { buildTurnRecord } from '../extension/history/run-history.js';

const token = 's3cret';
const ordinaryUrl = 'https://app.example/inbox';
const target = { role: 'link', name: 'Continue', label: '', region: '["",null]', type: '', href: ordinaryUrl };
const guard = { url: ordinaryUrl, digest: 'a'.repeat(64) };
const path = () => ({ version: 2, steps: [{ before: { ...guard }, after: { ...guard }, action: { action: 'click' }, target: { ...target } }] });

for (const route of ['reset', 'reset-password', 'password/reset', 'forgot', 'forgot-password', 'password', 'set-password', 'confirm', 'confirmation', 'join', 'signup', 'sign-up', 'sign%20up', 'register', 'registration', 'unsubscribe', 'verify', 'invite', 'magic-link', 'oauth', '%72eset', 'reset%2Fnested', 'accept-invite', 'team-invite', 'email-verification', 'new-password', 'forgotten-password', 'change-password', 'team_INVITE', 'email.verification', 'account=confirm', 'accept%2Dinvite', 'forgot%20password', 'reset+password', 'accept+invite', 'reset~abc', 'reset:abc', 'u/3f9a8c7d6e5b4a3f2e1d0c9b', 'u/aB3dE5gH7jK9mN2pQ4sT6vW8xY0zABCD', 'accounts/aB3+dE5gH7jK9mN2pQ4sT6vW8xY0zABCDeF1==', 'accounts/aB3%2FdE5gH7jK9mN2pQ4sT6vW8xY0zABCDeF1==', 'search/100%']) {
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

const opaqueHostLabel = '3f9a8c7d6e5b4a3f2e1d0c9b';
for (const [component, url] of [
  ['username', `https://${opaqueHostLabel}@app.example/inbox`],
  ['password', `https://user:${opaqueHostLabel}@app.example/inbox`],
  ['host label', `https://${opaqueHostLabel}.app.example/inbox`],
  ['encoded host label', `https://app.%33${opaqueHostLabel.slice(1)}.example/inbox`],
  ['case-folded host label', 'https://app.ab3de5gh7jk9mn2pq4st6vw8xy0zabcd.example/inbox'],
  ['sensitive host label', 'https://app.team-invite.example/inbox'],
  ['host label requiring IDNA decoding', 'https://xn--bcher-kva.example/inbox'],
  ['path', `https://app.example/inbox/${opaqueHostLabel}`],
  ['lowercase UUID path', 'https://app.example/share/550e8400-e29b-41d4-a716-446655440000'],
  ['query', `https://app.example/inbox?next=${opaqueHostLabel}`],
  ['fragment', `https://app.example/inbox#${opaqueHostLabel}`],
  ['invalid percent encoding', 'https://app.example/inbox/%FF'],
  ['invalid port', 'https://app.example:65536/inbox'],
]) {
  test(`${component} prevents replay URLs from reaching successful history`, async () => {
    const snapshot = { url, interactiveElements: [{ ref: 1, role: 'link', text: 'Continue', href: url }] };
    assert.equal(await replayGuard(snapshot), null);
    assert.equal(captureReplayStep(snapshot, { action: 'click', ref: 1 }, 0), null);
    assert.equal(captureReplayStep(snapshot, { action: 'navigate', url }, 0), null);
    for (const [position, setUrl] of [
      ['before', (step) => { step.before.url = url; }],
      ['after', (step) => { step.after.url = url; }],
      ['href', (step) => { step.target.href = url; }],
      ['label', (step) => { step.target.label = `Continue to (${url}),`; }],
      ['navigate', (step) => { step.action = { action: 'navigate', url }; step.target = null; }],
    ]) {
      const replayPath = path();
      setUrl(replayPath.steps[0]);
      assert.equal(buildReplayScript(replayPath), null, position);
      const record = buildTurnRecord({ outcome: 'done', replayPath });
      assert.equal(Object.hasOwn(record, 'replayPath'), false, position);
    }
  });
}

test('ordinary hosts and numeric ports survive successful history', () => {
  const replayPath = path();
  replayPath.steps[0].before.url = 'http://[::1]:8080/inbox';
  replayPath.steps[0].target.href = 'https://team-42.app.example:8443/inbox';
  assert.deepEqual(buildTurnRecord({ outcome: 'done', replayPath }).replayPath, replayPath);
});

test('ordinary words containing sensitive substrings still support replay and export', async () => {
  for (const route of ['author', 'tokenizer', 'invited-team', 'resettable', 'confirmationary', 'news/the-top-10-things-everyone-should-know-about-javascript-2025', 'products/iphone-15-pro-max-256gb-space-black-unlocked', 'docs/getting-started-with-web-components-v2-guide']) {
    const url = `https://app.example/${route}/42`;
    const snapshot = { url, interactiveElements: [{ ref: 1, role: 'link', text: 'Continue', href: url }] };
    assert.ok(captureReplayStep(snapshot, { action: 'click', ref: 1 }, 0));
    assert.equal((await replayGuard(snapshot)).url, url);
    const replayPath = path();
    replayPath.steps[0].target.href = url;
    assert.deepEqual(buildSettingsExport({}, [{ replayPath }]).shortcuts[0].replayPath, replayPath);
  }
});

test('unsafe URLs embedded in replay target text invalidate the path', () => {
  for (const url of [
    `https://app.example/inbox?token=${token}`,
    `https://app.example/reset/${token}`,
    `https://user:${token}@app.example/inbox`,
  ]) {
    const replayPath = path();
    replayPath.steps[0].target.label = `Continue to ${url}`;
    assert.equal(normalizeReplayPath(replayPath), null);
  }

  for (const [field, url] of [
    ['name', `//app.example/reset/${token}`],
    ['label', `Continue to //app.example/reset/${token}`],
    ['name', `//app.example/inbox?token=${token}`],
    ['label', `Continue to //app.example/inbox?token=${token}`],
    ['name', `/reset/${token}`],
    ['label', `Continue to /reset/${token}`],
    ['name', `Continue to reset/${token}`],
    ['label', `Continue to reset/${token}`],
    ['name', `링크:/reset/${token}`],
    ['label', `링크:/reset/${token}`],
    ['name', `Continue [/reset/${token}]`],
    ['label', `Continue [/reset/${token}]`],
    ['name', `?token=${token}`],
    ['label', `Continue to ?token=${token}`],
    ['name', `#access_token=${token}`],
    ['label', `Continue to #access_token=${token}`],
  ]) {
    const replayPath = path();
    replayPath.steps[0].target[field] = url;
    assert.equal(normalizeReplayPath(replayPath), null);
    const exported = buildSettingsExport({}, [{ command: '/task', prompt: 'Task', replayPath }]);
    assert.equal(Object.hasOwn(exported.shortcuts[0], 'replayPath'), false);
    assert.equal(JSON.stringify(exported).includes(token), false);
  }

  for (const field of ['name', 'label']) {
    const replayPath = path();
    replayPath.steps[0].target[field] = 'Continue to //app.example/inbox';
    assert.deepEqual(normalizeReplayPath(replayPath), replayPath);
  }

  for (const field of ['name', 'label']) {
    const replayPath = path();
    replayPath.steps[0].target[field] = 'Continue to /settings/profile';
    assert.deepEqual(normalizeReplayPath(replayPath), replayPath);
  }

  const replayPath = path();
  replayPath.steps[0].target.label = `Continue to ${ordinaryUrl}`;
  assert.deepEqual(normalizeReplayPath(replayPath), replayPath);
});

test('punctuation-adjacent sensitive URLs never reach successful history or settings export', () => {
  const opaque = '3f9a8c7d6e5b4a3f2e1d0c9b';
  const uuid = '550e8400-e29b-41d4-a716-446655440000';
  const base64 = 'aB3%2FdE5gH7jK9mN2pQ4sT6vW8xY0zABCDeF1==';
  for (const [field, text, secret] of [
    ['name', `Continue,/reset/${token}`, token],
    ['label', `Continue;reset/${token}`, token],
    ['name', `Continue)../verify/${token}`, token],
    ['name', `계속）/invite/${token}`, token],
    ['label', `Continue;?session=${token}`, token],
    ['name', `Continue}#session=${token}`, token],
    ['name', `Continue to https://app.example/u/${opaque},`, opaque],
    ['name', `Continue to /u/${opaque},`, opaque],
    ['name', `Continue to https://app.example/share/${uuid},`, uuid],
    ['label', `Continue to /share/${uuid}/../../inbox`, uuid],
    ['label', `Continue to (//app.example/u/${opaque})`, opaque],
    ['label', `Continue to (../u/${opaque}%29%2C`, opaque],
    ['name', `Continue to /u/${opaque}）,`, opaque],
    ['name', `Continue to https://app.example/u/${base64}),next`, base64],
    ['label', `Continue to u/${base64}%5D`, base64],
    ['region', JSON.stringify([`/settings/profile),/u/${opaque}`, null]), opaque],
    ['name', `Continue to reset%2F${token}`, token],
    ['label', `Continue to reset%2F${token}`, token],
    ['name', `Continue to %72eset%2f${token}`, token],
    ['label', `Continue to .%2Freset%2F${token}`, token],
    ['name', `Continue to %2Freset%2F${token}`, token],
    ['label', `Continue to reset%5C${token}`, token],
    ['name', `Continue to reset\\${token}`, token],
    ['label', `Continue to %72eset/${token}`, token],
    ['name', `Continue to u%2F${opaque}`, opaque],
    ['name', `Continue to reset%3Ftoken=${token}`, token],
    ['label', `Continue:(reset%23session=${token}),`, token],
    ['name', `Continue）[%253Fsession=${token}];`, token],
    ['label', `Continue,{%2523session=${token}}.`, token],
    ['name', `Continue;[.%252Freset%252F${token}],`, token],
    ['label', `Continue）(verify%255C${token})!`, token],
    ['name', `Continue，[https%253A%252F%252Fapp.example%252Finbox%253Fsession=${token}]`, token],
    ['region', JSON.stringify(['', { heading: `Open (%25%33%46session=${token})` }]), token],
    ['label', `Open !https%253A%252F%252Fuser:${token}@app.example/inbox`, token],
    ['name', `Continue (<%FF%3Fsession=${token}>).`, token],
    ['name', `Continue to /reset/${token}/../../inbox`, token],
    ['label', `Continue to /u/${opaque}/../../inbox`, opaque],
    ['name', `Continue to https://app.example/reset/${token}/../../inbox`, token],
    ['label', `Continue to //app.example/u/${opaque}/%2e%2e/%2e%2e/inbox`, opaque],
    ['name', `Continue to reset/${token}/../../inbox`, token],
  ]) {
    const replayPath = path();
    replayPath.steps[0].target[field] = text;
    assert.equal(normalizeReplayPath(replayPath), null, text);
    assert.equal(buildReplayScript(replayPath), null, text);
    const record = buildTurnRecord({ outcome: 'done', replayPath });
    assert.equal(Object.hasOwn(record, 'replayPath'), false, text);
    assert.equal(JSON.stringify(record).includes(secret), false, text);
    const exported = buildSettingsExport({}, [{ command: '/task', prompt: 'Task', replayPath }]);
    assert.equal(Object.hasOwn(exported.shortcuts[0], 'replayPath'), false, text);
    assert.equal(JSON.stringify(exported).includes(secret), false, text);
  }

  const replayPath = path();
  for (const text of ['Continue),/settings/profile', 'Continue to (https://app.example/inbox),', 'Continue to /settings/profile,', 'Continue to settings%2Fprofile']) {
    replayPath.steps[0].target.name = text;
    assert.deepEqual(normalizeReplayPath(replayPath), replayPath);
  }
});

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

test('reading legacy shortcuts removes unsafe replay paths from persistent storage without rewriting clean data', async () => {
  const unsafe = path();
  unsafe.steps[0].after.url = `https://app.example/forgot-password/${token}`;
  const store = { savedShortcuts: [
    { id: 'unsafe', command: '/unsafe', prompt: 'Unsafe', replayPath: unsafe },
    { id: 'safe', command: '/safe', prompt: 'Safe', replayPath: path() },
  ] };
  let writes = 0;
  globalThis.chrome = { storage: { local: {
    get: async () => structuredClone(store),
    set: async (data) => { writes++; Object.assign(store, structuredClone(data)); },
  } } };
  const scheduler = new SchedulerManager();
  const shortcuts = await scheduler.getShortcuts();
  assert.equal(Object.hasOwn(shortcuts[0], 'replayPath'), false);
  assert.equal(JSON.stringify(store).includes(token), false);
  assert.deepEqual(shortcuts[1].replayPath, path());
  assert.equal(writes, 1);
  assert.deepEqual(await scheduler.getShortcuts(), shortcuts);
  assert.equal(writes, 1);
});
