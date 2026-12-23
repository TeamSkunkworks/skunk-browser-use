import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DOCUMENT_CHANGE_LIMIT_REASON,
  TURN_STOPPED,
  discardStaleDocument,
  guardUnmeteredContinuation,
  handleQueryError,
  pauseAndRestoreTurn,
} from '../extension/agent/loop/agent-turn-utils.js';
import { AgentLoop } from '../extension/agent/loop/agent-loop.js';
import { observeTurn } from '../extension/agent/loop/agent-turn-observation.js';
import { prepareTurnQuery } from '../extension/agent/loop/agent-turn-query.js';
import { pageSignature, stallSignature } from '../extension/agent/snapshot/page-fingerprint.js';
import { agentCliName } from '../extension/shared/agent-backend.js';
import { t } from '../extension/shared/i18n.js';
import { LIMIT_OUTCOME } from '../extension/shared/limit-outcomes.js';

test('pauseAndRestoreTurn skips with paused, restores step state, and returns null', () => {
  const events = [];
  const stepBackup = { currentStep: 2 };
  const restoreOptions = { lastResults: ['ok'], attachments: ['a'], userNote: 'note' };
  const loop = {
    restoreStepState(backup, options) {
      events.push(['restore', backup, options]);
    },
  };
  const skip = (code) => events.push(['skip', code]);

  const result = pauseAndRestoreTurn(loop, skip, stepBackup, restoreOptions);

  assert.equal(result, null);
  assert.deepEqual(events, [
    ['skip', 'paused'],
    ['restore', stepBackup, restoreOptions],
  ]);
});

test('guardUnmeteredContinuation calls skipOnDecline before isStopped check on decline', async () => {
  const events = [];
  const snapshot = { url: 'https://example.com' };
  const loop = {
    async confirmUnmeteredContinuation(reason) {
      events.push(['confirm', reason]);
      return false;
    },
    get isStopped() {
      events.push(['checkStopped']);
      return true;
    },
    failStepQuery() {
      events.push(['failStepQuery']);
      return { success: false };
    },
  };
  const skip = (code) => events.push(['skip', code]);

  const result = await guardUnmeteredContinuation(loop, snapshot, 'token_unavailable', {
    skip,
    stepBackup: { currentStep: 1 },
    lastResults: [],
    skipOnDecline: 'needs_confirm',
  });

  assert.equal(result, TURN_STOPPED);
  assert.deepEqual(events, [
    ['confirm', 'token_unavailable'],
    ['skip', 'needs_confirm'],
    ['checkStopped'],
  ]);
});

test('guardUnmeteredContinuation omits skip when skipOnDecline is not set and fails step query when not stopped', async () => {
  const events = [];
  const snapshot = { url: 'https://example.com' };
  const loop = {
    isStopped: false,
    async confirmUnmeteredContinuation(reason) {
      events.push(['confirm', reason]);
      return false;
    },
    failStepQuery(snap, reason) {
      events.push(['failStepQuery', snap, reason]);
      return { success: false, reason };
    },
  };
  const skip = (code) => events.push(['skip', code]);

  const result = await guardUnmeteredContinuation(loop, snapshot, 'token_unavailable', {
    skip,
    stepBackup: { currentStep: 1 },
    lastResults: [],
  });

  assert.deepEqual(result, { result: { success: false, reason: 'token_unavailable' } });
  assert.deepEqual(events, [
    ['confirm', 'token_unavailable'],
    ['failStepQuery', snapshot, 'token_unavailable'],
  ]);
});

test('guardUnmeteredContinuation pauses and restores lastResults when pendingUserNote is set after confirmation', async () => {
  const events = [];
  const stepBackup = { currentStep: 3 };
  const lastResults = [{ action: 'click' }];
  const loop = {
    isStopped: false,
    pendingUserNote: 'please wait',
    async confirmUnmeteredContinuation() {
      events.push(['confirm']);
      return true;
    },
    restoreStepState(backup, options) {
      events.push(['restore', backup, options]);
    },
  };
  const skip = (code) => events.push(['skip', code]);

  const result = await guardUnmeteredContinuation(loop, { url: 'https://example.com' }, 'token_unavailable', {
    skip,
    stepBackup,
    lastResults,
    skipOnDecline: 'needs_confirm',
  });

  assert.equal(result, null);
  assert.deepEqual(events, [
    ['confirm'],
    ['skip', 'paused'],
    ['restore', stepBackup, { lastResults }],
  ]);
});

