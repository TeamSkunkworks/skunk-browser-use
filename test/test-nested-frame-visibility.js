import assert from 'node:assert/strict';
import test from 'node:test';
import { childFrameHostVisible } from '../extension/agent/cdp/cdp-frame-geometry.js';

const candidate = { type: 'childSession', child: { sessionId: 'child' }, localTree: { frame: { id: 'child' } } };
const parentTarget = { tabId: 1, sessionId: 'parent' };

for (const parentShown of [true, false, null]) {
  test(`nested frame visibility checks missing ancestor (shown=${parentShown})`, async () => {
    const checks = [];
    const controller = {
      childFrameHostId: async () => 'child',
      frameOwnerTargets: () => [{ tabId: 1, sessionId: 'child' }, parentTarget],
      cachedFrameHostShown: async (_targets, id) => {
        checks.push(id);
        return id === 'child' ? true : parentShown;
      },
      childFrameTree: async (target) => {
        assert.deepEqual(target, parentTarget);
        return { frame: { id: 'parent', parentId: 'root' }, childFrames: [{ frame: { id: 'child' } }] };
      },
    };
    assert.equal(await childFrameHostVisible(controller, { tabId: 1 }, candidate, new Map([['root', '']]), undefined, undefined, 'root'), parentShown);
    assert.deepEqual(checks, ['child', 'parent']);
  });
}

test('nested frame visibility fails closed when main root is unavailable', async () => {
  const controller = {
    childFrameHostId: async () => 'child',
    frameOwnerTargets: () => [],
    cachedFrameHostShown: async () => assert.fail('must not assume root'),
  };
  assert.equal(await childFrameHostVisible(controller, { tabId: 1 }, candidate, new Map()), null);
  assert.equal(await childFrameHostVisible(controller, { tabId: 1 }, candidate, new Map([['child', '']])), null);
});

test('nested frame visibility fails closed when no session provides the ancestor', async () => {
  const controller = {
    childFrameHostId: async () => 'child',
    frameOwnerTargets: () => [{ tabId: 1, sessionId: 'child' }, parentTarget],
    cachedFrameHostShown: async () => true,
    childFrameTree: async (target) => {
      assert.deepEqual(target, parentTarget);
      return { frame: { id: 'parent' } };
    },
  };
  assert.equal(await childFrameHostVisible(controller, { tabId: 1 }, candidate, new Map([['root', '']]), undefined, undefined, 'root'), null);
});
