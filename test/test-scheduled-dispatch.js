import assert from 'node:assert/strict';
import { test } from 'node:test';
import timersPromises from 'node:timers/promises';
import { SchedulerManager } from '../extension/schedule/scheduler.js';
import { AgentLoop } from '../extension/agent/loop/agent-loop.js';
import { formatHistoryExport } from '../extension/history/history-export.js';
import { createSecretVault } from '../extension/settings/secret-values.js';
import { watchDigest } from '../extension/schedule/scheduled-watch.js';
import {
  containsSecretReference,
  createScheduledDispatcher,
  createScheduledRunner,
  createScheduledRunPortTracker,
  runDueScheduleItems,
  saveScheduledRunResult,
  scheduledResultFilename,
} from '../extension/schedule/scheduled-runner.js';

const flush = () => new Promise((resolve) => setImmediate(resolve));

function event() {
  const listeners = new Set();
  return {
    addListener: (fn) => listeners.add(fn),
    removeListener: (fn) => listeners.delete(fn),
    emit: (value) => { for (const fn of [...listeners]) fn(value); },
    get size() { return listeners.size; },
  };
}

function panel(handle) {
  const port = { onMessage: event(), onDisconnect: event() };
  port.postMessage = (message) => handle(message, (response) => port.onMessage.emit({
    type: 'SCHEDULED_RUN_RESPONSE',
    shortcutId: message.shortcut.id,
    occurrenceTimestamp: message.shortcut.occurrenceTimestamp,
    ...response,
  }));
  return port;
}

test('AgentLoop reports scheduled execution started only after entering the active state', async () => {
  const loop = new AgentLoop({ cdpController: {} });
  let started = false;
  let loopStarted = false;
  loop.runLoop = async () => {
    loopStarted = true;
    assert.equal(started, true);
    return { success: true };
  };
  const result = await loop.start({
    isScheduled: true,
    onStarted: async () => {
      await Promise.resolve();
      assert.equal(loop.isRunning, true);
      started = true;
    },
  });
  assert.equal(loopStarted, true);
  assert.equal(result.success, true);
  assert.equal(loop.isRunning, false);
});

test('acceptance after timeout records the occurrence without a second execution', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const previous = globalThis.chrome;
  let store = {};
  globalThis.chrome = { storage: { local: {
    get: async () => structuredClone(store),
    set: async (items) => { store = { ...store, ...structuredClone(items) }; },
  } } };
  t.after(() => { globalThis.chrome = previous; });

  const scheduler = new SchedulerManager();
  const now = new Date(2026, 10, 6, 9, 0);
  await scheduler.saveShortcut({
    id: 'news', command: '/news', prompt: 'news',
    schedule: { enabled: true, type: 'daily', time: '09:00' },
  }, new Date(2026, 10, 6, 8, 0));
  let submitCalls = 0;
  let start;
  let finish;
  const runner = createScheduledRunner({
    locks: null,
    onStarted: (item) => scheduler.markScheduledOccurrenceStarted(item, now),
    onFinished: (item, outcome) => scheduler.finishScheduledOccurrence(item, outcome, now),
    submit: async (_prompt, options) => {
      submitCalls += 1;
      const startGate = Promise.withResolvers();
      start = startGate.resolve;
      await startGate.promise;
      options.onAccepted();
      await options.onStarted();
      const finishGate = Promise.withResolvers();
      finish = finishGate.resolve;
      await finishGate.promise;
      options.onFinished({ outcome: 'done' });
    },
  });
  const dispatcher = createScheduledDispatcher({
    timeoutMs: 10000,
    onDispatching: (item) => scheduler.beginScheduledOccurrence(item),
    onAccepted: (item) => scheduler.markScheduledOccurrenceAccepted(item, now),
    onUncertain: (item) => scheduler.interruptScheduledOccurrence(item),
  });
  let fallbackCalls = 0;
  dispatcher.addPanel(panel((message, reply) => runner.run(message.shortcut, reply)));
  dispatcher.addPanel(panel((_message, reply) => {
    fallbackCalls += 1;
    reply({ accepted: true });
  }));
  const tick = async () => {
    for (const item of await scheduler.checkDueSchedules(now)) await dispatcher.dispatch(item);
  };
  const first = tick();
  await flush();
  t.mock.timers.tick(10000);
  await first;
  await tick();
  assert.equal(submitCalls, 1);
  assert.equal(fallbackCalls, 0);
  start();
  await flush();
  finish();
  await flush();
  assert.equal((await scheduler.getScheduledRunRecords())[0].status, 'completed');
  assert.equal(runner.runningIds.size, 0);
  assert.deepEqual(await scheduler.checkDueSchedules(now), []);
  await tick();
  assert.equal(submitCalls, 1);
  assert.equal(fallbackCalls, 0);
  assert.deepEqual((await scheduler.checkDueSchedules(new Date(2026, 10, 7, 9, 0))).map((item) => item.id), ['news']);
});

for (const change of ['edit', 'delete', 'disable', 'expire', 'next occurrence', 'none']) {
  test(`a queued occurrence is rechecked after the first reply: ${change}`, async (t) => {
    let store = {};
    const previous = globalThis.chrome;
    globalThis.chrome = { storage: { local: {
      get: async () => structuredClone(store),
      set: async (items) => { store = { ...store, ...structuredClone(items) }; },
    } } };
    t.after(() => { globalThis.chrome = previous; });

    const scheduler = new SchedulerManager();
    const savedAt = new Date(2026, 10, 6, 8);
    let now = new Date(2026, 10, 6, 9);
    for (const id of ['first', 'second']) {
      await scheduler.saveShortcut({
        id, command: `/${id}`, prompt: id,
        schedule: { enabled: true, type: 'interval', startTime: '09:00', endTime: '10:00', intervalHours: 1 },
      }, savedAt);
    }
    const due = await scheduler.checkDueSchedules(now);
    const submitted = [];
    const { promise: firstRelease, resolve: releaseFirst } = Promise.withResolvers();
    const { promise: firstStarted, resolve: firstEntered } = Promise.withResolvers();
    const runner = createScheduledRunner({
      locks: null,
      validateOccurrence: (item) => scheduler.validateScheduledOccurrence(item, now),
      submit: async (prompt, options) => {
        submitted.push(prompt);
        if (prompt === 'first') {
          firstEntered();
          await firstRelease;
        }
        options.onAccepted();
        options.onStarted();
      },
    });
    const dispatcher = createScheduledDispatcher({ timeoutMs: 0 });
    dispatcher.addPanel(panel((message, reply) => runner.run(message.shortcut, reply)));
    const results = [];
    const dispatch = (async () => {
      for (const item of due) results.push(await dispatcher.dispatch(item));
    })();
    await firstStarted;
    const second = (await scheduler.getShortcuts(now)).find((item) => item.id === 'second');
    if (change === 'edit') await scheduler.saveShortcut({ ...second, prompt: 'edited' }, now);
    if (change === 'delete') await scheduler.deleteShortcut(second.id);
    if (change === 'disable') {
      await scheduler.saveShortcut({ ...second, schedule: { ...second.schedule, enabled: false } }, now);
    }
    if (change === 'expire') now = new Date(2026, 10, 6, 10, 1);
    if (change === 'next occurrence') now = new Date(2026, 10, 6, 10);
    releaseFirst();
    await dispatch;
    assert.deepEqual(results, [true, change === 'none']);
    assert.deepEqual(submitted, change === 'none' ? ['first', 'second'] : ['first']);
  });
}

for (const change of ['disable', 'delete', 'edit', 'none']) {
  test(`an occurrence changed during preparation does not start after preparation: ${change}`, async (t) => {
    const previous = globalThis.chrome;
    let store = {};
    const removedTabs = [];
    globalThis.chrome = {
      storage: { local: {
        get: async () => structuredClone(store),
        set: async (items) => { store = { ...store, ...structuredClone(items) }; },
      } },
      tabs: { remove: async (id) => { removedTabs.push(id); } },
    };
    t.after(() => { globalThis.chrome = previous; });

    const scheduler = new SchedulerManager();
    const savedAt = new Date(2026, 10, 6, 8);
    const now = new Date(2026, 10, 6, 9);
    await scheduler.saveShortcut({
      id: 'prep', command: '/prep', prompt: 'prep goal',
      schedule: { enabled: true, type: 'daily', time: '09:00' },
    }, savedAt);
    const [occurrence] = await scheduler.checkDueSchedules(now);

    const prepTabId = 777;
    const { promise: prepEntered, resolve: enteredPrep } = Promise.withResolvers();
    const { promise: prepGate, resolve: releasePrep } = Promise.withResolvers();
    const { promise: runFinished, resolve: resolveRunFinished } = Promise.withResolvers();
    let runLoopCalls = 0;
    let modelQueries = 0;
    const runner = createScheduledRunner({
      locks: null,
      validateOccurrence: (item) => scheduler.validateScheduledOccurrence(item, now),
      onAccepted: (item) => scheduler.markScheduledOccurrenceAccepted(item, now),
      onStarted: (item) => scheduler.markScheduledOccurrenceStarted(item, now),
      onFinished: async (item, outcome) => {
        resolveRunFinished(await scheduler.finishScheduledOccurrence(item, outcome, now));
      },
      submit: async (prompt, options) => {
        options.onAccepted();
        enteredPrep();
        await prepGate;
        const loop = new AgentLoop({ cdpController: {} });
        loop.runLoop = async () => {
          runLoopCalls += 1;
          return { success: true };
        };
        try {
          const result = await loop.start({
            goal: prompt,
            targetTabId: prepTabId,
            bridgeClient: { queryAction: async () => { modelQueries += 1; return { success: false }; } },
            isScheduled: true,
            onStarted: options.onStarted,
            onExecutionStarted: options.onExecutionStarted,
          });
          options.onFinished({ outcome: result.success ? 'done' : (result.outcome || 'error') });
          return result.executionStarted;
        } catch (err) {
          options.onFinished({ outcome: err.outcome || 'error' });
          return false;
        }
      },
    });
    const dispatcher = createScheduledDispatcher({
      onDispatching: (item) => scheduler.beginScheduledOccurrence(item),
      onAccepted: (item) => scheduler.markScheduledOccurrenceAccepted(item, now),
      onRefused: (item) => scheduler.markScheduledOccurrenceRefused(item),
    });
    dispatcher.addPanel(panel((message, reply) => runner.run(message.shortcut, reply)));

    const dispatching = dispatcher.dispatch(occurrence);
    await prepEntered;
    if (change === 'disable') await scheduler.setScheduleEnabled('prep', false, now);
    if (change === 'delete') await scheduler.deleteShortcut('prep');
    if (change === 'edit') {
      const stored = (await scheduler.getShortcuts(now)).find((item) => item.id === 'prep');
      await scheduler.saveShortcut({ ...stored, prompt: 'edited goal' }, now);
    }
    releasePrep();
    assert.equal(await dispatching, true);
    const finished = await runFinished;
    assert.equal(runLoopCalls, change === 'none' ? 1 : 0);
    assert.equal(modelQueries, 0);
    assert.deepEqual(removedTabs, change === 'none' ? [] : [prepTabId]);
    assert.equal(finished.status, change === 'none' ? 'completed' : 'stopped');
    if (change !== 'none') assert.equal(await scheduler.beginScheduledOccurrence(occurrence), false);
  });
}