test('guardUnmeteredContinuation returns undefined when confirmed without pendingUserNote', async () => {
  const loop = {
    isStopped: false,
    pendingUserNote: '',
    async confirmUnmeteredContinuation() {
      return true;
    },
  };

  const result = await guardUnmeteredContinuation(loop, {}, 'token_unavailable', {
    skip: () => { throw new Error('should not skip'); },
    stepBackup: {},
    lastResults: [],
    skipOnDecline: 'needs_confirm',
  });

  assert.equal(result, undefined);
});

test('handleQueryError stops loop and returns TURN_STOPPED for stopped outcome', () => {
  const stopped = [];
  const loop = {
    backend: 'codex',
    stop(message) {
      stopped.push(message);
    },
  };

  const result = handleQueryError(loop, { outcome: 'stopped', message: 'cancelled by user' });

  assert.equal(result, TURN_STOPPED);
  assert.deepEqual(stopped, ['cancelled by user']);
});

test('handleQueryError throws localized queryFailed error for non-stopped errors', () => {
  const loop = {
    backend: 'codex',
    stop() {
      throw new Error('should not stop');
    },
  };

  assert.throws(
    () => handleQueryError(loop, new Error('bridge timeout')),
    {
      message: t('run.queryFailed', { cli: agentCliName('codex'), error: 'bridge timeout' }),
    },
  );
});

test('discardStaleDocument returns undefined when document is missing or matches', async () => {
  let skipCalls = 0;
  let discardCalls = 0;
  const loop = {
    async observationDocumentMatches() {
      return true;
    },
  };
  const opts = {
    skip: () => { skipCalls += 1; },
    discardObservation: async () => { discardCalls += 1; return false; },
    stepBackup: {},
    restoreOptions: {},
  };

  assert.equal(await discardStaleDocument(loop, null, {}, opts), undefined);
  assert.equal(await discardStaleDocument(loop, { id: 'doc-1' }, {}, opts), undefined);
  assert.equal(skipCalls, 0);
  assert.equal(discardCalls, 0);
});

test('discardStaleDocument runs beforeDiscard for unmetered done confirmation before discarding observation', async () => {
  const events = [];
  const snapshot = { url: 'https://example.com' };
  const loop = {
    isStopped: false,
    async observationDocumentMatches() {
      return false;
    },
    async confirmUnmeteredContinuation(reason) {
      events.push(['confirm', reason]);
      return false;
    },
    failStepQuery(snap, reason) {
      events.push(['failStepQuery', snap, reason]);
      return { success: false, reason };
    },
  };

  const result = await discardStaleDocument(loop, { id: 'doc-1' }, snapshot, {
    skip: (code) => events.push(['skip', code]),
    discardObservation: async () => {
      events.push(['discardObservation']);
      return false;
    },
    stepBackup: {},
    restoreOptions: {},
    beforeDiscard: async () => {
      if (!await loop.confirmUnmeteredContinuation('unmetered_done')) {
        if (loop.isStopped) return TURN_STOPPED;
        return { result: loop.failStepQuery(snapshot, 'unmetered_done') };
      }
      return undefined;
    },
  });

  assert.deepEqual(result, { result: { success: false, reason: 'unmetered_done' } });
  assert.deepEqual(events, [
    ['skip', 'stale_document'],
    ['confirm', 'unmetered_done'],
    ['failStepQuery', snapshot, 'unmetered_done'],
  ]);
});

