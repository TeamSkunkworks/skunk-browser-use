import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DOCUMENT_CHANGE_LIMIT_REASON,
  GUARD_PASSED,
  TURN_HANDLED,
  TURN_STOPPED,
  discardStaleDocument,
  guardUnmeteredContinuation,
  handleQueryError,
  pauseAndRestoreTurn,
} from '../extension/agent/loop/agent-turn-utils.js';
import { AgentLoop } from '../extension/agent/loop/agent-loop.js';
import { agentCliName } from '../extension/shared/agent-backend.js';
import { t } from '../extension/shared/i18n.js';

test('pauseAndRestoreTurn skips with paused, restores step state, and returns TURN_HANDLED (null) to end the current turn', () => {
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

  assert.equal(result, TURN_HANDLED);
  assert.equal(result, null);
  assert.deepEqual(events, [
    ['skip', 'paused'],
    ['restore', stepBackup, restoreOptions],
  ]);
});

test('guardUnmeteredContinuation calls skipOnDecline before isStopped check and returns TURN_STOPPED when stopped on decline', async () => {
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

test('guardUnmeteredContinuation omits skip when skipOnDecline is not set and returns { result } via failStepQuery when not stopped', async () => {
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

test('guardUnmeteredContinuation pauses, restores lastResults, and returns TURN_HANDLED (null) when pendingUserNote is set after confirmation', async () => {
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

  assert.equal(result, TURN_HANDLED);
  assert.deepEqual(events, [
    ['confirm'],
    ['skip', 'paused'],
    ['restore', stepBackup, { lastResults }],
  ]);
});

test('guardUnmeteredContinuation returns GUARD_PASSED (undefined) to continue the turn when confirmed without pendingUserNote', async () => {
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

  assert.equal(result, GUARD_PASSED);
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

test('discardStaleDocument returns GUARD_PASSED (undefined) to continue the turn when document is missing or matches', async () => {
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

  assert.equal(await discardStaleDocument(loop, null, {}, opts), GUARD_PASSED);
  assert.equal(await discardStaleDocument(loop, { id: 'doc-1' }, {}, opts), GUARD_PASSED);
  assert.equal(skipCalls, 0);
  assert.equal(discardCalls, 0);
});

test('discardStaleDocument runs beforeDiscard for unmetered done confirmation and returns { result } before discarding observation', async () => {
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
      return GUARD_PASSED;
    },
  });

  assert.deepEqual(result, { result: { success: false, reason: 'unmetered_done' } });
  assert.deepEqual(events, [
    ['skip', 'stale_document'],
    ['confirm', 'unmetered_done'],
    ['failStepQuery', snapshot, 'unmetered_done'],
  ]);
});

test('discardStaleDocument short-circuits with TURN_STOPPED when beforeDiscard returns TURN_STOPPED', async () => {
  const events = [];
  const snapshot = { url: 'https://example.com' };
  const loop = {
    isStopped: false,
    async observationDocumentMatches() {
      return false;
    },
    async confirmUnmeteredContinuation(reason) {
      events.push(['confirm', reason]);
      loop.isStopped = true;
      return false;
    },
    failStepQuery() {
      events.push(['failStepQuery']);
      return { success: false };
    },
    restoreStepState() {
      events.push(['restoreStepState']);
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
        return loop.isStopped ? TURN_STOPPED : { result: loop.failStepQuery(snapshot, 'unmetered_done') };
      }
      return GUARD_PASSED;
    },
  });

  assert.equal(result, TURN_STOPPED);
  assert.deepEqual(events, [
    ['skip', 'stale_document'],
    ['confirm', 'unmetered_done'],
  ]);
});

test('discardStaleDocument returns { result } on discard limit, TURN_STOPPED when stopped after discard, and TURN_HANDLED (null) after step restoration', async () => {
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
  assert.equal(restoreResult, TURN_HANDLED);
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
