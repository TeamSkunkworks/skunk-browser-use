import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  HISTORY_INDEX_VERSION,
  HISTORY_INDEX_VERSION_KEY,
  RunHistoryStore,
} from '../extension/history/run-history.js';
import { interactiveNotificationDecision } from '../extension/schedule/scheduled-notifications.js';
import { createRunController } from '../extension/ui/run-controller.js';
import { createSidepanelState } from '../extension/ui/sidepanel-state.js';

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
  const previousDocument = globalThis.document;
  const previousDateNow = Date.now;
  const data = { [HISTORY_INDEX_VERSION_KEY]: HISTORY_INDEX_VERSION };
  globalThis.chrome = memoryChrome(data);
  globalThis.document = { visibilityState: 'visible' };
  if (hooks.now) Date.now = hooks.now;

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
  const state = createSidepanelState();
  state.conversationId = 'chat-1';
  state.secretVault = { redact: (value) => value, entries: [] };
  state.interactiveNotificationsEnabled = Boolean(hooks.onNotify);

  const stubEl = () => ({
    value: '',
    textContent: '',
    innerHTML: '',
    disabled: false,
    style: {},
    scrollHeight: 20,
    classList: { add() {}, remove() {}, toggle() {}, contains: () => true },
    setAttribute() {},
    replaceChildren() {},
    focus() {},
  });
  const dom = new Proxy({
    promptInput: stubEl(),
    allowedHostsInput: stubEl(),
    welcomeHero: null,
  }, {
    get(target, prop) {
      if (!(prop in target)) target[prop] = stubEl();
      return target[prop];
    },
  });
  const services = {
    boundTabId: 1,
    runHistoryStore: store,
    readContinuations: new Map(),
    submitQueue: [],
    bridgeClient: { endConversation() {} },
    cdpController: {},
    submitGate: { leave: noop },
    lateRunUsage: { remember: noop, clear: noop },
    stepShots: new Map(),
    historyView: { syncRetryState: noop, isOpen: () => false },
    notifyInteractiveRunFinished: hooks.onNotify ?? noop,
    AgentLoopClass: class {
      observedHosts = new Set();

      takeReadContinuation() {
        return null;
      }

      async start(query) {
        if (hooks.onLoop) await hooks.onLoop(query.goal);
        if (hooks.result) return hooks.result;
        return { success: true, message: `${query.goal} 답변`, steps: 0 };
      }
    },
  };
  const api = {
    isCurrentBridgeSettings: () => true,
    applyBridgeSettings: noop,
    createTurnMetricsRenderer: () => noop,
    setTurnStatus: noop,
    renderSubmitControls: noop,
    renderSendKeyHints: noop,
    renderAgentSettingAvailability: noop,
    renderModelScreenAvailability: noop,
    renderInThreadDone: (text, turn) => Object.assign(turn, { outcome: 'done', answerText: text }),
    renderInThreadError: (message, turn, info) => {
      errors.push(message);
      if (turn) turn.outcome = info?.outcome || 'error';
    },
    hideExtractSaveTools: noop,
    showExtractSaveTool: noop,
    finishTurn: noop,
    finishRunGif: async () => {},
    refreshSecretVault: async () => {
      if (hooks.onVault) await hooks.onVault();
    },
    refreshActiveTab: async () => {},
    clearComposerRetry: noop,
    clearPendingImages: noop,
    resizePromptInput: noop,
    hideSlashPopup: noop,
    syncChatJumpButton: noop,
    newConversationId: () => 'chat-2',
  };

  const controller = createRunController({ state, dom, services, api });
  Object.assign(api, controller);

  const prevNotify = globalThis.chrome.notifications;
  void prevNotify;
  const run = (goal, options = {}) => controller.executeAgentTurn(
    goal,
    { card: { classList: { remove() {} } }, saveNotice: { textContent: '', classList: { remove() {} } }, startedAt: Date.now() },
    { agent: { supportsImages: false }, ...options },
    { conversationId: state.conversationId },
  );
  try {
    await callback({ state, api, controller, store, run, errors });
    assert.deepEqual(errors, []);
  } finally {
    Date.now = previousDateNow;
    globalThis.chrome = previousChrome;
    globalThis.document = previousDocument;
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
    const saving = Promise.withResolvers();
    const releaseSave = Promise.withResolvers();
    const notifications = [];
    const prevNotifications = undefined;
    void prevNotifications;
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
    }, async ({ store, run }) => {
      globalThis.chrome.notifications = {
        create(_id, _opts) {
          notifications.push({ _id, _opts });
          return Promise.resolve(_id);
        },
      };
      globalThis.document.visibilityState = atCompletion;
      const pending = run('알림 확인');
      try {
        await untilEntered(pending, saving);
        globalThis.document.visibilityState = duringSave;
        now += 10_000;
      } finally {
        releaseSave.resolve();
        await pending;
      }

      const [thread] = await store.list();
      assert.equal((await store.get(thread.id)).turns[0].endedAt, startedAt + durationMs);
      assert.equal(notifications.length > 0, expected);
    });
  });
}

