import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import {
  HISTORY_INDEX_VERSION,
  HISTORY_INDEX_VERSION_KEY,
  RunHistoryStore,
} from '../extension/history/run-history.js';
import { resolveConfirmRiskyActions } from '../extension/agent/risky-actions.js';
import { interactiveNotificationDecision } from '../extension/schedule/scheduled-notifications.js';

const source = fs.readFileSync(new URL('../extension/sidepanel.js', import.meta.url), 'utf8');
const turnStart = source.indexOf('async function executeAgentTurn(');
const saveStart = source.indexOf('async function saveTurnToHistory(', turnStart);
const saveEnd = source.indexOf('\n}', saveStart) + 2;
const helpersStart = source.indexOf('function releaseSubmit(', saveEnd);
const helpersEnd = source.indexOf('function submitBusy(', helpersStart);
const newChatStart = source.indexOf('function startNewChat(');
const newChatEnd = source.indexOf('\n}', newChatStart) + 2;
const notifyStart = source.indexOf('function notifyInteractiveRun(');
const notifyEnd = source.indexOf('\n}', notifyStart) + 2;
const panelSource = source.slice(turnStart, saveEnd)
  + source.slice(helpersStart, helpersEnd)
  + source.slice(newChatStart, newChatEnd)
  + source.slice(notifyStart, notifyEnd);

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function memoryChrome(data) {
  return {
    storage: {
      local: {
        async get(keys) {
          return Object.fromEntries([keys].flat().filter((key) => key in data).map((key) => [key, structuredClone(data[key])]));
        },
        async set(items) {
          Object.assign(data, structuredClone(items));
        },
        async remove(keys) {
          for (const key of [keys].flat()) delete data[key];
        },
      },
    },
    tabs: { get: async (id) => ({ id }) },
  };
}

function turnRecord(goal, now) {
  return { goal, result: `${goal} 답변`, outcome: 'done', startedAt: now, endedAt: now, steps: [] };
}

