import assert from 'node:assert/strict';
import test from 'node:test';
import { childFrameHostVisible } from '../extension/agent/cdp/cdp-frame-geometry.js';

const candidate = { localTree: { frame: { id: 'child' } } };
const parentTarget = { tabId: 1, sessionId: 'parent' };

for (const parentShown of [true, false, null]) {
  test(`nested frame visibility checks missing ancestor (shown=${parentShown})`, async () => {
    const checks = [];
    const controller = {
      childFrameHostId: async () => 'child',
      frameOwnerTargets: () => [parentTarget],
      cachedFrameHostShown: async (_targets, id) => {
        checks.push(id);
        return id === 'child' ? true : parentShown;
      },
      childFrameTree: async (target) => {
        assert.deepEqual(target, parentTarget);
        return { frame: { id: 'parent', parentId: 'root' }, childFrames: [{ frame: { id: 'child' } }] };
      },
    };
    assert.equal(await childFrameHostVisible(controller, { tabId: 1 }, candidate, new Map([['root', '']])), parentShown);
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
});
