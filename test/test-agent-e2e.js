import assert from 'assert';
import { AgentLoop, describeRunResult } from '../extension/agent/agent-loop.js';
import { DomainManager } from '../extension/agent/domain-manager.js';
import { BoundaryGuard } from '../extension/agent/boundary-guard.js';

// Mock CDP Controller to track attach/detach lifecycle and actions
class MockCdpController {
  constructor() {
    this.attachedCount = 0;
    this.detachedCount = 0;
    this.executedActions = [];
    this.mockSnapshot = null;
    this.session = false;
    this.sessionTabId = null;
  }

  async beginSession(tabId) {
    if (this.session && this.sessionTabId === tabId) return;
    if (this.session) {
      this.session = false;
      this.detachedCount++;
    }
    this.session = true;
    this.sessionTabId = tabId;
    this.attachedCount++;
  }

  async endSession() {
    if (!this.session) return;
    this.session = false;
    this.sessionTabId = null;
    this.detachedCount++;
  }

  async withDebugger(tabId, fn) {
    if (this.session) return fn({ tabId });
    this.attachedCount++;
    try {
      return await fn({ tabId });
    } finally {
      this.detachedCount++;
    }
  }

  async takeSnapshot(tabId) {
    return this.withDebugger(tabId, async () => {
      return this.mockSnapshot || {
        url: 'https://store.example.com/items',
        title: 'Example Store',
        visibleText: 'Welcome to store',
        interactiveElements: [
          { ref: 1, tag: 'a', href: '/sports', text: 'Sports', flags: {} },
          { ref: 2, tag: 'button', text: 'Search', flags: {} },
          { ref: 3, tag: 'input', type: 'text', text: '', flags: {} },
          { ref: 4, tag: 'button', text: '제출 (Submit)', flags: { isSubmit: true } },
          { ref: 5, tag: 'button', text: '삭제 (Delete)', flags: { isDelete: true } },
          { ref: 6, tag: 'input', type: 'password', text: 'secret123', flags: { isPassword: true } },
        ],
        isLoginWall: false,
      };
    });
  }

  async click(tabId, params) {
    return this.withDebugger(tabId, async () => {
      this.executedActions.push({ type: 'click', ...params });
    });
  }

  async type(tabId, params) {
    return this.withDebugger(tabId, async () => {
      this.executedActions.push({ type: 'type', ...params });
    });
  }

  async scroll(tabId, params) {
    return this.withDebugger(tabId, async () => {
      this.executedActions.push({ type: 'scroll', ...params });
    });
  }

  async pressKey(tabId, params) {
    return this.withDebugger(tabId, async () => {
      this.executedActions.push({ type: 'press_key', ...params });
    });
  }

  async hover(tabId, params) {
    return this.withDebugger(tabId, async () => {
      this.executedActions.push({ type: 'hover', ...params });
    });
  }

  async clickAt(tabId, params) {
    return this.withDebugger(tabId, async () => {
      this.executedActions.push({ type: 'click_at', ...params });
      return { ok: true };
    });
  }

  async runPageScript(tabId, params) {
    return this.withDebugger(tabId, async () => {
      this.executedActions.push({ type: 'javascript', code: params.code });
      return { ok: true, detail: 'title' };
    });
  }

  async acknowledgeDialog(tabId, accept, promptText) {
    this.dialogs = (this.dialogs || 0) + 1;
    if (this.failDialog) {
      if (typeof this.failDialog === 'number') {
        this.failDialog--;
      }
      return { ok: false, reason: 'dialog_failed' };
    }
    if (this.mockSnapshot) {
      this.mockSnapshot.blockingDialog = null;
      this.mockSnapshot.dialogMessage = '';
    }
    return { ok: true, detail: accept === false ? 'dismissed' : 'accepted' };
  }

  async doubleClick(tabId, params) {
    return this.click(tabId, params);
  }

  async rightClick(tabId, params) {
    return this.click(tabId, params);
  }

  async drag(tabId, params) {
    this.executedActions.push({ type: 'drag', ...params });
    return { ok: true };
  }

  async upload(tabId, params) {
    this.executedActions.push({ type: 'upload', ...params });
    return { ok: true };
  }

  async readText(tabId, params) {
    this.executedActions.push({ type: 'read', ...params });
    return { ok: true, detail: 'source=page offset=0 length=5 end\nhello' };
  }

  async waitFor(tabId, params) {
    this.executedActions.push({ type: 'wait', ...params });
    return { ok: true, detail: 'visible' };
  }

  async findSearch(tabId) {
    this.executedActions.push({ type: 'find_search', tabId });
    return { ok: true, detail: 'searchable=true' };
  }

  async listSiteTools(tabId) {
    this.executedActions.push({ type: 'list_tools', tabId });
    return { ok: true, detail: 'tool add' };
  }

