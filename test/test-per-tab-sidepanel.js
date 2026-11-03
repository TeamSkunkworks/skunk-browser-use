import assert from 'assert';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { guardUnfinishedRun } from './test-helpers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKGROUND_URL = pathToFileURL(path.join(__dirname, '..', 'extension', 'background.js')).href;
const ALARM_NAME = 'agy-schedule-check';

function createEvent() {
  const listeners = [];
  return {
    addListener(fn) {
      listeners.push(fn);
    },
    async dispatch(...args) {
      const results = [];
      for (const fn of listeners) results.push(await fn(...args));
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
    create(name, info) {
      alarms.created.push({ name, info });
    },
    onAlarm: createEvent(),
  };
  globalThis.chrome = {
    storage: { session: {
      data: {},
      async get(key) { return { [key]: this.data[key] }; },
      async set(value) { Object.assign(this.data, value); },
    } },
    debugger: {
      detached: [],
      async detach(target) { this.detached.push(target.tabId); },
    },
    sidePanel,
    alarms,
    action: { onClicked: createEvent() },
    commands: { onCommand: createEvent() },
    tabs: {
      onRemoved: createEvent(),
      activeTab: null,
      async query() { return this.activeTab ? [this.activeTab] : []; },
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
  chromeMock.tabs.activeTab = { id: 1301 };
  await command('toggle-side-panel');
  assert.deepStrictEqual(lastOptions(), { tabId: 1301, path: 'sidepanel.html?tabId=1301', enabled: true }, '단축키는 활성 탭의 사이드패널을 엶');
  assert.deepStrictEqual(sidePanel.opens.at(-1), { tabId: 1301 });

  const shortcutPanel = createPort('agy-sidepanel-1301');
  await chromeMock.runtime.onConnect.dispatch(shortcutPanel);
  assert.deepStrictEqual(shortcutPanel.posted, [{ type: 'FOCUS_PROMPT' }], '단축키로 연 패널에만 입력창 포커스 메시지를 보냄');

  const optionCount = sidePanel.options.length;
  await command('other-command');
  assert.strictEqual(sidePanel.options.length, optionCount, '다른 명령은 무시');

  await command('toggle-side-panel');
  assert.deepStrictEqual(lastOptions(), { tabId: 1301, enabled: false }, '단축키는 열린 탭의 사이드패널을 닫음');

  await click(1301);
  const clickPanel = createPort('agy-sidepanel-1301');
  await chromeMock.runtime.onConnect.dispatch(clickPanel);
  assert.deepStrictEqual(clickPanel.posted, [], '툴바 클릭으로 연 패널은 포커스 메시지를 받지 않음');

  chromeMock.tabs.activeTab = null;
  const openCount = sidePanel.opens.length;
  await command('toggle-side-panel');
  assert.strictEqual(sidePanel.opens.length, openCount, '활성 탭이 없으면 아무 동작도 하지 않음');
  await command('toggle-side-panel', { id: 1501 });
  assert.deepStrictEqual(lastOptions(), { tabId: 1501, path: 'sidepanel.html?tabId=1501', enabled: true }, '단축키 이벤트가 준 탭을 질의 없이 사용함');

  chromeMock.tabs.activeTab = { id: 1401 };
  sidePanel.rejectOpens = 1;
  await command('toggle-side-panel');
  await click(1401);
  const retriedPanel = createPort('agy-sidepanel-1401');
  await chromeMock.runtime.onConnect.dispatch(retriedPanel);
  assert.deepStrictEqual(retriedPanel.posted, [], '열기에 실패한 단축키 요청은 다음 패널에 포커스를 넘기지 않음');

  console.log('✓ background.js 실제 모듈: 탭별 사이드패널 토글, 단축키 토글과 입력창 포커스 전달, 포트 추적, 탭 제거, PING 응답을 검증했습니다.');
}

async function run() {
  await testBackgroundServiceWorker();
}

const markRunFinished = guardUnfinishedRun('Per-tab sidepanel tests (test-per-tab-sidepanel.js)');

run().then(markRunFinished).catch((err) => {
  console.error(err);
  process.exit(1);
});