test('an accepted one-time occurrence can still mark started after its cursor disables it', async (t) => {
  const previous = globalThis.chrome;
  let store = {};
  globalThis.chrome = { storage: { local: {
    get: async () => structuredClone(store),
    set: async (items) => { store = { ...store, ...structuredClone(items) }; },
  } } };
  t.after(() => { globalThis.chrome = previous; });

  const scheduler = new SchedulerManager();
  const savedAt = new Date(2026, 10, 6, 8);
  const now = new Date(2026, 10, 6, 9);
  await scheduler.saveShortcut({
    id: 'once-start', command: '/once-start', prompt: 'once',
    schedule: { enabled: true, type: 'once', date: '2026-11-06', time: '09:00' },
  }, savedAt);
  const [occurrence] = await scheduler.checkDueSchedules(now);
  assert.equal(await scheduler.beginScheduledOccurrence(occurrence), true);
  await scheduler.markScheduledOccurrenceAccepted(occurrence, now);
  assert.equal((await scheduler.getShortcuts(now))[0].schedule.enabled, false);
  const started = await scheduler.markScheduledOccurrenceStarted(occurrence, now);
  assert.equal(started.status, 'started');
});

test('disabling a schedule after execution started keeps the existing finish policy', async (t) => {
  const previous = globalThis.chrome;
  let store = {};
  globalThis.chrome = { storage: { local: {
    get: async () => structuredClone(store),
    set: async (items) => { store = { ...store, ...structuredClone(items) }; },
  } } };
  t.after(() => { globalThis.chrome = previous; });

  const scheduler = new SchedulerManager();
  const savedAt = new Date(2026, 10, 6, 8);
  const now = new Date(2026, 10, 6, 9);
  await scheduler.saveShortcut({
    id: 'started-disable', command: '/started-disable', prompt: 'started',
    schedule: { enabled: true, type: 'daily', time: '09:00' },
  }, savedAt);
  const [occurrence] = await scheduler.checkDueSchedules(now);
  assert.equal(await scheduler.beginScheduledOccurrence(occurrence), true);
  await scheduler.markScheduledOccurrenceAccepted(occurrence, now);
  assert.equal((await scheduler.markScheduledOccurrenceStarted(occurrence, now)).status, 'started');
  await scheduler.setScheduleEnabled('started-disable', false, now);
  const finished = await scheduler.finishScheduledOccurrence(occurrence, 'done', now);
  assert.equal(finished.status, 'completed');
});

test('validated scheduled occurrences retain their key through run completion', async (t) => {
  const previous = globalThis.chrome;
  let store = {};
  globalThis.chrome = { storage: { local: {
    get: async () => structuredClone(store),
    set: async (items) => { store = { ...store, ...structuredClone(items) }; },
  } } };
  t.after(() => { globalThis.chrome = previous; });

  const scheduler = new SchedulerManager();
  const savedAt = new Date(2026, 10, 6, 8);
  const now = new Date(2026, 10, 6, 9);
  await scheduler.saveShortcut({
    id: 'daily-validated', command: '/daily-validated', prompt: 'daily',
    schedule: { enabled: true, type: 'daily', time: '09:00' },
  }, savedAt);
  const [occurrence] = await scheduler.checkDueSchedules(now);
  const { promise: runFinished, resolve: resolveRunFinished } = Promise.withResolvers();
  const runner = createScheduledRunner({
    locks: null,
    validateOccurrence: (item) => scheduler.validateScheduledOccurrence(item, now),
    onAccepted: (item) => scheduler.markScheduledOccurrenceAccepted(item, now),
    onStarted: (item) => scheduler.markScheduledOccurrenceStarted(item, now),
    onFinished: async (item, outcome) => {
      resolveRunFinished(await scheduler.finishScheduledOccurrence(item, outcome, now));
    },
    submit: async (_prompt, options) => {
      options.onAccepted();
      await options.onStarted();
      options.onFinished({ outcome: 'done' });
    },
  });
  const dispatcher = createScheduledDispatcher({
    onDispatching: (item) => scheduler.beginScheduledOccurrence(item),
    onAccepted: (item) => scheduler.markScheduledOccurrenceAccepted(item, now),
  });
  dispatcher.addPanel(panel((message, reply) => runner.run(message.shortcut, reply)));

  assert.equal(await dispatcher.dispatch(occurrence), true);
  const finished = await runFinished;
  assert.equal(finished.status, 'completed');
  assert.equal(finished.occurrenceTimestamp, occurrence.occurrenceTimestamp);
});

test('the background retries the same watch occurrence after a failed settings reload', async (t) => {
  const time = Date.UTC(2026, 10, 6, 9);
  t.mock.timers.enable({ apis: ['Date'], now: time });
  const previous = globalThis.chrome;
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });
  t.after(() => {
    globalThis.chrome = previous;
    if (previousNavigator) Object.defineProperty(globalThis, 'navigator', previousNavigator);
    else delete globalThis.navigator;
  });

  const storageArea = () => {
    const data = {};
    return {
      get: async (keys) => Object.fromEntries([keys].flat().map((key) => [key, structuredClone(data[key])])),
      set: async (items) => { Object.assign(data, structuredClone(items)); },
      remove: async (keys) => { for (const key of [keys].flat()) delete data[key]; },
    };
  };
  const local = storageArea();
  const session = storageArea();
  const getLocal = local.get;
  let rejectReload = false;
  let rejectedReloads = 0;
  local.get = async (keys) => {
    if (rejectReload && [keys].flat().includes('savedShortcuts')) {
      rejectReload = false;
      rejectedReloads += 1;
      throw new Error('storage temporarily unavailable');
    }
    return getLocal(keys);
  };

  const url = 'https://example.com/news';
  const tabs = new Map();
  const notifications = [];
  let onMessage;
  let nextTabId = 1;
  let observations = 0;
  globalThis.chrome = {
    storage: { local, session },
    runtime: {
      getContexts: async () => [],
      getURL: (path) => `chrome-extension://test/${path}`,
      onMessage: { addListener: (listener) => { onMessage = listener; } },
    },
    tabs: {
      query: async () => [],
      create: async ({ url }) => {
        const tab = { id: nextTabId++, status: 'complete', url };
        tabs.set(tab.id, tab);
        return tab;
      },
      get: async (id) => tabs.get(id),
      update: async (id, changes) => Object.assign(tabs.get(id), changes),
      remove: async (id) => { tabs.delete(id); },
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: async () => {
        if (++observations === 1) rejectReload = true;
        return { result: { value: { url, text: 'price: 20' } } };
      },
    },
    notifications: { create: async (_id, { title }) => { notifications.push(title); } },
  };

  const scheduler = new SchedulerManager();
  const baseline = watchDigest('price: 10', 'price');
  const schedule = { enabled: true, type: 'watch', url, phrase: 'price', intervalMinutes: 15, mode: 'notify' };
  await scheduler.saveShortcut({ id: 'watch-retry', command: '/watch-retry', prompt: 'watch prices', schedule });
  await scheduler.saveWatchDigest('watch-retry', baseline, schedule);
  const [due] = await scheduler.checkDueSchedules();
  assert.equal(due.occurrenceTimestamp, time);

  await import('../extension/background.js');
  const checkSchedules = async () => {
    await new Promise((resolve) => onMessage({ type: 'CHECK_SCHEDULES_NOW' }, {}, resolve));
    await flush();
  };

  await checkSchedules();
  assert.equal(rejectedReloads, 1);
  assert.deepEqual(notifications, []);
  assert.equal((await session.get('scheduledWatchCheckState')).scheduledWatchCheckState, undefined);
  const [retry] = await scheduler.checkDueSchedules();
  assert.equal(retry.occurrenceTimestamp, due.occurrenceTimestamp);
  assert.equal(retry.lastDigest, baseline);

  await checkSchedules();
  assert.deepEqual(await scheduler.checkDueSchedules(), []);
  const [stored] = await scheduler.getShortcuts();
  assert.equal(stored.lastDigest, watchDigest('price: 20', 'price'));

  await checkSchedules();
  assert.equal(observations, 2);
  assert.deepEqual(notifications, ['내용이 바뀌었습니다']);
});


test('a dispatch timeout removes response listeners, ignores late replies, and releases the reservation', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const replies = [];
  let sends = 0;
  let uncertain = 0;
  let accepted = 0;
  const dispatcher = createScheduledDispatcher({
    timeoutMs: 10,
    onAccepted: () => { accepted += 1; },
    onUncertain: () => { uncertain += 1; },
  });
  const stalled = panel((_message, reply) => {
    sends += 1;
    replies.push(reply);
  });
  dispatcher.addPanel(stalled);
  const listeners = {
    messages: stalled.onMessage.size,
    disconnects: stalled.onDisconnect.size,
  };
  const item = { id: 'retry', prompt: 'run' };
  const first = dispatcher.dispatch(item);
  await flush();
  assert.equal(stalled.onMessage.size, listeners.messages + 1);
  assert.equal(stalled.onDisconnect.size, listeners.disconnects + 1);
  t.mock.timers.tick(10);
  assert.equal(await first, false);
  assert.equal(uncertain, 1);
  assert.equal(stalled.onMessage.size, listeners.messages);
  assert.equal(stalled.onDisconnect.size, listeners.disconnects);
  replies[0]({ accepted: true });
  await flush();
  assert.equal(accepted, 0);
  const retry = dispatcher.dispatch(item);
  await flush();
  assert.equal(sends, 2);
  replies[1]({ accepted: false });
  assert.equal(await retry, false);
  assert.equal(stalled.onMessage.size, listeners.messages);
  assert.equal(stalled.onDisconnect.size, listeners.disconnects);
});

test('an active panel without a response releases both dispatch listeners', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let reply;
  let fallback = false;
  const port = panel((_message, respond) => { reply = respond; });
  const dispatcher = createScheduledDispatcher({
    timeoutMs: 10,
    isActive: (_item, candidate) => candidate === port,
    onAccepted: () => assert.fail('active announcement is not acceptance'),
    onRefused: () => assert.fail('active run was refused'),
    onUncertain: () => assert.fail('active run was interrupted'),
  });
  dispatcher.addPanel(port);
  dispatcher.addPanel(panel(() => { fallback = true; }));
  const baseline = [port.onMessage.size, port.onDisconnect.size];
  const result = dispatcher.dispatch({ id: 'active' });
  await flush();
  assert.deepEqual([port.onMessage.size, port.onDisconnect.size], baseline.map((size) => size + 1));
  t.mock.timers.tick(10);
  assert.equal(await result, false);
  assert.deepEqual([port.onMessage.size, port.onDisconnect.size], baseline);
  reply({ accepted: true });
  port.onDisconnect.emit();
  await flush();
  assert.equal(fallback, false);
});

test('disconnect after timeout marks the occurrence uncertain instead of retrying it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let interrupted = false;
  let fallbackCalls = 0;
  const dispatcher = createScheduledDispatcher({
    timeoutMs: 10,
    onDispatching: () => !interrupted,
    onUncertain: () => { interrupted = true; },
  });
  const stalled = panel(() => {});
  dispatcher.addPanel(stalled);
  dispatcher.addPanel(panel((_message, reply) => {
    fallbackCalls += 1;
    reply({ accepted: true });
  }));
  const item = { id: 'disconnect', prompt: 'run' };
  const first = dispatcher.dispatch(item);
  await flush();
  t.mock.timers.tick(10);
  assert.equal(await first, false);
  stalled.onDisconnect.emit();
  assert.equal(await dispatcher.dispatch(item), false);
  assert.equal(fallbackCalls, 0);
});

test('explicit refusal falls back, but acceptance stays reserved until recording finishes', async () => {
  const { promise: acceptedPromise, resolve: recorded } = Promise.withResolvers();
  let accepts = 0;
  const dispatcher = createScheduledDispatcher({
    onAccepted: () => acceptedPromise,
  });
  dispatcher.addPanel(panel((_message, reply) => reply({ accepted: false })));
  dispatcher.addPanel(panel((_message, reply) => { accepts += 1; reply({ accepted: true }); }));
  const item = { id: 'recording', prompt: 'run' };
  const first = dispatcher.dispatch(item);
  await flush();
  assert.equal(await dispatcher.dispatch(item), false);
  assert.equal(accepts, 1);
  recorded();
  assert.equal(await first, true);
});

