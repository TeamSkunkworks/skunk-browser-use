import { buildReplayScript } from '../extension/agent/replay.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RunHistoryStore, HISTORY_INDEX_KEY, HISTORY_INDEX_VERSION_KEY, HISTORY_INDEX_VERSION, LEGACY_HISTORY_KEY, summarizeThread, threadStorageKey } from '../extension/history/run-history.js';
import { bindHistoryLimitInput } from '../extension/history/history-limit-settings.js';

function thread(id, updatedAt) {
  return { id, goal: id, createdAt: updatedAt, updatedAt, turns: [{ goal: id, result: 'x'.repeat(3000), steps: [], outcome: 'done' }] };
}

test('retention removes expired threads before a quota-limited write', async () => {
  const old = thread('old', 1000);
  const kept = thread('kept', 2000);
  const fresh = thread('fresh', 3000);
  const summaries = [summarizeThread(kept), summarizeThread(old)];
  const backing = { [HISTORY_INDEX_KEY]: summaries, [threadStorageKey(old.id)]: old, [threadStorageKey(kept.id)]: kept };
  const limit = Buffer.byteLength(JSON.stringify(backing)) + 100;
  let quotaErrors = 0;
  const previous = globalThis.chrome;
  globalThis.chrome = { storage: { local: {
    set: async (items) => {
      if (Buffer.byteLength(JSON.stringify({ ...backing, ...items })) > limit) {
        quotaErrors += 1;
        throw new Error('QUOTA_BYTES quota exceeded');
      }
      Object.assign(backing, structuredClone(items));
    },
    remove: async (keys) => { for (const key of keys) delete backing[key]; },
  } } };
  try {
    await new RunHistoryStore().writeThread(fresh, summaries, { maxEntries: 2, maxDays: 30 }, 3000);
    assert.deepEqual(backing[HISTORY_INDEX_KEY].map(({ id }) => id), ['fresh', 'kept']);
    assert.ok(backing[threadStorageKey('kept')]);
    assert.ok(backing[threadStorageKey('fresh')]);
    assert.equal(backing[threadStorageKey('old')], undefined);
    assert.equal(quotaErrors, 0);
  } finally {
    globalThis.chrome = previous;
  }
});

test('quota recovery frees a victim before updating the index', async () => {
  const kept = thread('kept', 2000);
  const fresh = thread('fresh', 3000);
  const backing = { [HISTORY_INDEX_KEY]: [summarizeThread(kept)], [threadStorageKey(kept.id)]: kept };
  const calls = [];
  const previous = globalThis.chrome;
  globalThis.chrome = { storage: { local: {
    set: async (items) => {
      calls.push('set');
      if (backing[threadStorageKey('kept')]) throw new Error('QUOTA_BYTES quota exceeded');
      Object.assign(backing, items);
    },
    remove: async (keys) => { calls.push('remove'); for (const key of keys) delete backing[key]; },
  } } };
  try {
    await new RunHistoryStore().writeThread(fresh, backing[HISTORY_INDEX_KEY], { maxEntries: 2, maxDays: 30 }, 3000);
    assert.deepEqual(calls, ['set', 'remove', 'set', 'set']);
    assert.deepEqual(backing[HISTORY_INDEX_KEY].map(({ id }) => id), ['fresh']);
    assert.ok(backing[threadStorageKey('fresh')]);
  } finally {
    globalThis.chrome = previous;
  }
});

for (const message of ['Extension context invalidated', 'QUOTA_BYTES quota exceeded']) {
  test(`expired thread index is repaired after final failure: ${message}`, async () => {
    const now = 40 * 86400000;
    const old = thread('old', 1);
    const fresh = thread('fresh', now);
    const backing = { [HISTORY_INDEX_KEY]: [summarizeThread(old)], [threadStorageKey('old')]: old };
    const previous = globalThis.chrome;
    globalThis.chrome = { storage: { local: {
      set: async (items) => {
        if (items[threadStorageKey('fresh')]) throw new Error(message);
        Object.assign(backing, structuredClone(items));
      },
      remove: async (keys) => { for (const key of keys) delete backing[key]; },
    } } };
    try {
      await assert.rejects(new RunHistoryStore().writeThread(fresh, backing[HISTORY_INDEX_KEY], { maxEntries: 2, maxDays: 30 }, now), { message });
      assert.deepEqual(backing[HISTORY_INDEX_KEY], []);
      assert.deepEqual(Object.keys(backing), [HISTORY_INDEX_KEY]);
    } finally {
      globalThis.chrome = previous;
    }
  });
}

