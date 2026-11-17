import test from 'node:test';
import assert from 'node:assert/strict';

import { AgentLoop } from '../extension/agent/agent-loop.js';
import { buildQueryActionPayload } from '../extension/bridge-client.js';

function createStubCdp() {
  return {
    async captureSnapshot() {
      return {
        url: 'https://example.com',
        title: 'Example',
        visibleText: 'Hello',
        interactiveElements: [],
      };
    },
    async executeAction() {
      throw new Error('executeAction should not be called directly in stub');
    },
  };
}

test('buildQueryActionPayload preserves planOnly flag', () => {
  const payload = buildQueryActionPayload({ goal: 'Test', planOnly: true });
  assert.equal(payload.planOnly, true);
});

test('AgentLoop requests plan first, blocks actions until approved, and runs after approval', async () => {
  const queries = [];
  let executedActions = 0;
  const bridgeClient = {
    async queryAction(params) {
      queries.push(params);
      if (params.planOnly) {
        return {
          success: true,
          action: {
            action: 'plan',
            goalSummary: 'Open example.com and finish',
            expectedHosts: ['example.com'],
            estimatedSteps: 2,
          },
        };
      }
      return {
        success: true,
        action: { action: 'done', message: 'Finished' },
      };
    },
  };

  let receivedPlan = null;
  const loop = new AgentLoop({
    cdpController: createStubCdp(),
    bridgeClient,
    previewPlanBeforeRun: true,
    onConfirmPlan: async (plan) => {
      receivedPlan = plan;
      assert.equal(executedActions, 0);
      return 'approve';
    },
  });
  loop.bridge = bridgeClient;
  loop.executeAction = async () => {
    executedActions += 1;
    return { success: true };
  };

  const result = await loop.start({ goal: 'Test goal', targetTabId: 1 });
  assert.equal(result.success, true);
  assert.equal(queries.length, 2);
  assert.equal(queries[0].planOnly, true);
  assert.equal(queries[1].planOnly, undefined);
  assert.equal(receivedPlan.goalSummary, 'Open example.com and finish');
  assert.deepEqual(receivedPlan.expectedHosts, ['example.com']);
  assert.equal(receivedPlan.estimatedSteps, 2);
});

test('AgentLoop stops without executing browser actions when plan is rejected', async () => {
  let executedActions = 0;
  const bridgeClient = {
    async queryAction(params) {
      if (params.planOnly) {
        return {
          success: true,
          action: {
            action: 'plan',
            goalSummary: 'Do something risky',
            expectedHosts: ['example.com'],
            estimatedSteps: 3,
          },
        };
      }
      throw new Error('Should not query for next action after plan rejection');
    },
  };

  const loop = new AgentLoop({
    cdpController: createStubCdp(),
    bridgeClient,
    previewPlanBeforeRun: true,
    onConfirmPlan: async () => 'stop',
  });
  loop.bridge = bridgeClient;
  loop.executeAction = async () => {
    executedActions += 1;
    return { success: true };
  };

  const result = await loop.start({ goal: 'Test goal', targetTabId: 1 });
  assert.equal(result.success, false);
  assert.equal(executedActions, 0);
});

test('AgentLoop.executeAction blocks execution when plan is not yet approved', async () => {
  const loop = new AgentLoop({
    cdpController: createStubCdp(),
    bridgeClient: {},
    previewPlanBeforeRun: true,
  });

  await assert.rejects(
    () => loop.executeAction({ action: 'click', ref: '1' }),
    /실행 전 계획 승인이 필요합니다/,
  );
});