test('dispatch skips a panel that disconnects while waiting for an earlier panel refusal', async () => {
  const events = [];
  let p1Reply;
  let p2Posts = 0;
  const p1 = panel((_message, reply) => { p1Reply = reply; });
  const p2 = {
    onMessage: event(),
    onDisconnect: event(),
    postMessage: () => {
      p2Posts += 1;
      throw new Error('Attempting to use a disconnected port object');
    },
  };
  const p3 = panel((_message, reply) => reply({ accepted: true }));
  const portName = (port) => (port === p1 ? 'p1' : port === p2 ? 'p2' : 'p3');

  const dispatcher = createScheduledDispatcher({
    onDispatching: (_item, port) => {
      events.push(['dispatching', portName(port)]);
      return true;
    },
    onRefused: (_item, port) => {
      events.push(['refused', portName(port)]);
    },
    onAccepted: (_item, port) => {
      events.push(['accepted', portName(port)]);
    },
    onUncertain: (_item, port) => {
      events.push(['uncertain', portName(port)]);
    },
  });
  dispatcher.addPanel(p1);
  dispatcher.addPanel(p2);

  const item = { id: 'skip-disconnected', prompt: 'run' };
  const resultOnlyDisconnected = dispatcher.dispatch(item);
  await flush();
  p2.onDisconnect.emit();
  p1Reply({ accepted: false });
  assert.equal(await resultOnlyDisconnected, false);
  assert.equal(p2Posts, 0);
  assert.deepEqual(events, [
    ['dispatching', 'p1'],
    ['refused', 'p1'],
  ]);

  events.length = 0;
  dispatcher.addPanel(p2);
  dispatcher.addPanel(p3);
  const resultWithFallback = dispatcher.dispatch(item);
  await flush();
  p2.onDisconnect.emit();
  p1Reply({ accepted: false });
  assert.equal(await resultWithFallback, true);
  assert.equal(p2Posts, 0);
  assert.deepEqual(events, [
    ['dispatching', 'p1'],
    ['refused', 'p1'],
    ['dispatching', 'p3'],
    ['accepted', 'p3'],
  ]);
});

test('recording failure retains the pending reservation to prevent duplicate runs', async () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const dispatcher = createScheduledDispatcher({
      onAccepted: async () => {
        throw new Error('quota exceeded');
      },
    });
    let sends = 0;
    dispatcher.addPanel(panel((_message, reply) => {
      sends += 1;
      reply({ accepted: true });
    }));
    const item = { id: 'fail-record', prompt: 'run' };
    await assert.rejects(async () => dispatcher.dispatch(item), /quota exceeded/);
    assert.equal(await dispatcher.dispatch(item), false);
    assert.equal(sends, 1);
    assert.equal(warnings.some((msg) => msg.includes('quota exceeded')), true);
  } finally {
    console.warn = originalWarn;
  }
});


test('a submit that ends without starting or refusing releases the reservation for retry', async () => {
  let sends = 0;
  const runner = createScheduledRunner({
    locks: null,
    submit: async () => {},
  });
  const dispatcher = createScheduledDispatcher({ timeoutMs: 50 });
  dispatcher.addPanel(panel((message, reply) => {
    sends += 1;
    runner.run(message.shortcut, reply);
  }));
  const item = { id: 'silent-submit', prompt: 'run' };
  assert.equal(await dispatcher.dispatch(item), false);
  assert.equal(await dispatcher.dispatch(item), false);
  assert.equal(sends, 2);
});

test('a restarted worker recovers a started occurrence only when no panel reports it active', async (t) => {
  const previous = globalThis.chrome;
  let store = {};
  globalThis.chrome = { storage: { local: {
    get: async (keys) => Object.fromEntries([keys].flat().filter((key) => key in store)
      .map((key) => [key, structuredClone(store[key])])),
    set: async (items) => { store = { ...store, ...structuredClone(items) }; },
  } } };
  t.after(() => { globalThis.chrome = previous; });

  const scheduler = new SchedulerManager();
  const savedAt = new Date(2026, 10, 6, 8);
  const now = new Date(2026, 10, 6, 9);
  await scheduler.saveShortcut({
    id: 'daily-restart', command: '/daily-restart', prompt: 'daily',
    schedule: { enabled: true, type: 'daily', time: '09:00' },
  }, savedAt);
  const [occurrence] = await scheduler.checkDueSchedules(now);
  assert.equal(await scheduler.beginScheduledOccurrence(occurrence), true);
  assert.equal(store.scheduledRunRecords[0].status, 'dispatching');
  await scheduler.markScheduledOccurrenceAccepted(occurrence, now);
  assert.equal(store.scheduledRunRecords[0].status, 'accepted');
  await scheduler.markScheduledOccurrenceStarted(occurrence, now);
  assert.equal(store.scheduledRunRecords[0].status, 'started');

  const restarted = new SchedulerManager();
  assert.deepEqual(await restarted.recoverScheduledRuns([occurrence]), []);
  assert.equal(store.scheduledRunRecords[0].status, 'started');
  assert.deepEqual(await restarted.checkDueSchedules(now), []);
  assert.deepEqual(
    (await restarted.checkDueSchedules(new Date(2026, 10, 7, 9))).map((item) => item.id),
    ['daily-restart'],
  );
  const [interrupted] = await restarted.recoverScheduledRuns([]);
  assert.equal(interrupted.status, 'interrupted');
  assert.equal(store.scheduledRunRecords[0].status, 'interrupted');
});

test('a failed acceptance write leaves a recoverable reservation instead of replaying the occurrence', async (t) => {
  const previous = globalThis.chrome;
  let store = {};
  let failNextWrite = false;
  globalThis.chrome = { storage: { local: {
    get: async (keys) => Object.fromEntries([keys].flat().filter((key) => key in store)
      .map((key) => [key, structuredClone(store[key])])),
    set: async (items) => {
      if (failNextWrite) {
        failNextWrite = false;
        throw new Error('quota exceeded');
      }
      store = { ...store, ...structuredClone(items) };
    },
  } } };
  t.after(() => { globalThis.chrome = previous; });

  const scheduler = new SchedulerManager();
  const savedAt = new Date(2026, 10, 6, 8);
  const now = new Date(2026, 10, 6, 9);
  await scheduler.saveShortcut({
    id: 'daily-write-failure', command: '/daily-write-failure', prompt: 'daily',
    schedule: { enabled: true, type: 'daily', time: '09:00' },
  }, savedAt);
  const [occurrence] = await scheduler.checkDueSchedules(now);
  const dispatcher = createScheduledDispatcher({
    onDispatching: (item) => scheduler.beginScheduledOccurrence(item),
    onAccepted: (item) => scheduler.markScheduledOccurrenceAccepted(item, now),
  });
  dispatcher.addPanel(panel((_message, reply) => {
    failNextWrite = true;
    reply({ accepted: true });
  }));

  await assert.rejects(dispatcher.dispatch(occurrence), /quota exceeded/);
  assert.equal(store.scheduledRunRecords[0].status, 'dispatching');
  const restarted = new SchedulerManager();
  assert.equal((await restarted.recoverScheduledRuns([]))[0].status, 'interrupted');
  assert.deepEqual(await restarted.checkDueSchedules(now), []);
  assert.deepEqual(
    (await restarted.checkDueSchedules(new Date(2026, 10, 7, 9))).map((item) => item.id),
    ['daily-write-failure'],
  );
});

test('closing a panel after one-time acceptance but before loop start marks it interrupted without replay', async (t) => {
  const previous = globalThis.chrome;
  let store = {};
  globalThis.chrome = { storage: { local: {
    get: async (keys) => Object.fromEntries([keys].flat().filter((key) => key in store)
      .map((key) => [key, structuredClone(store[key])])),
    set: async (items) => { store = { ...store, ...structuredClone(items) }; },
  } } };
  t.after(() => { globalThis.chrome = previous; });

  const scheduler = new SchedulerManager();
  const savedAt = new Date(2026, 10, 6, 8);
  const now = new Date(2026, 10, 6, 9);
  await scheduler.saveShortcut({
    id: 'once-close', command: '/once-close', prompt: 'once',
    schedule: { enabled: true, type: 'once', date: '2026-11-06', time: '09:00' },
  }, savedAt);
  const [occurrence] = await scheduler.checkDueSchedules(now);
  let submitCalls = 0;
  const runner = createScheduledRunner({
    locks: null,
    submit: async (_prompt, options) => {
      submitCalls += 1;
      options.onAccepted();
    },
  });
  const dispatcher = createScheduledDispatcher({
    onDispatching: (item) => scheduler.beginScheduledOccurrence(item),
    onAccepted: (item) => scheduler.markScheduledOccurrenceAccepted(item, now),
  });
  dispatcher.addPanel(panel((message, reply) => runner.run(message.shortcut, reply)));

  assert.equal(await dispatcher.dispatch(occurrence), true);
  assert.equal(store.scheduledRunRecords[0].status, 'accepted');
  assert.equal(await scheduler.getShortcuts(now).then(([item]) => item.schedule.enabled), false);
  const interrupted = await scheduler.interruptScheduledOccurrence(occurrence);
  assert.equal(interrupted.status, 'interrupted');
  assert.deepEqual(await scheduler.checkDueSchedules(now), []);
  assert.equal(await dispatcher.dispatch(occurrence), false);
  assert.equal(submitCalls, 1);
});

for (const type of ['once', 'daily']) {
  test(`finishing a new shortcut's run preserves its first ${type} schedule edit`, async (t) => {
    const previous = globalThis.chrome;
    const store = {};
    globalThis.chrome = { storage: { local: {
      get: async () => structuredClone(store),
      set: async (items) => Object.assign(store, structuredClone(items)),
    } } };
    t.after(() => { globalThis.chrome = previous; });

    const scheduler = new SchedulerManager();
    const date = (hour, minute = 0) => new Date(2026, 10, 6, hour, minute);
    const schedule = { type, enabled: true, time: '09:00', ...(type === 'once' ? { date: '2026-11-06' } : {}) };
    const [created] = await scheduler.saveShortcut({ command: '/news', prompt: 'news', schedule }, date(8));
    const [occurrence] = await scheduler.checkDueSchedules(date(9));
    assert.equal(created.updatedAt, undefined);
    assert.equal(await scheduler.beginScheduledOccurrence(occurrence), true);
    assert.equal((await scheduler.markScheduledOccurrenceStarted(occurrence, date(9))).status, 'started');

    const [edited] = await scheduler.saveShortcut({
      id: created.id, command: created.command, schedule: { ...schedule, time: '10:00' },
    }, date(9, 1));
    assert.equal((await scheduler.finishScheduledOccurrence(occurrence, 'done', date(10, 1))).status, 'completed');
    assert.deepEqual(store.savedShortcuts[0].schedule, edited.schedule);
    assert.deepEqual((await scheduler.checkDueSchedules(date(10, 1))).map(({ occurrenceTimestamp }) => occurrenceTimestamp), [
      date(10).getTime(),
    ]);
  });
}

test('scheduledResultFilename uses agy-예약-<단축어>-<시각>.md and sanitizes unsafe characters', () => {
  assert.equal(
    scheduledResultFilename({ command: '/morning-news', title: '아침 뉴스' }, 1700000000123),
    'agy-예약-morning-news-1700000000123.md',
  );
  assert.equal(
    scheduledResultFilename({ title: '가격 / 체크:*?"<>| 결과' }, 1700000000456),
    'agy-예약-가격-체크-결과-1700000000456.md',
  );
  assert.equal(scheduledResultFilename({ command: '///' }, 1700000000789), 'agy-예약-task-1700000000789.md');
});