test('failed existing thread update preserves its original body and summary', async () => {
  const existing = thread('existing', 2000);
  const victim = thread('victim', 1000);
  const summary = summarizeThread(existing);
  const backing = {
    [HISTORY_INDEX_KEY]: [summary, summarizeThread(victim)],
    [threadStorageKey('existing')]: structuredClone(existing),
    [threadStorageKey('victim')]: victim,
  };
  const limit = Buffer.byteLength(JSON.stringify(backing)) + 100;
  const previous = globalThis.chrome;
  globalThis.chrome = { storage: { local: {
    get: async (keys) => Object.fromEntries(keys.filter((key) => key in backing).map((key) => [key, structuredClone(backing[key])])),
    set: async (items) => {
      if (Buffer.byteLength(JSON.stringify({ ...backing, ...items })) > limit) throw new Error('QUOTA_BYTES quota exceeded');
      Object.assign(backing, structuredClone(items));
    },
    remove: async (keys) => { for (const key of Array.isArray(keys) ? keys : [keys]) delete backing[key]; },
    getKeys: async () => Object.keys(backing),
  } } };
  try {
    const store = new RunHistoryStore();
    await assert.rejects(store.recordTurn({ threadId: 'existing', now: 3000, turn: { goal: 'update', result: 'x'.repeat(4000) } }), /quota/i);
    assert.deepEqual(await store.list(), [summary]);
    assert.deepEqual(await store.get('existing'), existing);
    assert.equal(backing[threadStorageKey('victim')], undefined);
    await store.clear();
    assert.deepEqual(backing, {});
  } finally {
    globalThis.chrome = previous;
  }
});

for (const failedOperation of ['remove', 'set']) {
  test(`single deletion remains retryable after ${failedOperation} fails`, async () => {
    const target = thread('target', 2000);
    const key = threadStorageKey(target.id);
    const summary = summarizeThread(target);
    const backing = { [HISTORY_INDEX_KEY]: [summary], [HISTORY_INDEX_VERSION_KEY]: HISTORY_INDEX_VERSION, [key]: target };
    const previous = globalThis.chrome;
    const fail = (operation) => {
      if (operation !== failedOperation || !shouldFail) return;
      shouldFail = false;
      throw new Error('Storage unavailable');
    };
    let shouldFail = true;
    globalThis.chrome = { storage: { local: {
      get: async (keys) => Object.fromEntries(keys.filter((key) => key in backing).map((key) => [key, backing[key]])),
      set: async (items) => { fail('set'); Object.assign(backing, items); },
      remove: async (keys) => { fail('remove'); for (const key of keys) delete backing[key]; },
    } } };
    try {
      const store = new RunHistoryStore();
      await assert.rejects(store.remove(target.id), /Storage unavailable/);
      assert.deepEqual(await store.list(), [summary]);
      if (failedOperation === 'remove') assert.deepEqual(await store.get(target.id), target);
      await new RunHistoryStore().remove(target.id);
      assert.deepEqual(await store.list(), []);
      assert.equal(key in backing, false);
    } finally {
      globalThis.chrome = previous;
    }
  });
}

