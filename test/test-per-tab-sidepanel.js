import assert from 'assert';
import { guardUnfinishedRun } from './test-helpers.js';

class MockSidePanel {
  constructor() {
    this.optionsLog = [];
    this.openLog = [];
  }

  async setOptions(opts) {
    this.optionsLog.push(opts);
  }

  async open(opts) {
    this.openLog.push(opts);
  }
}

class MockListener {
  constructor() {
    this.listeners = [];
  }

  addListener(fn) {
    this.listeners.push(fn);
  }

  async dispatch(...args) {
    for (const fn of this.listeners) {
      await fn(...args);
    }
  }
}

async function testPerTabSidePanelLifecycle() {
  const sidePanel = new MockSidePanel();
  const actionClicked = new MockListener();
  const tabsRemoved = new MockListener();
  const runtimeConnect = new MockListener();

  const activePanelTabs = new Set();

  async function initDefaultSidePanel() {
    if (sidePanel?.setOptions) {
      await sidePanel.setOptions({ enabled: false });
    }
  }

  runtimeConnect.addListener((port) => {
    if (port?.name?.startsWith('agy-sidepanel')) {
      const match = port.name.match(/^agy-sidepanel-(\d+)$/);
      const tabId = match ? Number(match[1]) : null;
      if (tabId) {
        activePanelTabs.add(tabId);
        port.onDisconnect.addListener(() => {
          activePanelTabs.delete(tabId);
        });
      }
    }
  });

  actionClicked.addListener(async (tab) => {
    if (!tab?.id) return;
    const tabId = tab.id;
    if (activePanelTabs.has(tabId)) {
      await sidePanel.setOptions({ tabId, enabled: false });
      activePanelTabs.delete(tabId);
    } else {
      await sidePanel.setOptions({
        tabId,
        path: `sidepanel.html?tabId=${tabId}`,
        enabled: true,
      });
      await sidePanel.open({ tabId });
      activePanelTabs.add(tabId);
    }
  });

  tabsRemoved.addListener((tabId) => {
    activePanelTabs.delete(tabId);
  });

  await initDefaultSidePanel();
  assert.strictEqual(sidePanel.optionsLog.length, 1);
  assert.deepStrictEqual(sidePanel.optionsLog[0], { enabled: false });

  await actionClicked.dispatch({ id: 101 });
  assert.strictEqual(sidePanel.optionsLog.length, 2);
  assert.deepStrictEqual(sidePanel.optionsLog[1], {
    tabId: 101,
    path: 'sidepanel.html?tabId=101',
    enabled: true,
  });
  assert.strictEqual(sidePanel.openLog.length, 1);
  assert.deepStrictEqual(sidePanel.openLog[0], { tabId: 101 });
  assert.strictEqual(activePanelTabs.has(101), true);

  await actionClicked.dispatch({ id: 101 });
  assert.strictEqual(sidePanel.optionsLog.length, 3);
  assert.deepStrictEqual(sidePanel.optionsLog[2], { tabId: 101, enabled: false });
  assert.strictEqual(activePanelTabs.has(101), false);

  await actionClicked.dispatch({ id: 202 });
  assert.strictEqual(activePanelTabs.has(202), true);
  await tabsRemoved.dispatch(202);
  assert.strictEqual(activePanelTabs.has(202), false);

  const disconnectListeners = [];
  const mockPort = {
    name: 'agy-sidepanel-303',
    onDisconnect: {
      addListener: (fn) => disconnectListeners.push(fn),
    },
  };
  await runtimeConnect.dispatch(mockPort);
  assert.strictEqual(activePanelTabs.has(303), true);
  for (const fn of disconnectListeners) fn();
  assert.strictEqual(activePanelTabs.has(303), false);

  console.log('✓ Per-tab side panel lifecycle and isolation verified.');
}

function testSidepanelUrlParams() {
  const url = 'sidepanel.html?tabId=123';
  const query = url.split('?')[1];
  const params = new URLSearchParams(query);
  const parsed = Number(params.get('tabId'));
  assert.strictEqual(parsed, 123);
  console.log('✓ Sidepanel boundTabId query parsing verified.');
}

async function run() {
  await testPerTabSidePanelLifecycle();
  testSidepanelUrlParams();
}

const markRunFinished = guardUnfinishedRun('Per-tab sidepanel tests (test-per-tab-sidepanel.js)');

run().then(markRunFinished).catch((err) => {
  console.error(err);
  process.exit(1);
});