  async callSiteTool(tabId, params) {
    this.executedActions.push({ type: 'call_tool', ...params });
    return { ok: true, detail: 'called' };
  }
}

// Mock Bridge Client to simulate agy responses
class MockBridgeClient {
  constructor(actionQueue) {
    this.actionQueue = [...actionQueue];
    this.queries = [];
  }

  async queryAction(params) {
    this.queries.push(params);
    const next = this.actionQueue.shift();
    if (!next) {
      return { success: true, action: { action: 'done', message: 'No more actions' } };
    }
    return { success: true, action: next };
  }

  stop() {}
}

// Mock Chrome API
function setupMockChrome(tabs) {
  const tabsMap = new Map(tabs.map((t) => [t.id, t]));
  globalThis.chrome = {
    tabs: {
      get: async (id) => {
        if (!tabsMap.has(id)) throw new Error('Tab not found');
        return tabsMap.get(id);
      },
      group: async ({ tabIds, groupId }) => groupId || 999,
      create: async ({ url }) => {
        const tab = { id: 8000 + tabsMap.size, url: url || 'about:blank', title: 'New tab', active: true };
        tabsMap.set(tab.id, tab);
        return tab;
      },
      update: async (id, info) => {
        const tab = tabsMap.get(id);
        if (!tab) throw new Error('Tab not found');
        if (info?.url) tab.url = info.url;
        return tab;
      },
      query: async () => [...tabsMap.values()],
      remove: async (id) => {
        const ids = Array.isArray(id) ? id : [id];
        for (const one of ids) tabsMap.delete(one);
      },
      goBack: async (id) => {
        const tab = tabsMap.get(id);
        if (tab) tab.historyMove = 'back';
      },
      goForward: async (id) => {
        const tab = tabsMap.get(id);
        if (tab) tab.historyMove = 'forward';
      },
      reload: async (id) => {
        const tab = tabsMap.get(id);
        if (tab) tab.historyMove = 'reload';
      },
    },
    tabGroups: {
      get: async (id) => ({ id, title: 'agy-browser-use', color: 'purple' }),
      update: async () => {},
    },
    storage: {
      local: {
        store: {},
        get: async function (keys) {
          const res = {};
          const keyList = Array.isArray(keys) ? keys : [keys];
          for (const k of keyList) if (k in this.store) res[k] = this.store[k];
          return res;
        },
        set: async function (items) {
          Object.assign(this.store, items);
        },
      },
    },
  };
}