async function withPanel(hooks, callback) {
  const previousChrome = globalThis.chrome;
  const data = { [HISTORY_INDEX_VERSION_KEY]: HISTORY_INDEX_VERSION };
  globalThis.chrome = memoryChrome(data);
  const store = new RunHistoryStore();
  const recordTurn = store.recordTurn.bind(store);
  let recordIndex = 0;
  store.recordTurn = async (record) => {
    const index = recordIndex;
    recordIndex += 1;
    if (hooks.onRecord) await hooks.onRecord(record, index);
    return recordTurn(record);
  };
  const errors = [];
  const noop = () => {};
  const context = vm.createContext({
    conversationId: 'chat-1',
    threadTurns: [],
    chatHistory: {},
    chatGeneration: 0,
    activeSubmit: null,
    activeBatch: null,
    submitQueue: [],
    queueHeld: false,
    queueEdit: null,
    renderSubmitControls: noop,
    readContinuations: new Map(),
    readContinuationGeneration: 0,
    currentAgentLoop: null,
    runActive: false,
    preparedStandby: false,
    preparingImageCount: 0,
    composerShortcut: null,
    pendingBatchViewReset: false,
    promptInput: { value: '', focus() {} },
    allowedHostsInput: { value: '' },
    boundTabId: 1,
    runHistoryStore: store,
    welcomeHero: null,
    bridgeSettingsDeferred: false,
    userInstructions: '',
    applyUserInstructionsToScheduled: false,
    bridgeClient: { endConversation() {} },
    chrome: { storage: { local: { get: async () => ({}) } }, tabs: { get: async (id) => ({ id }) } },
    cdpController: {},
    DEFAULT_EXEC_SCOPE: 'default',
    RISKY_HOST_RULES_KEY: 'riskyHostRules',
    resolveConfirmRiskyActions,
    normalizeRiskyHostRules: () => [],
    normalizeExecScope: (scope) => scope ?? 'default',
    positiveTokenBudget: noop,
    imageAttachmentsAllowed: () => true,
    isCurrentBridgeSettings: () => true,
    applyBridgeSettings: noop,
    instructionsForRun: () => '',
    secretVault: { redact: (value) => value, entries: [] },
    AgentLoop: class {
      observedHosts = new Set();

      async start(query) {
        if (hooks.onLoop) await hooks.onLoop(query.goal);
        return hooks.result ?? { ok: true, text: `${query.goal} 답변` };
      }
    },
    describeRunResult: (result) => result,
    createTurnMetricsRenderer: () => noop,
    submitGate: { leave: noop },
    renderInThreadDone: (text, turn) => Object.assign(turn, { outcome: 'done', answerText: text }),
    renderInThreadError: (message, turn, info) => {
      errors.push(message);
      if (turn) turn.outcome = info?.outcome || 'error';
    },
    hideExtractSaveTools: noop,
    setRunningUI: noop,
    showExtractSaveTool: noop,
    finishTurn: noop,
    refreshSecretVault: async () => {
      if (hooks.onVault) await hooks.onVault();
    },
    notifyScheduledRunFinished: noop,
    Date: { now: hooks.now ?? Date.now },
    document: { visibilityState: 'visible' },
    interactiveNotificationsEnabled: Boolean(hooks.onNotify),
    notifyInteractiveRunFinished: hooks.onNotify ?? noop,
    containsSecretReference: () => false,
    buildTurnRecord: (turn) => turn,
    finishRunGif: async () => {},
    refreshActiveTab: async () => {},
    clearMessageArea: noop,
    clearComposerRetry: noop,
    clearPendingImages: noop,
    resizePromptInput: noop,
    hideSlashPopup: noop,
    newConversationId: () => 'chat-2',
    t: (key) => key,
    console,
  });
  vm.runInContext(panelSource, context);
  const run = (goal, options = {}) => context.executeAgentTurn(
    goal,
    { card: { classList: { remove() {} } }, saveNotice: { textContent: '', classList: { remove() {} } }, startedAt: context.Date.now() },
    { agent: { supportsImages: false }, ...options },
    { conversationId: context.conversationId },
  );
  try {
    await callback({ context, store, run, errors });
    assert.deepEqual(errors, []);
  } finally {
    globalThis.chrome = previousChrome;
  }
}

function goals(thread) {
  return thread.turns.map((turn) => turn.goal);
}

async function untilEntered(runPromise, entered) {
  const status = await Promise.race([
    entered.promise.then(() => 'entered'),
    runPromise.then(() => 'finished', (err) => err),
  ]);
  assert.equal(status, 'entered');
}

for (const { name, durationMs, atCompletion, duringSave, expected } of [
  { name: 'a short hidden run stays quiet when storage pushes it past 30 seconds', durationMs: 29_999, atCompletion: 'hidden', duringSave: 'hidden', expected: false },
  { name: 'a visible run stays quiet when the panel hides during save', durationMs: 30_000, atCompletion: 'visible', duringSave: 'hidden', expected: false },
  { name: 'a hidden run still notifies when the panel becomes visible during save', durationMs: 30_000, atCompletion: 'hidden', duringSave: 'visible', expected: true },
]) {
  test(name, async () => {
    const startedAt = Date.now();
    let now = startedAt;
    const saving = deferred();
    const releaseSave = deferred();
    const notifications = [];
    await withPanel({
      now: () => now,
      onLoop: () => { now += durationMs; },
      onVault: () => { now += 1_000; },
      onRecord: async () => {
        saving.resolve();
        await releaseSave.promise;
      },
      onNotify(details) {
        if (interactiveNotificationDecision({ enabled: true, ...details })) notifications.push(details);
      },
    }, async ({ context, store, run }) => {
      context.document.visibilityState = atCompletion;
      const pending = run('알림 확인');
      try {
        await untilEntered(pending, saving);
        context.document.visibilityState = duringSave;
        now += 10_000;
      } finally {
        releaseSave.resolve();
        await pending;
      }

      const [thread] = await store.list();
      assert.equal((await store.get(thread.id)).turns[0].endedAt, startedAt + durationMs);
      assert.deepEqual(notifications.map(({ threadId }) => threadId), expected ? [thread.id] : []);
    });
  });
}

