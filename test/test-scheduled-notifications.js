import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createScheduledNotifications } from '../extension/scheduled-notifications.js';

function fakeChrome(storedSetting) {
  const store = storedSetting === undefined ? {} : { scheduledNotificationsEnabled: storedSetting };
  const created = [];
  const cleared = [];
  return {
    store,
    created,
    cleared,
    storage: {
      local: {
        async get(keys) {
          const out = {};
          for (const key of [keys].flat()) {
            if (key in store) out[key] = structuredClone(store[key]);
          }
          return out;
        },
        async set(items) {
          Object.assign(store, structuredClone(items));
        },
      },
    },
    tabs: {
      async query() {
        return [{ id: 42 }];
      },
    },
    notifications: {
      async create(id, options) {
        created.push({ id, options });
        return id;
      },
      async clear(id) {
        cleared.push(id);
        return true;
      },
    },
    runtime: {
      getURL: (path) => `chrome-extension://test/${path}`,
    },
  };
}

function makeNotifier(chromeApi, overrides = {}) {
  return createScheduledNotifications({
    chromeApi,
    openSidePanel: async () => true,
    postToReadyPanels: () => false,
    ...overrides,
  });
}

test('pending notification fires once per occurrence and survives restarts', async () => {
  const chromeApi = fakeChrome();
  const item = { id: 'daily', title: '데일리 요약', occurrenceTimestamp: 1000 };

  assert.equal(await makeNotifier(chromeApi).notifyPending(item), true);
  assert.equal(await makeNotifier(chromeApi).notifyPending(item), false);
  assert.equal(await makeNotifier(chromeApi).notifyPending({ ...item, occurrenceTimestamp: 2000 }), true);

  assert.equal(chromeApi.created.length, 2);
});

test('pending notification without an occurrence is ignored', async () => {
  const chromeApi = fakeChrome();
  const notifier = makeNotifier(chromeApi);

  assert.equal(await notifier.notifyPending({ id: 'daily', title: '데일리 요약' }), false);
  assert.equal(chromeApi.created.length, 0);
});

test('pending notification shows only the shortcut title', async () => {
  const chromeApi = fakeChrome();
  const item = {
    id: 'daily',
    title: '데일리 요약',
    prompt: 'SECRET PROMPT BODY',
    occurrenceTimestamp: 1000,
  };

  await makeNotifier(chromeApi).notifyPending(item);

  const [{ options }] = chromeApi.created;
  assert.equal(options.title, '패널을 열면 실행됩니다');
  assert.equal(options.message, '데일리 요약');
  assert.ok(!JSON.stringify(options).includes('SECRET PROMPT BODY'));
});

test('scheduled notifications are enabled by default and respect opt-out', async () => {
  const enabledByDefault = fakeChrome();
  assert.equal(await makeNotifier(enabledByDefault).notifyPending({
    id: 'daily',
    title: '데일리 요약',
    occurrenceTimestamp: 1000,
  }), true);

  const disabled = fakeChrome(false);
  assert.equal(await makeNotifier(disabled).notifyPending({
    id: 'daily',
    title: '데일리 요약',
    occurrenceTimestamp: 1000,
  }), false);
  assert.equal(await makeNotifier(disabled).notifyResult({
    outcome: 'done',
    title: '데일리 요약',
    tabId: 42,
    threadId: 'thread-1',
  }), false);
  assert.equal(disabled.created.length, 0);
});

test('result notifications map each outcome and reject unknown outcomes', async () => {
  const chromeApi = fakeChrome();
  const notifier = makeNotifier(chromeApi);
  const outcomes = ['done', 'error', 'stopped', 'paused'];

  for (const outcome of outcomes) {
    assert.equal(await notifier.notifyResult({ outcome, title: '작업', tabId: 42, threadId: `t-${outcome}` }), true);
  }
  assert.equal(await notifier.notifyResult({ outcome: 'unknown', title: '작업', tabId: 42, threadId: 't' }), false);

  assert.equal(chromeApi.created.length, outcomes.length);
  const titles = new Set(chromeApi.created.map(({ options }) => options.title));
  assert.equal(titles.size, outcomes.length);
  for (const { options } of chromeApi.created) {
    assert.equal(options.message, '작업');
  }
});

