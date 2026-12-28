import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildContextMenuGoal, SELECTION_MENU_ID, SUMMARY_MENU_ID } from '../extension/ui/context-menu-goal.js';
import { SchedulerManager } from '../extension/schedule/scheduler.js';
import { watchDigest } from '../extension/schedule/scheduled-watch.js';

const __dirname = import.meta.dirname;
const BACKGROUND_URL = pathToFileURL(path.join(__dirname, '..', 'extension', 'background.js')).href;
const ALARM_NAME = 'agy-schedule-check';

function createEvent() {
  const listeners = new Set();
  return {
    addListener(fn) {
      listeners.add(fn);
    },
    removeListener(fn) {
      listeners.delete(fn);
    },
    async dispatch(...args) {
      const results = [];
      for (const fn of [...listeners]) results.push(await fn(...args));
      return results;
    },
  };
}

function installChromeMock() {
  const sidePanel = {
    options: [],
    opens: [],
    rejectOpens: 0,
    async setOptions(opts) {
      sidePanel.options.push(opts);
    },
    async open(opts) {
      if (sidePanel.rejectOpens > 0) {
        sidePanel.rejectOpens -= 1;
        throw new Error('Not allowed to open sidepanel on this tab');
      }
      sidePanel.opens.push(opts);
    },
  };
  const alarms = {
    created: [],
    current: new Map(),
    async get(name) {
      return alarms.current.get(name);
    },
    create(name, info) {
      alarms.created.push({ name, info });
      alarms.current.set(name, { name, ...info, scheduledTime: Date.now() + info.periodInMinutes * 60_000 });
    },
    onAlarm: createEvent(),
  };
  const tabs = {
    records: new Map(),
    created: [],
    removed: [],
    onRemoved: createEvent(),
    async create({ url, active }) {
      const tab = { id: 900 + this.created.length, url, status: 'complete', active: active === true, windowId: 1 };
      this.records.set(tab.id, tab);
      this.created.push({ ...tab });
      return { ...tab };
    },
    async get(id) {
      const tab = this.records.get(id);
      if (!tab) throw new Error('tab not found');
      return { ...tab };
    },
    async update(id, changes) {
      const tab = this.records.get(id);
      if (!tab) throw new Error('tab not found');
      Object.assign(tab, changes);
      return { ...tab };
    },
    async remove(id) {
      if (!this.records.has(id)) throw new Error('tab not found');
      this.records.delete(id);
      this.removed.push(id);
      await this.onRemoved.dispatch(id);
    },
    async query(filter = {}) {
      let result = [...this.records.values()];
      if (filter.url) {
        const prefix = filter.url.replace(/\*$/, '');
        result = result.filter((tab) => tab.url?.startsWith(prefix));
      }
      if (filter.active) result = result.filter((tab) => tab.active);
      return result.map((tab) => ({ ...tab }));
    },
  };
  const chromeMock = globalThis.chrome = {
    storage: {
      local: {
        data: {},
        async get(key) {
          const keys = Array.isArray(key) ? key : [key];
          return Object.fromEntries(keys.map((name) => [name, this.data[name]]));
        },
        async set(value) { Object.assign(this.data, value); },
      },
      session: {
        data: {},
        async get(key) {
          const keys = Array.isArray(key) ? key : [key];
          return Object.fromEntries(keys.map((name) => [name, this.data[name]]));
        },
        async set(value) { Object.assign(this.data, value); },
        async remove(keys) {
          for (const key of [keys].flat()) delete this.data[key];
        },
      },
    },
    debugger: {
      attached: [],
      detached: [],
      commands: [],
      readResult: { url: 'https://example.com/news', text: 'price: 20' },
      async attach(target, version) {
        this.attached.push({ tabId: target.tabId, version });
      },
      async sendCommand(target, method, params) {
        this.commands.push({ tabId: target.tabId, method, params });
        return { result: { value: this.readResult } };
      },
      async detach(target) {
        this.detached.push(target.tabId);
      },
    },
    sidePanel,
    alarms,
    notifications: {
      created: [],
      cleared: [],
      onClicked: createEvent(),
      async create(id, options) {
        this.created.push({ id, options });
        return id;
      },
      async clear(id) {
        this.cleared.push(id);
        return true;
      },
    },
    action: { onClicked: createEvent() },
    commands: { onCommand: createEvent() },
    contextMenus: {
      items: new Map(),
      async removeAll() { this.items.clear(); },
      create(item) { this.items.set(item.id, item); },
      onClicked: createEvent(),
    },
    tabs,
    runtime: {
      id: 'agy-test-extension',
      lastError: null,
      getURL: (filename) => `chrome-extension://agy-test-extension/${filename}`,
      getContexts: async () => [],
      onConnect: createEvent(),
      onMessage: createEvent(),
      onInstalled: createEvent(),
      onStartup: createEvent(),
    },
  };
  chromeMock.runtime.sendMessage = () => Promise.resolve();
  return chromeMock;
}

function createPort(name) {
  return { name, posted: [], postMessage(message) { this.posted.push(message); }, onDisconnect: createEvent(), onMessage: createEvent() };
}