test('containsSecretReference detects secret placeholders recursively and ignores template variables', () => {
  assert.equal(containsSecretReference('login with {{secret:pw}}'), true);
  assert.equal(containsSecretReference({ nested: ['ok', { value: '{{ secret:token }}' }] }), true);
  assert.equal(containsSecretReference({ goal: 'check {{city|Seoul}}', steps: [{ action: 'read' }] }), false);
});

test('saveScheduledRunResult saves completed runs as history Markdown and skips non-done or secret runs', async () => {
  const sampleThread = {
    id: 'h_1',
    goal: '아침 뉴스 요약',
    scheduled: true,
    shortcutId: 'news',
    createdAt: 1700000000000,
    updatedAt: 1700000005000,
    turns: [{
      goal: '아침 뉴스 요약',
      startedAt: 1700000000000,
      endedAt: 1700000005000,
      durationMs: 5000,
      outcome: 'done',
      result: '오늘 주요 뉴스입니다.',
      stepCount: 1,
      masked: true,
      steps: [{ step: 1, action: 'read', reason: '본문 읽기', badge: 'ok', status: 'done' }],
    }],
  };

  const savedFiles = [];
  const vault = createSecretVault([{ name: 'pw', value: 'PlainSecret99!', domains: ['example.com'] }]);
  const runner = createScheduledRunner({
    locks: null,
    downloadBlob: (blob, filename) => savedFiles.push({ blob, filename }),
    prepareExport: (value) => vault.redact(value),
    submit: async (_text, options) => {
      assert.equal(options.saveOnComplete, true);
      options.onAccepted?.();
      options.onStarted?.();
      options.onFinished?.({ outcome: 'done', thread: sampleThread, hasSecret: false });
      return true;
    },
  });

  const accepted = await new Promise((resolve) => runner.run({
    id: 'news',
    command: '/news',
    title: '뉴스',
    prompt: '아침 뉴스 요약',
    saveOnComplete: true,
  }, resolve));
  assert.deepEqual(accepted, { accepted: true });
  await flush();
  assert.equal(savedFiles.length, 1);
  assert.equal(savedFiles[0].filename, 'agy-예약-news-1700000005000.md');
  assert.equal(savedFiles[0].blob.type, 'text/markdown;charset=utf-8');
  assert.equal(await savedFiles[0].blob.text(), formatHistoryExport([sampleThread], 'markdown'));

  for (const outcome of ['error', 'stopped', 'paused', 'needs_confirm']) {
    assert.equal(saveScheduledRunResult({
      shortcut: { command: '/news', saveOnComplete: true },
      outcome,
      thread: sampleThread,
      downloadBlob: () => { throw new Error('should not download'); },
    }), false);
  }

  assert.equal(saveScheduledRunResult({
    shortcut: { command: '/news', saveOnComplete: false },
    outcome: 'done',
    thread: sampleThread,
    downloadBlob: () => { throw new Error('should not download'); },
  }), false);

  for (const secretCase of [
    { shortcut: { command: '/login', prompt: '{{secret:pw}} 입력', saveOnComplete: true }, thread: sampleThread, hasSecret: false },
    { shortcut: { command: '/login', prompt: 'PlainSecret99! 입력', saveOnComplete: true }, thread: sampleThread, hasSecret: false },
    { shortcut: { command: '/login', prompt: '로그인', saveOnComplete: true }, thread: { ...sampleThread, turns: [{ ...sampleThread.turns[0], result: '값: {{secret:pw}}' }] }, hasSecret: false },
    { shortcut: { command: '/login', prompt: '로그인', saveOnComplete: true }, thread: { ...sampleThread, turns: [{ ...sampleThread.turns[0], result: '값: PlainSecret99!' }] }, hasSecret: false },
    { shortcut: { command: '/login', prompt: '로그인', saveOnComplete: true }, thread: sampleThread, hasSecret: true },
  ]) {
    assert.equal(saveScheduledRunResult({
      ...secretCase,
      outcome: 'done',
      prepareExport: (value) => vault.redact(value),
      downloadBlob: () => { throw new Error('secret run must not download'); },
    }), false);
  }
});

test('refusal after worker restart keeps one-time schedule retryable, while lost panel interrupts it', async (t) => {
  const previous = globalThis.chrome;
  const storage = new Map();
  globalThis.chrome = {
    storage: {
      local: {
        async get(keys) {
          const list = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const key of list) {
            if (storage.has(key)) out[key] = structuredClone(storage.get(key));
          }
          return out;
        },
        async set(values) {
          for (const [key, value] of Object.entries(values)) {
            storage.set(key, structuredClone(value));
          }
        },
      },
    },
  };
  t.after(() => { globalThis.chrome = previous; });

  const savedAt = new Date(2026, 3, 1, 8, 0, 0, 0);
  const now = new Date(2026, 3, 1, 9, 0, 0, 0);
  const dueAt = now.getTime();
  const manager = new SchedulerManager();
  await manager.saveShortcut({
    id: 'once-refusal-after-restart',
    command: '/once',
    title: '한 번 예약',
    prompt: '한 번 실행',
    schedule: {
      enabled: true,
      type: 'once',
      date: '2026-04-01',
      time: '09:00',
    },
  }, savedAt);

  const [dueItem] = await manager.checkDueSchedules(now);
  assert.equal(dueItem.id, 'once-refusal-after-restart');

  await manager.beginScheduledOccurrence(dueItem);
  await manager.markScheduledOccurrenceRefused({
    id: dueItem.id,
    occurrenceTimestamp: dueItem.occurrenceTimestamp,
  });

  const refusedRuns = storage.get('scheduledRunRecords');
  assert.equal(refusedRuns[0]?.status, 'refused');

  const retryDue = await manager.checkDueSchedules(new Date(dueAt + 1000));
  assert.equal(retryDue.length, 1);

  await manager.beginScheduledOccurrence(retryDue[0]);
  const interrupted = await manager.recoverScheduledRuns([]);
  assert.equal(interrupted.length, 1);
  assert.equal(interrupted[0].status, 'interrupted');

  const afterInterruptDue = await manager.checkDueSchedules(new Date(dueAt + 2000));
  assert.equal(afterInterruptDue.length, 0);
});

test('reconnected panel refusal is not overwritten by recovery before storage write completes', async (t) => {
  const previous = globalThis.chrome;
  const previousSetTimeout = globalThis.setTimeout;
  const local = new Map();
  const sessionData = new Map();
  let onConnect = null;
  let onMessage = null;
  let delayNextRefusalWrite = false;
  let releaseRefusalWrite = null;
  const notifications = [];

  t.after(() => {
    globalThis.chrome = previous;
    globalThis.setTimeout = previousSetTimeout;
  });

  globalThis.chrome = {
    storage: {
      local: {
        async get(keys) {
          const list = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const key of list) {
            if (local.has(key)) out[key] = structuredClone(local.get(key));
          }
          return out;
        },
        async set(values) {
          if (delayNextRefusalWrite && Array.isArray(values?.scheduledRunRecords)
            && values.scheduledRunRecords.some((record) => record.status === 'refused')) {
            delayNextRefusalWrite = false;
            const { promise, resolve } = Promise.withResolvers();
            releaseRefusalWrite = resolve;
            await promise;
          }
          for (const [key, value] of Object.entries(values)) {
            local.set(key, structuredClone(value));
          }
        },
      },
      session: {
        async get(keys) {
          const list = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const key of list) {
            if (sessionData.has(key)) out[key] = structuredClone(sessionData.get(key));
          }
          return out;
        },
        async set(values) {
          for (const [key, value] of Object.entries(values)) {
            sessionData.set(key, structuredClone(value));
          }
        },
      },
    },
    alarms: {
      create: async () => {},
      clear: async () => {},
      onAlarm: { addListener: () => {} },
    },
    sidePanel: {
      setOptions: async () => {},
      open: async () => {},
    },
    contextMenus: {
      removeAll: async () => {},
      create: () => {},
      onClicked: { addListener: () => {} },
    },
    action: { onClicked: { addListener: () => {} } },
    commands: { onCommand: { addListener: () => {} } },
    tabs: {
      onRemoved: { addListener: () => {} },
      query: async () => [],
    },
    notifications: {
      create: async (_id, options) => { notifications.push(options?.title); },
    },
    runtime: {
      id: 'ext-id',
      getURL: (path) => `chrome-extension://ext-id/${path}`,
      getContexts: async () => [{ contextType: 'SIDE_PANEL', tabId: 1 }],
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onConnect: { addListener: (listener) => { onConnect = listener; } },
      onMessage: { addListener: (listener) => { onMessage = listener; } },
    },
  };

  const savedAt = new Date(Date.now() - 60_000);
  const dueAt = new Date(Date.now() + 120_000);
  const pad = (n) => String(n).padStart(2, '0');
  const dueDate = `${dueAt.getFullYear()}-${pad(dueAt.getMonth() + 1)}-${pad(dueAt.getDate())}`;
  const dueTime = `${pad(dueAt.getHours())}:${pad(dueAt.getMinutes())}`;
  const manager = new SchedulerManager();
  await manager.saveShortcut({
    id: 'once-refusal-race',
    command: '/once-race',
    title: '한 번 예약 경합',
    prompt: '한 번 실행',
    schedule: {
      enabled: true,
      type: 'once',
      date: dueDate,
      time: dueTime,
    },
  }, savedAt);
  const [dueItem] = await manager.checkDueSchedules(dueAt);
  await manager.beginScheduledOccurrence(dueItem);

  await import('../extension/background.js?test=refusal-recovery-race');
  await flush();

  let portOnMessage = null;
  const port = {
    name: 'agy-sidepanel-1',
    postMessage: () => {},
    onMessage: { addListener: (listener) => { portOnMessage = listener; } },
    onDisconnect: { addListener: () => {} },
  };
  onConnect(port);
  portOnMessage({
    type: 'SCHEDULED_RUN_ACTIVE',
    shortcutId: dueItem.id,
    occurrenceTimestamp: dueItem.occurrenceTimestamp,
    title: dueItem.title,
  });
  portOnMessage({ type: 'SCHEDULED_HISTORY_READY' });
  await flush();

  delayNextRefusalWrite = true;
  portOnMessage({
    type: 'SCHEDULED_RUN_RESPONSE',
    shortcutId: dueItem.id,
    occurrenceTimestamp: dueItem.occurrenceTimestamp,
    accepted: false,
  });
  await flush();

  portOnMessage({
    type: 'SCHEDULED_RUN_SETTLED',
    shortcutId: dueItem.id,
    occurrenceTimestamp: dueItem.occurrenceTimestamp,
  });
  const checkPromise = new Promise((resolve) => onMessage({ type: 'CHECK_SCHEDULES_NOW' }, {}, resolve));
  await flush();

  releaseRefusalWrite();
  await checkPromise;
  await flush();

  const records = local.get('scheduledRunRecords');
  assert.equal(records[0]?.status, 'refused');
  assert.deepEqual(notifications, []);

  const retryDue = await manager.checkDueSchedules(new Date(dueAt.getTime() + 1000));
  assert.equal(retryDue.length, 1);
  assert.equal(retryDue[0].id, 'once-refusal-race');
});

