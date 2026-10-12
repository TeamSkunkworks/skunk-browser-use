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
    async setOptions(opts) {
      sidePanel.options.push(opts);
    },
    async open(opts) {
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
    sidePanel,
    alarms,
    action: { onClicked: createEvent() },
    tabs: { onRemoved: createEvent() },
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
  return { name, onDisconnect: createEvent() };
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

  console.log('✓ background.js 실제 모듈: 탭별 사이드패널 토글, 포트 추적, 탭 제거, PING 응답을 검증했습니다.');
}

async function run() {
  await testBackgroundServiceWorker();
}

const markRunFinished = guardUnfinishedRun('Per-tab sidepanel tests (test-per-tab-sidepanel.js)');

run().then(markRunFinished).catch((err) => {
  console.error(err);
  process.exit(1);
});