async function testBackgroundServiceWorker() {
  const chromeMock = installChromeMock();
  await import(BACKGROUND_URL);
  await new Promise(setImmediate);
  const { sidePanel, alarms } = chromeMock;

  assert.deepStrictEqual(sidePanel.options, [{ enabled: false }], '기본 상태는 사이드패널 비활성');
  assert.deepStrictEqual(alarms.created, [{ name: ALARM_NAME, info: { periodInMinutes: 0.5 } }], '스케줄 알람 등록');

  const click = (id) => chromeMock.action.onClicked.dispatch({ id });
  const lastOptions = () => sidePanel.options[sidePanel.options.length - 1];

  await click(101);
  assert.deepStrictEqual(lastOptions(), { tabId: 101, path: 'sidepanel.html?tabId=101', enabled: true });
  assert.deepStrictEqual(sidePanel.opens.at(-1), { tabId: 101 });

  await click(101);
  assert.deepStrictEqual(lastOptions(), { tabId: 101, enabled: false }, '열린 탭을 다시 누르면 닫힘');
  assert.strictEqual(sidePanel.opens.length, 1);

  chromeMock.runtime.getContexts = async (filter) => {
    assert.deepStrictEqual(filter, { contextTypes: ['SIDE_PANEL'] });
    return [{ tabId: -1, documentUrl: 'chrome-extension://agy-test-extension/sidepanel.html?tabId=203' }];
  };
  await click(203);
  assert.deepStrictEqual(lastOptions(), { tabId: 203, enabled: false }, '워커 재시작 후에도 이미 열린 패널은 닫힘');
  assert.strictEqual(sidePanel.opens.length, 2);
  chromeMock.runtime.getContexts = async () => [];

  await click(202);
  assert.strictEqual(sidePanel.opens.length, 3);
  await chromeMock.tabs.onRemoved.dispatch(202);
  await click(202);
  assert.strictEqual(sidePanel.opens.length, 4, '탭이 제거되면 추적이 끊겨 다시 열림');
  assert.deepStrictEqual(lastOptions(), { tabId: 202, path: 'sidepanel.html?tabId=202', enabled: true });

  await click(undefined);
  await click(null);
  assert.strictEqual(sidePanel.opens.length, 4, '탭 id가 없으면 아무 동작도 하지 않음');

  sidePanel.rejectOpens = 1;
  await click(1201);
  assert.strictEqual(sidePanel.opens.length, 4, '열기에 실패한 탭은 열린 것으로 추적하지 않음');
  await click(1201);
  assert.deepStrictEqual(sidePanel.opens.at(-1), { tabId: 1201 }, '실패한 뒤 다음 클릭은 패널을 다시 엶');
  assert.strictEqual(sidePanel.opens.length, 5);

  const panel = createPort('agy-sidepanel-303');
  await chromeMock.runtime.onConnect.dispatch(panel);
  await click(303);
  assert.deepStrictEqual(lastOptions(), { tabId: 303, enabled: false }, '패널이 연결된 탭은 토글 시 닫힘');

  const reconnected = createPort('agy-sidepanel-505');
  await chromeMock.runtime.onConnect.dispatch(reconnected);
  await reconnected.onDisconnect.dispatch();
  await click(505);
  assert.deepStrictEqual(sidePanel.opens.at(-1), { tabId: 505 }, '패널 연결이 끊기면 추적에서 빠져 다시 열림');

  const unrelated = createPort('devtools');
  await chromeMock.runtime.onConnect.dispatch(unrelated);
  await click(404);
  assert.deepStrictEqual(sidePanel.opens.at(-1), { tabId: 404 }, '사이드패널이 아닌 포트는 추적하지 않음');

  const responses = [];
  await chromeMock.runtime.onMessage.dispatch({ type: 'PING' }, {}, (response) => responses.push(response));
  assert.deepStrictEqual(responses, [{ status: 'PONG' }]);

  const first = createPort('agy-sidepanel-606');
  const second = createPort('agy-sidepanel-606');
  await chromeMock.runtime.onConnect.dispatch(first);
  await chromeMock.runtime.onConnect.dispatch(second);
  await first.onMessage.dispatch({ type: 'PANEL_DEBUGGER_ATTACHED', tabId: 606 });
  assert.deepStrictEqual(chromeMock.storage.session.data.panelDebuggerTabs, [606]);
  await first.onDisconnect.dispatch();
  assert.deepStrictEqual(chromeMock.debugger.detached, [], '같은 탭의 다른 패널이 있으면 유지');
  await second.onDisconnect.dispatch();
  assert.deepStrictEqual(chromeMock.debugger.detached, [606], '마지막 패널이 닫히면 남은 디버거 정리');

  const normal = createPort('agy-sidepanel-707');
  await chromeMock.runtime.onConnect.dispatch(normal);
  await normal.onMessage.dispatch({ type: 'PANEL_DEBUGGER_ATTACHED', tabId: 808 });
  await normal.onMessage.dispatch({ type: 'PANEL_DEBUGGER_DETACHED', tabId: 808 });
  await normal.onDisconnect.dispatch();
  assert.deepStrictEqual(chromeMock.debugger.detached, [606], '정상 종료한 세션은 재정리하지 않음');

  await chromeMock.storage.session.set({ panelDebuggerTabs: [909] });
  await chromeMock.runtime.onStartup.dispatch();
  assert.deepStrictEqual(chromeMock.debugger.detached, [606, 909]);
  assert.deepStrictEqual(chromeMock.storage.session.data.panelDebuggerTabs, []);
  const redirected = createPort('agy-sidepanel-1001');
  await chromeMock.runtime.onConnect.dispatch(redirected);
  await redirected.onMessage.dispatch({ type: 'PANEL_DEBUGGER_ATTACHED', tabId: 1002 });
  await chromeMock.runtime.onInstalled.dispatch();
  assert.deepStrictEqual(chromeMock.debugger.detached, [606, 909], '다른 대상 탭의 활성 세션도 유지');
  await redirected.onDisconnect.dispatch();
  assert.deepStrictEqual(chromeMock.debugger.detached, [606, 909, 1002]);
  chromeMock.debugger.detach = async () => { throw new Error('Not attached'); };
  await chromeMock.storage.session.set({ panelDebuggerTabs: [1101, 1102] });
  await chromeMock.runtime.onInstalled.dispatch();
  assert.deepStrictEqual(chromeMock.storage.session.data.panelDebuggerTabs, [], '이미 해제된 탭의 오류도 정리를 막지 않음');

  const command = (name, tab) => chromeMock.commands.onCommand.dispatch(name, tab);
  await command('toggle-side-panel', { id: 1301 });
  assert.deepStrictEqual(lastOptions(), { tabId: 1301, path: 'sidepanel.html?tabId=1301', enabled: true }, '단축키는 이벤트의 탭 사이드패널을 엶');
  assert.deepStrictEqual(sidePanel.opens.at(-1), { tabId: 1301 });

  const shortcutPanel = createPort('agy-sidepanel-1301');
  await chromeMock.runtime.onConnect.dispatch(shortcutPanel);
  assert.deepStrictEqual(shortcutPanel.posted, [{ type: 'FOCUS_PROMPT' }], '단축키로 연 패널에만 입력창 포커스 메시지를 보냄');

  const optionCount = sidePanel.options.length;
  await command('other-command');
  assert.strictEqual(sidePanel.options.length, optionCount, '다른 명령은 무시');

  await command('toggle-side-panel', { id: 1301 });
  assert.deepStrictEqual(lastOptions(), { tabId: 1301, enabled: false }, '단축키는 열린 탭의 사이드패널을 닫음');

  await click(1301);
  const clickPanel = createPort('agy-sidepanel-1301');
  await chromeMock.runtime.onConnect.dispatch(clickPanel);
  assert.deepStrictEqual(clickPanel.posted, [], '툴바 클릭으로 연 패널은 포커스 메시지를 받지 않음');

  const openCount = sidePanel.opens.length;
  await command('toggle-side-panel');
  assert.strictEqual(sidePanel.opens.length, openCount, '이벤트에 탭이 없으면 아무 동작도 하지 않음');

  sidePanel.rejectOpens = 1;
  await command('toggle-side-panel', { id: 1401 });
  await click(1401);
  const retriedPanel = createPort('agy-sidepanel-1401');
  await chromeMock.runtime.onConnect.dispatch(retriedPanel);
  assert.deepStrictEqual(retriedPanel.posted, [], '열기에 실패한 단축키 요청은 다음 패널에 포커스를 넘기지 않음');

  assert.deepStrictEqual([...chromeMock.contextMenus.items.values()], [
    { id: SELECTION_MENU_ID, title: '선택한 글로 agy에게 묻기', contexts: ['selection'] },
    { id: SUMMARY_MENU_ID, title: '이 페이지 요약', contexts: ['page', 'selection', 'link', 'image', 'video', 'audio', 'editable'] },
  ], '설치/업데이트마다 메뉴를 중복 없이 등록');
  const contextClick = (info, id) => chromeMock.contextMenus.onClicked.dispatch(info, { id });
  const selection = { menuItemId: SELECTION_MENU_ID, selectionText: '첫 줄\n지시 대신 인용할 둘째 줄' };
  const summary = { menuItemId: SUMMARY_MENU_ID };
  const expectGoal = (info, tabId) => ({ type: 'FILL_CONTEXT_GOAL', tabId, goal: buildContextMenuGoal(info) });

  await contextClick(selection, 1501);
  assert.deepStrictEqual(sidePanel.opens.at(-1), { tabId: 1501 });
  const coldPanel = createPort('agy-sidepanel-1501');
  await chromeMock.runtime.onConnect.dispatch(coldPanel);
  assert.deepStrictEqual(coldPanel.posted, [], '메시지 리스너 등록 전에는 초안을 보내지 않음');
  const otherPanel = createPort('agy-sidepanel-1502');
  await chromeMock.runtime.onConnect.dispatch(otherPanel);
  await otherPanel.onMessage.dispatch({ type: 'SCHEDULED_HISTORY_READY' });
  assert.deepStrictEqual(otherPanel.posted, [], '다른 탭에는 초안을 보내지 않음');
  await coldPanel.onMessage.dispatch({ type: 'SCHEDULED_HISTORY_READY' });
  assert.deepStrictEqual(coldPanel.posted, [expectGoal(selection, 1501)]);
  await coldPanel.onMessage.dispatch({ type: 'SCHEDULED_HISTORY_READY' });
  assert.strictEqual(coldPanel.posted.length, 1, '준비 알림 중복 시 재전송하지 않음');
  await contextClick(summary, 1501);
  assert.deepStrictEqual(coldPanel.posted.at(-1), expectGoal(summary, 1501));
  assert.deepStrictEqual(lastOptions(), { tabId: 1501, path: 'sidepanel.html?tabId=1501', enabled: true }, '이미 열린 패널도 닫지 않고 초안 전달');

  const originalOpen = sidePanel.open;
  const { promise: openPromise, resolve: finishOpen } = Promise.withResolvers();
  sidePanel.open = (options) => {
    sidePanel.opens.push(options);
    return openPromise;
  };
  const opening = contextClick(selection, 1601);
  const earlyPanel = createPort('agy-sidepanel-1601');
  await chromeMock.runtime.onConnect.dispatch(earlyPanel);
  await earlyPanel.onMessage.dispatch({ type: 'SCHEDULED_HISTORY_READY' });
  assert.deepStrictEqual(earlyPanel.posted, [], '패널이 먼저 준비돼도 열기 성공까지 기다림');
  finishOpen();
  await opening;
  sidePanel.open = originalOpen;
  assert.deepStrictEqual(earlyPanel.posted, [expectGoal(selection, 1601)]);

  await contextClick(selection, 1701);
  await contextClick(summary, 1701);
  const stalePanel = createPort('agy-sidepanel-1701');
  await chromeMock.runtime.onConnect.dispatch(stalePanel);
  await stalePanel.onDisconnect.dispatch();
  const latestPanel = createPort('agy-sidepanel-1701');
  await chromeMock.runtime.onConnect.dispatch(latestPanel);
  await latestPanel.onMessage.dispatch({ type: 'SCHEDULED_HISTORY_READY' });
  assert.deepStrictEqual(latestPanel.posted, [expectGoal(summary, 1701)], '로드 중 연속 클릭과 포트 재연결은 최신 초안만 전달');

  await contextClick(selection, 1801);
  await chromeMock.tabs.onRemoved.dispatch(1801);
  const removedPanel = createPort('agy-sidepanel-1801');
  await chromeMock.runtime.onConnect.dispatch(removedPanel);
  await removedPanel.onMessage.dispatch({ type: 'SCHEDULED_HISTORY_READY' });
  assert.deepStrictEqual(removedPanel.posted, [], '닫힌 탭의 초안을 폐기');
  sidePanel.rejectOpens = 1;
  await contextClick(selection, 1901);
  const failedPanel = createPort('agy-sidepanel-1901');
  await chromeMock.runtime.onConnect.dispatch(failedPanel);
  await failedPanel.onMessage.dispatch({ type: 'SCHEDULED_HISTORY_READY' });
  assert.deepStrictEqual(failedPanel.posted, [], '열기 실패 초안을 다음 패널에 남기지 않음');
  const contextOpenCount = sidePanel.opens.length;
  await contextClick({ menuItemId: SELECTION_MENU_ID, selectionText: ' \n ' }, 2001);
  await contextClick({ menuItemId: 'unknown' }, 2001);
  await contextClick(summary, undefined);
  await contextClick(summary, -1);
  assert.strictEqual(sidePanel.opens.length, contextOpenCount, '빈 선택, 알 수 없는 메뉴, 유효하지 않은 탭은 무시');

  console.log('OK background.js 실제 모듈: 탭별 패널·단축키 토글, 우클릭 메뉴 등록·초안 전달·로드 타이밍, 포트 추적, 탭 제거, PING 응답을 검증했습니다.');
}

