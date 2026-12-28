import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createScheduledNotifications, interactiveNotificationDecision, INTERACTIVE_NOTIFY_MIN_DURATION_MS } from '../extension/schedule/scheduled-notifications.js';
import { LIMIT_OUTCOME } from '../extension/shared/limit-outcomes.js';

function fakeChrome(storedSetting) {
  const store = storedSetting === undefined ? {} : { scheduledNotificationsEnabled: storedSetting };
  const created = [];
  const cleared = [];
  const api = {
    store,
    created,
    cleared,
    foreground: [],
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
        async remove(key) {
          delete store[key];
        },
      },
    },
    tabs: {
      async query() {
        return [{ id: 42 }];
      },
      async update(tabId, changes) {
        api.foreground.push(['tab', tabId, changes]);
        return { windowId: tabId === 7 ? 3 : 8 };
      },
    },
    windows: {
      async update(windowId, changes) {
        api.foreground.push(['window', windowId, changes]);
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
  return api;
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

test('101 pending schedules notify once across repeated checks and a worker restart', async () => {
  const chromeApi = fakeChrome();
  const items = Array.from({ length: 101 }, (_, i) => ({
    id: `shortcut-${i}`, title: `예약 ${i}`, occurrenceTimestamp: 1000,
  }));
  const check = async (notifier, pending) => {
    await notifier.prunePending(new Map(pending.map((item) => [item.id, item.occurrenceTimestamp])));
    for (const item of pending) await notifier.notifyPending(item);
  };
  const notifier = makeNotifier(chromeApi);
  await check(notifier, items);
  await check(notifier, items);
  const restarted = makeNotifier(chromeApi);
  await check(restarted, items);
  assert.deepEqual(chromeApi.created.map(({ options }) => options.message), items.map(({ title }) => title));

  const [removed, previous, ...unchanged] = items;
  const next = { ...previous, occurrenceTimestamp: 2000 };
  await check(restarted, [next, ...unchanged]);
  const pending = chromeApi.store.scheduledNotificationState.pending;
  assert.equal(Object.hasOwn(pending, removed.id), false);
  assert.equal(pending[next.id].occurrenceTimestamp, next.occurrenceTimestamp);
  assert.deepEqual(chromeApi.created.slice(items.length).map(({ options }) => options.message), [next.title]);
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

test('an interrupted scheduled run is reported even when result notifications are disabled', async () => {
  const chromeApi = fakeChrome(false);
  const notifier = makeNotifier(chromeApi);

  assert.equal(await notifier.notifyInterrupted({ id: 'daily', title: '데일리 요약' }), true);
  assert.equal(chromeApi.created.length, 1);
  assert.equal(chromeApi.created[0].options.title, '예약 실행 결과를 확인해 주세요');
  assert.match(chromeApi.created[0].options.message, /자동으로 다시 실행하지 않았습니다/);
});

test('result notifications map each outcome and reject unknown outcomes', async () => {
  const chromeApi = fakeChrome();
  const notifier = makeNotifier(chromeApi);
  const outcomes = ['done', 'error', 'stopped', 'paused', 'changed', 'needs_confirm'];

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

test('watch errors show a safe reason without exposing arbitrary details', async () => {
  const chromeApi = fakeChrome();
  const notifier = makeNotifier(chromeApi);
  for (const watchReason of ['timeout', 'redirect', 'unreadable', 'number_lte', 'number_gte', 'secret page text']) {
    await notifier.notifyResult({ outcome: 'error', title: '작업', tabId: 42, watchReason });
  }
  assert.deepEqual(chromeApi.created.map(({ options }) => options.message), [
    '작업 · 페이지 로딩 시간 초과',
    '작업 · 등록한 사이트와 다른 주소로 이동',
    '작업 · 페이지 본문 읽기 실패',
    '작업 · 감시 대상에서 숫자를 읽지 못해 기준 이하인지 확인할 수 없습니다',
    '작업 · 감시 대상에서 숫자를 읽지 못해 기준 이상인지 확인할 수 없습니다',
    '작업',
  ]);
});

test('change-only notifications suppress only unchanged successful results', async () => {
  for (const outcome of ['done', 'error', 'stopped', 'paused', 'needs_confirm']) {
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
    tabId: 42, message: { type: 'OPEN_SCHEDULED_HISTORY', threadId: 'changed-thread', historyNotice: 'missing' },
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

test('history save failure stays visible and opens the failure notice even if local storage is full', async () => {
  const chromeApi = fakeChrome();
  chromeApi.storage.session = fakeChrome().storage.local;
  const setLocal = chromeApi.storage.local.set;
  chromeApi.storage.local.set = async () => { throw new Error('QuotaExceededError'); };
  await makeNotifier(chromeApi).notifyResult({
    outcome: 'done', title: '작업', tabId: 42, threadId: null, historyNotice: 'save_failed',
    notifyOnChangeOnly: true, comparisonStatus: 'unavailable',
  });
  const [{ id, options }] = chromeApi.created;
  assert.equal(options.title, '예약 작업이 완료되었습니다');
  assert.equal(options.message, '작업 · 실행 결과를 기록에 저장하지 못했습니다');

  assert.equal(await makeNotifier(chromeApi).onNotificationClicked(id), true);
  chromeApi.storage.local.set = setLocal;
  const posted = [];
  const notifier = makeNotifier(chromeApi, {
    postToReadyPanels: (tabId, message) => {
      posted.push({ tabId, message });
      return true;
    },
  });
  await notifier.onPanelReady(42);
  assert.deepEqual(posted, [{
    tabId: 42, message: { type: 'OPEN_SCHEDULED_HISTORY', threadId: null, historyNotice: 'save_failed' },
  }]);
  await notifier.onPanelReady(42);
  assert.equal(posted.length, 1);
});

test('a run without history does not claim that saving failed', async () => {
  const chromeApi = fakeChrome();
  const posted = [];
  const notifier = makeNotifier(chromeApi, {
    postToReadyPanels: (_tabId, message) => {
      posted.push(message);
      return true;
    },
  });
  await notifier.notifyResult({ outcome: 'done', title: '작업', tabId: 42, historyNotice: 'not_saved' });
  assert.equal(chromeApi.created[0].options.message, '작업');
  await notifier.onNotificationClicked(chromeApi.created[0].id);
  assert.deepEqual(posted, [{ type: 'OPEN_SCHEDULED_HISTORY', threadId: null, historyNotice: 'not_saved' }]);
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
  assert.deepEqual(chromeApi.foreground, [['tab', 42, { active: true }], ['window', 8, { focused: true }]]);
  assert.equal(posted.length, 0);

  panelReady = true;
  await notifier.onPanelReady(42);
  assert.deepEqual(posted, [{
    tabId: 42, message: { type: 'OPEN_SCHEDULED_HISTORY', threadId: 'thread-1', historyNotice: 'missing' },
  }]);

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
  assert.equal(await notifier.onNotificationClicked(chromeApi.created[0].id), true);
  assert.deepEqual(chromeApi.foreground, [['tab', 42, { active: true }], ['window', 8, { focused: true }]]);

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

test('result notification without a tab id opens the active tab synchronously and delivers history on click', async () => {
  const chromeApi = fakeChrome();
  const queries = [];
  chromeApi.tabs.query = async (queryInfo) => {
    queries.push(queryInfo);
    return queryInfo?.active && queryInfo?.lastFocusedWindow ? [{ id: 42 }] : [];
  };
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
  const pending = notifier.onNotificationClicked(chromeApi.created[0].id);
  assert.deepEqual(opened, [42]);
  assert.equal(await pending, true);
  assert.deepEqual(queries, [{ active: true, lastFocusedWindow: true }]);
  assert.deepEqual(posted, [{
    tabId: 42, message: { type: 'OPEN_SCHEDULED_HISTORY', threadId: null, historyNotice: 'missing' },
  }]);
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

test('watch notifications take each result to its accepting window without history navigation', async () => {
  const chromeApi = fakeChrome();
  const windows = new Map([[7, 1], [42, 2]]);
  const focused = [];
  const opened = [];
  const posted = [];
  chromeApi.tabs.get = async (id) => ({ id, windowId: windows.get(id) });
  chromeApi.tabs.update = async (id, { active }) => {
    assert.equal(active, true);
    return chromeApi.tabs.get(id);
  };
  chromeApi.windows = { update: async (id, { focused: value }) => { if (value) focused.push(id); } };
  const overrides = {
    openSidePanel: async (id) => { opened.push(id); return true; },
    postToReadyPanels: (tabId, message) => { posted.push({ tabId, message }); return true; },
  };
  const notifier = makeNotifier(chromeApi, overrides);
  assert.equal(await notifier.notifyResult({ watchCheck: true, shortcutId: 'first', title: '가격', outcome: 'changed', tabId: 7 }), true);
  assert.equal(await notifier.notifyResult({ watchCheck: true, shortcutId: 'second', title: '재고', outcome: 'error', watchReason: 'timeout', tabId: 42 }), true);
  const restarted = makeNotifier(chromeApi, overrides);
  for (const { id } of chromeApi.created) assert.equal(await restarted.onNotificationClicked(id), true);
  assert.deepEqual(opened, [7, 42]);
  assert.deepEqual(focused, [1, 2]);
  assert.deepEqual(posted, [
    { tabId: 7, message: { type: 'OPEN_SCHEDULED_WATCH', watchResult: { shortcutId: 'first', shortcutTitle: '가격', text: '내용이 바뀌었습니다' } } },
    { tabId: 42, message: { type: 'OPEN_SCHEDULED_WATCH', watchResult: { shortcutId: 'second', shortcutTitle: '재고', text: '페이지 감시 확인에 실패했습니다 · 페이지 로딩 시간 초과' } } },
  ]);
});
test('a background watch notification without a tab opens the active tab when clicked', async () => {
  const chromeApi = fakeChrome();
  let activeTab = 7;
  const queries = [];
  const opened = [];
  const posted = [];
  const focused = [];
  chromeApi.tabs.query = async (queryInfo) => {
    queries.push(queryInfo);
    return activeTab == null ? [] : [{ id: activeTab }];
  };
  chromeApi.tabs.get = async (id) => ({ id, windowId: 9 });
  chromeApi.tabs.update = async (id, { active }) => {
    assert.equal(active, true);
    return { id, windowId: 9 };
  };
  chromeApi.windows = { update: async (id, { focused: value }) => { if (value) focused.push(id); } };
  const notifier = makeNotifier(chromeApi, {
    openSidePanel: async (id) => { opened.push(id); return true; },
    postToReadyPanels: (tabId, message) => { posted.push({ tabId, message }); return true; },
  });

  assert.equal(await notifier.notifyResult({
    watchCheck: true, shortcutId: 'watch', title: '가격', outcome: 'changed', tabId: null,
  }), true);
  assert.deepEqual(queries, []);
  assert.match(chromeApi.created[0].id, /^agy-scheduled:0:/);
  activeTab = 88;
  assert.equal(await notifier.onNotificationClicked(chromeApi.created[0].id), true);
  assert.deepEqual(queries, [{ active: true, lastFocusedWindow: true }]);
  assert.deepEqual(opened, [88]);
  assert.deepEqual(focused, [9]);
  assert.deepEqual(posted, [{
    tabId: 88,
    message: { type: 'OPEN_SCHEDULED_WATCH', watchResult: { shortcutId: 'watch', shortcutTitle: '가격', text: '내용이 바뀌었습니다' } },
  }]);
});

test('closing the accepting tab clears only its watch notifications and suppresses late results', async () => {
  const chromeApi = fakeChrome();
  const tabs = new Set([7, 42]);
  chromeApi.tabs.get = async (id) => {
    if (!tabs.has(id)) throw new Error('tab closed');
    return { id };
  };
  const notifier = makeNotifier(chromeApi);
  const watch = { watchCheck: true, shortcutId: 'watch', outcome: 'changed', tabId: 7 };
  await notifier.notifyResult(watch);
  await notifier.notifyResult({ ...watch, tabId: 42 });
  await notifier.notifyResult({ outcome: 'done', tabId: 7, threadId: 'saved' });
  const [closed, other, history] = chromeApi.created.map(({ id }) => id);
  tabs.delete(7);
  await notifier.onTabRemoved(7);
  assert.deepEqual(chromeApi.cleared, [closed]);
  assert.equal(await notifier.notifyResult(watch), false);
  assert.equal(await notifier.onNotificationClicked(closed), false);
  assert.deepEqual(Object.keys(chromeApi.store.scheduledNotificationState.clickTargets), [other, history]);
});

test('notification API failures never reject', async () => {
  const chromeApi = fakeChrome();
  chromeApi.notifications.create = async () => {
    throw new Error('notifications unavailable');
  };
  const notifier = makeNotifier(chromeApi);

  assert.equal(await notifier.notifyPending({ id: 'daily', title: '데일리 요약', occurrenceTimestamp: 1000 }), false);
  assert.equal(await notifier.notifyResult({ outcome: 'done', title: '작업', tabId: 42, threadId: 't' }), false);
  chromeApi.store.interactiveNotificationsEnabled = true;
  assert.equal(await notifier.notifyInteractiveResult({
    outcome: 'done', panelVisible: false, durationMs: INTERACTIVE_NOTIFY_MIN_DURATION_MS, tabId: 42,
  }), false);
});

function interactiveChrome() {
  const chromeApi = fakeChrome();
  chromeApi.store.interactiveNotificationsEnabled = true;
  return chromeApi;
}

test('interactive notification decision stays quiet unless opted in, hidden, and long enough', () => {
  const base = {
    enabled: true,
    panelVisible: false,
    durationMs: INTERACTIVE_NOTIFY_MIN_DURATION_MS,
    outcome: 'done',
  };
  assert.equal(interactiveNotificationDecision(base).outcome, 'done');
  assert.equal(interactiveNotificationDecision({ ...base, enabled: false }), null);
  assert.equal(interactiveNotificationDecision({ ...base, enabled: undefined }), null);
  assert.equal(interactiveNotificationDecision({ ...base, panelVisible: true }), null);
  assert.equal(interactiveNotificationDecision({ ...base, panelVisible: undefined }), null);
  assert.equal(interactiveNotificationDecision({ ...base, durationMs: INTERACTIVE_NOTIFY_MIN_DURATION_MS - 1 }), null);
  assert.equal(interactiveNotificationDecision({ ...base, durationMs: Number.NaN }), null);
  assert.equal(interactiveNotificationDecision({ ...base, outcome: 'changed' }), null);
  assert.equal(interactiveNotificationDecision({ ...base, outcome: 'needs_confirm', durationMs: 0 }).outcome, 'needs_confirm');
  assert.deepEqual(interactiveNotificationDecision({
    enabled: true, panelVisible: false, waiting: true, durationMs: 0, outcome: 'done',
  }), {
    outcome: 'needs_confirm', view: 'chat', waiting: true,
  });
});

test('interactive notifications are off by default and ignore scheduled opt-out', async () => {
  const chromeApi = fakeChrome();
  assert.equal(await makeNotifier(chromeApi).notifyInteractiveResult({
    outcome: 'done', panelVisible: false, durationMs: INTERACTIVE_NOTIFY_MIN_DURATION_MS, tabId: 42, threadId: 't',
  }), false);

  const scheduledOff = fakeChrome(false);
  scheduledOff.store.interactiveNotificationsEnabled = true;
  const notifier = makeNotifier(scheduledOff);
  assert.equal(await notifier.notifyResult({ outcome: 'done', title: '작업', tabId: 42, threadId: 't' }), false);
  assert.equal(await notifier.notifyInteractiveResult({
    outcome: 'done',
    panelVisible: false,
    durationMs: INTERACTIVE_NOTIFY_MIN_DURATION_MS,
    tabId: 42,
    threadId: 't',
    title: 'SECRET GOAL',
    answer: 'SECRET ANSWER',
    goal: 'SECRET GOAL',
  }), true);
  assert.equal(scheduledOff.created.length, 1);
  assert.equal(scheduledOff.created[0].options.title, '대화형 실행이 완료되었습니다');
  assert.equal(scheduledOff.created[0].options.message, '알림을 누르면 기록을 열어요');
  assert.ok(!JSON.stringify(scheduledOff.created[0].options).includes('SECRET'));
});

test('interactive result notifications map outcomes and skip a visible panel or a short run', async () => {
  const chromeApi = interactiveChrome();
  const notifier = makeNotifier(chromeApi);
  const outcomes = ['done', 'error', 'stopped', 'paused', 'needs_confirm'];
  for (const outcome of outcomes) {
    assert.equal(await notifier.notifyInteractiveResult({
      outcome,
      panelVisible: false,
      durationMs: outcome === 'needs_confirm' ? 0 : INTERACTIVE_NOTIFY_MIN_DURATION_MS,
      tabId: 42,
      threadId: `t-${outcome}`,
      title: 'page body must not appear',
    }), true);
  }
  assert.equal(await notifier.notifyInteractiveResult({
    outcome: 'done', panelVisible: true, durationMs: INTERACTIVE_NOTIFY_MIN_DURATION_MS, tabId: 42,
  }), false);
  assert.equal(await notifier.notifyInteractiveResult({
    outcome: 'done', panelVisible: false, durationMs: INTERACTIVE_NOTIFY_MIN_DURATION_MS - 1, tabId: 42,
  }), false);
  assert.equal(await notifier.notifyInteractiveResult({
    outcome: 'unknown', panelVisible: false, durationMs: INTERACTIVE_NOTIFY_MIN_DURATION_MS, tabId: 42,
  }), false);
  assert.equal(chromeApi.created.length, outcomes.length);
  assert.equal(new Set(chromeApi.created.map(({ options }) => options.title)).size, outcomes.length);
  for (const { options } of chromeApi.created) {
    assert.equal(options.message, '알림을 누르면 기록을 열어요');
    assert.ok(!JSON.stringify(options).includes('page body'));
  }
});

test('interactive completion click reuses the history target', async () => {
  const chromeApi = interactiveChrome();
  const posted = [];
  const notifier = makeNotifier(chromeApi, {
    postToReadyPanels: (tabId, message) => {
      posted.push({ tabId, message });
      return true;
    },
  });
  await notifier.notifyInteractiveResult({
    outcome: 'error',
    panelVisible: false,
    durationMs: INTERACTIVE_NOTIFY_MIN_DURATION_MS,
    tabId: 7,
    threadId: 'thread-9',
    answer: 'PRIVATE',
  });
  assert.equal(await notifier.onNotificationClicked(chromeApi.created[0].id), true);
  assert.deepEqual(chromeApi.foreground, [['tab', 7, { active: true }], ['window', 3, { focused: true }]]);
  assert.equal(chromeApi.created[0].options.title, '대화형 실행에 오류가 발생했습니다');
  assert.ok(!JSON.stringify(chromeApi.created[0].options).includes('PRIVATE'));
  assert.deepEqual(posted, [{
    tabId: 7, message: { type: 'OPEN_SCHEDULED_HISTORY', threadId: 'thread-9' },
  }]);
});

test('interactive waiting notification opens the panel without a history thread', async () => {
  const chromeApi = interactiveChrome();
  const posted = [];
  const notifier = makeNotifier(chromeApi, {
    postToReadyPanels: (tabId, message) => {
      posted.push({ tabId, message });
      return true;
    },
  });
  assert.equal(await notifier.notifyInteractiveResult({
    outcome: 'done',
    waiting: true,
    panelVisible: false,
    durationMs: 0,
    tabId: 42,
    threadId: 'live-thread',
    confirmationId: 'live-confirmation',
    goal: 'do not leak',
    title: 'do not leak',
  }), true);
  assert.equal(chromeApi.created[0].options.title, '대화형 실행에 확인이 필요합니다');
  assert.equal(chromeApi.created[0].options.message, '패널에서 확인을 기다리고 있어요');
  assert.ok(!JSON.stringify(chromeApi.created[0].options).includes('do not leak'));
  assert.equal(await notifier.onNotificationClicked(chromeApi.created[0].id), true);
  assert.deepEqual(chromeApi.foreground, [['tab', 42, { active: true }], ['window', 8, { focused: true }]]);
  assert.deepEqual(posted, [{
    tabId: 42,
    message: { type: 'OPEN_SCHEDULED_HISTORY', threadId: null, view: 'chat', confirmationId: 'live-confirmation' },
  }]);
});

test('resolving a confirmation while Chrome is still creating its notification clears only that card', async () => {
  const chromeApi = interactiveChrome();
  const notifier = makeNotifier(chromeApi);
  const waiting = { waiting: true, panelVisible: false, tabId: 42 };
  await notifier.notifyInteractiveResult({ ...waiting, confirmationId: 'other-card' });
  await notifier.notifyResult({ outcome: 'done', tabId: 42, threadId: 'history' });

  const create = chromeApi.notifications.create;
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  chromeApi.notifications.create = async (id, options) => {
    started.resolve(id);
    await release.promise;
    return create(id, options);
  };

  const publishing = notifier.notifyInteractiveResult({ ...waiting, confirmationId: 'resolved-card' });
  const resolvedId = await started.promise;
  const clearing = notifier.clearConfirmation('resolved-card');
  release.resolve();
  assert.equal(await publishing, true);
  assert.equal(await clearing, true);
  assert.deepEqual(chromeApi.cleared, [resolvedId]);
  assert.deepEqual(Object.keys(chromeApi.store.scheduledNotificationState.clickTargets),
    chromeApi.created.slice(0, 2).map(({ id }) => id));
  assert.equal(await notifier.onNotificationClicked(resolvedId), false);
});

test('resolving a confirmation before the panel is ready drops its queued navigation', async () => {
  const chromeApi = interactiveChrome();
  const notifier = makeNotifier(chromeApi);
  await notifier.notifyInteractiveResult({ waiting: true, panelVisible: false, tabId: 42, confirmationId: 'card' });
  const [{ id }] = chromeApi.created;
  assert.equal(await notifier.onNotificationClicked(id), true);
  assert.equal(await notifier.clearConfirmation('card'), true);
  const ready = makeNotifier(chromeApi, {
    postToReadyPanels: () => assert.fail('should not navigate to the resolved card'),
  });
  assert.equal(await ready.onPanelReady(42), false);
  assert.deepEqual(chromeApi.cleared, [id]);
});

test('overflow clears evicted Chrome notifications without breaking the remaining destinations', async () => {
  const chromeApi = interactiveChrome();
  const posted = [];
  const notifier = makeNotifier(chromeApi, {
    now: () => 1000,
    postToReadyPanels: (tabId, message) => {
      posted.push({ tabId, message });
      return true;
    },
  });
  const older = { id: 'older', occurrenceTimestamp: 1000 };
  await notifier.notifyPending(older);
  await notifier.notifyResult({ outcome: 'done', tabId: 42, threadId: 'evicted' });
  for (let i = 0; i < 47; i++) {
    await notifier.notifyResult({ outcome: 'done', tabId: 42, threadId: `history-${i}` });
  }
  await notifier.notifyResult({ outcome: 'done', tabId: 42, threadId: 'kept' });
  await notifier.notifyPending({ id: 'newer', occurrenceTimestamp: 1000 });
  await notifier.notifyInteractiveResult({ waiting: true, panelVisible: false, tabId: 42, confirmationId: 'card' });

  const ids = chromeApi.created.map(({ id }) => id);
  assert.deepEqual(chromeApi.cleared, ids.slice(0, 2));
  assert.deepEqual(Object.keys(chromeApi.store.scheduledNotificationState.clickTargets), ids.slice(2));
  assert.equal(await notifier.notifyPending(older), false);
  assert.equal(await notifier.clearPending(older.id, older.occurrenceTimestamp), true);
  assert.deepEqual(chromeApi.cleared, ids.slice(0, 2));

  for (const id of ids.slice(-3)) assert.equal(await notifier.onNotificationClicked(id), true);
  assert.deepEqual(posted, [
    { tabId: 42, message: { type: 'OPEN_SCHEDULED_HISTORY', threadId: 'kept', historyNotice: 'missing' } },
    { tabId: 42, message: { type: 'OPEN_SCHEDULED_HISTORY', threadId: null, view: 'shortcuts' } },
    { tabId: 42, message: { type: 'OPEN_SCHEDULED_HISTORY', threadId: null, view: 'chat', confirmationId: 'card' } },
  ]);
});

test('prunePending clears removed occurrence notification and click target while keeping other pending and same-tab result notifications', async () => {
  const chromeApi = fakeChrome();
  const posted = [];
  const notifier = makeNotifier(chromeApi, {
    postToReadyPanels: (tabId, message) => {
      posted.push({ tabId, message });
      return true;
    },
  });

  await notifier.notifyPending({ id: 'first', title: '첫 번째 예약', occurrenceTimestamp: 1000 });
  await notifier.notifyPending({ id: 'second', title: '두 번째 예약', occurrenceTimestamp: 2000 });
  await notifier.notifyResult({ outcome: 'done', title: '완료된 예약', tabId: 42, threadId: 'thread-done' });

  const [pendingFirstId, pendingSecondId, resultId] = chromeApi.created.map(({ id }) => id);
  assert.equal(await notifier.prunePending(new Map([['second', 2000]])), true);

  assert.deepEqual(chromeApi.cleared, [pendingFirstId]);
  assert.deepEqual(Object.keys(chromeApi.store.scheduledNotificationState.clickTargets), [pendingSecondId, resultId]);
  assert.equal(await notifier.onNotificationClicked(pendingFirstId), false);
  assert.equal(posted.length, 0);

  assert.equal(await notifier.onNotificationClicked(pendingSecondId), true);
  assert.equal(await notifier.onNotificationClicked(resultId), true);
  assert.deepEqual(posted, [
    { tabId: 42, message: { type: 'OPEN_SCHEDULED_HISTORY', threadId: null, view: 'shortcuts' } },
    { tabId: 42, message: { type: 'OPEN_SCHEDULED_HISTORY', threadId: 'thread-done', historyNotice: 'missing' } },
  ]);
});

test('clearPending removes only the accepted occurrence notification and click target', async () => {
  const chromeApi = fakeChrome();
  const posted = [];
  const notifier = makeNotifier(chromeApi, {
    postToReadyPanels: (tabId, message) => {
      posted.push({ tabId, message });
      return true;
    },
  });

  await notifier.notifyPending({ id: 'accepted', title: '수락된 예약', occurrenceTimestamp: 1000 });
  await notifier.notifyPending({ id: 'other', title: '다른 예약', occurrenceTimestamp: 2000 });
  await notifier.notifyResult({ outcome: 'done', title: '완료 알림', tabId: 42, threadId: 'thread-1' });

  const [acceptedId, otherId, resultId] = chromeApi.created.map(({ id }) => id);
  assert.equal(await notifier.clearPending('accepted', 9999), false);
  assert.equal(await notifier.clearPending('missing', 1000), false);
  assert.deepEqual(chromeApi.cleared, []);

  assert.equal(await notifier.clearPending('accepted', 1000), true);
  assert.deepEqual(chromeApi.cleared, [acceptedId]);
  assert.deepEqual(Object.keys(chromeApi.store.scheduledNotificationState.clickTargets), [otherId, resultId]);
  assert.equal(Object.hasOwn(chromeApi.store.scheduledNotificationState.pending, 'accepted'), false);
  assert.equal(await notifier.onNotificationClicked(acceptedId), false);
  assert.equal(posted.length, 0);
});

test('notifyPending replacing an occurrence clears the superseded notification and click target', async () => {
  const chromeApi = fakeChrome();
  const notifier = makeNotifier(chromeApi);

  await notifier.notifyPending({ id: 'daily', title: '데일리 요약', occurrenceTimestamp: 1000 });
  const firstId = chromeApi.created[0].id;
  await notifier.notifyPending({ id: 'daily', title: '데일리 요약', occurrenceTimestamp: 2000 });
  const secondId = chromeApi.created[1].id;

  assert.deepEqual(chromeApi.cleared, [firstId]);
  assert.deepEqual(Object.keys(chromeApi.store.scheduledNotificationState.clickTargets), [secondId]);
  assert.equal(chromeApi.store.scheduledNotificationState.pending.daily.notificationId, secondId);
});

test('clicking a pending notification does not clear it twice when pruned later', async () => {
  const chromeApi = fakeChrome();
  const notifier = makeNotifier(chromeApi);

  await notifier.notifyPending({ id: 'daily', title: '데일리 요약', occurrenceTimestamp: 1000 });
  const pendingId = chromeApi.created[0].id;

  assert.equal(await notifier.onNotificationClicked(pendingId), true);
  assert.equal(await notifier.prunePending(new Map()), true);
  assert.deepEqual(chromeApi.cleared, [pendingId]);
  assert.deepEqual(chromeApi.store.scheduledNotificationState.pending, {});
});

test('legacy pending entries without notificationId keep their notifications and click targets when dropped', async () => {
  const chromeApi = fakeChrome();
  chromeApi.store.scheduledNotificationState = {
    clickTargets: {
      'agy-scheduled:42:legacy': { threadId: null, view: 'shortcuts', createdAt: 1000 },
      'agy-scheduled:42:interrupted': { threadId: null, view: 'shortcuts', createdAt: 1500 },
      'agy-scheduled:42:done': { threadId: 'thread-1', view: null, historyNotice: 'missing', createdAt: 2000 },
    },
    navigations: {},
    pending: { legacy: { occurrenceTimestamp: 1000 }, other: { occurrenceTimestamp: 3000 } },
  };
  const notifier = makeNotifier(chromeApi);

  assert.equal(await notifier.clearPending('legacy', 1000), true);
  assert.equal(await notifier.prunePending(new Map()), true);
  assert.deepEqual(chromeApi.cleared, []);
  assert.deepEqual(Object.keys(chromeApi.store.scheduledNotificationState.clickTargets), [
    'agy-scheduled:42:legacy',
    'agy-scheduled:42:interrupted',
    'agy-scheduled:42:done',
  ]);
  assert.deepEqual(chromeApi.store.scheduledNotificationState.pending, {});
});

test('result notifications normalize paused_* limit outcomes to paused', async () => {
  const chromeApi = fakeChrome();
  const notifier = makeNotifier(chromeApi);
  const limitOutcomes = Object.values(LIMIT_OUTCOME);

  assert.equal(await notifier.notifyResult({ outcome: 'paused', title: '작업', tabId: 42, threadId: 't-paused' }), true);
  const pausedTitle = chromeApi.created[0].options.title;

  for (const outcome of limitOutcomes) {
    assert.equal(await notifier.notifyResult({ outcome, title: '작업', tabId: 42, threadId: `t-${outcome}` }), true);
  }

  assert.equal(chromeApi.created.length, limitOutcomes.length + 1);
  for (const { options } of chromeApi.created.slice(1)) {
    assert.equal(options.title, pausedTitle);
    assert.equal(options.message, '작업');
  }
});

test('interactive notifications normalize paused_* limit outcomes to paused', async () => {
  const chromeApi = interactiveChrome();
  const notifier = makeNotifier(chromeApi);
  const limitOutcomes = Object.values(LIMIT_OUTCOME);
  const base = {
    enabled: true,
    panelVisible: false,
    durationMs: INTERACTIVE_NOTIFY_MIN_DURATION_MS,
  };

  assert.equal(await notifier.notifyInteractiveResult({
    ...base, outcome: 'paused', tabId: 42, threadId: 't-paused',
  }), true);
  const pausedTitle = chromeApi.created[0].options.title;

  for (const outcome of limitOutcomes) {
    assert.deepEqual(interactiveNotificationDecision({ ...base, outcome }), {
      outcome: 'paused', view: null, waiting: false,
    });
    assert.equal(interactiveNotificationDecision({
      ...base, outcome, durationMs: INTERACTIVE_NOTIFY_MIN_DURATION_MS - 1,
    }), null);
    assert.equal(await notifier.notifyInteractiveResult({
      ...base, outcome, tabId: 42, threadId: `t-${outcome}`,
    }), true);
  }

  assert.equal(chromeApi.created.length, limitOutcomes.length + 1);
  for (const { options } of chromeApi.created.slice(1)) {
    assert.equal(options.title, pausedTitle);
  }
});
