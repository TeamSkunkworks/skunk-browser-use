import { test } from 'node:test';
import assert from 'assert';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { buildContextMenuGoal, SELECTION_MENU_ID, SUMMARY_MENU_ID } from '../extension/context-menu-goal.js';
import { SchedulerManager } from '../extension/agent/scheduler.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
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
  globalThis.chrome = {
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
        async get(key) { return { [key]: this.data[key] }; },
        async set(value) { Object.assign(this.data, value); },
      },
    },
    debugger: {
      detached: [],
      async detach(target) { this.detached.push(target.tabId); },
    },
    sidePanel,
    alarms,
    action: { onClicked: createEvent() },
    commands: { onCommand: createEvent() },
    contextMenus: {
      items: new Map(),
      removeAll(callback) { this.items.clear(); callback(); },
      create(item) { this.items.set(item.id, item); },
      onClicked: createEvent(),
    },
    tabs: {
      onRemoved: createEvent(),
    },
    runtime: {
      onConnect: createEvent(),
      onMessage: createEvent(),
      onInstalled: createEvent(),
      onStartup: createEvent(),
    },
  };
  return globalThis.chrome;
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
  assert.deepStrictEqual(alarms.created, [{ name: ALARM_NAME, info: { periodInMinutes: 1 } }], '스케줄 알람 등록');

  const click = (id) => chromeMock.action.onClicked.dispatch({ id });
  const lastOptions = () => sidePanel.options[sidePanel.options.length - 1];

  await click(101);
  assert.deepStrictEqual(lastOptions(), { tabId: 101, path: 'sidepanel.html?tabId=101', enabled: true });
  assert.deepStrictEqual(sidePanel.opens.at(-1), { tabId: 101 });

  await click(101);
  assert.deepStrictEqual(lastOptions(), { tabId: 101, enabled: false }, '열린 탭을 다시 누르면 닫힘');
  assert.strictEqual(sidePanel.opens.length, 1);

  await click(202);
  assert.strictEqual(sidePanel.opens.length, 2);
  await chromeMock.tabs.onRemoved.dispatch(202);
  await click(202);
  assert.strictEqual(sidePanel.opens.length, 3, '탭이 제거되면 추적이 끊겨 다시 열림');
  assert.deepStrictEqual(lastOptions(), { tabId: 202, path: 'sidepanel.html?tabId=202', enabled: true });

  await click(undefined);
  await click(null);
  assert.strictEqual(sidePanel.opens.length, 3, '탭 id가 없으면 아무 동작도 하지 않음');

  sidePanel.rejectOpens = 1;
  await click(1201);
  assert.strictEqual(sidePanel.opens.length, 3, '열기에 실패한 탭은 열린 것으로 추적하지 않음');
  await click(1201);
  assert.deepStrictEqual(sidePanel.opens.at(-1), { tabId: 1201 }, '실패한 뒤 다음 클릭은 패널을 다시 엶');
  assert.strictEqual(sidePanel.opens.length, 4);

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
  let finishOpen;
  sidePanel.open = (options) => new Promise((resolve) => {
    sidePanel.opens.push(options);
    finishOpen = resolve;
  });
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
  assert.deepStrictEqual({ replies, runs, notifications }, { replies: [false, true], runs: 1, notifications: [] });
  assert.deepStrictEqual(await scheduler.checkDueSchedules(now), []);

  await refusingPanel.onDisconnect.dispatch();
  await acceptingPanel.onDisconnect.dispatch();
  contexts = [];
  await save('closed');
  await check();
  assert.strictEqual(notifications.length, 2);
  assert.strictEqual(runs, 1);
});

for (const resolution of ['accept', 'refuse', 'disconnect', 'other occurrence']) {
  test(`background handles a dispatch timeout with panel inventory: ${resolution}`, async (t) => {
    const previous = globalThis.chrome;
    const chromeMock = installChromeMock();
    t.after(() => { globalThis.chrome = previous; });
    const now = new Date(2026, 10, 6, 9);
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
    const notifications = [];
    chromeMock.runtime.getContexts = async () => [{ contextType: 'SIDE_PANEL' }, { contextType: 'SIDE_PANEL' }];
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
    const sent = Promise.withResolvers();
    port.postMessage = ({ shortcut }) => sent.resolve(shortcut);
    await chromeMock.runtime.onConnect.dispatch(port);
    await chromeMock.runtime.onConnect.dispatch(fallback);
    const checking = check();
    const item = await sent.promise;
    const occurrence = { shortcutId: item.id, occurrenceTimestamp: item.occurrenceTimestamp };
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
      } else {
        const accepted = resolution === 'accept';
        if (!accepted) await port.onMessage.dispatch({ type: 'SCHEDULED_RUN_SETTLED', ...occurrence });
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

for (const hasExistingAlarm of [true, false]) {
  test(`worker restart ${hasExistingAlarm ? 'preserves the scheduled alarm' : 'recreates a missing alarm once'}`, async () => {
    const { alarms, runtime } = installChromeMock();
    const existing = { name: ALARM_NAME, periodInMinutes: 1, scheduledTime: Date.now() + 1000 };
    if (hasExistingAlarm) alarms.current.set(ALARM_NAME, existing);
    const get = alarms.get;
    const lookup = Promise.withResolvers();
    alarms.get = async (name) => {
      const snapshot = await get(name);
      await lookup.promise;
      return snapshot;
    };

    await import(`${BACKGROUND_URL}?restart=${hasExistingAlarm}`);
    await Promise.all([runtime.onStartup.dispatch(), runtime.onInstalled.dispatch()]);
    lookup.resolve();
    await new Promise(setImmediate);

    if (hasExistingAlarm) {
      assert.deepStrictEqual(alarms.created, []);
      assert.strictEqual(alarms.current.get(ALARM_NAME).scheduledTime, existing.scheduledTime);
    } else {
      assert.deepStrictEqual(alarms.created, [{ name: ALARM_NAME, info: { periodInMinutes: 1 } }]);
    }
  });
}
