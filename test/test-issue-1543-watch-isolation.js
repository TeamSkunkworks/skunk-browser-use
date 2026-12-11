import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SchedulerManager } from '../extension/agent/scheduler.js';
import { runDueScheduleItems } from '../extension/scheduled-runner.js';
import { readWatchedSnapshot } from '../extension/scheduled-watch.js';

test('a hung watch read does not block another schedule and cannot be accepted twice', async () => {
  const removed = [];
  let readCalls = 0;
  let errors = 0;
  const tabs = {
    create: async () => ({ id: 7 }),
    get: async () => ({ id: 7, status: 'complete', url: 'https://example.com/watch' }),
    remove: async (id) => {
      removed.push(id);
    },
  };
  const watchItem = {
    id: 'watch',
    occurrenceTimestamp: 1,
    prompt: 'watch the page',
    schedule: { type: 'watch', mode: 'notify', url: 'https://example.com/watch' },
  };
  const other = {
    id: 'other',
    occurrenceTimestamp: 2,
    prompt: 'send the digest',
    schedule: { type: 'daily', time: '09:00' },
  };
  const inflightWatches = new Set();
  let dispatched = null;

  const watches = await runDueScheduleItems([watchItem, other], {
    inflightWatches,
    checkNotificationWatch: async () => {
      try {
        await readWatchedSnapshot({
          url: 'https://example.com/watch',
          tabs,
          timeoutMs: 40,
          pollMs: 5,
          readText: () => {
            readCalls += 1;
            return new Promise(() => {});
          },
        });
      } catch (error) {
        errors += 1;
        assert.equal(error.watchReason, 'timeout');
        throw error;
      }
    },
    dispatchItem: async (item) => {
      dispatched = item.id;
    },
  });

  const settled = watches[0].then(
    () => {
      throw new Error('hung watch should time out');
    },
    (error) => error,
  );
  assert.equal(dispatched, 'other');
  assert.equal(inflightWatches.size, 1);
  const again = await runDueScheduleItems([watchItem], {
    inflightWatches,
    checkNotificationWatch: async () => {
      readCalls += 1;
    },
    dispatchItem: async () => {
      throw new Error('other schedule should not run again');
    },
  });
  assert.equal(again.length, 0);
  const error = await settled;
  assert.equal(error.watchReason, 'timeout');
  assert.equal(readCalls, 1);
  assert.equal(errors, 1);
  assert.deepEqual(removed, [7]);

  const previous = globalThis.chrome;
  let store = {};
  globalThis.chrome = {
    storage: {
      local: {
        get: async (key) => {
          if (typeof key === 'string') return { [key]: store[key] };
          if (Array.isArray(key)) return Object.fromEntries(key.map((name) => [name, store[name]]));
          return { ...store };
        },
        set: async (items) => {
          store = { ...store, ...structuredClone(items) };
        },
      },
    },
  };
  try {
    const scheduler = new SchedulerManager();
    assert.equal(await scheduler.beginScheduledOccurrence(watchItem), true);
    await scheduler.markScheduledOccurrenceAccepted(watchItem, new Date(2026, 10, 6, 9, 0));
    assert.equal(await scheduler.beginScheduledOccurrence(watchItem), false);
  } finally {
    globalThis.chrome = previous;
  }
});