test('refusal before worker reconnect is resent on reconnect and settled only after ack', async (t) => {
  const previous = globalThis.chrome;
  const previousSetTimeout = globalThis.setTimeout;
  const local = new Map();
  const sessionData = new Map();
  let onConnect = null;
  let delayNextRefusalWrite = false;
  let releaseRefusalWrite = null;
  const notifications = [];

  t.after(() => {
    globalThis.chrome = previous;
    globalThis.setTimeout = previousSetTimeout;
  });

  globalThis.chrome = {
    storage: {
      local: {
        async get(keys) {
          const list = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const key of list) {
            if (local.has(key)) out[key] = structuredClone(local.get(key));
          }
          return out;
        },
        async set(values) {
          if (delayNextRefusalWrite && Array.isArray(values?.scheduledRunRecords)
            && values.scheduledRunRecords.some((record) => record.status === 'refused')) {
            delayNextRefusalWrite = false;
            const { promise, resolve } = Promise.withResolvers();
            releaseRefusalWrite = resolve;
            await promise;
          }
          for (const [key, value] of Object.entries(values)) {
            local.set(key, structuredClone(value));
          }
        },
      },
      session: {
        async get(keys) {
          const list = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const key of list) {
            if (sessionData.has(key)) out[key] = structuredClone(sessionData.get(key));
          }
          return out;
        },
        async set(values) {
          for (const [key, value] of Object.entries(values)) {
            sessionData.set(key, structuredClone(value));
          }
        },
      },
    },
    alarms: {
      create: async () => {},
      clear: async () => {},
      onAlarm: { addListener: () => {} },
    },
    sidePanel: {
      setOptions: async () => {},
      open: async () => {},
    },
    contextMenus: {
      removeAll: async () => {},
      create: () => {},
      onClicked: { addListener: () => {} },
    },
    action: { onClicked: { addListener: () => {} } },
    commands: { onCommand: { addListener: () => {} } },
    tabs: {
      onRemoved: { addListener: () => {} },
      query: async () => [],
    },
    notifications: {
      create: async (_id, options) => { notifications.push(options?.title); },
    },
    runtime: {
      id: 'ext-id',
      getURL: (path) => `chrome-extension://ext-id/${path}`,
      getContexts: async () => [{ contextType: 'SIDE_PANEL', tabId: 1 }],
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onConnect: { addListener: (listener) => { onConnect = listener; } },
      onMessage: { addListener: () => {} },
    },
  };

  const savedAt = new Date(Date.now() - 60_000);
  const dueAt = new Date(Date.now() + 120_000);
  const pad = (n) => String(n).padStart(2, '0');
  const dueDate = `${dueAt.getFullYear()}-${pad(dueAt.getMonth() + 1)}-${pad(dueAt.getDate())}`;
  const dueTime = `${pad(dueAt.getHours())}:${pad(dueAt.getMinutes())}`;
  const manager = new SchedulerManager();
  await manager.saveShortcut({
    id: 'once-refusal-before-reconnect',
    command: '/once-reconnect',
    title: '한 번 예약 재연결 전 거절',
    prompt: '한 번 실행',
    schedule: {
      enabled: true,
      type: 'once',
      date: dueDate,
      time: dueTime,
    },
  }, savedAt);
  const [dueItem] = await manager.checkDueSchedules(dueAt);
  await manager.beginScheduledOccurrence(dueItem);

  let currentPort = null;
  const tracker = createScheduledRunPortTracker({
    postMessage: (message) => currentPort?.postMessage(message),
  });

  const tracked = tracker.announce(dueItem);
  assert.equal(tracked, true);

  currentPort = null;
  tracker.respond(dueItem, { accepted: false, reason: 'busy' }, tracked);
  assert.equal(tracker.hasActive(dueItem.id, dueItem.occurrenceTimestamp), true);
  assert.equal(tracker.hasPendingRefusal(dueItem.id, dueItem.occurrenceTimestamp), true);

  await import('../extension/background.js?test=refusal-before-reconnect');
  await flush();

  const sentToBackground = [];
  let bgPortOnMessage = null;
  const bgPort = {
    name: 'agy-sidepanel-1',
    postMessage: (message) => {
      if (message?.type === 'SCHEDULED_RUN_REFUSAL_ACK') {
        tracker.acknowledgeRefusal(message);
      }
    },
    onMessage: { addListener: (listener) => { bgPortOnMessage = listener; } },
    onDisconnect: { addListener: () => {} },
  };
  currentPort = {
    postMessage: (message) => {
      sentToBackground.push(message);
      bgPortOnMessage?.(message);
    },
  };

  delayNextRefusalWrite = true;
  onConnect(bgPort);
  tracker.syncOnConnect(currentPort);
  currentPort.postMessage({ type: 'SCHEDULED_HISTORY_READY' });
  await flush();

  assert.equal(tracker.hasActive(dueItem.id, dueItem.occurrenceTimestamp), true);
  assert.equal(tracker.hasPendingRefusal(dueItem.id, dueItem.occurrenceTimestamp), true);

  releaseRefusalWrite();
  await flush();

  assert.equal(tracker.hasActive(dueItem.id, dueItem.occurrenceTimestamp), false);
  assert.equal(tracker.hasPendingRefusal(dueItem.id, dueItem.occurrenceTimestamp), false);
  assert.equal(sentToBackground.some((m) => m.type === 'SCHEDULED_RUN_SETTLED'), true);

  const records = local.get('scheduledRunRecords');
  assert.equal(records[0]?.status, 'refused');
  assert.deepEqual(notifications, []);

  const retryDue = await manager.checkDueSchedules(new Date(dueAt.getTime() + 1000));
  assert.equal(retryDue.length, 1);
  assert.equal(retryDue[0].id, 'once-refusal-before-reconnect');
});

test('stale refusal resent after ack loss does not overwrite a newer dispatching attempt', async (t) => {
  const previous = globalThis.chrome;
  t.after(() => { globalThis.chrome = previous; });

  const local = new Map();
  let onConnect = null;
  globalThis.chrome = {
    storage: {
      local: {
        get: async (keys) => {
          const list = Array.isArray(keys) ? keys : [keys];
          return Object.fromEntries(list.map((k) => [k, local.get(k)]));
        },
        set: async (obj) => {
          for (const [k, v] of Object.entries(obj)) local.set(k, v);
        },
      },
    },
    alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
    notifications: { create: async () => {}, onClicked: { addListener: () => {} } },
    contextMenus: { create: () => {}, removeAll: async () => {}, onClicked: { addListener: () => {} } },
    debugger: { onDetach: { addListener: () => {} }, getTargets: async () => [] },
    tabs: { onRemoved: { addListener: () => {} }, onUpdated: { addListener: () => {} } },
    windows: { onRemoved: { addListener: () => {} } },
    runtime: {
      getContexts: async () => [{ contextType: 'SIDE_PANEL', tabId: 1 }],
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onConnect: { addListener: (listener) => { onConnect = listener; } },
      onMessage: { addListener: () => {} },
    },
  };

  const savedAt = new Date(Date.now() - 60_000);
  const dueAt = new Date(Date.now() + 120_000);
  const pad = (n) => String(n).padStart(2, '0');
  const dueDate = `${dueAt.getFullYear()}-${pad(dueAt.getMonth() + 1)}-${pad(dueAt.getDate())}`;
  const dueTime = `${pad(dueAt.getHours())}:${pad(dueAt.getMinutes())}`;
  const manager = new SchedulerManager();
  await manager.saveShortcut({
    id: 'once-stale-refusal',
    command: '/once-stale',
    title: '이전 시도 거절',
    prompt: '한 번 실행',
    schedule: { enabled: true, type: 'once', date: dueDate, time: dueTime },
  }, savedAt);
  const [dueItem] = await manager.checkDueSchedules(dueAt);

  await manager.beginScheduledOccurrence(dueItem);
  const itemAttempt1 = { ...dueItem };

  let portA = null;
  const trackerA = createScheduledRunPortTracker({
    postMessage: (msg) => portA?.postMessage(msg),
  });
  trackerA.announce(itemAttempt1);
  trackerA.respond(itemAttempt1, { accepted: false }, true);

  await manager.markScheduledOccurrenceRefused(itemAttempt1);
  await manager.beginScheduledOccurrence(dueItem);
  assert.equal(dueItem.attempts, 2);

  await import('../extension/background.js?test=stale-refusal-attempt');
  await flush();

  let bgPortOnMessage = null;
  const bgPort = {
    name: 'agy-sidepanel-1',
    postMessage: (message) => {
      if (message?.type === 'SCHEDULED_RUN_REFUSAL_ACK') {
        trackerA.acknowledgeRefusal(message);
      }
    },
    onMessage: { addListener: (listener) => { bgPortOnMessage = listener; } },
    onDisconnect: { addListener: () => {} },
  };
  portA = { postMessage: (message) => bgPortOnMessage?.(message) };

  onConnect(bgPort);
  trackerA.syncOnConnect(portA);
  await flush();

  const records = local.get('scheduledRunRecords');
  assert.equal(records[0]?.status, 'dispatching');
  assert.equal(records[0]?.attempts, 2);
  assert.equal(trackerA.hasPendingRefusal(dueItem.id, dueItem.occurrenceTimestamp), false);
  assert.equal(trackerA.hasActive(dueItem.id, dueItem.occurrenceTimestamp), false);
});

test('refusal storage failure on connected port retries and recovers without stalling', async (t) => {
  const previous = globalThis.chrome;
  t.after(() => { globalThis.chrome = previous; });

  const local = new Map();
  let failNextRefusalWrite = false;
  let onConnect = null;
  globalThis.chrome = {
    storage: {
      local: {
        get: async (keys) => {
          const list = Array.isArray(keys) ? keys : [keys];
          return Object.fromEntries(list.map((k) => [k, local.get(k)]));
        },
        set: async (obj) => {
          if (failNextRefusalWrite && Array.isArray(obj?.scheduledRunRecords)) {
            failNextRefusalWrite = false;
            throw new Error('temporary storage failure');
          }
          for (const [k, v] of Object.entries(obj)) local.set(k, v);
        },
      },
    },
    alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
    notifications: { create: async () => {}, onClicked: { addListener: () => {} } },
    contextMenus: { create: () => {}, removeAll: async () => {}, onClicked: { addListener: () => {} } },
    debugger: { onDetach: { addListener: () => {} }, getTargets: async () => [] },
    tabs: { onRemoved: { addListener: () => {} }, onUpdated: { addListener: () => {} } },
    windows: { onRemoved: { addListener: () => {} } },
    runtime: {
      getContexts: async () => [{ contextType: 'SIDE_PANEL', tabId: 1 }],
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onConnect: { addListener: (listener) => { onConnect = listener; } },
      onMessage: { addListener: () => {} },
    },
  };

  const savedAt = new Date(Date.now() - 60_000);
  const dueAt = new Date(Date.now() + 120_000);
  const pad = (n) => String(n).padStart(2, '0');
  const dueDate = `${dueAt.getFullYear()}-${pad(dueAt.getMonth() + 1)}-${pad(dueAt.getDate())}`;
  const dueTime = `${pad(dueAt.getHours())}:${pad(dueAt.getMinutes())}`;
  const manager = new SchedulerManager();
  await manager.saveShortcut({
    id: 'once-refusal-retry',
    command: '/once-retry',
    title: '거절 저장 재시도',
    prompt: '한 번 실행',
    schedule: { enabled: true, type: 'once', date: dueDate, time: dueTime },
  }, savedAt);
  const [dueItem] = await manager.checkDueSchedules(dueAt);
  await manager.beginScheduledOccurrence(dueItem);
  const dispatchedItem = { ...dueItem };

  await import('../extension/background.js?test=refusal-storage-retry');
  await flush();

  let bgPortOnMessage = null;
  let currentPort = null;
  const receivedFromBg = [];
  const sentToBg = [];
  const tracker = createScheduledRunPortTracker({
    postMessage: (msg) => currentPort?.postMessage(msg),
    refusalRetryDelayMs: 10,
  });

  const bgPort = {
    name: 'agy-sidepanel-1',
    postMessage: (message) => {
      receivedFromBg.push(message);
      if (message?.type === 'SCHEDULED_RUN_REFUSAL_ACK') {
        tracker.acknowledgeRefusal(message);
      } else if (message?.type === 'SCHEDULED_RUN_REFUSAL_FAILED') {
        tracker.retryRefusal(message);
      }
    },
    onMessage: { addListener: (listener) => { bgPortOnMessage = listener; } },
    onDisconnect: { addListener: () => {} },
  };
  currentPort = {
    postMessage: (message) => {
      sentToBg.push(message);
      bgPortOnMessage?.(message);
    },
  };

  onConnect(bgPort);
  failNextRefusalWrite = true;
  const tracked = tracker.announce(dispatchedItem);
  tracker.respond(dispatchedItem, { accepted: false }, tracked);

  await timersPromises.setTimeout(60);
  await flush();

  assert.equal(receivedFromBg.some((m) => m.type === 'SCHEDULED_RUN_REFUSAL_FAILED'), true);
  assert.equal(receivedFromBg.some((m) => m.type === 'SCHEDULED_RUN_REFUSAL_ACK'), true);
  assert.equal(sentToBg.some((m) => m.type === 'SCHEDULED_RUN_SETTLED'), true);
  assert.equal(tracker.hasPendingRefusal(dueItem.id, dueItem.occurrenceTimestamp), false);
  assert.equal(tracker.hasActive(dueItem.id, dueItem.occurrenceTimestamp), false);
  const records = local.get('scheduledRunRecords');
  assert.equal(records[0]?.status, 'refused');
});