test('delayed save keeps the previous chat separate from a new chat and its next turn', async () => {
  const vaultEntered = Promise.withResolvers();
  const releaseVault = Promise.withResolvers();
  let vaults = 0;
  await withPanel({
    onVault: async () => {
      vaults += 1;
      if (vaults === 1) {
        vaultEntered.resolve();
        await releaseVault.promise;
      }
    },
  }, async ({ state, controller, store, run, errors }) => {
    const now = Date.now();
    const existing = await store.recordTurn({ now, turn: turnRecord('기존 질문', now) });
    state.chatHistory.threadId = existing.id;
    state.chatGeneration = 3;

    const first = run('이전 질문');
    await untilEntered(first, vaultEntered);
    controller.startNewChat();
    assert.equal(state.chatGeneration, 4);
    assert.equal(state.chatHistory.threadId, undefined);

    await run('새 질문');
    const newId = state.chatHistory.threadId;
    assert.ok(newId);
    assert.notEqual(newId, existing.id);

    releaseVault.resolve();
    await first;
    assert.equal(state.chatHistory.threadId, newId);
    await run('새 대화 후속');
    assert.deepEqual(errors, []);

    assert.deepEqual(goals(await store.get(existing.id)), ['기존 질문', '이전 질문']);
    assert.deepEqual(goals(await store.get(newId)), ['새 질문', '새 대화 후속']);
    assert.equal(state.chatHistory.threadId, newId);
    assert.equal((await store.list()).length, 2);
  });
});

test('a run saves to the history thread it owned at start even if that id changes before save', async () => {
  const loopEntered = Promise.withResolvers();
  const releaseLoop = Promise.withResolvers();
  await withPanel({
    onLoop: async (goal) => {
      if (goal !== '실행 중 질문') return;
      loopEntered.resolve();
      await releaseLoop.promise;
    },
  }, async ({ state, store, run, errors }) => {
    const now = Date.now();
    const existing = await store.recordTurn({ now, turn: turnRecord('기존 질문', now) });
    state.chatHistory.threadId = existing.id;
    state.chatGeneration = 2;

    const pending = run('실행 중 질문');
    await untilEntered(pending, loopEntered);
    assert.deepEqual(errors, []);
    state.chatHistory = { threadId: 'thread-foreign' };
    state.chatGeneration = 8;
    releaseLoop.resolve();
    await pending;

    assert.equal(state.chatHistory.threadId, 'thread-foreign');
    assert.deepEqual(goals(await store.get(existing.id)), ['기존 질문', '실행 중 질문']);
    assert.equal((await store.list()).length, 1);
  });
});

test('a follow-up can finish before the first vault refresh without taking its place in history', async () => {
  const vaultEntered = Promise.withResolvers();
  const releaseVault = Promise.withResolvers();
  const secondSaveStarted = Promise.withResolvers();
  let vaults = 0;
  await withPanel({
    onVault: async () => {
      if (++vaults !== 1) return;
      vaultEntered.resolve();
      await releaseVault.promise;
    },
  }, async ({ state, api, store, run }) => {
    const originalSave = api.saveTurnToHistory;
    let saves = 0;
    api.saveTurnToHistory = function (...args) {
      const pending = originalSave.apply(this, args);
      if (++saves === 2) secondSaveStarted.resolve();
      return pending;
    };

    const first = run('첫 질문');
    let second;
    try {
      await untilEntered(first, vaultEntered);
      assert.equal(state.runActive, false);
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
  const recordEntered = Promise.withResolvers();
  const releaseRecord = Promise.withResolvers();
  const loopEntered = Promise.withResolvers();
  const releaseLoop = Promise.withResolvers();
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
  }, async ({ state, store, run }) => {
    const first = run('첫 질문');
    await untilEntered(first, recordEntered);
    const second = run('후속 질문');
    await untilEntered(second, loopEntered);
    releaseRecord.resolve();
    await first;
    const threadId = state.chatHistory.threadId;
    assert.ok(threadId);
    releaseLoop.resolve();
    await second;

    assert.equal(state.chatHistory.threadId, threadId);
    assert.deepEqual(goals(await store.get(threadId)), ['첫 질문', '후속 질문']);
    assert.equal((await store.list()).length, 1);
  });
});

test('a follow-up save started while the first save is in flight joins that history thread', async () => {
  const firstRecordEntered = Promise.withResolvers();
  const releaseFirstRecord = Promise.withResolvers();
  const secondSaveStarted = Promise.withResolvers();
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
  }, async ({ state, api, store, run }) => {
    const originalSave = api.saveTurnToHistory;
    let saves = 0;
    api.saveTurnToHistory = function (...args) {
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
    assert.equal(state.chatHistory.threadId, undefined);
    assert.equal(recordedThreadIds[0], null);

    releaseFirstRecord.resolve();
    await first;
    const threadId = state.chatHistory.threadId;
    assert.ok(threadId);
    await second;

    assert.equal(recordedThreadIds[1], threadId);
    assert.equal(state.chatHistory.threadId, threadId);
    assert.deepEqual(goals(await store.get(threadId)), ['첫 질문', '후속 질문']);
    assert.equal((await store.list()).length, 1);
  });
});