test('delayed save keeps the previous chat separate from a new chat and its next turn', async () => {
  const vaultEntered = deferred();
  const releaseVault = deferred();
  let vaults = 0;
  await withPanel({
    onVault: async () => {
      vaults += 1;
      if (vaults === 1) {
        vaultEntered.resolve();
        await releaseVault.promise;
      }
    },
  }, async ({ context, store, run, errors }) => {
    const now = Date.now();
    const existing = await store.recordTurn({ now, turn: turnRecord('기존 질문', now) });
    context.chatHistory.threadId = existing.id;
    context.chatGeneration = 3;

    const first = run('이전 질문');
    await untilEntered(first, vaultEntered);
    context.startNewChat();
    assert.equal(context.chatGeneration, 4);
    assert.equal(context.chatHistory.threadId, undefined);

    await run('새 질문');
    const newId = context.chatHistory.threadId;
    assert.ok(newId);
    assert.notEqual(newId, existing.id);

    releaseVault.resolve();
    await first;
    assert.equal(context.chatHistory.threadId, newId);
    await run('새 대화 후속');
    assert.deepEqual(errors, []);

    assert.deepEqual(goals(await store.get(existing.id)), ['기존 질문', '이전 질문']);
    assert.deepEqual(goals(await store.get(newId)), ['새 질문', '새 대화 후속']);
    assert.equal(context.chatHistory.threadId, newId);
    assert.equal((await store.list()).length, 2);
  });
});

test('a run saves to the history thread it owned at start even if that id changes before save', async () => {
  const loopEntered = deferred();
  const releaseLoop = deferred();
  await withPanel({
    onLoop: async (goal) => {
      if (goal !== '실행 중 질문') return;
      loopEntered.resolve();
      await releaseLoop.promise;
    },
  }, async ({ context, store, run, errors }) => {
    const now = Date.now();
    const existing = await store.recordTurn({ now, turn: turnRecord('기존 질문', now) });
    context.chatHistory.threadId = existing.id;
    context.chatGeneration = 2;

    const pending = run('실행 중 질문');
    await untilEntered(pending, loopEntered);
    assert.deepEqual(errors, []);
    context.chatHistory = { threadId: 'thread-foreign' };
    context.chatGeneration = 8;
    releaseLoop.resolve();
    await pending;

    assert.equal(context.chatHistory.threadId, 'thread-foreign');
    assert.deepEqual(goals(await store.get(existing.id)), ['기존 질문', '실행 중 질문']);
    assert.equal((await store.list()).length, 1);
  });
});

test('a follow-up can finish before the first vault refresh without taking its place in history', async () => {
  const vaultEntered = deferred();
  const releaseVault = deferred();
  const secondSaveStarted = deferred();
  let vaults = 0;
  await withPanel({
    onVault: async () => {
      if (++vaults !== 1) return;
      vaultEntered.resolve();
      await releaseVault.promise;
    },
  }, async ({ context, store, run }) => {
    const originalSave = context.saveTurnToHistory;
    let saves = 0;
    context.saveTurnToHistory = function (...args) {
      const pending = originalSave.apply(this, args);
      if (++saves === 2) secondSaveStarted.resolve();
      return pending;
    };

    const first = run('첫 질문');
    let second;
    try {
      await untilEntered(first, vaultEntered);
      assert.equal(context.runActive, false);
      let reply;
      second = run('후속 질문', { onComplete: (value) => { reply = value; } });
      await untilEntered(second, secondSaveStarted);
      assert.equal(reply?.text, '후속 질문 답변');
    } finally {
      releaseVault.resolve();
      await Promise.all([first, second]);
    }

    const summaries = await store.list();
    assert.equal(summaries.length, 1);
    const [summary] = summaries;
    assert.equal(summary.goal, '첫 질문');
    assert.equal(summary.result, '후속 질문 답변');
    assert.deepEqual(goals(await store.get(summary.id)), ['첫 질문', '후속 질문']);
  });
});