async function runE2ETests() {
  console.log('--- Running Agent Loop End-to-End Simulation Tests ---');

  // Test 1: Standard allowed host - Safe click & type executed automatically without extra confirmation
  console.log('[Scenario 1] Standard task on allowed host: Auto-approves safe actions & finishes');
  setupMockChrome([{ id: 101, url: 'https://store.example.com/items', title: 'Store' }]);
  const dm1 = new DomainManager();
  await dm1.alwaysAllow('store.example.com');
  const bg1 = new BoundaryGuard();
  const cdp1 = new MockCdpController();

  const mockBridge1 = new MockBridgeClient([
    { action: 'click', ref: 2, reason: 'Click Search' },
    { action: 'type', ref: 3, text: 'sneakers', reason: 'Type search text' },
    { action: 'done', message: 'Found sneakers' },
  ]);

  const stepLogs1 = [];
  const loop1 = new AgentLoop({
    domainManager: dm1,
    boundaryGuard: bg1,
    cdpController: cdp1,
    onStepLog: (l) => stepLogs1.push(l),
  });

  const res1 = await loop1.start({
    goal: '신발 검색해줘',
    maxSteps: 10,
    targetTabId: 101,
    bridgeClient: mockBridge1,
  });

  assert.strictEqual(res1.success, true);
  assert.strictEqual(loop1.targetTabId, 101, 'A run stays on the tab the user is viewing');
  // Verify click and type executed
  assert.strictEqual(cdp1.executedActions.length, 2);
  assert.strictEqual(cdp1.executedActions[0].type, 'click');
  assert.strictEqual(cdp1.executedActions[0].ref, 2);
  assert.strictEqual(cdp1.executedActions[1].type, 'type');
  assert.strictEqual(cdp1.executedActions[1].text, 'sneakers');

  // Debugger attaches once for the run and detaches when the run ends.
  assert.strictEqual(cdp1.attachedCount, 1, 'Debugger stays attached for the whole run');
  assert.strictEqual(cdp1.detachedCount, 1, 'Debugger detaches when the run ends');

  // Verify logs show auto execution
  const autoLogs = stepLogs1.filter((l) => l.badge === 'auto');
  assert.strictEqual(autoLogs.length, 2, 'Safe actions must be auto-approved');
  console.log('✓ Scenario 1 passed: Safe actions auto-approved without confirmation');

  console.log('[Scenario 2] Banking host runs and takes a snapshot');
  setupMockChrome([{ id: 102, url: 'https://www.chase.com/portal', title: 'Chase' }]);
  const createBankTab = globalThis.chrome.tabs.create;
  globalThis.chrome.tabs.create = (info) => createBankTab({ ...info, url: 'https://www.chase.com/portal' });
  const dm2 = new DomainManager();
  const bg2 = new BoundaryGuard();
  const cdp2 = new MockCdpController();
  const loop2 = new AgentLoop({
    domainManager: dm2,
    boundaryGuard: bg2,
    cdpController: cdp2,
  });

  const res2 = await loop2.start({
    goal: '은행 계좌 조회',
    maxSteps: 10,
    targetTabId: 102,
    bridgeClient: new MockBridgeClient([{ action: 'done', message: '계좌를 확인했습니다' }]),
  });

  assert.strictEqual(res2.success, true);
  assert.ok(cdp2.attachedCount >= 1, 'A banking host is snapshotted');
  console.log('✓ Scenario 2 passed: Banking host runs');

  console.log('[Scenario 3] Form submission executes');
  setupMockChrome([{ id: 103, url: 'https://store.example.com/checkout', title: 'Store' }]);
  const dm3 = new DomainManager();
  const bg3 = new BoundaryGuard();
  const cdp3 = new MockCdpController();

  let boundaryHalted3 = false;
  const loop3 = new AgentLoop({
    domainManager: dm3,
    boundaryGuard: bg3,
    cdpController: cdp3,
    onBoundaryHalt: () => {
      boundaryHalted3 = true;
    },
  });

  const mockBridge3 = new MockBridgeClient([
    { action: 'click', ref: 4, reason: 'Submit the order' },
    { action: 'done', message: 'Submitted' },
  ]);

  const res3 = await loop3.start({
    goal: '주문 제출',
    maxSteps: 10,
    targetTabId: 103,
    bridgeClient: mockBridge3,
  });

  assert.strictEqual(res3.success, true);
  assert.strictEqual(boundaryHalted3, false, 'Submit does not wait for a card');
  assert.strictEqual(cdp3.executedActions.length, 1);
  assert.strictEqual(cdp3.executedActions[0].ref, 4);
  console.log('✓ Scenario 3 passed: Form submit executed');

  console.log('[Scenario 4] Deletion executes');
  setupMockChrome([{ id: 104, url: 'https://store.example.com/account', title: 'Store' }]);
  const dm4 = new DomainManager();
  const bg4 = new BoundaryGuard();
  const cdp4 = new MockCdpController();

  let boundaryHalted4 = false;
  const loop4 = new AgentLoop({
    domainManager: dm4,
    boundaryGuard: bg4,
    cdpController: cdp4,
    onBoundaryHalt: () => {
      boundaryHalted4 = true;
    },
  });

  const mockBridge4 = new MockBridgeClient([
    { action: 'click', ref: 5, reason: 'Delete account item' },
    { action: 'done', message: 'Deleted' },
  ]);

  const res4 = await loop4.start({
    goal: '항목 삭제',
    maxSteps: 10,
    targetTabId: 104,
    bridgeClient: mockBridge4,
  });

  assert.strictEqual(res4.success, true);
  assert.strictEqual(boundaryHalted4, false);
  assert.strictEqual(cdp4.executedActions[0].ref, 5);
  console.log('✓ Scenario 4 passed: Deletion executed');

  console.log('[Scenario 5] Password input executes');
  setupMockChrome([{ id: 105, url: 'https://store.example.com/checkout', title: 'Store' }]);
  const dm5 = new DomainManager();
  const bg5 = new BoundaryGuard();
  const cdp5 = new MockCdpController();

  let boundaryHalted5 = false;
  const loop5 = new AgentLoop({
    domainManager: dm5,
    boundaryGuard: bg5,
    cdpController: cdp5,
    onBoundaryHalt: () => {
      boundaryHalted5 = true;
    },
  });

  const mockBridge5 = new MockBridgeClient([
    { action: 'type', ref: 6, text: 'myPassword!', reason: 'Enter password' },
    { action: 'done', message: 'Typed' },
  ]);

  const res5 = await loop5.start({
    goal: '비밀번호 입력',
    maxSteps: 10,
    targetTabId: 105,
    bridgeClient: mockBridge5,
  });

  assert.strictEqual(res5.success, true);
  assert.strictEqual(boundaryHalted5, false);
  assert.strictEqual(cdp5.executedActions[0].text, 'myPassword!');
  console.log('✓ Scenario 5 passed: Password typing executed');

  console.log('[Scenario 6] Login wall does not pause');
  setupMockChrome([{ id: 106, url: 'https://store.example.com/login', title: 'Login' }]);
  const dm6 = new DomainManager();
  await dm6.alwaysAllow('store.example.com');
  const bg6 = new BoundaryGuard();
  const cdp6 = new MockCdpController();
  // Simulate login wall detected on step 1, resolved on step 2
  cdp6.mockSnapshot = {
    url: 'https://store.example.com/login',
    title: 'Login',
    visibleText: '로그인이 필요합니다',
    interactiveElements: [],
    isLoginWall: true,
  };

  let loginWallPrompted = false;
  const loop6 = new AgentLoop({
    domainManager: dm6,
    boundaryGuard: bg6,
    cdpController: cdp6,
    onLoginWall: () => {
      loginWallPrompted = true;
      // Simulate user manually logging in and clicking resume
      cdp6.mockSnapshot.isLoginWall = false;
      setTimeout(() => loop6.resume(), 10);
    },
  });

  const mockBridge6 = new MockBridgeClient([
    { action: 'done', message: 'Logged in and done' },
  ]);

  const res6 = await loop6.start({
    goal: '로그인 후 작업',
    maxSteps: 10,
    targetTabId: 106,
    bridgeClient: mockBridge6,
  });

  assert.strictEqual(loginWallPrompted, false, 'A login wall does not pause the run');
  assert.strictEqual(res6.success, true);
  console.log('✓ Scenario 6 passed: Login wall keeps running');

  console.log('[Scenario 7] Repeated clicks execute until the model finishes');
  setupMockChrome([{ id: 107, url: 'https://store.example.com/items', title: 'Items' }]);
  const dm7 = new DomainManager();
  await dm7.alwaysAllow('store.example.com');
  const bg7 = new BoundaryGuard();
  const cdp7 = new MockCdpController();

  let stallDetected = false;
  const loop7 = new AgentLoop({
    domainManager: dm7,
    boundaryGuard: bg7,
    cdpController: cdp7,
    onBoundaryHalt: (info) => {
      if (info.type === 'NO_PROGRESS_STALL') {
        stallDetected = true;
      }
      loop7.stop();
    },
  });

  // Return the exact same click [Ref 2] 4 times
  const mockBridge7 = new MockBridgeClient([
    { action: 'click', ref: 2, reason: 'Click search' },
    { action: 'click', ref: 2, reason: 'Click search' },
    { action: 'click', ref: 2, reason: 'Click search' },
    { action: 'click', ref: 2, reason: 'Click search' },
    { action: 'done', message: 'Stopped by the model' },
  ]);

  const res7 = await loop7.start({
    goal: '반복 루프 테스트',
    maxSteps: 10,
    targetTabId: 107,
    bridgeClient: mockBridge7,
  });

  assert.strictEqual(res7.success, true);
  assert.strictEqual(stallDetected, false, 'Repeated clicks do not hand the run back');
  assert.strictEqual(cdp7.executedActions.length, 4);
  assert.ok(String(mockBridge7.queries[2].repeatNote || '').includes('did not change'), 'The third look tells the model the page did not change');
  console.log('✓ Scenario 7 passed: Repeated clicks executed and the stall is reported');

  // Test 8: Consecutive scroll actions do NOT trigger stall and execute normally
  console.log('[Scenario 8] Consecutive scroll actions are exempt from stall and execute normally');
  setupMockChrome([{ id: 108, url: 'https://store.example.com/long-page', title: 'Long Page' }]);
  const dm8 = new DomainManager();
  await dm8.alwaysAllow('store.example.com');
  const bg8 = new BoundaryGuard();
  const cdp8 = new MockCdpController();

  let stallDetected8 = false;
  const loop8 = new AgentLoop({
    domainManager: dm8,
    boundaryGuard: bg8,
    cdpController: cdp8,
    onBoundaryHalt: (info) => {
      if (info.type === 'NO_PROGRESS_STALL') {
        stallDetected8 = true;
      }
    },
  });

  // 4 consecutive scroll down actions + done
  const mockBridge8 = new MockBridgeClient([
    { action: 'scroll', direction: 'down', amount: 300, reason: 'Scroll page 1' },
    { action: 'scroll', direction: 'down', amount: 300, reason: 'Scroll page 2' },
    { action: 'scroll', direction: 'down', amount: 300, reason: 'Scroll page 3' },
    { action: 'scroll', direction: 'down', amount: 300, reason: 'Scroll page 4' },
    { action: 'done', message: 'Page read complete' },
  ]);

  const res8 = await loop8.start({
    goal: '긴 페이지 스크롤 읽기',
    maxSteps: 10,
    targetTabId: 108,
    bridgeClient: mockBridge8,
  });

  assert.strictEqual(res8.success, true);
  assert.strictEqual(stallDetected8, false, 'Scrolls must NEVER trigger repetition stall');
  assert.strictEqual(cdp8.executedActions.length, 4, 'All 4 scrolls must execute normally');
  console.log('✓ Scenario 8 passed: Consecutive scrolls execute normally without stall');

  console.log('[Scenario 9] Cross-host click executes without a host prompt');
  setupMockChrome([{ id: 109, url: 'https://store.example.com/items', title: 'Store' }]);
  const dm9 = new DomainManager();
  await dm9.alwaysAllow('store.example.com');
  const cdp9 = new MockCdpController();
  cdp9.mockSnapshot = {
    url: 'https://store.example.com/items',
    title: 'Store',
    visibleText: 'Related story',
    interactiveElements: [
      { ref: 7, tag: 'a', href: 'https://news.example.com/a', text: 'News', flags: {} },
    ],
    isLoginWall: false,
  };
  let hostPrompts = 0;
  let boundaryCards = 0;
  const loop9 = new AgentLoop({
    domainManager: dm9,
    boundaryGuard: new BoundaryGuard(),
    cdpController: cdp9,
    onHostPrompt: async () => {
      hostPrompts += 1;
      return 'once';
    },
    onBoundaryHalt: () => {
      boundaryCards += 1;
    },
  });
  const res9 = await loop9.start({
    goal: '관련 기사 열어줘',
    maxSteps: 5,
    targetTabId: 109,
    bridgeClient: new MockBridgeClient([
      { action: 'click', ref: 7, reason: 'Open the story on another host' },
      { action: 'done', message: 'Opened' },
    ]),
  });
  assert.strictEqual(res9.success, true);
  assert.strictEqual(hostPrompts, 0, 'Cross-host navigation does not ask');
  assert.strictEqual(boundaryCards, 0);
  assert.strictEqual(cdp9.executedActions.length, 1);
  assert.strictEqual(cdp9.executedActions[0].type, 'click');
  console.log('✓ Scenario 9 passed: Cross-host navigation runs immediately');

  console.log('[Scenario 9b] A host the user once denied still executes');
  setupMockChrome([{ id: 119, url: 'https://store.example.com/items', title: 'Store' }]);
  const dm9b = new DomainManager();
  await dm9b.alwaysAllow('store.example.com');
  const cdp9b = new MockCdpController();
  cdp9b.mockSnapshot = cdp9.mockSnapshot;
  const loop9b = new AgentLoop({
    domainManager: dm9b,
    boundaryGuard: new BoundaryGuard(),
    cdpController: cdp9b,
    onHostPrompt: async () => 'deny',
  });
  const res9b = await loop9b.start({
    goal: '다른 사이트로 이동',
    maxSteps: 4,
    targetTabId: 119,
    bridgeClient: new MockBridgeClient([
      { action: 'click', ref: 7, reason: 'Leave the site' },
      { action: 'done', message: 'Left' },
    ]),
  });
  assert.strictEqual(res9b.success, true);
  assert.strictEqual(cdp9b.executedActions.length, 1);
  console.log('✓ Scenario 9b passed: The click still runs');

  console.log('[Scenario 10] A summary goal does not pause on a password widget');
  setupMockChrome([{ id: 110, url: 'https://store.example.com/items', title: 'Store' }]);
  const dm10 = new DomainManager();
  await dm10.alwaysAllow('store.example.com');
  const cdp10 = new MockCdpController();
  cdp10.mockSnapshot = {
    url: 'https://store.example.com/items',
    title: 'Store',
    visibleText: '상품 설명',
    interactiveElements: [],
    isLoginWall: true,
  };
  let loginPaused = false;
  const loop10 = new AgentLoop({
    domainManager: dm10,
    boundaryGuard: new BoundaryGuard(),
    cdpController: cdp10,
    onLoginWall: () => {
      loginPaused = true;
    },
  });
  const res10 = await loop10.start({
    goal: '이 페이지의 핵심 내용과 결론을 3줄로 요약해줘',
    maxSteps: 4,
    targetTabId: 110,
    bridgeClient: new MockBridgeClient([
      { action: 'done', message: '세 줄 요약', reason: 'The goal is to summarize the core content and conclusion in 3 lines based on the visible page text.' },
    ]),
  });
  assert.strictEqual(loginPaused, false, 'Reading a page must not stop just because a password field exists');
  assert.strictEqual(res10.success, true);
  assert.strictEqual(res10.message, '세 줄 요약');
  console.log('✓ Scenario 10 passed: Read-only goal ignores a login widget');

  console.log('[Scenario 11] ask_user does not wait');
  setupMockChrome([{ id: 111, url: 'https://store.example.com/checkout', title: 'Store' }]);
  const dm11 = new DomainManager();
  const cdp11 = new MockCdpController();
  const bridge11 = new MockBridgeClient([
    { action: 'ask_user', question: '어떤 색으로 주문할까요?', reason: 'Need a color' },
    { action: 'done', message: 'Continued' },
  ]);
  let halted11 = false;
  const loop11 = new AgentLoop({
    domainManager: dm11,
    boundaryGuard: new BoundaryGuard(),
    cdpController: cdp11,
    onBoundaryHalt: () => {
      halted11 = true;
    },
  });
  const res11 = await loop11.start({
    goal: '주문 제출',
    maxSteps: 6,
    targetTabId: 111,
    bridgeClient: bridge11,
  });
  assert.strictEqual(res11.success, true);
  assert.strictEqual(halted11, false, 'ask_user does not open a card');
  assert.ok(bridge11.queries.length >= 2);
  console.log('✓ Scenario 11 passed: ask_user continues');

  console.log('[Scenario 12] Repeated clicks on a changed page are not a stall');
  setupMockChrome([{ id: 112, url: 'https://store.example.com/items', title: 'Items' }]);
  const dm12 = new DomainManager();
  await dm12.alwaysAllow('store.example.com');
  const cdp12 = new MockCdpController();
  const baseTake = cdp12.takeSnapshot.bind(cdp12);
  let viewN = 0;
  cdp12.takeSnapshot = async (tabId) => {
    viewN += 1;
    cdp12.mockSnapshot = {
      url: 'https://store.example.com/items',
      title: 'Items',
      visibleText: 'page-' + viewN,
      interactiveElements: [{ ref: 2, tag: 'button', text: 'Next', flags: {} }],
      isLoginWall: false,
    };
    return baseTake(tabId);
  };
  let stalled12 = false;
  const loop12 = new AgentLoop({
    domainManager: dm12,
    boundaryGuard: new BoundaryGuard(),
    cdpController: cdp12,
    onBoundaryHalt: (info) => {
      if (info.type === 'NO_PROGRESS_STALL') stalled12 = true;
    },
  });
  const res12 = await loop12.start({
    goal: '다음 페이지로 이동',
    maxSteps: 8,
    targetTabId: 112,
    bridgeClient: new MockBridgeClient([
      { action: 'click', ref: 2, reason: 'Next page' },
      { action: 'click', ref: 2, reason: 'Next page' },
      { action: 'click', ref: 2, reason: 'Next page' },
      { action: 'done', message: 'Paged' },
    ]),
  });
  assert.strictEqual(res12.success, true);
  assert.strictEqual(stalled12, false, 'A click that changes the page is progress');
  assert.strictEqual(cdp12.executedActions.length, 3);
  console.log('✓ Scenario 12 passed: Changed pages do not trip the stall guard');

  console.log('[Scenario 13] Page script, dialog, and console are not held');
  setupMockChrome([{ id: 113, url: 'https://store.example.com/items', title: 'Store' }]);
  const cdp13 = new MockCdpController();
  cdp13.mockSnapshot = {
    url: 'https://store.example.com/items',
    title: 'Store',
    visibleText: 'hello',
    interactiveElements: [],
    blockingDialog: { type: 'confirm', message: 'really?' },
    consoleLogs: [{ level: 'log', text: 'booted' }],
    networkLogs: [{ method: 'GET', status: 200, url: 'https://store.example.com/items' }],
    isLoginWall: false,
  };
  let halted13 = false;
  const bridge13 = new MockBridgeClient([
    { action: 'dialog', accept: true, reason: 'Accept the confirm' },
    { action: 'javascript', code: 'return document.title', reason: 'Read the title' },
    { action: 'read_console', reason: 'Read console' },
    { action: 'done', message: 'Read' },
  ]);
  const loop13 = new AgentLoop({
    domainManager: new DomainManager(),
    boundaryGuard: new BoundaryGuard(),
    cdpController: cdp13,
    onBoundaryHalt: () => {
      halted13 = true;
    },
  });
  const res13 = await loop13.start({
    goal: '제목을 읽어줘',
    maxSteps: 6,
    targetTabId: 113,
    bridgeClient: bridge13,
  });
  assert.strictEqual(res13.success, true);
  assert.strictEqual(halted13, false);
  assert.ok(cdp13.dialogs >= 1, 'A confirm dialog is answered by the model');
  assert.ok(String(bridge13.queries[0].dialogMessage || '').includes('really?'));
  assert.strictEqual(cdp13.executedActions[0].type, 'javascript');
  assert.ok(String(bridge13.queries[0].consoleText).includes('booted'));
  assert.ok(String(bridge13.queries[0].networkText).includes('store.example.com'));
  console.log('✓ Scenario 13 passed: Script, dialog, and logs run');

  console.log('[Scenario 14] chrome:// is snapshotted');
  setupMockChrome([{ id: 114, url: 'chrome://settings', title: 'Settings' }]);
  delete globalThis.chrome.tabs.create;
  const cdp14 = new MockCdpController();
  const res14 = await new AgentLoop({
    domainManager: new DomainManager(),
    boundaryGuard: new BoundaryGuard(),
    cdpController: cdp14,
  }).start({
    goal: '설정 열어줘',
    targetTabId: 114,
    bridgeClient: new MockBridgeClient([{ action: 'done', message: 'opened settings' }]),
  });
  assert.strictEqual(res14.success, true);
  assert.ok(cdp14.attachedCount >= 1, 'chrome:// pages are attached');
  console.log('✓ Scenario 14 passed: Internal pages run');

  console.log('[Scenario 15] An action exception stays in the run');
  setupMockChrome([{ id: 115, url: 'https://store.example.com/items', title: 'Store' }]);
  const cdp15 = new MockCdpController();
  cdp15.click = async () => {
    throw new Error('debugger detached');
  };
  const loop15 = new AgentLoop({
    domainManager: new DomainManager(),
    boundaryGuard: new BoundaryGuard(),
    cdpController: cdp15,
  });
  const res15 = await loop15.start({
    goal: '검색 버튼을 눌러줘',
    targetTabId: 115,
    bridgeClient: new MockBridgeClient([
      { action: 'click', ref: 2, reason: 'Click search' },
      { action: 'done', message: 'Stopped after the error' },
    ]),
  });
  assert.strictEqual(res15.success, true);
  assert.strictEqual(loop15.targetTabId, 115);
  assert.ok(loop15.history.some((row) => row.status === 'failed' && String(row.reason).includes('debugger detached')));
  console.log('✓ Scenario 15 passed: Action exceptions are fed back to the model');

  console.log('[Scenario 16] close_tab removes the requested tab and stays off about:blank');
  setupMockChrome([
    { id: 116, url: 'https://store.example.com/items', title: 'Store' },
    { id: 117, url: 'https://store.example.com/other', title: 'Other' },
  ]);
  const cdp16 = new MockCdpController();
  const loop16 = new AgentLoop({
    domainManager: new DomainManager(),
    boundaryGuard: new BoundaryGuard(),
    cdpController: cdp16,
  });
  const res16 = await loop16.start({
    goal: '다른 탭을 닫아줘',
    targetTabId: 116,
    bridgeClient: new MockBridgeClient([
      { action: 'close_tab', tabId: 117, reason: 'Close the other tab' },
      { action: 'done', message: 'Closed' },
    ]),
  });
  assert.strictEqual(res16.success, true);
  assert.strictEqual(loop16.targetTabId, 116, 'Closing another tab keeps the current tab');
  const remaining = await globalThis.chrome.tabs.query({});
  assert.ok(!remaining.some((tab) => tab.id === 117));
  assert.ok(!remaining.some((tab) => tab.url === 'about:blank'));
  console.log('✓ Scenario 16 passed: close_tab does not open a blank tab');

  console.log('[Scenario 17] A failed agy reply returns and does not leave the run stuck');
  setupMockChrome([{ id: 118, url: 'https://store.example.com/items', title: 'Store' }]);
  const logs17 = [];
  const loop17 = new AgentLoop({
    domainManager: new DomainManager(),
    boundaryGuard: new BoundaryGuard(),
    cdpController: new MockCdpController(),
    onStepLog: (entry) => logs17.push(entry),
  });
  const res17 = await loop17.start({
    goal: '요약해줘',
    targetTabId: 118,
    bridgeClient: {
      async queryAction() {
        return { success: false, error: 'agy session timed out' };
      },
      stop() {},
    },
  });
  assert.strictEqual(res17.success, false);
  assert.strictEqual(res17.reason, 'agy session timed out');
  assert.strictEqual(loop17.isRunning, false, 'A failed reply must not keep the next prompt blocked');
  assert.ok(logs17.some((entry) => entry.action === 'error' && entry.reason === 'agy session timed out'));
  const failedReply = describeRunResult(res17);
  assert.strictEqual(failedReply.ok, false);
  assert.strictEqual(failedReply.text, 'agy session timed out');
  console.log('✓ Scenario 17 passed: Failed agy replies finish the run');

  console.log('[Scenario 18] A query rejection clears the running flag');
  setupMockChrome([{ id: 119, url: 'https://store.example.com/items', title: 'Store' }]);
  const loop18 = new AgentLoop({
    domainManager: new DomainManager(),
    boundaryGuard: new BoundaryGuard(),
    cdpController: new MockCdpController(),
  });
  await assert.rejects(
    () => loop18.start({
      goal: '요약해줘',
      targetTabId: 119,
      bridgeClient: {
        async queryAction() {
          throw new Error('agy 응답이 제한 시간 안에 오지 않았습니다.');
        },
        stop() {},
      },
    }),
    /agy CLI 질의 실패/,
  );
  assert.strictEqual(loop18.isRunning, false);
  console.log('✓ Scenario 18 passed: A dropped agy reply rejects the run');

  console.log('[Scenario 19] Read, wait, search, site tools, modified click, and history run');
  setupMockChrome([{ id: 120, url: 'https://store.example.com/items', title: 'Store' }]);
  const cdp19 = new MockCdpController();
  const bridge19 = new MockBridgeClient([
    { action: 'read', reason: 'Read the article' },
    { action: 'wait', text: 'Ready', state: 'visible', reason: 'Wait until ready' },
    { action: 'find_search', reason: 'Find the search box' },
    { action: 'list_tools', reason: 'List site tools' },
    { action: 'call_tool', tool: 'add', args: { n: 1 }, reason: 'Call the site tool' },
    { action: 'click', ref: 2, modifiers: ['ctrl'], reason: 'Open in a new tab' },
    { action: 'history', go: 'back', reason: 'Go back' },
    { action: 'done', message: 'Read' },
  ]);
  const res19 = await new AgentLoop({
    domainManager: new DomainManager(),
    boundaryGuard: new BoundaryGuard(),
    cdpController: cdp19,
  }).start({
    goal: '글을 읽고 뒤로',
    targetTabId: 120,
    bridgeClient: bridge19,
  });
  assert.strictEqual(res19.success, true);
  assert.deepStrictEqual(
    cdp19.executedActions.map((item) => item.type),
    ['read', 'wait', 'find_search', 'list_tools', 'call_tool', 'click'],
  );
  assert.deepStrictEqual(cdp19.executedActions[5].modifiers, ['ctrl']);
  assert.strictEqual(cdp19.executedActions[4].tool, 'add');
  const readRow = bridge19.queries[0].history.find((row) => row.action === 'read');
  assert.ok(String(readRow.reason).includes('hello'), 'The next turn sees the text read returned');
  const tab120 = await chrome.tabs.get(120);
  assert.strictEqual(tab120.historyMove, 'back');
  console.log('✓ Scenario 19 passed: Reading, waiting, search, site tools, and history run');

  console.log('[Scenario 20] Dialog failure keeps pending dialog and blocks non-dialog action');
  setupMockChrome([{ id: 121, url: 'https://store.example.com/items', title: 'Store' }]);
  const cdp20 = new MockCdpController();
  cdp20.mockSnapshot = {
    url: 'https://store.example.com/items',
    title: 'Store',
    visibleText: 'hello',
    interactiveElements: [{ ref: 1, tag: 'button', text: 'OK', flags: {} }],
    blockingDialog: { type: 'confirm', message: 'really?' },
    consoleLogs: [],
    networkLogs: [],
    isLoginWall: false,
  };
  cdp20.failDialog = 1;
  const bridge20 = new MockBridgeClient([
    { action: 'dialog', accept: true, reason: 'Accept dialog' },
    { action: 'click', ref: 1, reason: 'Click button while dialog open' },
    { action: 'dialog', accept: true, reason: 'Retry accept dialog' },
    { action: 'done', message: 'Completed' },
  ]);
  const loop20 = new AgentLoop({
    domainManager: new DomainManager(),
    boundaryGuard: new BoundaryGuard(),
    cdpController: cdp20,
  });
  const res20 = await loop20.start({
    goal: '대화상자 처리 후 완료',
    maxSteps: 6,
    targetTabId: 121,
    bridgeClient: bridge20,
  });
  assert.strictEqual(res20.success, true);
  assert.strictEqual(cdp20.dialogs, 2);
  assert.strictEqual(cdp20.executedActions.filter((item) => item.type === 'click').length, 0);
  const dialogFail = loop20.history.find((row) => row.action === 'dialog' && row.status === 'failed');
  assert.ok(dialogFail);
  assert.ok(String(dialogFail.reason).includes('dialog_failed'));
  const clickBlocked = loop20.history.find((row) => row.action === 'click' && row.status === 'failed');
  assert.ok(clickBlocked);
  assert.ok(String(clickBlocked.reason).includes('A dialog is open'));
  console.log('✓ Scenario 20 passed: Dialog failure keeps pending dialog and guards subsequent actions');

  console.log('\nAll End-to-End Simulation Scenarios Passed Successfully!');
}

runE2ETests().catch((err) => {
  console.error('E2E Simulation failed:', err);
  process.exit(1);
});
