import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SchedulerManager } from '../extension/agent/scheduler.js';
import { createScheduledDispatcher, createScheduledRunner } from '../extension/scheduled-runner.js';

const flush = () => new Promise((resolve) => setImmediate(resolve));

function event() {
  const listeners = new Set();
  return {
    addListener: (fn) => listeners.add(fn),
    removeListener: (fn) => listeners.delete(fn),
    emit: (value) => { for (const fn of [...listeners]) fn(value); },
  };
}

function panel(handle) {
  const port = { onMessage: event(), onDisconnect: event() };
  port.postMessage = (message) => handle(message, (response) => port.onMessage.emit({
    type: 'SCHEDULED_RUN_RESPONSE', shortcutId: message.shortcut.id, ...response,
  }));
  return port;
}

for (const transport of ['port', 'sendMessage']) {
  test(`${transport}: acceptance after timeout records the occurrence without a second execution`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const previous = globalThis.chrome;
    let store = {};
    globalThis.chrome = { storage: { local: {
      get: async () => structuredClone(store),
      set: async (items) => { store = { ...store, ...structuredClone(items) }; },
    } } };
    try {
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
        submit: async (_prompt, options) => {
          submitCalls += 1;
          await new Promise((resolve) => { start = resolve; });
          options.onStarted();
          await new Promise((resolve) => { finish = resolve; });
        },
      });
      const dispatcher = createScheduledDispatcher({
        timeoutMs: 10000,
        onAccepted: (item) => scheduler.markExecuted(item.id, now),
        sendMessage: (message, reply) => runner.run(message.shortcut, reply),
      });
      let fallbackCalls = 0;
      if (transport === 'port') {
        dispatcher.addPanel(panel((message, reply) => runner.run(message.shortcut, reply)));
        dispatcher.addPanel(panel((_message, reply) => {
          fallbackCalls += 1;
          reply({ accepted: true });
        }));
      }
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
      t.mock.timers.tick(1000);
      start();
      await flush();
      finish();
      await flush();
      assert.equal(runner.runningIds.size, 0);
      assert.deepEqual(await scheduler.checkDueSchedules(now), []);
      await tick();
      assert.equal(submitCalls, 1);
      assert.equal(fallbackCalls, 0);
      assert.deepEqual((await scheduler.checkDueSchedules(new Date(2026, 10, 7, 9, 0))).map((item) => item.id), ['news']);
    } finally {
      globalThis.chrome = previous;
    }
  });
}

test('a late refusal releases the pending reservation and permits a retry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let reply;
  let sends = 0;
  const dispatcher = createScheduledDispatcher({ timeoutMs: 10 });
  dispatcher.addPanel(panel((_message, respond) => { sends += 1; reply = respond; }));
  const item = { id: 'retry', prompt: 'run' };
  const first = dispatcher.dispatch(item);
  t.mock.timers.tick(10);
  assert.equal(await first, false);
  assert.equal(await dispatcher.dispatch(item), false);
  assert.equal(sends, 1);
  reply({ accepted: false });
  const retry = dispatcher.dispatch(item);
  reply({ accepted: true });
  assert.equal(await retry, true);
  assert.equal(sends, 2);
});

test('disconnect after timeout releases the reservation for another panel', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dispatcher = createScheduledDispatcher({ timeoutMs: 10 });
  const stalled = panel(() => {});
  dispatcher.addPanel(stalled);
  dispatcher.addPanel(panel((_message, reply) => reply({ accepted: true })));
  const item = { id: 'disconnect', prompt: 'run' };
  const first = dispatcher.dispatch(item);
  t.mock.timers.tick(10);
  assert.equal(await first, false);
  stalled.onDisconnect.emit();
  assert.equal(await dispatcher.dispatch(item), true);
});

test('explicit refusal falls back, but acceptance stays reserved until recording finishes', async () => {
  let recorded;
  let accepts = 0;
  const dispatcher = createScheduledDispatcher({
    onAccepted: () => new Promise((resolve) => { recorded = resolve; }),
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
    dispatcher.addPanel(panel((_message, reply) => reply({ accepted: true })));
    const item = { id: 'fail-record', prompt: 'run' };
    await assert.rejects(async () => dispatcher.dispatch(item), /quota exceeded/);
    assert.equal(await dispatcher.dispatch(item), false);
    assert.equal(warnings.some((msg) => msg.includes('quota exceeded')), true);
  } finally {
    console.warn = originalWarn;
  }
});

test('recording failure after timeout logs a warning and retains the pending reservation', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    let reply;
    const dispatcher = createScheduledDispatcher({
      timeoutMs: 10,
      onAccepted: async () => {
        throw new Error('quota exceeded late');
      },
    });
    dispatcher.addPanel(panel((_message, respond) => { reply = respond; }));
    const item = { id: 'fail-late-record', prompt: 'run' };
    const first = dispatcher.dispatch(item);
    t.mock.timers.tick(10);
    assert.equal(await first, false);
    assert.equal(await dispatcher.dispatch(item), false);
    reply({ accepted: true });
    await flush();
    assert.equal(await dispatcher.dispatch(item), false);
    assert.equal(warnings.some((msg) => msg.includes('quota exceeded late')), true);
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