test('a follow-up in the same chat joins the thread a delayed save creates', async () => {
  const recordEntered = deferred();
  const releaseRecord = deferred();
  const loopEntered = deferred();
  const releaseLoop = deferred();
  await withPanel({
    onRecord: async (_record, index) => {
      if (index !== 0) return;
      recordEntered.resolve();
      await releaseRecord.promise;
    },
    onLoop: async (goal) => {
      if (goal !== '후속 질문') return;
      loopEntered.resolve();
      await releaseLoop.promise;
    },
  }, async ({ context, store, run }) => {
    const first = run('첫 질문');
    await untilEntered(first, recordEntered);
    const second = run('후속 질문');
    await untilEntered(second, loopEntered);
    releaseRecord.resolve();
    await first;
    const threadId = context.chatHistory.threadId;
    assert.ok(threadId);
    releaseLoop.resolve();
    await second;

    assert.equal(context.chatHistory.threadId, threadId);
    assert.deepEqual(goals(await store.get(threadId)), ['첫 질문', '후속 질문']);
    assert.equal((await store.list()).length, 1);
  });
});

test('a follow-up save started while the first save is in flight joins that history thread', async () => {
  const firstRecordEntered = deferred();
  const releaseFirstRecord = deferred();
  const secondSaveStarted = deferred();
  let recordCalls = 0;
  const recordedThreadIds = [];
  await withPanel({
    onRecord: async (record, index) => {
      recordCalls += 1;
      recordedThreadIds[index] = record.threadId ?? null;
      if (index !== 0) return;
      firstRecordEntered.resolve();
      await releaseFirstRecord.promise;
    },
  }, async ({ context, store, run }) => {
    const originalSave = context.saveTurnToHistory;
    let saves = 0;
    context.saveTurnToHistory = function (...args) {
      const pending = originalSave.apply(this, args);
      saves += 1;
      if (saves === 2) secondSaveStarted.resolve();
      return pending;
    };

    const first = run('첫 질문');
    await untilEntered(first, firstRecordEntered);
    const second = run('후속 질문');
    await untilEntered(second, secondSaveStarted);
    assert.equal(saves, 2);
    assert.equal(recordCalls, 1);
    assert.equal(context.chatHistory.threadId, undefined);
    assert.equal(recordedThreadIds[0], null);

    releaseFirstRecord.resolve();
    await first;
    const threadId = context.chatHistory.threadId;
    assert.ok(threadId);
    await second;

    assert.equal(recordedThreadIds[1], threadId);
    assert.equal(context.chatHistory.threadId, threadId);
    assert.deepEqual(goals(await store.get(threadId)), ['첫 질문', '후속 질문']);
    assert.equal((await store.list()).length, 1);
  });
});

test('a follow-up save still finishes when the in-flight save fails', async () => {
  const firstRecordEntered = deferred();
  const releaseFirstRecord = deferred();
  const secondSaveStarted = deferred();
  await withPanel({
    onRecord: async (_record, index) => {
      if (index !== 0) return;
      firstRecordEntered.resolve();
      await releaseFirstRecord.promise;
      throw new Error('quota');
    },
  }, async ({ context, store, run }) => {
    const originalSave = context.saveTurnToHistory;
    let saves = 0;
    context.saveTurnToHistory = function (...args) {
      const pending = originalSave.apply(this, args);
      saves += 1;
      if (saves === 2) secondSaveStarted.resolve();
      return pending;
    };

    const first = run('첫 질문');
    await untilEntered(first, firstRecordEntered);
    const second = run('후속 질문');
    await untilEntered(second, secondSaveStarted);
    assert.equal(saves, 2);
    releaseFirstRecord.resolve();
    await first;
    await second;

    assert.equal(context.chatHistory.threadId, (await store.list())[0].id);
    assert.deepEqual(goals(await store.get(context.chatHistory.threadId)), ['후속 질문']);
    assert.equal((await store.list()).length, 1);
  });
});

