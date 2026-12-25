import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import timersPromises from 'node:timers/promises';
import { createScheduledRunner, runDueScheduleItems } from '../extension/schedule/scheduled-runner.js';
import { readWatchedSnapshot } from '../extension/schedule/scheduled-watch.js';

test('a hung watch read does not block another schedule and cannot be accepted twice', async () => {
  const removed = [];
  let readCalls = 0;
  let errors = 0;
  let detachCalls = 0;
  let receivedSignal = null;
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
          readText: (_tabId, _selector, { signal } = {}) => {
            readCalls += 1;
            receivedSignal = signal;
            return new Promise((_, reject) => {
              signal?.addEventListener('abort', () => {
                detachCalls += 1;
                reject(new Error('CDP command aborted'));
              }, { once: true });
            });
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
  assert.ok(receivedSignal instanceof AbortSignal);
  assert.equal(receivedSignal.aborted, true);
  assert.equal(detachCalls, 1);
  assert.deepEqual(removed, [7]);
});

test('a watch read through the scheduled runner aborts its signal on timeout and notifies once', async () => {
  const removed = [];
  const notifications = [];
  const saved = [];
  let readCalls = 0;
  let detachCalls = 0;
  let receivedSignal = null;
  const tabs = {
    create: async () => ({ id: 7 }),
    get: async () => ({ id: 7, status: 'complete', url: 'https://example.com/watch' }),
    remove: async (id) => {
      removed.push(id);
    },
  };
  const runner = createScheduledRunner({
    locks: null,
    submit: () => {
      throw new Error('notify watch should not submit');
    },
    tabs,
    watchTimeoutMs: 40,
    readWatchedText: (_tabId, _selector, { signal } = {}) => {
      readCalls += 1;
      receivedSignal = signal;
      return new Promise((_, reject) => {
        signal?.addEventListener('abort', () => {
          detachCalls += 1;
          reject(new Error('CDP command aborted'));
        }, { once: true });
      });
    },
    saveWatchDigest: async (...args) => {
      saved.push(args);
      return true;
    },
    notifyWatchResult: (message) => {
      notifications.push(message);
    },
  });
  const shortcut = {
    id: 'watch',
    title: 'watch the page',
    occurrenceTimestamp: 1,
    prompt: 'watch the page',
    lastDigest: 'previous digest',
    schedule: { type: 'watch', mode: 'notify', url: 'https://example.com/watch' },
  };

  assert.equal(await runner.checkNotifyWatch(shortcut), true);
  assert.equal(readCalls, 1);
  assert.ok(receivedSignal instanceof AbortSignal);
  assert.equal(receivedSignal.aborted, true);
  assert.equal(detachCalls, 1);
  assert.deepEqual(removed, [7]);
  assert.deepEqual(saved, []);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].outcome, 'error');
  assert.equal(notifications[0].watchReason, 'timeout');
  assert.equal(notifications[0].shortcutId, 'watch');
});

function isolationTabs(removed, create = async () => ({ id: 7 })) {
  return {
    create,
    get: async () => ({ id: 7, status: 'complete', url: 'https://example.com/watch' }),
    remove: async (id) => {
      removed.push(id);
    },
  };
}

test('a watch read that ignores the abort signal still times out and its late rejection is swallowed', async () => {
  const removed = [];
  const unhandled = [];
  const onUnhandledRejection = (error) => {
    unhandled.push(error);
  };
  const { promise: readPromise, reject: rejectRead } = Promise.withResolvers();
  let receivedSignal = null;
  process.on('unhandledRejection', onUnhandledRejection);
  try {
    await assert.rejects(
      readWatchedSnapshot({
        url: 'https://example.com/watch',
        tabs: isolationTabs(removed),
        timeoutMs: 40,
        pollMs: 5,
        readText: (_tabId, _selector, { signal } = {}) => {
          receivedSignal = signal;
          return readPromise;
        },
      }),
      { watchReason: 'timeout' },
    );
    assert.equal(receivedSignal.aborted, true);
    assert.deepEqual(removed, [7]);
    rejectRead(new Error('late read failure'));
    for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
    assert.deepEqual(removed, [7]);
  } finally {
    process.removeListener('unhandledRejection', onUnhandledRejection);
  }
});

test('an abort error from the page read is reported as a watch timeout', async () => {
  const removed = [];
  let receivedSignal = null;
  await assert.rejects(
    readWatchedSnapshot({
      url: 'https://example.com/watch',
      tabs: isolationTabs(removed),
      timeoutMs: 40,
      pollMs: 5,
      readText: (_tabId, _selector, { signal } = {}) => {
        receivedSignal = signal;
        return new Promise((_, reject) => {
          signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('CDP command aborted'), { isAborted: true }));
          }, { once: true });
        });
      },
    }),
    { watchReason: 'timeout' },
  );
  assert.equal(receivedSignal.aborted, true);
  assert.deepEqual(removed, [7]);
});

test('slow tab creation counts toward the watch deadline and the late tab is removed', async () => {
  const removed = [];
  let readCalls = 0;
  await assert.rejects(
    readWatchedSnapshot({
      url: 'https://example.com/watch',
      tabs: isolationTabs(removed, async () => {
        await timersPromises.setTimeout(80);
        return { id: 7 };
      }),
      timeoutMs: 40,
      pollMs: 5,
      readText: async () => {
        readCalls += 1;
        return { url: 'https://example.com/watch', text: 'price' };
      },
    }),
    { watchReason: 'timeout' },
  );
  assert.equal(readCalls, 0);
  for (let i = 0; i < 200 && removed.length === 0; i += 1) await timersPromises.setTimeout(5);
  assert.deepEqual(removed, [7]);
  assert.equal(readCalls, 0);
});

test('a tab creation that never finishes does not block the watch deadline', async () => {
  const removed = [];
  let readCalls = 0;
  await assert.rejects(
    readWatchedSnapshot({
      url: 'https://example.com/watch',
      tabs: isolationTabs(removed, () => new Promise(() => {})),
      timeoutMs: 40,
      pollMs: 5,
      readText: async () => {
        readCalls += 1;
        return { url: 'https://example.com/watch', text: 'price' };
      },
    }),
    { watchReason: 'timeout' },
  );
  assert.equal(readCalls, 0);
  assert.deepEqual(removed, []);
});

test('background and sidepanel watch readers forward the abort signal', () => {
  const background = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
  const sidepanel = readFileSync(new URL('../extension/sidepanel.js', import.meta.url), 'utf8');
  assert.match(background, /readWatchedText: \(tabId, selector, options\) => readScheduledWatchText\(tabId, selector, options\)/);
  assert.match(sidepanel, /cdpController\.evaluate\(target, watchTextExpression\(selector\), \{ signal \}\)/);
});