test('discardStaleDocument handles discard limit, stop after discard, and normal step restoration', async () => {
  const snapshot = { url: 'https://example.com' };
  const stepBackup = { currentStep: 4 };
  const restoreOptions = { lastResults: ['r'], attachments: undefined, userNote: '' };

  const limitLoop = {
    isStopped: false,
    async observationDocumentMatches() { return false; },
    failStepQuery(snap, reason) { return { success: false, snap, reason }; },
  };
  const limitResult = await discardStaleDocument(limitLoop, { id: 'doc-1' }, snapshot, {
    skip: () => {},
    discardObservation: async () => true,
    stepBackup,
    restoreOptions,
  });
  assert.deepEqual(limitResult, { result: { success: false, snap: snapshot, reason: DOCUMENT_CHANGE_LIMIT_REASON } });

  const stoppedLoop = {
    isStopped: false,
    async observationDocumentMatches() { return false; },
    restoreStepState() { throw new Error('should not restore when stopped'); },
  };
  const stoppedResult = await discardStaleDocument(stoppedLoop, { id: 'doc-1' }, snapshot, {
    skip: () => {},
    discardObservation: async () => {
      stoppedLoop.isStopped = true;
      return false;
    },
    stepBackup,
    restoreOptions,
  });
  assert.equal(stoppedResult, TURN_STOPPED);

  const restored = [];
  const restoreLoop = {
    isStopped: false,
    async observationDocumentMatches() { return false; },
    restoreStepState(backup, options) { restored.push([backup, options]); },
  };
  const restoreResult = await discardStaleDocument(restoreLoop, { id: 'doc-1' }, snapshot, {
    skip: () => {},
    discardObservation: async () => false,
    stepBackup,
    restoreOptions,
  });
  assert.equal(restoreResult, null);
  assert.deepEqual(restored, [[stepBackup, restoreOptions]]);
});

test('AgentLoop.resetRunTrackingState initializes and resets all 12 per-run tracking fields', () => {
  const loop = new AgentLoop({ cdpController: {} });
  const expectedDefaults = {
    repeatState: null,
    observeFailures: { key: '', count: 0 },
    observeFailureReason: '',
    consecutiveFailures: { key: '', count: 0 },
    consecutiveUnchangedSignatures: 0,
    consecutiveReadChunks: 0,
    lastReadChunkPartial: false,
    lastSignature: '',
    lastExactSignature: '',
    stallActionKeys: [],
    lastResults: [],
    lastResultByAction: {},
  };

  const snapshotTracking = (instance) => ({
    repeatState: instance.repeatState,
    observeFailures: instance.observeFailures,
    observeFailureReason: instance.observeFailureReason,
    consecutiveFailures: instance.consecutiveFailures,
    consecutiveUnchangedSignatures: instance.consecutiveUnchangedSignatures,
    consecutiveReadChunks: instance.consecutiveReadChunks,
    lastReadChunkPartial: instance.lastReadChunkPartial,
    lastSignature: instance.lastSignature,
    lastExactSignature: instance.lastExactSignature,
    stallActionKeys: instance.stallActionKeys,
    lastResults: instance.lastResults,
    lastResultByAction: instance.lastResultByAction,
  });

  assert.deepEqual(snapshotTracking(loop), expectedDefaults);

  const prevObserveFailures = loop.observeFailures;
  const prevConsecutiveFailures = loop.consecutiveFailures;
  const prevStallActionKeys = loop.stallActionKeys;
  const prevLastResults = loop.lastResults;
  const prevLastResultByAction = loop.lastResultByAction;

  loop.repeatState = { previousSignature: 'sig' };
  loop.observeFailures.key = 'observe';
  loop.observeFailures.count = 2;
  loop.observeFailureReason = 'blocked';
  loop.consecutiveFailures.key = 'click';
  loop.consecutiveFailures.count = 3;
  loop.consecutiveUnchangedSignatures = 4;
  loop.consecutiveReadChunks = 5;
  loop.lastReadChunkPartial = true;
  loop.lastSignature = 'sig-1';
  loop.lastExactSignature = 'exact-1';
  loop.stallActionKeys.push('click 1');
  loop.lastResults.push({ action: 'click' });
  loop.lastResultByAction.read = 'chunk';

  loop.resetRunTrackingState();

  assert.deepEqual(snapshotTracking(loop), expectedDefaults);
  assert.notEqual(loop.observeFailures, prevObserveFailures);
  assert.notEqual(loop.consecutiveFailures, prevConsecutiveFailures);
  assert.notEqual(loop.stallActionKeys, prevStallActionKeys);
  assert.notEqual(loop.lastResults, prevLastResults);
  assert.notEqual(loop.lastResultByAction, prevLastResultByAction);
});