test('a new chat save does not join an in-flight save from the previous chat', async () => {
  const firstRecordEntered = deferred();
  const releaseFirstRecord = deferred();
  const secondSaveStarted = deferred();
  let recordCalls = 0;
  const recordedThreadIds = [];
  await withPanel({
    onRecord: async (record, index) => {
      recordCalls += 1;
      recordedThreadIds[index] = record.threadId ?? null;
      if (index !== 0) return;
      firstRecordEntered.resolve();
      await releaseFirstRecord.promise;
    },
  }, async ({ context, store, run }) => {
    const originalSave = context.saveTurnToHistory;
    let saves = 0;
    context.saveTurnToHistory = function (...args) {
      const pending = originalSave.apply(this, args);
      saves += 1;
      if (saves === 2) secondSaveStarted.resolve();
      return pending;
    };

    const first = run('이전 질문');
    await untilEntered(first, firstRecordEntered);
    context.startNewChat();
    const second = run('새 질문');
    await untilEntered(second, secondSaveStarted);
    assert.equal(saves, 2);
    assert.equal(recordCalls, 2);
    assert.equal(recordedThreadIds[1], null);
    assert.equal(context.chatGeneration, 1);

    releaseFirstRecord.resolve();
    await first;
    await second;
    const newId = context.chatHistory.threadId;
    assert.ok(newId);
    const threads = await store.list();
    assert.equal(threads.length, 2);
    const oldId = threads.find((entry) => entry.id !== newId).id;
    assert.deepEqual(goals(await store.get(newId)), ['새 질문']);
    assert.deepEqual(goals(await store.get(oldId)), ['이전 질문']);
    assert.equal(context.chatHistory.threadId, newId);
  });
});

test('schema validation failure from the run result is saved on the history turn', async () => {
  const reason = '필드 "title"의 타입은 string이어야 합니다.';
  await withPanel({
    result: {
      ok: true,
      text: '{"title":456}',
      structured: { ok: false, reason, errors: [reason], value: { title: 456 } },
    },
  }, async ({ store, run }) => {
    await run('스키마 점검', { resultSchema: { fields: { title: { type: 'string', required: true } } } });

    const [summary] = await store.list();
    assert.ok(summary);
    const thread = await store.get(summary.id);
    assert.equal(thread.turns[0].result, '{"title":456}');
    assert.deepEqual(thread.turns[0].resultSchema, { fields: { title: { type: 'string', required: true } } });
    assert.deepEqual(thread.turns[0].structured, { ok: false, reason, errors: [reason] });
  });
});

test('scheduled save does not append to or replace the manual history thread', async () => {
  await withPanel({}, async ({ context, store, run }) => {
    const now = Date.now();
    const existing = await store.recordTurn({ now, turn: turnRecord('수동 질문', now) });
    context.chatHistory.threadId = existing.id;
    await run('예약 점검', { isScheduled: true, shortcutId: 'daily' });

    assert.equal(context.chatHistory.threadId, existing.id);
    assert.deepEqual(goals(await store.get(existing.id)), ['수동 질문']);
    const threads = await store.list();
    assert.equal(threads.length, 2);
    const scheduled = await store.get(threads.find((entry) => entry.id !== existing.id).id);
    assert.equal(scheduled.scheduled, true);
    assert.deepEqual(goals(scheduled), ['예약 점검']);
  });
});
