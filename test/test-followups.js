import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

test('followups schema description requires user-voice requests', () => {
  const source = readFileSync(new URL('../bridge/backends/agy-client.js', import.meta.url), 'utf8');
  const schemaLine = source.split('\n').find((line) => line.includes("followups: { type: 'array'"));
  assert.ok(schemaLine, 'followups schema missing');
  assert.match(schemaLine, /in the voice of the user as a direct first-person request the user would send to you/);
  assert.match(schemaLine, /Never write one as the assistant asking the user/);
  assert.match(schemaLine, /~할까요\?/);
  assert.match(schemaLine, /Would you like me to \.\.\.\?/);
  assert.match(schemaLine, /지워줘/);
  assert.match(schemaLine, /확인해줘/);
  assert.match(schemaLine, /Delete the artifacts from the other runs too/);
  assert.match(schemaLine, /sends it verbatim as the next user message/);
});

test('done followups rules require user-voice requests in both rule sets', () => {
  const source = readFileSync(new URL('../bridge/backends/agy-client.js', import.meta.url), 'utf8');
  const ruleLines = source.split('\n').filter((line) => line.includes('Write each followup in the voice of the user'));
  assert.equal(ruleLines.length, 2);
  for (const line of ruleLines) {
    assert.match(line, /done\.followups in the user's language/);
    assert.match(line, /direct first-person request the user would send to you/);
    assert.match(line, /Never write them as the assistant asking the user/);
    assert.match(line, /~할까요\?/);
    assert.match(line, /Would you like me to \.\.\.\?/);
    assert.match(line, /지워줘/);
    assert.match(line, /확인해줘/);
    assert.match(line, /Delete the artifacts from the other runs too/);
    assert.match(line, /sends it verbatim as the next user message/);
  }
});
