import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractAndValidateAction } from '../bridge/backends/action-parser.js';
import { ACTION_SCHEMA } from '../bridge/backends/action-schema.js';
import { buildSessionPreamble } from '../bridge/backends/session-prompts.js';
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
  const followups = ACTION_SCHEMA.properties.followups;
  assert.equal(followups?.type, 'array', 'followups must be an array');
  const { description } = followups;
  assert.match(description, /in the voice of the user as a direct first-person request the user would send to you/);
  assert.match(description, /Never write one as the assistant asking the user/);
  assert.match(description, /~할까요\?/);
  assert.match(description, /Would you like me to \.\.\.\?/);
  assert.match(description, /지워줘/);
  assert.match(description, /확인해줘/);
  assert.match(description, /Delete the artifacts from the other runs too/);
  assert.match(description, /puts it verbatim into the prompt input/);
});

test('done followups rules require user-voice requests in both rule sets', () => {
  for (const scope of ['browser', 'read-only']) {
    const prompt = buildSessionPreamble({ goal: '요약해줘', scope });
    const line = prompt.split('\n').find((rule) => rule.includes('Write each followup in the voice of the user'));
    assert.ok(line, `followups rule missing for ${scope}`);
    assert.match(line, /done\.followups in the user's language/);
    assert.match(line, /direct first-person request the user would send to you/);
    assert.match(line, /Never write them as the assistant asking the user/);
    assert.match(line, /~할까요\?/);
    assert.match(line, /Would you like me to \.\.\.\?/);
    assert.match(line, /지워줘/);
    assert.match(line, /확인해줘/);
    assert.match(line, /Delete the artifacts from the other runs too/);
    assert.match(line, /puts it verbatim into the prompt input/);
  }
});