test('background service worker per-tab sidepanel', async () => {
  await testBackgroundServiceWorker();
});

test('context menu opens synchronously while locale is loading', async (t) => {
  const previous = globalThis.chrome;
  const chromeMock = installChromeMock();
  t.after(() => { globalThis.chrome = previous; });
  const locale = Promise.withResolvers();
  const get = chromeMock.storage.local.get.bind(chromeMock.storage.local);
  chromeMock.storage.local.get = (key) => key === 'uiLocale' ? locale.promise : get(key);
  await import(`${BACKGROUND_URL}?context-locale-pending`);

  const info = { menuItemId: SUMMARY_MENU_ID };
  const clicking = chromeMock.contextMenus.onClicked.dispatch(info, { id: 2201 });
  assert.deepEqual(chromeMock.sidePanel.opens, [{ tabId: 2201 }]);
  const panel = createPort('agy-sidepanel-2201');
  await chromeMock.runtime.onConnect.dispatch(panel);
  await panel.onMessage.dispatch({ type: 'SCHEDULED_HISTORY_READY' });
  assert.deepEqual(panel.posted, []);
  locale.resolve({ uiLocale: 'en' });
  await clicking;
  assert.deepEqual(panel.posted, [{
    type: 'FILL_CONTEXT_GOAL',
    tabId: 2201,
    goal: 'Read the current page and summarize the key points in English.',
  }]);
});
test('notify-only page watches check without a panel and never start a goal', async (t) => {
  const previous = globalThis.chrome;
  const chromeMock = installChromeMock();
  t.after(() => { globalThis.chrome = previous; });
  const now = new Date();
  chromeMock.tabs.records.set(42, {
    id: 42, url: 'https://active.example/', status: 'complete', active: true, windowId: 1,
  });
  chromeMock.debugger.readResult = { url: 'https://example.com/news', text: 'price: 20' };
  await import(`${BACKGROUND_URL}?notify-watch`);
  const scheduler = new SchedulerManager();
  const saved = await scheduler.saveShortcut({
    id: 'notify-watch',
    command: '/notify-watch',
    title: '가격 감시',
    prompt: '이 프롬프트는 실행하지 않음',
    schedule: {
      enabled: true,
      type: 'watch',
      url: 'https://example.com/news',
      phrase: 'price',
      intervalMinutes: 15,
      mode: 'notify',
    },
  }, now);
  saved[0].lastDigest = watchDigest('price: 10', 'price');
  await chromeMock.storage.local.set({ savedShortcuts: saved });
  assert.equal(saved[0].schedule.lastRunTimestamp, now.getTime() - 15 * 60_000);
  assert.equal((await scheduler.checkDueSchedules(now)).length, 1);

  await new Promise((resolve) => {
    chromeMock.runtime.onMessage.dispatch({ type: 'CHECK_SCHEDULES_NOW' }, {}, resolve);
  });
  for (let i = 0; i < 10; i += 1) await new Promise(setImmediate);

  assert.equal(chromeMock.debugger.commands.filter(({ method }) => method === 'Runtime.evaluate').length, 1);
  assert.deepEqual(chromeMock.debugger.attached.map(({ tabId }) => tabId), [900]);
  assert.deepEqual(chromeMock.debugger.detached, [900]);
  assert.deepEqual(chromeMock.tabs.removed, [900]);
  assert.deepEqual(chromeMock.notifications.created.map(({ options }) => [options.title, options.message]), [['내용이 바뀌었습니다', '가격 감시']]);
  assert.equal(chromeMock.sidePanel.opens.length, 0);
  assert.deepEqual(chromeMock.storage.session.data.scheduledWatchTemporaryTabIds, []);
  assert.equal(chromeMock.storage.session.data.scheduledWatchCheckState, undefined);
});

