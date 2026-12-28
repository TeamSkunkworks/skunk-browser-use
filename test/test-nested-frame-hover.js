import assert from 'node:assert/strict';
import test from 'node:test';
import { hover } from '../extension/agent/cdp/cdp-input.js';

for (const [nested, depth, missingTree] of [[false, 0, false], [true, 0, false], [true, 1, false], [true, 0, true]]) {
  test(`hover finds missing OOPIF parent in ${nested ? 'parent session' : 'main session'} (depth=${depth}, missingTree=${missingTree})`, async () => {
    const root = { tabId: 1 };
    const child = { tabId: 1, sessionId: 'child' };
    const parent = nested ? { tabId: 1, sessionId: 'parent' } : root;
    const calls = [];
    const controller = {
      withSession: (_tabId, fn) => fn(root),
      scopeStrict: async () => ({ ok: true, scoped: { target: child, contextId: 1, local: true } }),
      frameSessionsFor: () => new Map([['child', { parentSessionId: nested ? 'parent' : undefined }]]),
      evaluate: async () => ({ ok: true, x: 10, y: 20, outerFrameDepth: depth }),
      scopeFor: async (target, options) => {
        assert.deepEqual(target, parent);
        assert.equal(options.frameId, 'parent-frame');
        return { contextId: 2 };
      },
      async sendCommand(target, method, params) {
        calls.push({ target, method, params });
        if (method === 'Page.getFrameTree') {
          return { frameTree: target.sessionId === 'child'
            ? { frame: { id: 'child-frame' }, ...(depth ? { childFrames: [{ frame: { id: 'inner-frame', parentId: 'child-frame' } }] } : {}) }
            : missingTree ? undefined : { frame: { id: 'parent-frame' }, childFrames: [{ frame: { id: 'child-frame', parentId: 'parent-frame' } }] } };
        }
        if (method === 'DOM.getFrameOwner') {
          assert.deepEqual(target, parent);
          assert.equal(params.frameId, 'child-frame');
          return { backendNodeId: 3 };
        }
        if (method === 'DOM.resolveNode') return { object: { objectId: 'owner' } };
        if (method === 'Runtime.callFunctionOn') return { result: { value: { x: 30, y: 40, depth: 0, atTop: true } } };
        return {};
      },
    };
    const result = await hover(controller, 1, { ref: 1, sessionId: 'child', frameId: depth ? 'inner-frame' : 'child-frame' });
    assert.deepEqual(result, missingTree ? { ok: false, reason: 'frame_coordinates_unavailable' } : { ok: true, x: 10, y: 20 });
    assert.deepEqual(calls.filter(({ method }) => method === 'Page.getFrameTree').map(({ target }) => target), [child, parent]);
    if (missingTree) {
      assert.equal(calls.some(({ method }) => method === 'Input.dispatchMouseEvent'), false);
      return;
    }
    assert.deepEqual(calls.at(-1), { target: child, method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: 10, y: 20 } });
  });
}

test('hover refuses empty session frame tree before dispatching input', async () => {
  for (const response of [undefined, {}]) {
    const controller = {
      withSession: (_tabId, fn) => fn({ tabId: 1 }),
      scopeStrict: async () => ({ ok: true, scoped: { target: { tabId: 1, sessionId: 'child' }, contextId: 1, local: true } }),
      evaluate: async () => ({ ok: true, x: 10, y: 20, outerFrameDepth: 0 }),
      sendCommand: async (_target, method) => {
        assert.equal(method, 'Page.getFrameTree');
        return response;
      },
    };
    assert.deepEqual(await hover(controller, 1, { ref: 1, sessionId: 'child' }), { ok: false, reason: 'frame_coordinates_unavailable' });
  }
});