test('dispatcher ignores stale refusal responses from an earlier attempt', async () => {
  let attempt = 0;
  let refusedCalls = 0;
  let acceptedCalls = 0;
  const listeners = new Set();
  const port = {
    postMessage(msg) {
      if (msg.type === 'TRIGGER_SCHEDULED_RUN') {
        const currentAttempt = msg.shortcut.attempts;
        if (currentAttempt === 2) {
          setTimeout(() => {
            for (const listener of listeners) {
              listener({
                type: 'SCHEDULED_RUN_RESPONSE',
                shortcutId: msg.shortcut.id,
                occurrenceTimestamp: msg.shortcut.occurrenceTimestamp,
                attempts: 1,
                accepted: false,
              });
            }
          }, 5);
          setTimeout(() => {
            for (const listener of listeners) {
              listener({
                type: 'SCHEDULED_RUN_RESPONSE',
                shortcutId: msg.shortcut.id,
                occurrenceTimestamp: msg.shortcut.occurrenceTimestamp,
                attempts: 2,
                accepted: true,
              });
            }
          }, 20);
        }
      }
    },
    onMessage: {
      addListener: (fn) => listeners.add(fn),
      removeListener: (fn) => listeners.delete(fn),
    },
    onDisconnect: {
      addListener: () => {},
      removeListener: () => {},
    },
  };

  const dispatcher = createScheduledDispatcher({
    onDispatching: async () => ({ attempts: ++attempt }),
    onAccepted: async () => { acceptedCalls += 1; },
    onRefused: async () => { refusedCalls += 1; },
  });
  dispatcher.addPanel(port);

  attempt = 1;
  const accepted = await dispatcher.dispatch({
    id: 'stale-attempt-dispatch',
    occurrenceTimestamp: 1700000000000,
    title: '이전 시도 응답 무시',
    prompt: '테스트',
  });

  assert.equal(accepted, true);
  assert.equal(acceptedCalls, 1);
  assert.equal(refusedCalls, 0);
});

test('disconnect after refusal storage failure does not interrupt before reconnect retry', async (t) => {
  const previous = globalThis.chrome;
  t.after(() => { globalThis.chrome = previous; });

  const local = new Map();
  let onConnect = null;
  let failNextRefusalWrite = false;
  globalThis.chrome = {
    storage: {
      local: {
        get: async (keys) => {
          const out = {};
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) out[k] = local.get(k);
          return out;
        },
        set: async (obj) => {
          if (failNextRefusalWrite && Array.isArray(obj.scheduledRunRecords)
            && obj.scheduledRunRecords.some((r) => r.status === 'refused')) {
            failNextRefusalWrite = false;
            throw new Error('temporary write failure');
          }
          for (const [k, v] of Object.entries(obj)) local.set(k, v);
        },
      },
    },
    alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
    notifications: { create: async () => {}, onClicked: { addListener: () => {} } },
    contextMenus: { create: () => {}, removeAll: async () => {}, onClicked: { addListener: () => {} } },
    debugger: { onDetach: { addListener: () => {} }, getTargets: async () => [] },
    tabs: { onRemoved: { addListener: () => {} }, onUpdated: { addListener: () => {} } },
    windows: { onRemoved: { addListener: () => {} } },
    runtime: {
      getContexts: async () => [{ contextType: 'SIDE_PANEL', tabId: 1 }],
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onConnect: { addListener: (listener) => { onConnect = listener; } },
      onMessage: { addListener: () => {} },
    },
  };

  const savedAt = new Date(Date.now() - 60_000);
  const dueAt = new Date(Date.now() + 120_000);
  const pad = (n) => String(n).padStart(2, '0');
  const dueDate = `${dueAt.getFullYear()}-${pad(dueAt.getMonth() + 1)}-${pad(dueAt.getDate())}`;
  const dueTime = `${pad(dueAt.getHours())}:${pad(dueAt.getMinutes())}`;
  const manager = new SchedulerManager();
  await manager.saveShortcut({
    id: 'once-refusal-disconnect',
    command: '/once-refusal-disconnect',
    title: '거절 저장 실패 후 연결 해제',
    prompt: '한 번 실행',
    schedule: { enabled: true, type: 'once', date: dueDate, time: dueTime },
  }, savedAt);
  const [dueItem] = await manager.checkDueSchedules(dueAt);
  await manager.beginScheduledOccurrence(dueItem);

  await import('../extension/background.js?test=refusal-fail-disconnect');
  await flush();

  let bgPortOnMessage = null;
  let bgPortOnDisconnect = null;
  let activePort = null;
  const tracker = createScheduledRunPortTracker({
    postMessage: (msg) => activePort?.postMessage(msg),
    refusalRetryDelayMs: 50,
  });

  const makeBgPort = () => ({
    name: 'agy-sidepanel-1',
    postMessage: (message) => {
      if (message?.type === 'SCHEDULED_RUN_REFUSAL_ACK') {
        tracker.acknowledgeRefusal(message);
      } else if (message?.type === 'SCHEDULED_RUN_REFUSAL_FAILED') {
        tracker.retryRefusal(message);
      }
    },
    onMessage: { addListener: (listener) => { bgPortOnMessage = listener; } },
    onDisconnect: { addListener: (listener) => { bgPortOnDisconnect = listener; } },
  });

  activePort = { postMessage: (message) => bgPortOnMessage?.(message) };
  onConnect(makeBgPort());

  failNextRefusalWrite = true;
  const tracked = tracker.announce(dueItem);
  tracker.respond(dueItem, { accepted: false }, tracked);
  await flush();

  bgPortOnDisconnect?.();
  await flush();

  let records = local.get('scheduledRunRecords');
  assert.equal(records[0]?.status, 'dispatching');

  onConnect(makeBgPort());
  tracker.syncOnConnect(activePort);
  await flush();

  records = local.get('scheduledRunRecords');
  assert.equal(records[0]?.status, 'refused');
  assert.equal(tracker.hasPendingRefusal(dueItem.id, dueItem.occurrenceTimestamp), false);
  assert.equal(tracker.hasActive(dueItem.id, dueItem.occurrenceTimestamp), false);
});

test('stale refusal ack during newer attempt does not clear active tracking or cause recovery interruption', async (t) => {
  const previous = globalThis.chrome;
  t.after(() => { globalThis.chrome = previous; });

  const local = new Map();
  let onConnect = null;
  let onMessage = null;
  let failNextRefusalWrite = false;
  globalThis.chrome = {
    storage: {
      local: {
        get: async (keys) => {
          const out = {};
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) out[k] = local.get(k);
          return out;
        },
        set: async (obj) => {
          if (failNextRefusalWrite && Array.isArray(obj.scheduledRunRecords)
            && obj.scheduledRunRecords.some((r) => r.status === 'refused')) {
            failNextRefusalWrite = false;
            throw new Error('temporary write failure');
          }
          for (const [k, v] of Object.entries(obj)) local.set(k, v);
        },
      },
    },
    alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
    notifications: { create: async () => {}, onClicked: { addListener: () => {} } },
    contextMenus: { create: () => {}, removeAll: async () => {}, onClicked: { addListener: () => {} } },
    debugger: { onDetach: { addListener: () => {} }, getTargets: async () => [] },
    tabs: { onRemoved: { addListener: () => {} }, onUpdated: { addListener: () => {} } },
    windows: { onRemoved: { addListener: () => {} } },
    runtime: {
      getContexts: async () => [{ contextType: 'SIDE_PANEL', tabId: 1 }],
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onConnect: { addListener: (listener) => { onConnect = listener; } },
      onMessage: { addListener: (listener) => { onMessage = listener; } },
    },
  };

  const savedAt = new Date(Date.now() - 60_000);
  const dueAt = new Date(Date.now() + 120_000);
  const pad = (n) => String(n).padStart(2, '0');
  const dueDate = `${dueAt.getFullYear()}-${pad(dueAt.getMonth() + 1)}-${pad(dueAt.getDate())}`;
  const dueTime = `${pad(dueAt.getHours())}:${pad(dueAt.getMinutes())}`;
  const manager = new SchedulerManager();
  await manager.saveShortcut({
    id: 'once-stale-ack-race',
    command: '/once-stale-ack-race',
    title: '이전 시도 ACK 경합',
    prompt: '한 번 실행',
    schedule: { enabled: true, type: 'once', date: dueDate, time: dueTime },
  }, savedAt);
  const [dueItem] = await manager.checkDueSchedules(dueAt);
  const item1 = { ...dueItem };
  await manager.beginScheduledOccurrence(item1);

  await import('../extension/background.js?test=stale-refusal-ack-race');
  await flush();

  let bgPortOnMessage = null;
  const sentToBg = [];
  const tracker = createScheduledRunPortTracker({
    postMessage: (msg) => {
      sentToBg.push(msg);
      bgPortOnMessage?.(msg);
    },
    refusalRetryDelayMs: 20,
  });

  onConnect({
    name: 'agy-sidepanel-1',
    postMessage: (message) => {
      if (message?.type === 'SCHEDULED_RUN_REFUSAL_ACK') {
        tracker.acknowledgeRefusal(message);
      } else if (message?.type === 'SCHEDULED_RUN_REFUSAL_FAILED') {
        tracker.retryRefusal(message);
      }
    },
    onMessage: { addListener: (listener) => { bgPortOnMessage = listener; } },
    onDisconnect: { addListener: () => {} },
  });

  failNextRefusalWrite = true;
  const tracked1 = tracker.announce(item1);
  assert.equal(tracked1, true);
  tracker.respond(item1, { accepted: false }, tracked1);
  await flush();

  await manager.markScheduledOccurrenceRefused(item1);
  const item2 = { ...dueItem };
  await manager.beginScheduledOccurrence(item2);
  const tracked2 = tracker.announce(item2);
  assert.equal(tracked2, true);
  await manager.markScheduledOccurrenceAccepted(item2);
  await manager.markScheduledOccurrenceStarted(item2);

  await timersPromises.setTimeout(40);
  await flush();

  assert.equal(tracker.hasPendingRefusal(dueItem.id, dueItem.occurrenceTimestamp), false);
  assert.equal(tracker.hasActive(dueItem.id, dueItem.occurrenceTimestamp), true);
  assert.equal(sentToBg.some((m) => m.type === 'SCHEDULED_RUN_SETTLED'), false);

  onMessage?.({ type: 'CHECK_SCHEDULES_NOW' }, {}, () => {});
  await flush();

  const records = local.get('scheduledRunRecords');
  assert.equal(records[0]?.status, 'accepted');
  assert.equal(records[0]?.attempts, item2.attempts);
});