function createLimitTestLoop(overrides = {}) {
  const events = [];
  const loop = new AgentLoop({
    cdpController: {},
    onStepLog: (entry) => events.push(['stepLog', entry]),
    onStatusChange: (entry) => events.push(['statusChange', entry]),
    ...overrides,
  });
  const origStop = loop.stop.bind(loop);
  loop.stop = (reason, outcome) => {
    events.push(['stop', reason, outcome]);
    return origStop(reason, outcome);
  };
  return { loop, events };
}

test('AgentLoop.stopForLimit runs side effects in order with default empty url and returns failure result', () => {
  const { loop, events } = createLimitTestLoop();
  loop.currentStep = 4;

  const result = loop.stopForLimit({
    action: 'timeout',
    status: '시간 초과',
    reason: 'run timed out',
    outcome: LIMIT_OUTCOME.TIME,
  });

  assert.deepEqual(result, {
    success: false,
    outcome: LIMIT_OUTCOME.TIME,
    reason: 'run timed out',
  });
  assert.deepEqual(events, [
    ['stepLog', {
      step: 4,
      url: '',
      action: 'timeout',
      reason: 'run timed out',
      badge: 'blocked',
      status: '시간 초과',
    }],
    ['statusChange', { status: 'error', text: 'run timed out' }],
    ['stop', 'run timed out', LIMIT_OUTCOME.TIME],
  ]);
  assert.equal(loop.isStopped, true);
  assert.equal(loop.stopReason, 'run timed out');
  assert.equal(loop.stopOutcome, LIMIT_OUTCOME.TIME);
});

test('AgentLoop.stopForTokenBudget delegates to stopForLimit with snapshot url and budget outcome', () => {
  const { loop, events } = createLimitTestLoop();
  loop.currentStep = 2;

  const result = loop.stopForTokenBudget({ url: 'https://example.com/budget' }, 'budget reached');

  assert.deepEqual(result, {
    success: false,
    outcome: LIMIT_OUTCOME.BUDGET,
    reason: 'budget reached',
  });
  assert.deepEqual(events, [
    ['stepLog', {
      step: 2,
      url: 'https://example.com/budget',
      action: 'budget',
      reason: 'budget reached',
      badge: 'blocked',
      status: t('step.status.tokens'),
    }],
    ['statusChange', { status: 'error', text: 'budget reached' }],
    ['stop', 'budget reached', LIMIT_OUTCOME.BUDGET],
  ]);
});

test('AgentLoop.stopForReadChunkLimit delegates to stopForLimit and preserves aborted return shape', () => {
  const { loop, events } = createLimitTestLoop();
  loop.currentStep = 3;
  loop.consecutiveReadChunks = 5;
  loop.lastReadChunkPartial = true;

  const result = loop.stopForReadChunkLimit({ url: 'https://example.com/read' });

  assert.equal(result.aborted, true);
  assert.equal('success' in result, false);
  assert.equal(result.outcome, LIMIT_OUTCOME.READ_CHUNKS);
  assert.ok(result.reason.includes(t('agent.readChunksReached', { count: 5, summary: loop.formatProgressSummary() })));
  assert.deepEqual(events, [
    ['stepLog', {
      step: 3,
      url: 'https://example.com/read',
      action: 'read_limit',
      reason: result.reason,
      badge: 'blocked',
      status: t('step.status.read'),
    }],
    ['statusChange', { status: 'error', text: result.reason }],
    ['stop', result.reason, LIMIT_OUTCOME.READ_CHUNKS],
  ]);
});

test('AgentLoop.stopForRunTimeLimit delegates to stopForLimit with empty url and time outcome', () => {
  const { loop, events } = createLimitTestLoop();
  loop.currentStep = 6;
  loop.maxDurationMs = 60000;

  const result = loop.stopForRunTimeLimit();
  const expectedReason = t('agent.timeReached', { summary: loop.formatProgressSummary() });

  assert.deepEqual(result, {
    success: false,
    outcome: LIMIT_OUTCOME.TIME,
    reason: expectedReason,
  });
  assert.deepEqual(events, [
    ['stepLog', {
      step: 6,
      url: '',
      action: 'timeout',
      reason: expectedReason,
      badge: 'blocked',
      status: t('step.status.time'),
    }],
    ['statusChange', { status: 'error', text: expectedReason }],
    ['stop', expectedReason, LIMIT_OUTCOME.TIME],
  ]);
});