test('clear retries after interruption and removes unlisted bodies without changing settings', async () => {
  const visible = thread('visible', 2000);
  const hidden = thread('hidden', 1000);
  const settings = { historyEnabled: false, historyMaxDays: 7, runHistoryBackup: 'keep', theme: 'dark' };
  const backing = {
    ...settings,
    [HISTORY_INDEX_KEY]: [summarizeThread(visible)],
    [HISTORY_INDEX_VERSION_KEY]: HISTORY_INDEX_VERSION,
    [LEGACY_HISTORY_KEY]: [hidden],
    [threadStorageKey(visible.id)]: visible,
    [threadStorageKey(hidden.id)]: hidden,
  };
  let interrupted = true;
  const previous = globalThis.chrome;
  globalThis.chrome = { storage: { local: {
    get: async (keys) => keys === null ? { ...backing } : Object.fromEntries(keys.filter((key) => key in backing).map((key) => [key, backing[key]])),
    remove: async (keys) => {
      for (const key of keys) {
        if (interrupted && key === threadStorageKey(hidden.id)) {
          interrupted = false;
          throw new Error('Extension context invalidated');
        }
        delete backing[key];
      }
    },
  } } };
  try {
    await assert.rejects(new RunHistoryStore().clear(), /Extension context invalidated/);
    assert.deepEqual(backing[threadStorageKey(hidden.id)], hidden);
    await new RunHistoryStore().clear();
    assert.deepEqual(backing, settings);
  } finally {
    globalThis.chrome = previous;
  }
});

for (const [storageKey, max] of [['historyMaxEntries', 1000], ['historyMaxDays', 3650]]) {
  test(`${storageKey} rejects invalid edits without saving or deleting history`, async () => {
    const now = 10 * 86400000;
    const recent = thread('recent', now);
    const older = thread('older', now - 2 * 86400000);
    const backing = {
      [storageKey]: 3,
      [HISTORY_INDEX_KEY]: [summarizeThread(recent), summarizeThread(older)],
      [HISTORY_INDEX_VERSION_KEY]: HISTORY_INDEX_VERSION,
      [threadStorageKey(recent.id)]: recent,
      [threadStorageKey(older.id)]: older,
    };
    const original = structuredClone(backing);
    const previous = globalThis.chrome;
    globalThis.chrome = { storage: { local: {
      get: async (keys) => Object.fromEntries(keys.filter((key) => key in backing).map((key) => [key, backing[key]])),
      set: async (items) => Object.assign(backing, items),
      remove: async (keys) => { for (const key of [].concat(keys)) delete backing[key]; },
    } } };
    try {
      const handlers = {};
      let message = '';
      let reported = '';
      const input = {
        max: String(max),
        validity: {},
        addEventListener: (type, fn) => { handlers[type] = fn; },
        setCustomValidity: (text) => { message = text; },
        reportValidity: () => { reported = message; },
      };
      const store = new RunHistoryStore();
      bindHistoryLimitInput(input, storageKey, () => store.prune(now));
      for (const [value, badInput = false] of [['1e3'], ['1.5'], ['0'], [String(max + 1)], ['', true]]) {
        input.value = value;
        input.validity.badInput = badInput;
        reported = '';
        handlers.input();
        await handlers.change();
        assert.match(reported, new RegExp(String(max)));
        assert.deepEqual(backing, original);
      }

      input.value = '1';
      input.validity.badInput = false;
      handlers.input();
      await handlers.change();
      assert.equal(message, '');
      assert.equal(backing[storageKey], 1);
      assert.deepEqual(backing[HISTORY_INDEX_KEY].map(({ id }) => id), [recent.id]);
      assert.equal(backing[threadStorageKey(older.id)], undefined);

      input.value = '';
      handlers.input();
      await handlers.change();
      assert.equal(storageKey in backing, false);
      assert.deepEqual(backing[HISTORY_INDEX_KEY].map(({ id }) => id), [recent.id]);
    } finally {
      globalThis.chrome = previous;
    }
  });
}
test('previewPrune reports retention deletions without changing stored history', async () => {
  const now = 40 * 86400000;
  const recent = thread('recent', now - 86400000);
  const expired = thread('expired', now - 31 * 86400000);
  const backing = {
    [HISTORY_INDEX_KEY]: [summarizeThread(recent), summarizeThread(expired)],
    [HISTORY_INDEX_VERSION_KEY]: HISTORY_INDEX_VERSION,
    [threadStorageKey(recent.id)]: recent,
    [threadStorageKey(expired.id)]: expired,
  };
  const original = structuredClone(backing);
  const previous = globalThis.chrome;
  globalThis.chrome = { storage: { local: {
    get: async (keys) => Object.fromEntries([keys].flat().filter((key) => key in backing)
      .map((key) => [key, structuredClone(backing[key])])),
    set: async (items) => Object.assign(backing, structuredClone(items)),
    remove: async (keys) => { for (const key of [].concat(keys)) delete backing[key]; },
  } } };
  try {
    assert.equal(await new RunHistoryStore().previewPrune({ maxEntries: 10, maxDays: 30 }, now), 1);
    assert.deepEqual(backing, original);
  } finally {
    globalThis.chrome = previous;
  }
});