test('refusal arriving after disconnect interruption restores the once schedule and becomes refused', async (t) => {
  const previous = globalThis.chrome;
  t.after(() => { globalThis.chrome = previous; });
  const local = new Map();
  globalThis.chrome = {
    storage: {
      local: {
        get: async (keys) => {
          const out = {};
          for (const k of Array.isArray(keys) ? keys : [keys]) out[k] = local.get(k);
          return out;
        },
        set: async (obj) => { for (const [k, v] of Object.entries(obj)) local.set(k, v); },
      },
    },
    alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
  };
  const savedAt = new Date(Date.now() - 60_000);
  const dueAt = new Date(Date.now() + 120_000);
  const pad = (n) => String(n).padStart(2, '0');
  const manager = new SchedulerManager();
  await manager.saveShortcut({
    id: 'once-late-refusal',
    command: '/once-late-refusal',
    title: '연결 해제 뒤 도착한 거절',
    prompt: '한 번 실행',
    schedule: {
      enabled: true,
      type: 'once',
      date: `${dueAt.getFullYear()}-${pad(dueAt.getMonth() + 1)}-${pad(dueAt.getDate())}`,
      time: `${pad(dueAt.getHours())}:${pad(dueAt.getMinutes())}`,
    },
  }, savedAt);
  const [dueItem] = await manager.checkDueSchedules(dueAt);
  await manager.beginScheduledOccurrence(dueItem);

  await manager.interruptScheduledOccurrence(dueItem);
  assert.equal(local.get('scheduledRunRecords')[0].status, 'interrupted');
  assert.equal(local.get('savedShortcuts')[0].schedule.enabled, false);

  const refused = await manager.markScheduledOccurrenceRefused(dueItem);
  assert.equal(refused?.status, 'refused');
  assert.equal(local.get('scheduledRunRecords')[0].status, 'refused');
  assert.equal(local.get('savedShortcuts')[0].schedule.enabled, true);
  assert.equal(local.get('savedShortcuts')[0].schedule.lastRunTimestamp, undefined);
  assert.equal(await manager.beginScheduledOccurrence({ ...dueItem, attempts: undefined }), true);
});

test('a transient acceptance save failure on the first due occurrence does not block the second occurrence or auto-rerun the first', async (t) => {
  const previous = globalThis.chrome;
  let store = {};
  let failFirstAccept = true;
  globalThis.chrome = {
    storage: {
      local: {
        get: async (keys) => Object.fromEntries(
          [keys].flat().filter((key) => key in store).map((key) => [key, structuredClone(store[key])]),
        ),
        set: async (items) => {
          const first = items.scheduledRunRecords?.find((record) => record.id === 'first');
          if (failFirstAccept && first?.status === 'accepted') {
            failFirstAccept = false;
            throw new Error('transient quota exceeded');
          }
          store = { ...store, ...structuredClone(items) };
        },
      },
    },
  };
  t.after(() => { globalThis.chrome = previous; });

  const scheduler = new SchedulerManager();
  const savedAt = new Date(2026, 10, 6, 8);
  const now = new Date(2026, 10, 6, 9);
  for (const id of ['first', 'second']) {
    await scheduler.saveShortcut({
      id,
      command: `/${id}`,
      prompt: id,
      schedule: { enabled: true, type: 'daily', time: '09:00' },
    }, savedAt);
  }
  const due = await scheduler.checkDueSchedules(now);
  assert.equal(due.length, 2);

  const dispatched = [];
  const errors = [];
  const dispatcher = createScheduledDispatcher({
    onDispatching: (item) => scheduler.beginScheduledOccurrence(item),
    onAccepted: (item) => scheduler.markScheduledOccurrenceAccepted(item, now),
    onRefused: (item) => scheduler.markScheduledOccurrenceRefused(item),
  });
  dispatcher.addPanel(panel((message, reply) => {
    dispatched.push(message.shortcut.id);
    reply({ accepted: true });
  }));

  await runDueScheduleItems(due, {
    inflightWatches: new Set(),
    checkNotificationWatch: async () => {},
    dispatchItem: (item) => dispatcher.dispatch(item),
    onDispatchError: async (item, err) => {
      errors.push({ id: item.id, message: err.message });
      await scheduler.recordScheduledOccurrenceError(item, err, now);
    },
  });

  assert.deepEqual(dispatched, ['first', 'second']);
  assert.deepEqual(errors, [{ id: 'first', message: 'transient quota exceeded' }]);

  const records = new Map(store.scheduledRunRecords.map((record) => [record.id, record]));
  assert.equal(records.get('first')?.status, 'interrupted');
  assert.equal(records.get('first')?.error, 'transient quota exceeded');
  assert.equal(records.get('second')?.status, 'accepted');
  assert.equal(
    store.savedShortcuts.find((shortcut) => shortcut.id === 'first')?.schedule?.lastRunTimestamp,
    due[0].occurrenceTimestamp,
  );

  assert.equal(await dispatcher.dispatch(due[0]), false);
  assert.equal(await scheduler.beginScheduledOccurrence(due[0]), false);
  assert.deepEqual(dispatched, ['first', 'second']);
});

test('a transient begin save failure on the first due occurrence still dispatches the second occurrence', async (t) => {
  const previous = globalThis.chrome;
  let store = {};
  let failFirstBegin = true;
  globalThis.chrome = {
    storage: {
      local: {
        get: async (keys) => Object.fromEntries(
          [keys].flat().filter((key) => key in store).map((key) => [key, structuredClone(store[key])]),
        ),
        set: async (items) => {
          const first = items.scheduledRunRecords?.find((record) => record.id === 'first');
          if (failFirstBegin && first?.status === 'dispatching') {
            failFirstBegin = false;
            throw new Error('storage write failed');
          }
          store = { ...store, ...structuredClone(items) };
        },
      },
    },
  };
  t.after(() => { globalThis.chrome = previous; });

  const scheduler = new SchedulerManager();
  const savedAt = new Date(2026, 10, 6, 8);
  const now = new Date(2026, 10, 6, 9);
  for (const id of ['first', 'second']) {
    await scheduler.saveShortcut({
      id,
      command: `/${id}`,
      prompt: id,
      schedule: { enabled: true, type: 'daily', time: '09:00' },
    }, savedAt);
  }
  const due = await scheduler.checkDueSchedules(now);
  assert.equal(due.length, 2);

  const dispatched = [];
  const errors = [];
  const dispatcher = createScheduledDispatcher({
    onDispatching: (item) => scheduler.beginScheduledOccurrence(item),
    onAccepted: (item) => scheduler.markScheduledOccurrenceAccepted(item, now),
    onRefused: (item) => scheduler.markScheduledOccurrenceRefused(item),
  });
  dispatcher.addPanel(panel((message, reply) => {
    dispatched.push(message.shortcut.id);
    reply({ accepted: true });
  }));

  await runDueScheduleItems(due, {
    inflightWatches: new Set(),
    checkNotificationWatch: async () => {},
    dispatchItem: (item) => dispatcher.dispatch(item),
    onDispatchError: async (item, err) => {
      errors.push({ id: item.id, message: err.message });
      await scheduler.recordScheduledOccurrenceError(item, err, now);
    },
  });

  assert.deepEqual(dispatched, ['second']);
  assert.deepEqual(errors, [{ id: 'first', message: 'storage write failed' }]);
  assert.equal(store.scheduledRunRecords.find((record) => record.id === 'second')?.status, 'accepted');
  assert.equal(store.scheduledRunRecords.find((record) => record.id === 'first')?.status, 'failed');
  assert.equal(store.scheduledRunRecords.find((record) => record.id === 'first')?.error, 'storage write failed');
  assert.equal(await scheduler.beginScheduledOccurrence(due[0]), false);
});

test('a failing onDispatchError handler does not stop later due occurrences', async () => {
  const dispatched = [];
  const due = [
    { id: 'first', occurrenceTimestamp: 1000, schedule: { type: 'daily' } },
    { id: 'second', occurrenceTimestamp: 1000, schedule: { type: 'daily' } },
  ];

  await runDueScheduleItems(due, {
    inflightWatches: new Set(),
    checkNotificationWatch: async () => {},
    dispatchItem: async (item) => {
      if (item.id === 'first') throw new Error('dispatch failed');
      dispatched.push(item.id);
    },
    onDispatchError: async () => {
      throw new Error('secondary storage failure');
    },
  });

  assert.deepEqual(dispatched, ['second']);
});

test('recordScheduledOccurrenceError preserves started status and keeps it protected from pruning', async (t) => {
  const previous = globalThis.chrome;
  let store = {};
  globalThis.chrome = {
    storage: {
      local: {
        get: async (keys) => Object.fromEntries(
          [keys].flat().filter((key) => key in store).map((key) => [key, structuredClone(store[key])]),
        ),
        set: async (items) => {
          store = { ...store, ...structuredClone(items) };
        },
      },
    },
  };
  t.after(() => { globalThis.chrome = previous; });

  const scheduler = new SchedulerManager();
  const savedAt = new Date(2026, 10, 6, 8);
  const now = new Date(2026, 10, 6, 9);
  await scheduler.saveShortcut({
    id: 'first',
    command: '/first',
    prompt: 'first',
    schedule: { enabled: true, type: 'daily', time: '09:00' },
  }, savedAt);
  const [due] = await scheduler.checkDueSchedules(now);
  assert.equal(await scheduler.beginScheduledOccurrence(due), true);
  await scheduler.markScheduledOccurrenceStarted(due, now);

  store.scheduledRunRecords.push(...Array.from({ length: 505 }, (_, i) => ({
    id: `old-${i}`,
    occurrenceTimestamp: 1000 + i,
    title: `old-${i}`,
    status: 'completed',
    attempts: 1,
    updatedAt: 1000 + i,
  })));

  const updated = await scheduler.recordScheduledOccurrenceError(due, new Error('accept save failed'), now);
  assert.equal(updated?.status, 'started');
  assert.equal(updated?.error, 'accept save failed');
  assert.equal(store.scheduledRunRecords.find((record) => record.id === 'first')?.status, 'started');

  const finished = await scheduler.finishScheduledOccurrence(due, 'done', now);
  assert.equal(finished?.status, 'completed');
  assert.equal(store.scheduledRunRecords.find((record) => record.id === 'first')?.status, 'completed');
});

test('recordScheduledOccurrenceError saves cursorRestore for dispatching once schedule so refused retry restores it', async (t) => {
  const previous = globalThis.chrome;
  let store = {};
  let failRefused = true;
  globalThis.chrome = {
    storage: {
      local: {
        get: async (keys) => Object.fromEntries(
          [keys].flat().filter((key) => key in store).map((key) => [key, structuredClone(store[key])]),
        ),
        set: async (items) => {
          const target = items.scheduledRunRecords?.find((record) => record.id === 'once-job');
          if (failRefused && target?.status === 'refused') {
            failRefused = false;
            throw new Error('refused save failed');
          }
          store = { ...store, ...structuredClone(items) };
        },
      },
    },
  };
  t.after(() => { globalThis.chrome = previous; });

  const scheduler = new SchedulerManager();
  const savedAt = new Date(2026, 10, 6, 8);
  const now = new Date(2026, 10, 6, 9);
  await scheduler.saveShortcut({
    id: 'once-job',
    command: '/once-job',
    prompt: 'once',
    schedule: { enabled: true, type: 'once', date: '2026-11-06', time: '09:00' },
  }, savedAt);
  const [due] = await scheduler.checkDueSchedules(now);

  const dispatcher = createScheduledDispatcher({
    onDispatching: (item) => scheduler.beginScheduledOccurrence(item),
    onAccepted: (item) => scheduler.markScheduledOccurrenceAccepted(item, now),
    onRefused: (item) => scheduler.markScheduledOccurrenceRefused(item),
  });
  dispatcher.addPanel(panel((_message, reply) => reply({ accepted: false })));

  await runDueScheduleItems([due], {
    inflightWatches: new Set(),
    checkNotificationWatch: async () => {},
    dispatchItem: (item) => dispatcher.dispatch(item),
    onDispatchError: (item, err) => scheduler.recordScheduledOccurrenceError(item, err, now),
  });

  const interrupted = store.scheduledRunRecords.find((record) => record.id === 'once-job');
  assert.equal(interrupted?.status, 'interrupted');
  assert.equal(interrupted?.error, 'refused save failed');
  assert.deepEqual(interrupted?.cursorRestore, { lastRunTimestamp: null, enabled: true });
  const shortcutAfterError = store.savedShortcuts.find((shortcut) => shortcut.id === 'once-job');
  assert.equal(shortcutAfterError?.schedule?.enabled, false);
  assert.equal(shortcutAfterError?.schedule?.lastRunTimestamp, due.occurrenceTimestamp);

  const retried = await scheduler.markScheduledOccurrenceRefused(due);
  assert.equal(retried?.status, 'refused');
  assert.equal(retried?.cursorRestore, undefined);
  const shortcutAfterRefused = store.savedShortcuts.find((shortcut) => shortcut.id === 'once-job');
  assert.equal(shortcutAfterRefused?.schedule?.enabled, true);
  assert.equal('lastRunTimestamp' in (shortcutAfterRefused?.schedule ?? {}), false);
  assert.equal((await scheduler.checkDueSchedules(now)).length, 1);
  assert.equal(await scheduler.beginScheduledOccurrence(due), true);
});

