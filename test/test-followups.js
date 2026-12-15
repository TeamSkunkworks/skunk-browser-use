import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractAndValidateAction } from '../bridge/backends/agy-client.js';
import { AgentLoop } from '../extension/agent/loop/agent-loop.js';

async function runDoneAndFindEntry(actionJson) {
  const tab = { id: 1, windowId: 1, url: 'https://example.com/task', title: 'Task' };
  globalThis.chrome = { tabs: { get: async () => tab, query: async () => [tab] } };
  const cdp = {
    beginSession: async () => {},
    endSession: async () => {},
    takeSnapshot: async () => ({ url: tab.url, title: tab.title, visibleText: 'Done', interactiveElements: [] }),
  };
  const logs = [];
  const bridgeClient = {
    queryAction: async () => ({ success: true, action: extractAndValidateAction(actionJson) }),
    stop() {},
  };
  const loop = new AgentLoop({ cdpController: cdp, onStepLog: (entry) => logs.push(entry) });
  const result = await loop.start({ goal: '요약해줘', targetTabId: 1, bridgeClient, vision: false });
  assert.equal(result.success, true);
  return logs.find((entry) => entry.badge === 'done');
}

test('done followups reach the done step log after normalization', async () => {
  const entry = await runDoneAndFindEntry(JSON.stringify({
    action: 'done',
    message: '요약 완료',
    followups: ['  다음 질문 1  ', '', 3, '두 번째', '세 번째', '네 번째'],
  }));
  assert.ok(entry, 'a done step log entry must be emitted');
  assert.equal(entry.message, '요약 완료');
  assert.deepEqual(entry.followups, ['다음 질문 1', '두 번째', '세 번째']);
});

test('done without followups emits a step log entry without chips', async () => {
  const entry = await runDoneAndFindEntry(JSON.stringify({ action: 'done', message: '요약 완료' }));
  assert.ok(entry, 'a done step log entry must be emitted');
  assert.equal(entry.message, '요약 완료');
  assert.equal(entry.followups, undefined);
});
