import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentTabManager } from '../extension/agent/loop/agent-tab-manager.js';

for (const blockedLast of [false, true]) {
  test(`spawned tab ownership respects MCP scope (blocked last: ${blockedLast})`, async (t) => {
    const previous = globalThis.chrome;
    t.after(() => { globalThis.chrome = previous; });
    const allowed = { id: 2, openerTabId: 1, url: 'https://example.com/allowed' };
    const blocked = { id: 3, openerTabId: 1, url: 'https://outside.test/' };
    globalThis.chrome = { tabs: { query: async () => blockedLast ? [allowed, blocked] : [blocked, allowed] } };
    const events = [];
    const manager = new AgentTabManager({
      isScheduled: () => true,
      goalHosts: () => ['example.com'],
      getSignal: () => null,
      assertRunTimeRemaining() {},
      deferDebugger: async () => {},
      onTargetChanged() {},
      recordTabEvent: (event) => { events.push(event); return event; },
    });
    manager.reset(1);
    const follow = manager.maybeFollowOpenedTab({ url: 'https://example.com/' });
    if (blockedLast) await assert.rejects(follow, { message: 'mcp_host_not_allowed' });
    else await follow;
    assert.deepEqual([...manager.openedTabIds], [2]);
    assert.deepEqual(events.map((event) => event.url), [allowed.url]);
    assert.equal(manager.targetTabId, blockedLast ? 1 : 2);
  });
}