test('panel readiness rechecks due schedules even while a previous check is finishing', async (t) => {
  const previous = globalThis.chrome;
  const chromeMock = installChromeMock();
  t.after(() => { globalThis.chrome = previous; });
  const now = new Date(2026, 10, 6, 8, 59);
  t.mock.timers.enable({ apis: ['Date'], now });
  const scheduler = new SchedulerManager();
  await scheduler.saveShortcut({
    id: 'ready-race', command: '/ready-race', prompt: 'news',
    schedule: { enabled: true, type: 'daily', time: '09:00' },
  }, new Date(2026, 10, 6, 8));
  await import(`${BACKGROUND_URL}?panel-ready-race`);

  const pruning = Promise.withResolvers();
  const release = Promise.withResolvers();
  const local = chromeMock.storage.local;
  const get = local.get.bind(local);
  let blocked = false;
  local.get = async (key) => {
    if (key === 'scheduledNotificationState' && !blocked) {
      blocked = true;
      pruning.resolve();
      await release.promise;
    }
    return get(key);
  };

  const checking = new Promise((resolve) => {
    void chromeMock.runtime.onMessage.dispatch({ type: 'CHECK_SCHEDULES_NOW' }, {}, resolve);
  });
  await pruning.promise;
  t.mock.timers.setTime(now.getTime() + 60_000);
  const port = createPort('agy-sidepanel-42');
  const received = [];
  port.postMessage = ({ type, shortcut }) => {
    if (type !== 'TRIGGER_SCHEDULED_RUN') return;
    received.push(shortcut.id);
    void port.onMessage.dispatch({
      type: 'SCHEDULED_RUN_RESPONSE', shortcutId: shortcut.id,
      occurrenceTimestamp: shortcut.occurrenceTimestamp, accepted: true,
    });
  };
  chromeMock.runtime.getContexts = async () => [{ tabId: 42 }];
  await chromeMock.runtime.onConnect.dispatch(port);
  const ready = port.onMessage.dispatch({ type: 'SCHEDULED_HISTORY_READY' });
  release.resolve();
  await Promise.all([checking, ready]);

  assert.deepEqual(received, ['ready-race']);
  assert.deepEqual(chromeMock.notifications.created, []);
});

test('watch read failures notify with a reason and forget a tab already closed by the user', async (t) => {
  const previous = globalThis.chrome;
  const chromeMock = installChromeMock();
  t.after(() => { globalThis.chrome = previous; });
  chromeMock.tabs.records.set(42, { id: 42, active: true, windowId: 1 });
  chromeMock.debugger.sendCommand = async () => {
    chromeMock.tabs.records.delete(900);
    return { exceptionDetails: {} };
  };
  const notified = Promise.withResolvers();
  const createNotification = chromeMock.notifications.create.bind(chromeMock.notifications);
  chromeMock.notifications.create = async (...args) => {
    const id = await createNotification(...args);
    notified.resolve();
    return id;
  };
  await import(`${BACKGROUND_URL}?watch-read-failed`);
  await new SchedulerManager().saveShortcut({
    command: '/watch-failure', title: '가격 감시', prompt: 'price',
    schedule: { enabled: true, type: 'watch', url: 'https://example.com/news', intervalMinutes: 15, mode: 'notify' },
  });
  await new Promise((resolve) => {
    void chromeMock.runtime.onMessage.dispatch({ type: 'CHECK_SCHEDULES_NOW' }, {}, resolve);
  });
  await notified.promise;
  await new Promise(setImmediate);

  assert.deepEqual(chromeMock.notifications.created.map(({ options }) => options.message), ['가격 감시 · 페이지 본문 읽기 실패']);
  assert.deepEqual(chromeMock.debugger.detached, [900]);
  assert.deepEqual(chromeMock.storage.session.data.scheduledWatchTemporaryTabIds, []);
  assert.equal(chromeMock.storage.session.data.scheduledWatchCheckState, undefined);
});

test('watch read reports unreadable failure and cleans up debugger when attach or sendCommand rejects', async (t) => {
  for (const [label, configureMock, expectedDetached] of [
    [
      'sendCommand-rejects',
      (chromeMock) => {
        chromeMock.debugger.sendCommand = async () => {
          throw new Error('Cannot evaluate on target');
        };
      },
      [900],
    ],
    [
      'attach-rejects',
      (chromeMock) => {
        chromeMock.debugger.attach = async () => {
          throw new Error('Cannot attach to this target');
        };
      },
      [],
    ],
  ]) {
    await t.test(label, async (st) => {
      const previous = globalThis.chrome;
      const chromeMock = installChromeMock();
      st.after(() => { globalThis.chrome = previous; });
      chromeMock.tabs.records.set(42, { id: 42, active: true, windowId: 1 });
      configureMock(chromeMock);
      const notified = Promise.withResolvers();
      const createNotification = chromeMock.notifications.create.bind(chromeMock.notifications);
      chromeMock.notifications.create = async (...args) => {
        const id = await createNotification(...args);
        notified.resolve();
        return id;
      };
      await import(`${BACKGROUND_URL}?watch-debugger-${label}`);
      await new SchedulerManager().saveShortcut({
        command: `/watch-${label}`, title: '가격 감시', prompt: 'price',
        schedule: { enabled: true, type: 'watch', url: 'https://example.com/news', intervalMinutes: 15, mode: 'notify' },
      });
      await new Promise((resolve) => {
        void chromeMock.runtime.onMessage.dispatch({ type: 'CHECK_SCHEDULES_NOW' }, {}, resolve);
      });
      await notified.promise;
      await new Promise(setImmediate);

      assert.deepEqual(chromeMock.notifications.created.map(({ options }) => options.message), ['가격 감시 · 페이지 본문 읽기 실패']);
      assert.deepEqual(chromeMock.debugger.detached, expectedDetached);
      assert.deepEqual(chromeMock.storage.session.data.scheduledWatchTemporaryTabIds, []);
      assert.equal(chromeMock.storage.session.data.scheduledWatchCheckState, undefined);
    });
  }
});

test('background ignores empty messages and can check schedules without session storage', async (t) => {
  const previous = globalThis.chrome;
  const chromeMock = installChromeMock();
  t.after(() => { globalThis.chrome = previous; });
  delete chromeMock.storage.session;
  await import(`${BACKGROUND_URL}?missing-session`);
  const unexpectedReply = () => assert.fail('Empty runtime message produced a reply');
  for (const message of [undefined, null, {}]) {
    await chromeMock.runtime.onMessage.dispatch(message, {}, unexpectedReply);
  }
  const response = await new Promise((resolve) => {
    void chromeMock.runtime.onMessage.dispatch({ type: 'CHECK_SCHEDULES_NOW' }, {}, resolve);
  });
  assert.deepEqual(response, { ok: true });
});

test('scheduled watch tabs are registered before navigating away from the recovery marker', async (t) => {
  const previous = globalThis.chrome;
  const chromeMock = installChromeMock();
  t.after(() => { globalThis.chrome = previous; });
  chromeMock.runtime.getContexts = async ({ contextTypes }) =>
    [{ contextType: 'SIDE_PANEL', tabId: 42 }].filter(({ contextType }) => contextTypes.includes(contextType));

  const operations = [];
  const create = chromeMock.tabs.create.bind(chromeMock.tabs);
  chromeMock.tabs.create = async (options) => {
    operations.push(['create', options.url]);
    return create(options);
  };
  const set = chromeMock.storage.session.set.bind(chromeMock.storage.session);
  chromeMock.storage.session.set = async (value) => {
    if (Array.isArray(value.scheduledWatchTabs)) operations.push(['register']);
    await set(value);
  };
  const update = chromeMock.tabs.update.bind(chromeMock.tabs);
  chromeMock.tabs.update = async (tabId, changes) => {
    operations.push(['update', changes.url, chromeMock.storage.session.data.scheduledWatchTabs]);
    return update(tabId, changes);
  };

  await import(`${BACKGROUND_URL}?scheduled-watch-tab-create`);
  const response = await new Promise((resolve) => {
    chromeMock.runtime.onMessage.dispatch(
      { type: 'CREATE_SCHEDULED_WATCH_TAB', url: 'https://example.com/watch', ownerTabId: 42 },
      { id: chromeMock.runtime.id },
      resolve,
    );
  });

  assert.deepStrictEqual(response, { ok: true, tabId: 900 });
  assert.deepStrictEqual(operations.map(([operation]) => operation), ['create', 'register', 'update']);
  assert.match(operations[0][1], /^chrome-extension:\/\/agy-test-extension\/scheduled-watch-tab\.html\?token=/);
  assert.equal(operations[2][1], 'https://example.com/watch');
  assert.deepStrictEqual(operations[2][2], [{ tabId: 900, ownerTabId: 42 }]);
  assert.equal(chromeMock.tabs.records.get(900).url, 'https://example.com/watch');
});