async function withHistoryStorage(backing, run) {
  const previous = globalThis.chrome;
  const writes = [];
  globalThis.chrome = { storage: { local: {
    get: async (keys) => {
      const selected = keys == null ? Object.keys(backing) : [keys].flat();
      return Object.fromEntries(selected.filter((key) => key in backing)
        .map((key) => [key, structuredClone(backing[key])]));
    },
    set: async (items) => {
      writes.push({ type: 'set', keys: Object.keys(items) });
      Object.assign(backing, structuredClone(items));
    },
    remove: async (keys) => {
      const removed = [keys].flat();
      writes.push({ type: 'remove', keys: removed });
      for (const key of removed) delete backing[key];
    },
  } } };
  try {
    await run(writes);
  } finally {
    globalThis.chrome = previous;
  }
}

function historyBacking(entries, settings = {}) {
  return {
    ...settings,
    [HISTORY_INDEX_KEY]: entries.map(summarizeThread),
    [HISTORY_INDEX_VERSION_KEY]: HISTORY_INDEX_VERSION,
    ...Object.fromEntries(entries.map((entry) => [threadStorageKey(entry.id), entry])),
  };
}

test('reviewed history prune asks for confirmation again when the impact changes', async () => {
  const now = 100 * 86400000;
  const entries = [thread('newest', now), thread('middle', now - 1), thread('oldest', now - 2)];
  const backing = historyBacking(entries, { historyMaxEntries: 100, historyMaxDays: 100 });

  await withHistoryStorage(backing, async () => {
    const store = new RunHistoryStore();
    const reviewedCount = await store.previewPrune({ maxEntries: 1, maxDays: 100 }, now);
    assert.equal(reviewedCount, 2);

    await store.recordBatch({ batchId: 'arrived-after-review', goal: 'new run', command: '/new', now: now + 1 });
    const before = structuredClone(backing[HISTORY_INDEX_KEY]);
    let applied = false;
    const result = await store.applyReviewedPrune(
      { historyMaxEntries: 1, historyMaxDays: 100 },
      reviewedCount,
      async () => { applied = true; },
      now,
    );

    assert.deepEqual(result, { reviewRequired: true, deletionCount: 3 });
    assert.equal(applied, false);
    assert.deepEqual(backing[HISTORY_INDEX_KEY], before);
  });
});

test('reviewed history settings and pruning share a lock with concurrent history writes', async () => {
  const now = 100 * 86400000;
  const entries = [thread('newest', now), thread('middle', now - 1), thread('expired', now - 40 * 86400000)];
  const backing = historyBacking(entries, { historyEnabled: true, historyMaxEntries: 100, historyMaxDays: 100 });

  await withHistoryStorage(backing, async () => {
    const store = new RunHistoryStore();
    const reviewedCount = await store.previewPrune({ maxEntries: 100, maxDays: 30 }, now);
    assert.equal(reviewedCount, 1);
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const transaction = store.applyReviewedPrune(
      { historyEnabled: false, historyMaxDays: 30 },
      reviewedCount,
      async () => {
        entered.resolve();
        await release.promise;
        await globalThis.chrome.storage.local.set({ historyEnabled: false, historyMaxDays: 30 });
      },
      now,
    );
    await entered.promise;
    let writeCompleted = false;
    const write = store.recordBatch({
      batchId: 'arrived-during-import',
      goal: 'new run',
      command: '/new',
      now: now + 1,
    }).then(() => { writeCompleted = true; });
    await new Promise((resolve) => setImmediate(resolve));
    const writeWasBlocked = !writeCompleted;
    release.resolve();

    const result = await transaction;
    await write;

    assert.equal(writeWasBlocked, true);
    assert.deepEqual(result, { reviewRequired: false, result: undefined });
    assert.deepEqual(backing[HISTORY_INDEX_KEY].map(({ id }) => id), ['newest', 'middle']);
    assert.equal(backing[threadStorageKey('expired')], undefined);
    assert.equal(backing[threadStorageKey('arrived-during-import')], undefined);
  });
});