test('change-only notifications suppress only unchanged successful results', async () => {
  for (const outcome of ['done', 'error', 'stopped', 'paused']) {
    for (const comparisonStatus of ['changed', 'unchanged', 'unavailable', undefined]) {
      for (const notifyOnChangeOnly of [true, false]) {
        const chromeApi = fakeChrome();
        const notifier = makeNotifier(chromeApi);
        const suppressed = outcome === 'done' && notifyOnChangeOnly && comparisonStatus === 'unchanged';
        assert.equal(await notifier.notifyResult({
          outcome, comparisonStatus, notifyOnChangeOnly, title: '작업', tabId: 42, threadId: 'thread-1',
        }), !suppressed);
        assert.equal(chromeApi.created.length, suppressed ? 0 : 1);
        if (suppressed) {
          assert.equal(chromeApi.store.scheduledNotificationState, undefined);
        } else if (outcome === 'done') {
          assert.equal(chromeApi.created[0].options.title,
            notifyOnChangeOnly && comparisonStatus === 'changed'
              ? '예약 결과가 바뀌었습니다'
              : '예약 작업이 완료되었습니다');
        }
      }
    }
  }
});

test('changed result notifications reuse the saved history click target', async () => {
  const chromeApi = fakeChrome();
  const posted = [];
  const notifier = makeNotifier(chromeApi, {
    postToReadyPanels: (tabId, message) => {
      posted.push({ tabId, message });
      return true;
    },
  });
  await notifier.notifyResult({
    outcome: 'done', notifyOnChangeOnly: true, comparisonStatus: 'changed',
    title: '작업', tabId: 42, threadId: 'changed-thread',
  });
  await notifier.onNotificationClicked(chromeApi.created[0].id);
  assert.deepEqual(posted, [{
    tabId: 42, message: { type: 'OPEN_SCHEDULED_HISTORY', threadId: 'changed-thread' },
  }]);
});

test('result notification does not expose answer or page body', async () => {
  const chromeApi = fakeChrome();
  await makeNotifier(chromeApi).notifyResult({
    outcome: 'done',
    title: '작업',
    tabId: 42,
    threadId: 'thread-1',
    answer: 'PRIVATE ANSWER',
    body: 'PRIVATE PAGE BODY',
  });

  assert.ok(!JSON.stringify(chromeApi.created[0].options).includes('PRIVATE'));
});

test('click opens the owning tab synchronously and delivers history once the panel is ready', async () => {
  const chromeApi = fakeChrome();
  const opened = [];
  const posted = [];
  let panelReady = false;
  const notifier = makeNotifier(chromeApi, {
    openSidePanel: (tabId) => {
      opened.push(tabId);
      return Promise.resolve(true);
    },
    postToReadyPanels: (tabId, message) => {
      if (!panelReady) return false;
      posted.push({ tabId, message });
      return true;
    },
  });

  await notifier.notifyResult({ outcome: 'done', title: '작업', tabId: 42, threadId: 'thread-1' });
  const pending = notifier.onNotificationClicked(chromeApi.created[0].id);
  assert.deepEqual(opened, [42]);
  assert.equal(await pending, true);
  assert.equal(posted.length, 0);

  panelReady = true;
  await notifier.onPanelReady(42);
  assert.deepEqual(posted, [{ tabId: 42, message: { type: 'OPEN_SCHEDULED_HISTORY', threadId: 'thread-1' } }]);

  await notifier.onPanelReady(42);
  assert.equal(posted.length, 1);
});

test('pending click routes to the shortcut list', async () => {
  const chromeApi = fakeChrome();
  const posted = [];
  const notifier = makeNotifier(chromeApi, {
    postToReadyPanels: (tabId, message) => {
      posted.push({ tabId, message });
      return true;
    },
  });

  await notifier.notifyPending({ id: 'daily', title: '데일리 요약', occurrenceTimestamp: 1000 });
  await notifier.onNotificationClicked(chromeApi.created[0].id);

  assert.deepEqual(posted, [{
    tabId: 42,
    message: { type: 'OPEN_SCHEDULED_HISTORY', threadId: null, view: 'shortcuts' },
  }]);
});