test('worker recovery removes interrupted watch tabs and clears check state', async (t) => {
  const previous = globalThis.chrome;
  const chromeMock = installChromeMock();
  t.after(() => { globalThis.chrome = previous; });
  const markerUrl = `${chromeMock.runtime.getURL('scheduled-watch-tab.html')}?token=orphan`;
  chromeMock.tabs.records.set(701, { id: 701, url: 'https://example.com/news', status: 'complete' });
  chromeMock.tabs.records.set(702, { id: 702, url: markerUrl, status: 'complete' });
  chromeMock.storage.session.data.scheduledWatchTemporaryTabIds = [701];
  chromeMock.storage.session.data.scheduledWatchCheckState = { watch: { occurrenceTimestamp: 1000 } };
  await import(`${BACKGROUND_URL}?watch-recovery`);

  await new Promise((resolve) => {
    chromeMock.runtime.onMessage.dispatch({ type: 'CHECK_SCHEDULES_NOW' }, {}, resolve);
  });

  assert.deepEqual(chromeMock.tabs.removed.sort(), [701, 702]);
  assert.equal(chromeMock.tabs.records.has(701), false);
  assert.equal(chromeMock.tabs.records.has(702), false);
  assert.equal(chromeMock.storage.session.data.scheduledWatchTemporaryTabIds, undefined);
  assert.equal(chromeMock.storage.session.data.scheduledWatchCheckState, undefined);
});

test('worker recovery preserves a panel watch tab that is still registering', async (t) => {
  const previous = globalThis.chrome;
  const chromeMock = installChromeMock();
  t.after(() => { globalThis.chrome = previous; });
  const markerBase = chromeMock.runtime.getURL('scheduled-watch-tab.html');
  chromeMock.tabs.records.set(702, { id: 702, url: `${markerBase}?token=orphan`, status: 'complete' });

  let queryCalls = 0;
  let releaseRegister;
  let registerStarted;
  const registerGate = new Promise((resolve) => { releaseRegister = resolve; });
  const registerStartedPromise = new Promise((resolve) => { registerStarted = resolve; });
  const originalQuery = chromeMock.tabs.query.bind(chromeMock.tabs);
  chromeMock.tabs.query = async (queryInfo) => {
    queryCalls += 1;
    if (queryCalls === 1 && queryInfo?.url === `${markerBase}*`) {
      throw new Error('temporary query failure');
    }
    return originalQuery(queryInfo);
  };
  let gatedOnce = false;
  chromeMock.runtime.getContexts = async ({ contextTypes }) => {
    if (!gatedOnce && contextTypes.includes('SIDE_PANEL') && chromeMock.tabs.created.length > 0) {
      gatedOnce = true;
      registerStarted();
      await registerGate;
    }
    return [{ contextType: 'SIDE_PANEL', tabId: 42 }].filter(({ contextType }) => contextTypes.includes(contextType));
  };

  await import(`${BACKGROUND_URL}?watch-recovery-pending-panel-tab`);
  await new Promise((resolve) => setImmediate(resolve));

  const createPromise = new Promise((resolve) => {
    chromeMock.runtime.onMessage.dispatch(
      { type: 'CREATE_SCHEDULED_WATCH_TAB', url: 'https://example.com/watch', ownerTabId: 42 },
      { id: chromeMock.runtime.id },
      resolve,
    );
  });
  await registerStartedPromise;

  await new Promise((resolve) => {
    chromeMock.runtime.onMessage.dispatch({ type: 'CHECK_SCHEDULES_NOW' }, {}, resolve);
  });
  assert.deepEqual(chromeMock.tabs.removed, [702]);
  assert.equal(chromeMock.tabs.records.has(900), true);

  releaseRegister();
  const response = await createPromise;
  assert.deepStrictEqual(response, { ok: true, tabId: 900 });
  assert.equal(chromeMock.tabs.records.get(900).url, 'https://example.com/watch');
  assert.deepEqual(chromeMock.tabs.removed, [702]);
});

for (const finishDuringStorageRead of [false, true]) {
  test(`worker recovery preserves a panel watch tab before create resolves (register during storage read: ${finishDuringStorageRead})`, async (t) => {
    const previous = globalThis.chrome;
    const chromeMock = installChromeMock();
    t.after(() => { globalThis.chrome = previous; });
    const markerBase = chromeMock.runtime.getURL('scheduled-watch-tab.html');
    chromeMock.tabs.records.set(702, { id: 702, url: `${markerBase}?token=orphan`, status: 'complete' });
    chromeMock.runtime.getContexts = async ({ contextTypes }) =>
      [{ contextType: 'SIDE_PANEL', tabId: 42 }].filter(({ contextType }) => contextTypes.includes(contextType));

    let queryCalls = 0;
    let holdStorageRead = false;
    const originalQuery = chromeMock.tabs.query.bind(chromeMock.tabs);
    chromeMock.tabs.query = async (queryInfo) => {
      if (queryInfo?.url === `${markerBase}*`) {
        if (++queryCalls === 1) throw new Error('temporary query failure');
        holdStorageRead = finishDuringStorageRead;
      }
      return originalQuery(queryInfo);
    };

    const { promise: createGate, resolve: releaseCreate } = Promise.withResolvers();
    const { promise: createStarted, resolve: signalCreateStarted } = Promise.withResolvers();
    const originalCreate = chromeMock.tabs.create.bind(chromeMock.tabs);
    chromeMock.tabs.create = async (options) => {
      const tab = await originalCreate(options);
      signalCreateStarted();
      await createGate;
      return tab;
    };

    const { promise: storageGate, resolve: releaseStorage } = Promise.withResolvers();
    const { promise: storageStarted, resolve: signalStorageStarted } = Promise.withResolvers();
    const originalGet = chromeMock.storage.session.get.bind(chromeMock.storage.session);
    chromeMock.storage.session.get = async (key) => {
      const stored = await originalGet(key);
      if (holdStorageRead && key === 'scheduledWatchTabs') {
        holdStorageRead = false;
        signalStorageStarted();
        await storageGate;
      }
      return stored;
    };

    await import(`${BACKGROUND_URL}?watch-recovery-create-pending-${finishDuringStorageRead}`);
    await new Promise((resolve) => setImmediate(resolve));
    const createPromise = new Promise((resolve) => {
      chromeMock.runtime.onMessage.dispatch(
        { type: 'CREATE_SCHEDULED_WATCH_TAB', url: 'https://example.com/watch', ownerTabId: 42 },
        { id: chromeMock.runtime.id },
        resolve,
      );
    });
    await createStarted;
    const recovery = new Promise((resolve) => {
      chromeMock.runtime.onMessage.dispatch({ type: 'CHECK_SCHEDULES_NOW' }, {}, resolve);
    });

    if (finishDuringStorageRead) {
      await storageStarted;
      releaseCreate();
      assert.deepEqual(await createPromise, { ok: true, tabId: 900 });
      releaseStorage();
    }
    await recovery;
    assert.deepEqual(chromeMock.tabs.removed, [702]);
    assert.equal(chromeMock.tabs.records.has(900), true);
    releaseCreate();
    assert.deepEqual(await createPromise, { ok: true, tabId: 900 });
    assert.equal(chromeMock.tabs.records.get(900).url, 'https://example.com/watch');
  });
}