test('reviewed import remains successful when history pruning fails', async () => {
  const now = 100 * 86400000;
  const expired = thread('expired', now - 40 * 86400000);
  const backing = historyBacking([expired], { historyMaxDays: 100 });

  await withHistoryStorage(backing, async () => {
    const storage = chrome.storage.local;
    const set = storage.set.bind(storage);
    storage.set = async (items) => {
      if (HISTORY_INDEX_KEY in items) throw new Error('history storage unavailable');
      return set(items);
    };

    let importCount = 0;
    const result = await new RunHistoryStore().applyReviewedPrune(
      { historyMaxDays: 30 },
      1,
      async () => {
        importCount += 1;
        await storage.set({ savedShortcuts: ['/daily'] });
        return ['/daily'];
      },
      now,
    );

    assert.equal(result.reviewRequired, false);
    assert.deepEqual(result.result, ['/daily']);
    assert.match(result.pruneError.message, /history storage unavailable/);
    assert.equal(importCount, 1);
    assert.deepEqual(backing.savedShortcuts, ['/daily']);
  });
});

test('successful history retains only normalized replay paths and removes them with the thread', async () => {
  const guard = (digest) => ({ url: 'https://example.com/task', digest: digest.repeat(64) });
  const replayPath = {
    version: 2,
    steps: [{
      before: guard('a'),
      after: guard('b'),
      action: { action: 'type', inputSlot: 'input_1', append: false, press_enter: false, text: 'typed-secret' },
      target: { role: 'textbox', name: 'Search', label: '', region: '["",null]', type: 'text', href: '' },
    }],
  };
  const backing = {};
  const previous = globalThis.chrome;
  const clone = (value) => structuredClone(value);
  globalThis.chrome = { storage: { local: {
    get: async (keys) => {
      if (keys === null) return clone(backing);
      const selected = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
      return Object.fromEntries(selected.filter((key) => Object.hasOwn(backing, key)).map((key) => [key, clone(backing[key])]));
    },
    set: async (items) => Object.assign(backing, clone(items)),
    remove: async (keys) => { for (const key of [].concat(keys)) delete backing[key]; },
  } } };
  try {
    const store = new RunHistoryStore();
    const saved = await store.recordTurn({
      now: 3000,
      turn: { goal: '검색', startedAt: 2000, endedAt: 3000, outcome: 'done', replayPath, steps: [] },
    });
    assert.deepEqual(saved.turns[0].replayPath.steps[0].action, {
      action: 'type', inputSlot: 'input_1', append: false, press_enter: false,
    });
    const reopened = await new RunHistoryStore().get(saved.id);
    assert.deepEqual(reopened.turns[0].replayPath, saved.turns[0].replayPath);
    assert.match(buildReplayScript(reopened.turns[0].replayPath), /fill\(input_1\)/);
    assert.doesNotMatch(JSON.stringify(reopened), /typed-secret/);

    const unsafePath = structuredClone(replayPath);
    unsafePath.steps[0].before.url = 'https://example.com/task?token=private';
    const unsafe = await store.recordTurn({
      now: 4000,
      turn: { goal: '민감한 주소', startedAt: 3000, endedAt: 4000, outcome: 'done', replayPath: unsafePath, steps: [] },
    });
    assert.equal(Object.hasOwn(unsafe.turns[0], 'replayPath'), false);

    const maskedPath = structuredClone(replayPath);
    maskedPath.steps[0].target.name = '•••';
    const masked = await store.recordTurn({
      now: 4500,
      turn: { goal: '가린 대상', startedAt: 3500, endedAt: 4500, outcome: 'done', replayPath: maskedPath, steps: [] },
    });
    assert.equal(Object.hasOwn(masked.turns[0], 'replayPath'), false);

    const failed = await store.recordTurn({
      now: 5000,
      turn: { goal: '실패', startedAt: 4000, endedAt: 5000, outcome: 'error', replayPath, steps: [] },
    });
    assert.equal(Object.hasOwn(failed.turns[0], 'replayPath'), false);

    await store.remove(saved.id);
    assert.equal(await new RunHistoryStore().get(saved.id), null);
    assert.equal(Object.hasOwn(backing, threadStorageKey(saved.id)), false);
  } finally {
    globalThis.chrome = previous;
  }
});