test('click for a closed tab drops the navigation target', async () => {
  const chromeApi = fakeChrome();
  const posted = [];
  const notifier = makeNotifier(chromeApi, {
    openSidePanel: async () => false,
    postToReadyPanels: (tabId, message) => {
      posted.push({ tabId, message });
      return true;
    },
  });

  await notifier.notifyResult({ outcome: 'done', title: '작업', tabId: 42, threadId: 'thread-1' });
  assert.equal(await notifier.onNotificationClicked(chromeApi.created[0].id), false);
  await notifier.onPanelReady(42);

  assert.equal(posted.length, 0);
  assert.deepEqual(chromeApi.store.scheduledNotificationState.navigations, {});
});

test('result notification without a tab id opens the active tab and delivers history on click', async () => {
  const chromeApi = fakeChrome();
  const opened = [];
  const posted = [];
  const notifier = makeNotifier(chromeApi, {
    openSidePanel: (tabId) => {
      opened.push(tabId);
      return Promise.resolve(true);
    },
    postToReadyPanels: (tabId, message) => {
      posted.push({ tabId, message });
      return true;
    },
  });

  await notifier.notifyResult({ outcome: 'error', title: '비밀 로그인', tabId: null, threadId: 'thread-1' });
  const pending = notifier.onNotificationClicked(chromeApi.created[0].id);
  assert.deepEqual(opened, [42]);
  assert.equal(await pending, true);
  assert.deepEqual(posted, [{ tabId: 42, message: { type: 'OPEN_SCHEDULED_HISTORY', threadId: 'thread-1' } }]);
});

test('result notification created with no active tab resolves the active tab when clicked', async () => {
  const chromeApi = fakeChrome();
  let activeTabs = [];
  chromeApi.tabs.query = async () => activeTabs;
  const opened = [];
  const posted = [];
  const notifier = makeNotifier(chromeApi, {
    openSidePanel: (tabId) => {
      opened.push(tabId);
      return Promise.resolve(true);
    },
    postToReadyPanels: (tabId, message) => {
      posted.push({ tabId, message });
      return true;
    },
  });

  await notifier.notifyResult({ outcome: 'error', title: '비밀 로그인', tabId: null, threadId: null });
  activeTabs = [{ id: 7 }];
  assert.equal(await notifier.onNotificationClicked(chromeApi.created[0].id), true);
  assert.deepEqual(opened, [7]);
  assert.deepEqual(posted, [{ tabId: 7, message: { type: 'OPEN_SCHEDULED_HISTORY', threadId: null } }]);
});

test('click without any active tab opens nothing', async () => {
  const chromeApi = fakeChrome();
  chromeApi.tabs.query = async () => [];
  const opened = [];
  const notifier = makeNotifier(chromeApi, {
    openSidePanel: (tabId) => {
      opened.push(tabId);
      return Promise.resolve(true);
    },
  });

  await notifier.notifyResult({ outcome: 'error', title: '작업', tabId: null, threadId: 'thread-1' });
  assert.equal(await notifier.onNotificationClicked(chromeApi.created[0].id), false);
  assert.deepEqual(opened, []);
  assert.deepEqual(chromeApi.store.scheduledNotificationState.navigations, {});
});

test('closing a tab removes its pending navigation', async () => {
  const chromeApi = fakeChrome();
  const posted = [];
  const notifier = makeNotifier(chromeApi, {
    postToReadyPanels: (tabId, message) => {
      posted.push({ tabId, message });
      return false;
    },
  });

  await notifier.notifyResult({ outcome: 'done', title: '작업', tabId: 42, threadId: 'thread-1' });
  await notifier.onNotificationClicked(chromeApi.created[0].id);
  await notifier.onTabRemoved(42);
  await notifier.onPanelReady(42);

  assert.equal(posted.length, 1);
  assert.deepEqual(chromeApi.store.scheduledNotificationState.navigations, {});
});

test('notification API failures never reject', async () => {
  const chromeApi = fakeChrome();
  chromeApi.notifications.create = async () => {
    throw new Error('notifications unavailable');
  };
  const notifier = makeNotifier(chromeApi);

  assert.equal(await notifier.notifyPending({ id: 'daily', title: '데일리 요약', occurrenceTimestamp: 1000 }), false);
  assert.equal(await notifier.notifyResult({ outcome: 'done', title: '작업', tabId: 42, threadId: 't' }), false);
});