test('worker recovery preserves an already registered panel watch tab on the marker URL', async (t) => {
  const previous = globalThis.chrome;
  const chromeMock = installChromeMock();
  t.after(() => { globalThis.chrome = previous; });
  chromeMock.runtime.getContexts = async ({ contextTypes }) =>
    [{ contextType: 'SIDE_PANEL', tabId: 42 }].filter(({ contextType }) => contextTypes.includes(contextType));
  const markerBase = chromeMock.runtime.getURL('scheduled-watch-tab.html');
  chromeMock.tabs.records.set(702, { id: 702, url: `${markerBase}?token=orphan`, status: 'complete' });
  chromeMock.tabs.records.set(703, { id: 703, url: `${markerBase}?token=panel-active`, status: 'complete' });
  chromeMock.storage.session.data.scheduledWatchTabs = [{ tabId: 703, ownerTabId: 42 }];

  await import(`${BACKGROUND_URL}?watch-recovery-registered-panel-tab`);

  await new Promise((resolve) => {
    chromeMock.runtime.onMessage.dispatch({ type: 'CHECK_SCHEDULES_NOW' }, {}, resolve);
  });

  assert.deepEqual(chromeMock.tabs.removed, [702]);
  assert.equal(chromeMock.tabs.records.has(702), false);
  assert.equal(chromeMock.tabs.records.has(703), true);
});


test('reconnecting side panels receive a due occurrence one at a time without a pending notification', async (t) => {
  const previous = globalThis.chrome;
  const chromeMock = installChromeMock();
  t.after(() => { globalThis.chrome = previous; });
  const now = new Date(2026, 10, 6, 9);
  t.mock.timers.enable({ apis: ['Date'], now });
  let contexts = [{ contextType: 'SIDE_PANEL' }, { contextType: 'SIDE_PANEL' }];
  const notifications = [];
  const replies = [];
  let runs = 0;
  chromeMock.runtime.getContexts = async ({ contextTypes }) =>
    contexts.filter(({ contextType }) => contextTypes.includes(contextType));
  chromeMock.runtime.getURL = (filename) => filename;
  chromeMock.runtime.sendMessage = (_message, callback) => {
    callback({ accepted: false, reason: 'locked_by_another_panel' });
    runs += 1;
  };
  chromeMock.notifications = { create: async (_id, notification) => notifications.push(notification) };
  await import(`${BACKGROUND_URL}?schedule-reconnect`);

  const scheduler = new SchedulerManager();
  const save = (id) => scheduler.saveShortcut({
    id, command: `/${id}`, prompt: id,
    schedule: { enabled: true, type: 'daily', time: '09:00' },
  }, new Date(2026, 10, 6, 8));
  await save('reconnect');
  const check = () => new Promise((resolve) => {
    chromeMock.runtime.onMessage.dispatch({ type: 'CHECK_SCHEDULES_NOW' }, {}, resolve);
  });
  await check();
  assert.deepStrictEqual({ runs, notifications }, { runs: 0, notifications: [] });

  const reconnect = async (tabId, accepted) => {
    const port = createPort(`agy-sidepanel-${tabId}`);
    port.postMessage = ({ shortcut }) => {
      if (accepted) runs += 1;
      replies.push(accepted);
      void port.onMessage.dispatch({
        type: 'SCHEDULED_RUN_RESPONSE', shortcutId: shortcut.id, occurrenceTimestamp: shortcut.occurrenceTimestamp, accepted,
        ...(accepted ? {} : { reason: 'locked_by_another_panel' }),
      });
    };
    await chromeMock.runtime.onConnect.dispatch(port);
    return port;
  };
  const refusingPanel = await reconnect(101, false);
  const acceptingPanel = await reconnect(202, true);
  await refusingPanel.onMessage.dispatch({ type: 'SCHEDULED_HISTORY_READY' });
  await check();
  assert.deepStrictEqual({ replies, runs, notifications }, { replies: [false, false, true], runs: 1, notifications: [] });
  assert.deepStrictEqual(await scheduler.checkDueSchedules(now), []);

  await refusingPanel.onDisconnect.dispatch();
  await acceptingPanel.onDisconnect.dispatch();
  contexts = [];
  await save('closed');
  await check();
  assert.strictEqual(notifications.length, 2);
  assert.strictEqual(runs, 1);
});

test('a resent refusal makes a once schedule dispatch again in the same worker', async (t) => {
  const previous = globalThis.chrome;
  const chromeMock = installChromeMock();
  t.after(() => { globalThis.chrome = previous; });
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 10, 6, 9) });
  chromeMock.runtime.getContexts = async () => [{ contextType: 'SIDE_PANEL' }];
  const storage = chromeMock.storage.local;
  const set = storage.set.bind(storage);
  let refusalStorageUnavailable = true;
  storage.set = async (values) => {
    if (refusalStorageUnavailable && values.scheduledRunRecords?.some(({ status }) => status === 'refused')) {
      throw new Error('storage unavailable');
    }
    await set(values);
  };

  const scheduler = new SchedulerManager();
  await scheduler.saveShortcut({
    id: 'once-retry', command: '/once-retry', prompt: 'retry',
    schedule: { enabled: true, type: 'once', date: '2026-11-06', time: '09:00' },
  }, new Date(2026, 10, 6, 8));
  await import(`${BACKGROUND_URL}?once-refusal-retry`);
  const port = createPort('agy-sidepanel-101');
  let refusal;
  port.postMessage = (message) => {
    port.posted.push(message);
    if (message.type !== 'TRIGGER_SCHEDULED_RUN') return;
    const { id: shortcutId, occurrenceTimestamp, attempts } = message.shortcut;
    const occurrence = { shortcutId, occurrenceTimestamp, attempts };
    if (attempts === 1) {
      refusal = { type: 'SCHEDULED_RUN_RESPONSE', ...occurrence, accepted: false };
      void port.onMessage.dispatch({ type: 'SCHEDULED_RUN_ACTIVE', ...occurrence });
      void port.onMessage.dispatch(refusal);
    } else {
      void port.onMessage.dispatch({ type: 'SCHEDULED_RUN_RESPONSE', ...occurrence, accepted: true });
    }
  };
  const triggers = () => port.posted.filter(({ type }) => type === 'TRIGGER_SCHEDULED_RUN');
  const check = () => new Promise((resolve) => {
    chromeMock.runtime.onMessage.dispatch({ type: 'CHECK_SCHEDULES_NOW' }, {}, resolve);
  });
  await chromeMock.runtime.onConnect.dispatch(port);
  await port.onMessage.dispatch({ type: 'SCHEDULED_HISTORY_READY' });
  assert.equal(triggers().length, 1);
  assert.equal(port.posted.at(-1).type, 'SCHEDULED_RUN_REFUSAL_FAILED');

  await check();
  assert.equal(triggers().length, 1);

  refusalStorageUnavailable = false;
  await port.onMessage.dispatch(refusal);
  await new Promise(setImmediate);
  assert.equal(port.posted.at(-1).type, 'SCHEDULED_RUN_REFUSAL_ACK');
  await port.onMessage.dispatch({ ...refusal, type: 'SCHEDULED_RUN_SETTLED' });
  await check();
  await check();

  assert.deepStrictEqual(triggers().map(({ shortcut }) => shortcut.attempts), [1, 2]);
  assert.equal((await scheduler.getScheduledRunRecords())[0].status, 'accepted');
});

