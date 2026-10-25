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