test('updateTurnMetrics removes and skips writing a thread excluded by updated retention', async () => {
  const dayMs = 86400000;
  const now = 40 * dayMs;
  const tenDaysAgo = now - 10 * dayMs;
  const backing = { historyMaxEntries: 10, historyMaxDays: 30 };

  await withHistoryStorage(backing, async (writes) => {
    const store = new RunHistoryStore();
    const saved = await store.recordTurn({
      now: tenDaysAgo,
      turn: { goal: 'old-turn', startedAt: tenDaysAgo - 1000, endedAt: tenDaysAgo, outcome: 'done', steps: [] },
    });
    const key = threadStorageKey(saved.id);
    assert.ok(backing[key]);

    backing.historyMaxDays = 7;
    writes.length = 0;

    await store.updateTurnMetrics(saved.id, tenDaysAgo - 1000, {
      totals: { inputTokens: 10, outputTokens: 20, totalTokens: 30, tokenReports: 1 },
    }, now);

    assert.equal(backing[HISTORY_INDEX_KEY].some((entry) => entry.id === saved.id), false);
    assert.equal(key in backing, false);
    assert.equal(writes.some((entry) => entry.type === 'remove' && entry.keys.includes(key)), true);
    assert.equal(writes.some((entry) => entry.type === 'set' && entry.keys.includes(key)), false);
  });
});

test('writeThread removes and skips writing excluded parent and child batch threads', async () => {
  const dayMs = 86400000;
  const now = 40 * dayMs;
  const tenDaysAgo = now - 10 * dayMs;
  const parent = {
    id: 'batch-parent',
    goal: 'batch',
    scheduled: false,
    shortcutId: null,
    createdAt: tenDaysAgo,
    updatedAt: tenDaysAgo,
    turns: [],
    batch: {
      command: '/batch',
      totalRows: 1,
      outcome: 'done',
      rows: [{ index: 0, input: 'row', status: 'done', outcome: 'done', result: '', stepCount: 1, totalTokens: 0, totalTokensPartial: false, hasTokens: false, threadId: 'batch-child' }],
    },
  };
  const child = {
    id: 'batch-child',
    goal: 'row',
    scheduled: false,
    shortcutId: null,
    batchMeta: { batchId: parent.id, parentThreadId: parent.id, rowIndex: 0 },
    createdAt: tenDaysAgo,
    updatedAt: tenDaysAgo,
    turns: [{ goal: 'row', startedAt: tenDaysAgo - 1000, endedAt: tenDaysAgo, outcome: 'done', steps: [] }],
  };
  const backing = historyBacking([parent, child], { historyMaxEntries: 10, historyMaxDays: 7 });

  await withHistoryStorage(backing, async (writes) => {
    const parentKey = threadStorageKey(parent.id);
    const childKey = threadStorageKey(child.id);
    await new RunHistoryStore().writeThread(parent, [], { maxEntries: 10, maxDays: 7 }, now, summarizeThread(parent), child, summarizeThread(child));

    assert.deepEqual(backing[HISTORY_INDEX_KEY], []);
    assert.equal(parentKey in backing, false);
    assert.equal(childKey in backing, false);
    assert.equal(writes.some((entry) => entry.type === 'remove' && entry.keys.includes(parentKey) && entry.keys.includes(childKey)), true);
    assert.equal(writes.some((entry) => entry.type === 'set' && (entry.keys.includes(parentKey) || entry.keys.includes(childKey))), false);
  });
});

