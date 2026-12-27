import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSidepanelMcp, isMcpExecutionBusy } from '../extension/mcp/sidepanel-mcp.js';
import { mcpRefusalText } from '../extension/mcp/mcp-panel.js';

test('MCP requests cannot interrupt an active batch between rows', async (t) => {
  const state = { activeBatch: {}, activeSubmit: null, runActive: false, currentAgentLoop: null };
  const replies = [];
  let locks = 0;
  let snapshots = 0;
  const vault = { redact: (value) => value };
  t.after(() => { delete globalThis.document; });
  globalThis.document = { createElement: () => ({}) };
  const mcp = createSidepanelMcp({
    elements: { messageStream: { appendChild() {} } },
    bridgeClient: { replyMcp: (reply) => replies.push(reply) },
    cdpController: { takeSnapshot: async () => { snapshots++; return { url: 'https://example.com', title: 'Example', snapshotText: 'content' }; } },
    submitGate: { tryEnter: () => { locks++; return true; }, leave() {} },
    mcpRuns: { reserve: () => { throw new Error('must not reserve'); } },
    getSecretVault: () => vault,
    refreshSecretVault: async () => {},
    isExecutionBusy: () => isMcpExecutionBusy(state),
    getFocusedTabId: async () => 1,
    scrollChatToBottom() {},
  });
  for (const tool of ['run_goal', 'run_shortcut', 'observe_current_tab']) {
    await mcp.handleIncomingMcp({ id: tool, tool, args: {} });
    assert.equal(replies.at(-1).ok, false);
    assert.equal(replies.at(-1).error, mcpRefusalText('busy'));
  }
  assert.equal(locks, 0);
  assert.equal(snapshots, 0);
  state.activeBatch = null;
  await mcp.handleIncomingMcp({ id: 'after', tool: 'observe_current_tab', args: {} });
  assert.equal(replies.at(-1).ok, true);
  assert.equal(locks, 1);
  assert.equal(snapshots, 1);
});

