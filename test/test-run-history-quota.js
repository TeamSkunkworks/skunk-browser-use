import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RunHistoryStore, HISTORY_INDEX_KEY, summarizeThread, threadStorageKey } from '../extension/run-history.js';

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