test('observeTurn delegates step limit stop to loop.stopForLimit', async () => {
  const { loop, events } = createLimitTestLoop();
  loop.maxSteps = 5;
  loop.currentStep = 5;
  loop.stepOffset = 0;
  loop.refreshSecretVault = async () => {};

  const observation = await observeTurn(loop, {}, {
    abortController: new AbortController(),
    discardObservation: async () => false,
    checkReadContinuation: () => {},
    restoreReadContinuation: () => {},
  });
  const expectedReason = `최대 스텝(5)에 도달했습니다.${loop.formatProgressSummary()}`;

  assert.deepEqual(observation, {
    result: {
      success: false,
      outcome: LIMIT_OUTCOME.STEPS,
      reason: expectedReason,
    },
  });
  assert.deepEqual(events, [
    ['stepLog', {
      step: 5,
      url: '',
      action: 'timeout',
      reason: expectedReason,
      badge: 'blocked',
      status: '스텝 초과',
    }],
    ['statusChange', { status: 'error', text: expectedReason }],
    ['stop', expectedReason, LIMIT_OUTCOME.STEPS],
  ]);
});

test('prepareTurnQuery delegates stall limit stop to loop.stopForLimit', async () => {
  const { loop, events } = createLimitTestLoop();
  const snapshot = {
    url: 'https://example.com/stalled',
    title: 'Stalled',
    visibleText: 'same content',
    interactiveElements: [],
  };
  loop.currentStep = 7;
  loop.maxUnchangedSteps = 2;
  loop.consecutiveUnchangedSignatures = 1;
  loop.lastSignature = stallSignature(snapshot);
  loop.lastExactSignature = pageSignature(snapshot);
  loop.repeatState = { lastActionType: 'click', lastActionRef: '1', lastActionYielded: false };

  const prepared = await prepareTurnQuery(
    loop,
    {},
    { snapshot, document: null, stepBackup: {} },
    { replayInputs: {}, discardObservation: async () => false },
  );
  const expectedReason = `페이지 변화 없는 상태가 2스텝 연속 지속되었습니다.${loop.formatProgressSummary()}`;

  assert.deepEqual(prepared, {
    result: {
      success: false,
      outcome: LIMIT_OUTCOME.STALL,
      reason: expectedReason,
    },
  });
  assert.deepEqual(events, [
    ['stepLog', {
      step: 7,
      url: 'https://example.com/stalled',
      action: 'stall',
      reason: expectedReason,
      badge: 'blocked',
      status: '진전 없음',
    }],
    ['statusChange', { status: 'error', text: expectedReason }],
    ['stop', expectedReason, LIMIT_OUTCOME.STALL],
  ]);
});

test('AgentLoop.stopForTokenBudget uses scheduled budget reason when isScheduled is true', () => {
  const { loop, events } = createLimitTestLoop({ isScheduled: true, maxTokens: 1000 });
  loop.currentStep = 2;

  const reason = loop.tokenBudgetReason(true);
  const expectedReason = t('agent.budgetReachedScheduled', { max: 1000 });
  const result = loop.stopForTokenBudget({ url: 'https://example.com/budget' }, reason);

  assert.equal(reason, expectedReason);
  assert.deepEqual(result, {
    success: false,
    outcome: LIMIT_OUTCOME.BUDGET,
    reason: expectedReason,
  });
  assert.deepEqual(events, [
    ['stepLog', {
      step: 2,
      url: 'https://example.com/budget',
      action: 'budget',
      reason: expectedReason,
      badge: 'blocked',
      status: t('step.status.tokens'),
    }],
    ['statusChange', { status: 'error', text: expectedReason }],
    ['stop', expectedReason, LIMIT_OUTCOME.BUDGET],
  ]);
});