test('a follow-up save still finishes when the in-flight save fails', async () => {
  const firstRecordEntered = Promise.withResolvers();
  const releaseFirstRecord = Promise.withResolvers();
  const secondSaveStarted = Promise.withResolvers();
  await withPanel({
    onRecord: async (_record, index) => {
      if (index !== 0) return;
      firstRecordEntered.resolve();
      await releaseFirstRecord.promise;
      throw new Error('quota');
    },
  }, async ({ state, api, store, run }) => {
    const originalSave = api.saveTurnToHistory;
    let saves = 0;
    api.saveTurnToHistory = function (...args) {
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

    assert.equal(state.chatHistory.threadId, (await store.list())[0].id);
    assert.deepEqual(goals(await store.get(state.chatHistory.threadId)), ['후속 질문']);
    assert.equal((await store.list()).length, 1);
  });
});

test('a new chat save does not join an in-flight save from the previous chat', async () => {
  const firstRecordEntered = Promise.withResolvers();
  const releaseFirstRecord = Promise.withResolvers();
  const secondSaveStarted = Promise.withResolvers();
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
  }, async ({ state, api, controller, store, run }) => {
    const originalSave = api.saveTurnToHistory;
    let saves = 0;
    api.saveTurnToHistory = function (...args) {
      const pending = originalSave.apply(this, args);
      saves += 1;
      if (saves === 2) secondSaveStarted.resolve();
      return pending;
    };

    const first = run('이전 질문');
    await untilEntered(first, firstRecordEntered);
    controller.startNewChat();
    const second = run('새 질문');
    await untilEntered(second, secondSaveStarted);
    assert.equal(saves, 2);
    assert.equal(recordCalls, 2);
    assert.equal(recordedThreadIds[1], null);
    assert.equal(state.chatGeneration, 1);

    releaseFirstRecord.resolve();
    await first;
    await second;
    const newId = state.chatHistory.threadId;
    assert.ok(newId);
    const threads = await store.list();
    assert.equal(threads.length, 2);
    const oldId = threads.find((entry) => entry.id !== newId).id;
    assert.deepEqual(goals(await store.get(newId)), ['새 질문']);
    assert.deepEqual(goals(await store.get(oldId)), ['이전 질문']);
    assert.equal(state.chatHistory.threadId, newId);
  });
});

test('schema validation failure from the run result is saved on the history turn', async () => {
  const reason = '필드 "title"의 타입은 string이어야 합니다.';
  await withPanel({
    result: {
      success: true,
      message: '{"title":456}',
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
  await withPanel({}, async ({ state, store, run }) => {
    const now = Date.now();
    const existing = await store.recordTurn({ now, turn: turnRecord('수동 질문', now) });
    state.chatHistory.threadId = existing.id;
    await run('예약 점검', { isScheduled: true, shortcutId: 'daily' });

    assert.equal(state.chatHistory.threadId, existing.id);
    assert.deepEqual(goals(await store.get(existing.id)), ['수동 질문']);
    const threads = await store.list();
    assert.equal(threads.length, 2);
    const scheduled = await store.get(threads.find((entry) => entry.id !== existing.id).id);
    assert.equal(scheduled.scheduled, true);
    assert.deepEqual(goals(scheduled), ['예약 점검']);
  });
});