test('worker recovery keeps watch tabs whose close failed and retries only those on next recovery', async (t) => {
  const previous = globalThis.chrome;
  t.after(() => { globalThis.chrome = previous; });
  const localData = new Map();
  const sessionData = new Map([
    ['scheduledWatchTemporaryTabIds', [101, 102, 103, 104]],
    ['scheduledWatchCheckState', { 'watch-1': { occurrenceTimestamp: 1 } }],
  ]);
  const openTabs = new Map([
    [101, { id: 101, url: 'https://example.com/watch' }],
    [102, { id: 102, url: 'https://example.com/watch-2' }],
    [104, { id: 104, url: 'https://example.com/watch-4' }],
  ]);
  const removeAttempts = [];
  let failTab101Once = true;
  let onMessage = null;
  const makeStorage = (map) => ({
    get: async (keys) => {
      const out = {};
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        if (map.has(key)) out[key] = structuredClone(map.get(key));
      }
      return out;
    },
    set: async (items) => {
      for (const [key, value] of Object.entries(items)) map.set(key, structuredClone(value));
    },
    remove: async (keys) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) map.delete(key);
    },
  });
  globalThis.chrome = {
    storage: {
      local: makeStorage(localData),
      session: makeStorage(sessionData),
    },
    runtime: {
      getContexts: async () => [],
      getURL: (path) => `chrome-extension://test/${path}`,
      onMessage: { addListener: (listener) => { onMessage = listener; } },
    },
    tabs: {
      query: async () => [],
      get: async (tabId) => {
        if (!openTabs.has(tabId)) throw new Error(`No tab with id: ${tabId}`);
        return openTabs.get(tabId);
      },
      remove: async (tabId) => {
        removeAttempts.push(tabId);
        if (tabId === 101 && failTab101Once) {
          failTab101Once = false;
          throw new Error('Tabs cannot be edited right now');
        }
        if (tabId === 104) {
          openTabs.delete(104);
          throw new Error('No tab with id: 104');
        }
        openTabs.delete(tabId);
      },
    },
  };

  await import('../extension/background.js?test=watch-tab-cleanup-retry');
  await flush();
  await flush();

  assert.deepEqual([...removeAttempts].sort((a, b) => a - b), [101, 102, 104]);
  assert.deepEqual(sessionData.get('scheduledWatchTemporaryTabIds'), [101]);
  assert.equal(sessionData.has('scheduledWatchCheckState'), false);
  assert.equal(openTabs.has(101), true);
  assert.equal(openTabs.has(102), false);

  await new Promise((resolve) => {
    onMessage({ type: 'CHECK_SCHEDULES_NOW' }, {}, resolve);
  });
  await flush();

  assert.deepEqual(removeAttempts, [101, 102, 104, 101]);
  assert.equal(sessionData.has('scheduledWatchTemporaryTabIds'), false);
  assert.equal(sessionData.has('scheduledWatchCheckState'), false);
  assert.equal(openTabs.has(101), false);
});

test('recovery retry keeps active watch tab and check state, and preserves tabs added mid-recovery or hit by transient get error', async (t) => {
  const previous = globalThis.chrome;
  t.after(() => { globalThis.chrome = previous; });
  const localData = new Map();
  const sessionData = new Map([
    ['scheduledWatchTemporaryTabIds', [201, 202]],
    ['scheduledWatchCheckState', { 'stale-watch': { occurrenceTimestamp: 1 } }],
  ]);
  const openTabs = new Map([
    [201, { id: 201, url: 'https://example.com/stale-1' }],
    [202, { id: 202, url: 'https://example.com/stale-2' }],
  ]);
  const removeAttempts = [];
  let fail201RemoveOnce = true;
  let fail202GetOnce = true;
  let addedDuringRecovery = false;
  let onMessage = null;
  const makeStorage = (map) => ({
    get: async (keys) => {
      const out = {};
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        if (map.has(key)) out[key] = structuredClone(map.get(key));
      }
      return out;
    },
    set: async (items) => {
      for (const [key, value] of Object.entries(items)) map.set(key, structuredClone(value));
    },
    remove: async (keys) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) map.delete(key);
    },
  });
  globalThis.chrome = {
    storage: {
      local: makeStorage(localData),
      session: makeStorage(sessionData),
    },
    runtime: {
      getContexts: async () => [],
      getURL: (path) => `chrome-extension://test/${path}`,
      onMessage: { addListener: (listener) => { onMessage = listener; } },
    },
    tabs: {
      query: async () => [],
      get: async (tabId) => {
        if (tabId === 202 && fail202GetOnce) {
          fail202GetOnce = false;
          throw new Error('Tabs cannot be edited right now');
        }
        if (!openTabs.has(tabId)) throw new Error(`No tab with id: ${tabId}`);
        return openTabs.get(tabId);
      },
      remove: async (tabId) => {
        removeAttempts.push(tabId);
        if (tabId === 201 && fail201RemoveOnce) {
          fail201RemoveOnce = false;
          if (!addedDuringRecovery) {
            addedDuringRecovery = true;
            openTabs.set(301, { id: 301, url: 'https://example.com/mid-recovery' });
            const ids = sessionData.get('scheduledWatchTemporaryTabIds') || [];
            sessionData.set('scheduledWatchTemporaryTabIds', [...ids, 301]);
          }
          throw new Error('Tabs cannot be edited right now');
        }
        openTabs.delete(tabId);
      },
    },
  };

  await import('../extension/background.js?test=watch-tab-cleanup-concurrency');
  await flush();
  await flush();

  assert.deepEqual(removeAttempts, [201]);
  assert.deepEqual([...sessionData.get('scheduledWatchTemporaryTabIds')].sort((a, b) => a - b), [201, 202, 301]);
  assert.equal(sessionData.has('scheduledWatchCheckState'), false);
  assert.equal(openTabs.has(301), true);

  sessionData.set('scheduledWatchCheckState', { 'active-watch': { occurrenceTimestamp: 99 } });

  await new Promise((resolve) => {
    onMessage({ type: 'CHECK_SCHEDULES_NOW' }, {}, resolve);
  });
  await flush();

  assert.deepEqual([...removeAttempts].sort((a, b) => a - b), [201, 201, 202]);
  assert.deepEqual(sessionData.get('scheduledWatchTemporaryTabIds'), [301]);
  assert.deepEqual(sessionData.get('scheduledWatchCheckState'), { 'active-watch': { occurrenceTimestamp: 99 } });
  assert.equal(openTabs.has(201), false);
  assert.equal(openTabs.has(202), false);
  assert.equal(openTabs.has(301), true);
});

test('background watch check does not notify or overwrite baseline and timestamp after disable and re-enable with the same options', async (t) => {
  const previous = globalThis.chrome;
  t.after(() => { globalThis.chrome = previous; });
  const now = Date.now();
  const initialLastRun = now - 30 * 60000;
  const oldDigest = watchDigest('header\nprice: 10', 'price');
  const localData = new Map([
    ['savedShortcuts', [{
      id: 'watch-toggle',
      command: '/watch-toggle',
      title: '가격 감시',
      prompt: '가격을 확인해 줘',
      createdAt: now - 60 * 60000,
      updatedAt: now - 60 * 60000,
      lastDigest: oldDigest,
      schedule: {
        enabled: true,
        type: 'watch',
        url: 'https://example.com/news',
        phrase: 'price',
        intervalMinutes: 30,
        mode: 'notify',
        lastRunTimestamp: initialLastRun,
      },
    }]],
  ]);
  const sessionData = new Map();
  const notifications = [];
  let onMessage = null;
  const { promise: readStartedPromise, resolve: readStarted } = Promise.withResolvers();
  const { promise: readGate, resolve: releaseRead } = Promise.withResolvers();
  const makeStorage = (map) => ({
    get: async (keys) => {
      const out = {};
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        if (map.has(key)) out[key] = structuredClone(map.get(key));
      }
      return out;
    },
    set: async (items) => {
      for (const [key, value] of Object.entries(items)) map.set(key, structuredClone(value));
    },
    remove: async (keys) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) map.delete(key);
    },
  });
  globalThis.chrome = {
    storage: {
      local: makeStorage(localData),
      session: makeStorage(sessionData),
    },
    notifications: {
      create: async (_id, options) => {
        notifications.push(options);
      },
      clear: async () => true,
      onClicked: { addListener: () => {} },
      onClosed: { addListener: () => {} },
    },
    runtime: {
      getContexts: async () => [],
      getURL: (path) => `chrome-extension://test/${path}`,
      onMessage: { addListener: (listener) => { onMessage = listener; } },
      sendMessage: async () => {},
    },
    tabs: {
      query: async () => [],
      create: async () => ({ id: 901, url: 'chrome-extension://test/scheduled-watch-tab.html' }),
      update: async (_tabId, { url }) => ({ id: 901, status: 'complete', url }),
      get: async () => ({ id: 901, status: 'complete', url: 'https://example.com/news' }),
      remove: async () => {},
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: async () => {
        readStarted();
        await readGate;
        return { result: { value: { url: 'https://example.com/news', text: 'header\nprice: 20' } } };
      },
    },
  };

  await import('../extension/background.js?test=watch-generation-toggle');
  await flush();

  const checkPromise = new Promise((resolve) => {
    onMessage({ type: 'CHECK_SCHEDULES_NOW' }, {}, resolve);
  });
  await readStartedPromise;

  const scheduler = new SchedulerManager();
  await scheduler.setScheduleEnabled('watch-toggle', false, new Date(now + 1000));
  await scheduler.setScheduleEnabled('watch-toggle', true, new Date(now + 2000));
  const [reEnabled] = await scheduler.getShortcuts(new Date(now + 2000));
  const resetTimestamp = reEnabled.schedule.lastRunTimestamp;

  releaseRead();
  await checkPromise;
  await flush();
  await flush();

  const [after] = await scheduler.getShortcuts(new Date(now + 3000));
  assert.deepEqual(notifications, []);
  assert.equal(after.lastDigest, undefined);
  assert.equal(after.schedule.lastRunTimestamp, resetTimestamp);
  assert.equal(after.schedule.watchGeneration, reEnabled.schedule.watchGeneration);
});

test('containsSecretReference checks nested property names', () => {
  assert.equal(containsSecretReference({ fields: [{ '{{secret:pw}}': { type: 'string' } }] }), true);
  assert.equal(containsSecretReference({ fields: [{ '{{city|Seoul}}': { type: 'string' } }] }), false);
});