test('writeThread removes and skips writing an expired child when its parent is still kept', async () => {
  const dayMs = 86400000;
  const now = 40 * dayMs;
  const tenDaysAgo = now - 10 * dayMs;
  const parent = {
    id: 'kept-parent',
    goal: 'batch',
    scheduled: false,
    shortcutId: null,
    createdAt: now - dayMs,
    updatedAt: now - dayMs,
    turns: [],
    batch: {
      command: '/batch',
      totalRows: 1,
      outcome: 'done',
      rows: [{ index: 0, input: 'row', status: 'done', outcome: 'done', result: '', stepCount: 1, totalTokens: 0, totalTokensPartial: false, hasTokens: false, threadId: 'expired-child' }],
    },
  };
  const child = {
    id: 'expired-child',
    goal: 'row',
    scheduled: false,
    shortcutId: null,
    batchMeta: { batchId: parent.id, parentThreadId: parent.id, rowIndex: 0 },
    createdAt: tenDaysAgo,
    updatedAt: tenDaysAgo,
    turns: [{ goal: 'row', startedAt: tenDaysAgo - 1000, endedAt: tenDaysAgo, outcome: 'done', steps: [] }],
  };
  const backing = historyBacking([parent, child], { historyMaxEntries: 10, historyMaxDays: 7 });

  await withHistoryStorage(backing, async (writes) => {
    const parentKey = threadStorageKey(parent.id);
    const childKey = threadStorageKey(child.id);
    await new RunHistoryStore().writeThread(parent, [], { maxEntries: 10, maxDays: 7 }, now, summarizeThread(parent), child, summarizeThread(child));

    assert.deepEqual(backing[HISTORY_INDEX_KEY].map((entry) => entry.id), [parent.id]);
    assert.ok(backing[parentKey]);
    assert.equal(childKey in backing, false);
    assert.equal(writes.some((entry) => entry.type === 'remove' && entry.keys.includes(childKey)), true);
    assert.equal(writes.some((entry) => entry.type === 'set' && entry.keys.includes(childKey)), false);
  });
});

test('failed write does not restore summaries of deleted incoming threads', async () => {
  const now = 40 * 86400000;
  const parent = thread('expired-parent', 1);
  const child = thread('expired-child', 2);
  const backing = historyBacking([parent, child]);
  await withHistoryStorage(backing, async () => {
    const storage = chrome.storage.local;
    const set = storage.set.bind(storage);
    let fail = true;
    storage.set = async (items) => {
      if (fail) {
        fail = false;
        throw new Error('write failed');
      }
      return set(items);
    };
    await assert.rejects(new RunHistoryStore().writeThread(parent, [], { maxEntries: 10, maxDays: 7 }, now,
      summarizeThread(parent), child, summarizeThread(child)), /write failed/);
    assert.deepEqual(backing[HISTORY_INDEX_KEY], []);
    assert.equal(threadStorageKey(parent.id) in backing, false);
    assert.equal(threadStorageKey(child.id) in backing, false);
  });
});

test('recordTurn keeps the updated summary for an existing batch child', async () => {
  const now = 10000;
  const parent = {
    ...thread('parent', now - 1000),
    turns: [],
    batch: { inProgress: true, totalRows: 1, rows: [{ index: 0, status: 'running' }] },
  };
  const batchMeta = { batchId: parent.id, parentThreadId: parent.id, rowIndex: 0 };
  const child = { ...thread('child', now - 1000), batchMeta };
  const backing = historyBacking([parent, child]);

  await withHistoryStorage(backing, async (writes) => {
    const saved = await new RunHistoryStore().recordTurn({
      threadId: child.id, batchMeta, now,
      turn: { goal: 'updated', outcome: 'done', result: 'ok' },
    });
    assert.deepEqual(backing[HISTORY_INDEX_KEY].filter((entry) => entry.id === child.id), [summarizeThread(saved)]);
    assert.deepEqual(backing[threadStorageKey(child.id)], saved);
    assert.equal(writes.some((entry) => entry.type === 'remove' && entry.keys.includes(threadStorageKey(child.id))), false);
  });
});