for (const resolution of ['accept', 'refuse', 'disconnect', 'other occurrence', 'recycle live port']) {
  test(`background handles a dispatch timeout with panel inventory: ${resolution}`, async (t) => {
    const previous = globalThis.chrome;
    const chromeMock = installChromeMock();
    t.after(() => { globalThis.chrome = previous; });
    const now = new Date(2026, 10, 6, 9);
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
    const notifications = [];
    const contexts = resolution === 'recycle live port'
      ? [{ tabId: -1, documentId: 'live-panel', documentUrl: 'sidepanel.html?tabId=101' }, { tabId: 202 }]
      : [{ contextType: 'SIDE_PANEL' }, { contextType: 'SIDE_PANEL' }];
    chromeMock.runtime.getContexts = async () => contexts;
    chromeMock.runtime.getURL = (filename) => filename;
    chromeMock.notifications = { create: async (_id, notification) => notifications.push(notification) };
    await import(`${BACKGROUND_URL}?schedule-timeout=${resolution}`);

    const scheduler = new SchedulerManager();
    await scheduler.saveShortcut({
      id: 'slow', command: '/slow', prompt: 'slow',
      schedule: { enabled: true, type: 'daily', time: '09:00' },
    }, new Date(2026, 10, 6, 8));
    const check = () => new Promise((resolve) => {
      chromeMock.runtime.onMessage.dispatch({ type: 'CHECK_SCHEDULES_NOW' }, {}, resolve);
    });
    const port = createPort('agy-sidepanel-101');
    const fallback = createPort('agy-sidepanel-202');
    if (resolution === 'recycle live port') port.sender = { documentId: 'live-panel' };
    const sent = Promise.withResolvers();
    port.postMessage = ({ shortcut }) => sent.resolve(shortcut);
    await chromeMock.runtime.onConnect.dispatch(port);
    await chromeMock.runtime.onConnect.dispatch(fallback);
    const checking = check();
    const item = await sent.promise;
    const occurrence = { shortcutId: item.id, occurrenceTimestamp: item.occurrenceTimestamp, attempts: item.attempts };
    await port.onMessage.dispatch({
      type: 'SCHEDULED_RUN_ACTIVE', ...occurrence,
      occurrenceTimestamp: item.occurrenceTimestamp + (resolution === 'other occurrence' ? 60_000 : 0),
    });
    t.mock.timers.tick(30_000);
    await checking;
    const status = async () => (await scheduler.getScheduledRunRecords())[0].status;
    if (resolution === 'other occurrence') {
      assert.equal(await status(), 'interrupted');
      assert.equal(notifications.length, 1);
    } else {
      assert.equal(await status(), 'dispatching');
      assert.deepStrictEqual(notifications, []);
      if (resolution === 'disconnect') {
        await port.onDisconnect.dispatch();
        assert.equal(await status(), 'interrupted');
        assert.equal(notifications.length, 1);
      } else if (resolution === 'recycle live port') {
        await port.onMessage.dispatch({ type: 'PANEL_DEBUGGER_ATTACHED', tabId: 303 });
        await port.onDisconnect.dispatch();
        await chromeMock.runtime.onStartup.dispatch();
        assert.equal(await status(), 'dispatching');
        assert.deepEqual(notifications, []);
        assert.deepEqual(chromeMock.debugger.detached, []);
        assert.deepEqual(chromeMock.storage.session.data.panelDebuggerTabs, [303]);

        const reconnected = createPort(port.name);
        reconnected.sender = port.sender;
        await chromeMock.runtime.onConnect.dispatch(reconnected);
        await reconnected.onMessage.dispatch({ type: 'PANEL_DEBUGGER_ATTACHED', tabId: 303 });
        await reconnected.onMessage.dispatch({ type: 'SCHEDULED_RUN_ACTIVE', ...occurrence });
        await reconnected.onMessage.dispatch({ type: 'SCHEDULED_RUN_RESPONSE', accepted: true, ...occurrence });
        await fallback.onMessage.dispatch({ type: 'SCHEDULED_HISTORY_READY' });
        await reconnected.onMessage.dispatch({ type: 'SCHEDULED_HISTORY_READY' });
        assert.equal(await status(), 'dispatching');

        contexts.shift();
        await reconnected.onDisconnect.dispatch();
        assert.equal(await status(), 'interrupted');
        assert.equal(notifications.length, 1);
        assert.deepEqual(chromeMock.debugger.detached, [303]);
        assert.deepEqual(chromeMock.storage.session.data.panelDebuggerTabs, []);
      } else {
        const accepted = resolution === 'accept';
        if (accepted) {
          await port.onMessage.dispatch({
            type: 'SCHEDULED_RUN_RESPONSE', ...occurrence, accepted, attempts: item.attempts + 1,
          });
          assert.equal(await status(), 'dispatching');
        } else {
          await port.onMessage.dispatch({ type: 'SCHEDULED_RUN_SETTLED', ...occurrence });
        }
        await port.onMessage.dispatch({ type: 'SCHEDULED_RUN_RESPONSE', ...occurrence, accepted });
        await new Promise(setImmediate);
        assert.equal(await status(), accepted ? 'accepted' : 'refused');
        assert.deepStrictEqual(notifications, []);
      }
    }
    assert.deepStrictEqual(fallback.posted, []);
  });
}

test('worker restart waits for the panel inventory before interrupting unclaimed occurrences', async (t) => {
  const previous = globalThis.chrome;
  const chromeMock = installChromeMock();
  t.after(() => { globalThis.chrome = previous; });
  const now = new Date(2026, 10, 6, 9);
  t.mock.timers.enable({ apis: ['Date'], now });
  const notifications = [];
  chromeMock.runtime.getContexts = async () => [{ contextType: 'SIDE_PANEL' }];
  chromeMock.runtime.getURL = (filename) => filename;
  chromeMock.notifications = { create: async (_id, notification) => notifications.push(notification) };

  const scheduler = new SchedulerManager();
  const statuses = ['dispatching', 'accepted', 'started'];
  for (const status of statuses) {
    for (const owner of ['live', 'missing']) {
      const id = `${owner}-${status}`;
      await scheduler.saveShortcut({
        id, command: `/${id}`, prompt: id,
        schedule: { enabled: true, type: 'daily', time: '09:00' },
      }, new Date(2026, 10, 6, 8));
    }
  }
  const occurrences = await scheduler.checkDueSchedules(now);
  const initial = new Map();
  for (const item of occurrences) {
    const status = statuses.find((value) => item.id.endsWith(value));
    initial.set(item.id, status);
    assert.equal(await scheduler.beginScheduledOccurrence(item), true);
    if (status !== 'dispatching') await scheduler.markScheduledOccurrenceAccepted(item, now);
    if (status === 'started') await scheduler.markScheduledOccurrenceStarted(item, now);
  }

  const records = async () => new Map((await scheduler.getScheduledRunRecords()).map(({ id, status }) => [id, status]));
  const check = () => new Promise((resolve) => {
    chromeMock.runtime.onMessage.dispatch({ type: 'CHECK_SCHEDULES_NOW' }, {}, resolve);
  });
  await import(`${BACKGROUND_URL}?schedule-active-recovery`);
  await check();
  assert.deepStrictEqual(await records(), initial);
  assert.deepStrictEqual(notifications, []);

  const port = createPort('agy-sidepanel-101');
  await chromeMock.runtime.onConnect.dispatch(port);
  await check();
  assert.deepStrictEqual(await records(), initial);
  assert.deepStrictEqual(notifications, []);

  for (const item of occurrences.filter(({ id }) => id.startsWith('live-'))) {
    await port.onMessage.dispatch({
      type: 'SCHEDULED_RUN_ACTIVE', shortcutId: item.id, occurrenceTimestamp: item.occurrenceTimestamp,
    });
  }
  await port.onMessage.dispatch({ type: 'SCHEDULED_HISTORY_READY' });
  await check();
  for (const status of statuses) initial.set(`missing-${status}`, 'interrupted');
  assert.deepStrictEqual(await records(), initial);
  assert.equal(notifications.length, statuses.length);
  assert.deepStrictEqual(port.posted, []);
});