test('AgentLoop.stopForReadChunkLimit uses scheduled reason when isScheduled is true', () => {
  const { loop, events } = createLimitTestLoop({ isScheduled: true });
  loop.currentStep = 3;
  loop.consecutiveReadChunks = 5;
  loop.lastReadChunkPartial = false;

  const result = loop.stopForReadChunkLimit({ url: 'https://example.com/read' });
  const expectedReason = t('agent.readChunksReachedScheduled', { count: 5 });

  assert.deepEqual(result, {
    aborted: true,
    outcome: LIMIT_OUTCOME.READ_CHUNKS,
    reason: expectedReason,
  });
  assert.deepEqual(events, [
    ['stepLog', {
      step: 3,
      url: 'https://example.com/read',
      action: 'read_limit',
      reason: expectedReason,
      badge: 'blocked',
      status: t('step.status.read'),
    }],
    ['statusChange', { status: 'error', text: expectedReason }],
    ['stop', expectedReason, LIMIT_OUTCOME.READ_CHUNKS],
  ]);
});

test('AgentLoop.stopForRunTimeLimit uses scheduled reason when isScheduled is true', () => {
  const { loop, events } = createLimitTestLoop({ isScheduled: true, maxDurationMs: 60000 });
  loop.currentStep = 6;

  const result = loop.stopForRunTimeLimit();
  const expectedReason = t('agent.timeReachedScheduled', { seconds: 60 });

  assert.deepEqual(result, {
    success: false,
    outcome: LIMIT_OUTCOME.TIME,
    reason: expectedReason,
  });
  assert.deepEqual(events, [
    ['stepLog', {
      step: 6,
      url: '',
      action: 'timeout',
      reason: expectedReason,
      badge: 'blocked',
      status: t('step.status.time'),
    }],
    ['statusChange', { status: 'error', text: expectedReason }],
    ['stop', expectedReason, LIMIT_OUTCOME.TIME],
  ]);
});

test('observeTurn uses scheduled step limit reason when isScheduled is true', async () => {
  const { loop, events } = createLimitTestLoop({ isScheduled: true, maxSteps: 5 });
  loop.currentStep = 5;
  loop.stepOffset = 0;
  loop.refreshSecretVault = async () => {};

  const observation = await observeTurn(loop, {}, {
    abortController: new AbortController(),
    discardObservation: async () => false,
    checkReadContinuation: () => {},
    restoreReadContinuation: () => {},
  });
  const expectedReason = '예약 실행 최대 스텝(5)에 도달하여 작업을 중단했습니다.';

  assert.deepEqual(observation, {
    result: {
      success: false,
      outcome: LIMIT_OUTCOME.STEPS,
      reason: expectedReason,
    },
  });
  assert.deepEqual(events, [
    ['stepLog', {
      step: 5,
      url: '',
      action: 'timeout',
      reason: expectedReason,
      badge: 'blocked',
      status: '스텝 초과',
    }],
    ['statusChange', { status: 'error', text: expectedReason }],
    ['stop', expectedReason, LIMIT_OUTCOME.STEPS],
  ]);
});

test('prepareTurnQuery uses scheduled stall limit reason when isScheduled is true', async () => {
  const { loop, events } = createLimitTestLoop({ isScheduled: true, maxUnchangedSteps: 2 });
  const snapshot = {
    url: 'https://example.com/stalled',
    title: 'Stalled',
    visibleText: 'same content',
    interactiveElements: [],
  };
  loop.currentStep = 7;
  loop.consecutiveUnchangedSignatures = 1;
  loop.lastSignature = stallSignature(snapshot);
  loop.lastExactSignature = pageSignature(snapshot);
  loop.repeatState = { lastActionType: 'click', lastActionRef: '1', lastActionYielded: false };

  const prepared = await prepareTurnQuery(
    loop,
    {},
    { snapshot, document: null, stepBackup: {} },
    { replayInputs: {}, discardObservation: async () => false },
  );
  const expectedReason = '페이지 변화 없는 상태가 2스텝 연속 지속되어 작업을 중단했습니다.';

  assert.deepEqual(prepared, {
    result: {
      success: false,
      outcome: LIMIT_OUTCOME.STALL,
      reason: expectedReason,
    },
  });
  assert.deepEqual(events, [
    ['stepLog', {
      step: 7,
      url: 'https://example.com/stalled',
      action: 'stall',
      reason: expectedReason,
      badge: 'blocked',
      status: '진전 없음',
    }],
    ['statusChange', { status: 'error', text: expectedReason }],
    ['stop', expectedReason, LIMIT_OUTCOME.STALL],
  ]);
});