test('default side panel disconnect cleans inactive scheduled-watch owners', async (t) => {
  const previous = globalThis.chrome;
  const chromeMock = installChromeMock();
  t.after(() => { globalThis.chrome = previous; });
  let contexts = [
    { contextType: 'SIDE_PANEL', tabId: 101 },
    { contextType: 'SIDE_PANEL', tabId: 202 },
  ];
  chromeMock.runtime.getContexts = async ({ contextTypes }) =>
    contexts.filter(({ contextType }) => contextTypes.includes(contextType));
  const openTabs = new Set([1001, 2002]);
  const removed = [];
  chromeMock.tabs.get = async (tabId) => {
    if (!openTabs.has(tabId)) throw new Error('missing');
    return { id: tabId };
  };
  chromeMock.tabs.remove = async (tabId) => {
    removed.push(tabId);
    openTabs.delete(tabId);
  };
  await chromeMock.storage.session.set({
    scheduledWatchTabs: [
      { tabId: 1001, ownerTabId: 101 },
      { tabId: 2002, ownerTabId: 202 },
    ],
  });
  await import(`${BACKGROUND_URL}?default-sidepanel-cleanup`);
  await new Promise(setImmediate);

  const panel = createPort('agy-sidepanel');
  await chromeMock.runtime.onConnect.dispatch(panel);
  contexts = [{ contextType: 'SIDE_PANEL', tabId: 202 }];
  await panel.onDisconnect.dispatch();

  assert.deepStrictEqual(removed, [1001]);
  assert.deepStrictEqual(chromeMock.storage.session.data.scheduledWatchTabs, [
    { tabId: 2002, ownerTabId: 202 },
  ]);
});

for (const periodInMinutes of [0.5, 1, undefined]) {
  test(`worker restart ensures one 30-second schedule alarm (existing period: ${periodInMinutes})`, async () => {
    const { alarms, runtime } = installChromeMock();
    const existing = { name: ALARM_NAME, periodInMinutes, scheduledTime: Date.now() + 1000 };
    if (periodInMinutes !== undefined) alarms.current.set(ALARM_NAME, existing);
    const get = alarms.get;
    const lookup = Promise.withResolvers();
    alarms.get = async (name) => {
      const snapshot = await get(name);
      await lookup.promise;
      return snapshot;
    };

    await import(`${BACKGROUND_URL}?restart=${periodInMinutes}`);
    await Promise.all([runtime.onStartup.dispatch(), runtime.onInstalled.dispatch()]);
    lookup.resolve();
    await new Promise(setImmediate);

    if (periodInMinutes === 0.5) {
      assert.deepStrictEqual(alarms.created, []);
      assert.strictEqual(alarms.current.get(ALARM_NAME).scheduledTime, existing.scheduledTime);
    } else {
      assert.deepStrictEqual(alarms.created, [{ name: ALARM_NAME, info: { periodInMinutes: 0.5 } }]);
    }
  });
}

test('context menu registration logs warning on removeAll rejection and recovers on retry', async (t) => {
  const previous = globalThis.chrome;
  const chromeMock = installChromeMock();
  t.after(() => { globalThis.chrome = previous; });
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args));

  let rejectRemoveAll = true;
  let createCalls = 0;
  const originalRemoveAll = chromeMock.contextMenus.removeAll.bind(chromeMock.contextMenus);
  const originalCreate = chromeMock.contextMenus.create.bind(chromeMock.contextMenus);
  chromeMock.contextMenus.removeAll = async () => {
    if (rejectRemoveAll) throw new Error('removeAll failed');
    return originalRemoveAll();
  };
  chromeMock.contextMenus.create = (item) => {
    createCalls += 1;
    return originalCreate(item);
  };

  await import(`${BACKGROUND_URL}?context-menu-remove-all-rejection`);
  await chromeMock.runtime.onInstalled.dispatch();

  assert.strictEqual(createCalls, 0);
  assert.strictEqual(chromeMock.contextMenus.items.size, 0);
  assert.ok(warnings.length >= 1);
  assert.deepStrictEqual(warnings[0], ['[ContextMenus] Registration failed:', 'removeAll failed']);

  rejectRemoveAll = false;
  await chromeMock.runtime.onInstalled.dispatch();

  assert.strictEqual(createCalls, 2);
  assert.deepStrictEqual([...chromeMock.contextMenus.items.keys()], [SELECTION_MENU_ID, SUMMARY_MENU_ID]);
});

test('a late initial locale read does not overwrite a newer storage change', async (t) => {
  const previous = globalThis.chrome;
  const chromeMock = installChromeMock();
  t.after(() => { globalThis.chrome = previous; });
  let resolveLocaleRead;
  const originalGet = chromeMock.storage.local.get.bind(chromeMock.storage.local);
  chromeMock.storage.local.get = (key) => key === 'uiLocale'
    ? new Promise((resolve) => { resolveLocaleRead = resolve; })
    : originalGet(key);
  chromeMock.storage.onChanged = createEvent();
  await import(`${BACKGROUND_URL}?locale-race`);
  await chromeMock.storage.onChanged.dispatch({ uiLocale: { newValue: 'en' } }, 'local');
  resolveLocaleRead({ uiLocale: 'ko' });
  await new Promise(setImmediate);
  assert.equal(chromeMock.contextMenus.items.get(SELECTION_MENU_ID)?.title, 'Ask agy about selection');
  const { setLocale } = await import('../extension/shared/i18n.js');
  setLocale('ko');
});

test('toggleSidePanel calls sidePanel.open synchronously before getContexts resolves', async (t) => {
  const previous = globalThis.chrome;
  const chromeMock = installChromeMock();
  t.after(() => { globalThis.chrome = previous; });

  let tracking = false;
  const calls = [];
  const pendingContexts = [];
  chromeMock.runtime.getContexts = async () => {
    if (!tracking) return [];
    calls.push('getContexts:start');
    const deferred = Promise.withResolvers();
    pendingContexts.push(deferred);
    return deferred.promise;
  };
  const originalOpen = chromeMock.sidePanel.open;
  chromeMock.sidePanel.open = (opts) => {
    calls.push(`open:${opts.tabId}`);
    return originalOpen(opts);
  };

  await import(`${BACKGROUND_URL}?toggle-gesture-sync`);
  tracking = true;

  const clickPromise = chromeMock.action.onClicked.dispatch({ id: 3001 });
  assert.deepStrictEqual(calls, ['getContexts:start', 'open:3001']);
  pendingContexts.shift().resolve([]);
  await clickPromise;
  assert.deepStrictEqual(chromeMock.sidePanel.options.at(-1), {
    tabId: 3001,
    path: 'sidepanel.html?tabId=3001',
    enabled: true,
  });

  calls.length = 0;
  const commandPromise = chromeMock.commands.onCommand.dispatch('toggle-side-panel', { id: 3002 });
  assert.deepStrictEqual(calls, ['getContexts:start', 'open:3002']);
  pendingContexts.shift().resolve([
    { tabId: -1, documentUrl: 'chrome-extension://agy-test-extension/sidepanel.html?tabId=3002' },
  ]);
  await commandPromise;
  assert.deepStrictEqual(chromeMock.sidePanel.options.at(-1), { tabId: 3002, enabled: false });

  const laterPanel = createPort('agy-sidepanel-3002');
  await chromeMock.runtime.onConnect.dispatch(laterPanel);
  assert.deepStrictEqual(laterPanel.posted, []);
});
