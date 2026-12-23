import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
import { createSecretVault } from '../extension/settings/secret-values.js';
import { createConnectionController } from '../extension/connection/sidepanel-connection.js';
import { createSettingsController } from '../extension/settings/settings-controller.js';
import { createRunController } from '../extension/ui/run-controller.js';
import { createSidepanelState } from '../extension/ui/sidepanel-state.js';
import { USER_INSTRUCTIONS_LIMIT } from '../extension/settings/user-instructions.js';
import { AgentSessionError } from '../bridge/backends/agent-session-error.js';
import { AgySession } from '../bridge/backends/agy-session.js';
import { PAUSE_ABORT_REASON } from '../bridge/backends/agent-process.js';
import { LIMIT_OUTCOME } from '../extension/shared/limit-outcomes.js';

process.env.AGY_BRIDGE_TOKEN ||= `agy-test-token-${process.pid}`;
const { armIdleClose, closeSession, armStandbySession, claimStandbySession, closeAllStandbySessions, standbySessions, setSessionFactory, resetSessionFactory } = await import('../bridge/server.js');
const { askSession, rememberRunImages } = await import('../bridge/core/session-registry.js');

test('standby matches model, effort and effective image capabilities before startup finishes', async () => {
  const { promise: startup, resolve: finishStartup } = Promise.withResolvers();
  class PendingAgySession extends AgySession {
    start() { return startup; }
    isLive() { return !this.dead; }
    async close() { this.dead = true; }
  }
  setSessionFactory((options) => new PendingAgySession({ ...options, agyPath: 'agy' }));
  const ws = {};
  const options = { backend: 'agy', scope: 'local-read', model: '', runId: 'run', conversationId: 'thread' };
  try {
    const auto = armStandbySession(ws, options);
    const explicit = { ...options, model: 'selected-model' };
    assert.equal(await claimStandbySession(ws, explicit), null);
    assert.equal(auto.dead, true);
    const nextAuto = armStandbySession(ws, options);
    const selected = armStandbySession(ws, explicit);
    assert.notEqual(selected, nextAuto);
    assert.equal(nextAuto.dead, true);
    assert.equal(await claimStandbySession(ws, { ...explicit, effort: 'high' }), null);
    const low = armStandbySession(ws, explicit);
    const highOptions = { ...explicit, effort: 'high' };
    const high = armStandbySession(ws, highOptions);
    assert.equal(low.dead, true);

    rememberRunImages(ws, options.runId, [{ mimeType: 'image/png', data: 'AAAA' }]);
    const viewer = armStandbySession(ws, highOptions);
    assert.equal(high.dead, true);
    assert.equal(armStandbySession(ws, highOptions), viewer);
    const screenOptions = { ...highOptions, runId: 'screen-run', screenToModel: true };
    const screen = armStandbySession(ws, screenOptions);
    assert.equal(viewer.dead, true);
    assert.equal(armStandbySession(ws, screenOptions), screen);
    assert.equal(await claimStandbySession(ws, screenOptions), screen);
    assert.equal(screen.dead, false);
    await screen.close();

    const browserOptions = { ...screenOptions, scope: 'browser' };
    const browser = armStandbySession(ws, browserOptions);
    assert.equal(browser.viewsImages, false);
    assert.equal(browser.screenToModel, false);
    assert.equal(armStandbySession(ws, browserOptions), browser);
    assert.equal(await claimStandbySession(ws, browserOptions), browser);
    await browser.close();
  } finally {
    finishStartup();
    await closeAllStandbySessions();
    resetSessionFactory();
  }
});

test('primitive time abort retains metrics from an earlier attempt', async () => {
  const controller = new AbortController();
  const ws = {};
  const usage = { totalTokens: 41 };
  setSessionFactory((options, { revived }) => ({
    ...options,
    async start() {},
    async ask() {
      if (revived) {
        controller.abort(LIMIT_OUTCOME.TIME);
        throw controller.signal.reason;
      }
      throw Object.assign(new AgentSessionError('Session ended'), {
        usage, modelMs: 43, startupMs: 17, attempts: 2,
      });
    },
    async close() {},
  }));
  try {
    await assert.rejects(askSession(ws, { backend: 'agy', runId: 'timeout' }, controller.signal), (error) => {
      assert.ok(error instanceof Error);
      assert.equal(error.cause, LIMIT_OUTCOME.TIME);
      assert.deepEqual(error.usage, usage);
      assert.equal(error.timings.modelMs, 43);
      assert.ok(error.timings.sessionMs >= 17);
      assert.equal(error.retries, 1);
      return true;
    });
  } finally {
    await closeSession(ws);
    resetSessionFactory();
  }
});

test('consecutive pauses keep their metrics off the shared abort reason', async () => {
  const ws = {};
  const msg = { backend: 'agy', runId: 'pause', conversationId: 'thread' };
  const usage = { totalTokens: 29 };
  const firstController = new AbortController();
  const secondController = new AbortController();
  setSessionFactory((options) => ({
    ...options,
    async start() {},
    async ask() {
      throw Object.assign(new AgentSessionError('Session ended'), {
        usage, modelMs: 31, attempts: 3,
      });
    },
    async close() {
      firstController.abort(PAUSE_ABORT_REASON);
    },
  }));
  secondController.abort(PAUSE_ABORT_REASON);
  try {
    const failures = [];
    for (const controller of [firstController, secondController]) {
      await assert.rejects(askSession(ws, msg, controller.signal), (error) => {
        assert.ok(error instanceof Error);
        assert.equal(error.cause, PAUSE_ABORT_REASON);
        failures.push(error);
        return true;
      });
    }
    const [first, second] = failures;
    assert.notEqual(first, second);
    assert.deepEqual(first.usage, usage);
    assert.equal(first.timings.modelMs, 31);
    assert.equal(first.retries, 2);
    assert.equal(second.usage, null);
    assert.deepEqual(second.timings, { sessionMs: 0, modelMs: 0 });
    assert.equal(second.retries, 0);
    for (const field of ['usage', 'timings', 'retries']) {
      assert.equal(Object.hasOwn(PAUSE_ABORT_REASON, field), false);
    }
  } finally {
    await closeSession(ws);
    resetSessionFactory();
  }
});

test('standby renews its idle deadline and isolates connections', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const log = t.mock.method(console, 'log', () => {});
  setSessionFactory((options) => ({
    ...options, proc: { exitCode: null }, dead: false,
    async start() {},
    async close() { this.dead = true; },
  }));
  try {
    const a = {};
    const b = {};
    const first = armStandbySession(a, { scope: 'browser' });
    t.mock.timers.tick(40000);
    assert.equal(armStandbySession(a, { scope: 'browser' }), first);
    const second = armStandbySession(b, { scope: 'browser' });
    assert.equal(first.dead, false);
    t.mock.timers.tick(20000);
    assert.equal(standbySessions.get(a), first);
    const replacement = armStandbySession(b, { scope: 'local-read' });
    assert.equal(second.dead, true);
    assert.equal(first.dead, false);
    assert.equal(await claimStandbySession(b, { scope: 'local-read' }), replacement);
    t.mock.timers.tick(40000);
    assert.equal(first.dead, true);
    assert.equal(replacement.dead, false);
    assert.equal(standbySessions.has(a), false);
    const renewed = armStandbySession(a, { scope: 'browser' });
    assert.notEqual(renewed, first);
    assert.equal(await claimStandbySession(a, { scope: 'local-read' }), null);
    assert.equal(renewed.dead, true);

    const metrics = log.mock.calls
      .map(({ arguments: [line] }) => line)
      .filter((line) => line.startsWith('[Bridge] Standby:'))
      .map((line) => {
        const match = /^\[Bridge\] Standby: claimed=(\d+) \(\d+\.\d%\), unused=(\d+) \(\d+\.\d%\), pending=(\d+)$/.exec(line);
        assert.ok(match, `Unexpected standby metrics format: ${line}`);
        return match.slice(1).map(Number);
      });
    assert.equal(metrics.length, 4);
    const [[claimed, unused], afterClaim, afterExpiry, afterMismatch] = metrics;
    assert.deepEqual(afterClaim, [claimed + 1, unused, 1]);
    assert.deepEqual(afterExpiry, [claimed + 1, unused + 1, 0]);
    assert.deepEqual(afterMismatch, [claimed + 1, unused + 2, 0]);
  } finally {
    await closeAllStandbySessions();
    resetSessionFactory();
  }
});

test('late startup failure does not close a replacement or claimed session', async () => {
  let rejectStart;
  setSessionFactory((options) => ({
    ...options, proc: { exitCode: null }, dead: false,
    start() {
      const { promise, reject } = Promise.withResolvers();
      rejectStart = reject;
      return promise;
    },
    async close() { this.dead = true; },
  }));
  try {
    const ws = {};
    armStandbySession(ws, { scope: 'browser' });
    const rejectOld = rejectStart;
    const replacement = armStandbySession(ws, { scope: 'local-read' });
    rejectOld(new Error('old startup failed'));
    await Promise.resolve();
    assert.equal(standbySessions.get(ws), replacement);
    assert.equal(replacement.dead, false);
    const rejectClaimed = rejectStart;
    assert.equal(await claimStandbySession(ws, { scope: 'local-read' }), replacement);
    const next = armStandbySession(ws, { scope: 'browser' });
    rejectClaimed(new Error('claimed startup failed'));
    await Promise.resolve();
    assert.equal(standbySessions.get(ws), next);
    assert.equal(replacement.dead, false);
    assert.equal(next.dead, false);
  } finally {
    await closeAllStandbySessions();
    resetSessionFactory();
  }
});

test('panel throttles preparation while typing and retries after idle expiry', () => {
  const connSource = fs.readFileSync(new URL('../extension/connection/sidepanel-connection.js', import.meta.url), 'utf8');
  const startMarker = '  function maybePrepareSession() {';
  const endMarker = '  function connectionStates() {';
  const startIdx = connSource.indexOf(startMarker);
  const endIdx = connSource.indexOf(endMarker, startIdx === -1 ? 0 : startIdx);
  assert.notEqual(startIdx, -1, `Expected "${startMarker}" in sidepanel-connection.js`);
  assert.notEqual(endIdx, -1, `Expected "${endMarker}" after "${startMarker}" in sidepanel-connection.js`);
  const prepare = connSource.slice(startIdx, endIdx)
    .replaceAll('state.', '')
    .replaceAll('dom.', '')
    .replaceAll('callbacks.', '');
  let now = 0;
  const calls = [];
  const context = vm.createContext({
    preparedStandby: false,
    lastStandbyPrepareAt: 0,
    lastPreparedUrl: '',
    conversationId: 'chat-1',
    savedUserInstructions: '',
    runActive: false,
    secretVaultLoaded: true,
    secretVault: createSecretVault([]),
    currentTab: { url: 'https://news.example.com/a' },
    performance: { now: () => now },
    bridgeClient: { isConnected: true, prepareSession: (options) => calls.push(options) },
    agentState: { loggedIn: true },
    selectedAgent: () => ({ backend: 'codex', model: 'model-id', effort: 'low', supportsImages: false }),
    execScope: 'browser',
    modelScreenAllowed: () => false, drawerModelScreenToggle: null,
  });
  vm.runInContext(prepare, context);
  const input = () => vm.runInContext('maybePrepareSession()', context);
  input();
  now = 19999;
  input();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].backend, 'codex');
  assert.equal(calls[0].url, 'https://news.example.com/a');
  context.currentTab = { url: 'https://shop.example.org/item' };
  input();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, 'https://shop.example.org/item');
  now = 39999;
  input();
  assert.equal(calls.length, 3);
  now = 90000;
  input();
  assert.equal(calls.length, 4);
  context.runActive = true;
  now += 20000;
  input();
  assert.equal(calls.length, 4);
  context.runActive = false;
  context.bridgeClient.isConnected = false;
  input();
  assert.equal(calls.length, 4);
  context.bridgeClient.isConnected = true;
  vm.runInContext('preparedStandby = false', context);
  input();
  assert.equal(calls.length, 5);
});

test('panel debounces instruction storage and standby updates, then flushes on blur and pagehide', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const listeners = new Map();
  const editor = { value: '', addEventListener: (event, handler) => listeners.set(event, handler) };
  const count = {};
  const noticeClasses = new Set(['hidden']);
  const prepared = [];
  const saved = [];
  const noop = () => {};
  const stubEl = () => ({ addEventListener: noop, classList: { add: noop, remove: noop, toggle: noop } });
  const state = createSidepanelState();
  Object.assign(state, {
    conversationId: 'manual-session',
    execScope: 'browser',
    runActive: false,
    secretVaultLoaded: true,
    secretVault: createSecretVault(),
    currentTab: { url: 'https://example.com' },
    agentState: { loggedIn: true },
  });
  const bridgeClient = {
    isConnected: true,
    prepareSession: ({ userInstructions }) => prepared.push(userInstructions),
    endConversation: noop,
  };
  const mockChrome = {
    storage: {
      local: {
        get: async () => ({}),
        set: async (settings) => saved.push(settings.userInstructions),
      },
    },
  };
  const mockDocument = { activeElement: null, visibilityState: 'visible' };
  const mockWindow = { addEventListener: (event, handler) => listeners.set(event, handler) };
  const previousChrome = globalThis.chrome;
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  globalThis.chrome = mockChrome;
  globalThis.document = mockDocument;
  globalThis.window = mockWindow;
  try {
    const connection = createConnectionController({
      state,
      dom: { promptInput: { value: 'goal' } },
      bridgeClient,
      runHistoryStore: {},
      callbacks: {
        selectedAgent: () => ({ supportsImages: false }),
      },
    });
    const settings = createSettingsController({
      state,
      dom: {
        drawerUserInstructions: editor,
        drawerUserInstructionsCount: count,
        drawerUserInstructionsNotice: {
          classList: {
            add: (name) => noticeClasses.add(name),
            toggle: (name, force) => (force ? noticeClasses.add(name) : noticeClasses.delete(name)),
          },
        },
        promptInput: { value: 'goal' },
        btnOpenSettings: stubEl(),
        btnCloseSettings: stubEl(),
        drawerBackendSelect: stubEl(),
        settingsDrawer: stubEl(),
        btnChooseBridgeTokenFile: stubEl(),
        btnSaveDrawerToken: stubEl(),
        btnRunDiagnostics: stubEl(),
        btnRunDiagnosticsForce: stubEl(),
        drawerHistoryToggle: stubEl(),
        drawerHistoryMaskToggle: stubEl(),
        drawerLocaleSelect: stubEl(),
        drawerSendKey: stubEl(),
        drawerThemeSelect: stubEl(),
        drawerScheduledNotificationsToggle: stubEl(),
        drawerInteractiveNotificationsToggle: stubEl(),
        drawerHistoryMaxEntriesInput: stubEl(),
        drawerHistoryMaxDaysInput: stubEl(),
        btnClearHistorySettings: stubEl(),
        schedType: stubEl(),
        schedWatchField: stubEl(),
        btnCreateShortcut: stubEl(),
        btnExportSettings: stubEl(),
        btnImportSettings: stubEl(),
        settingsImportInput: stubEl(),
      },
      services: {
        settingsTransferUi: { handleImportSettingsFile: noop },
      },
      api: {
        maybePrepareSession: () => connection.maybePrepareSession(),
      },
    });
    settings.setupSettingsDrawerListeners();

    const { queries, run } = createPanelRunHarness({ state, bridgeClient });
    const receive = (newValue) => settings.applySavedUserInstructions(newValue);

    receive('old');
    connection.maybePrepareSession();
    receive('latest');
    assert.equal(editor.value, 'latest');
    assert.equal(count.textContent, `6/${USER_INSTRUCTIONS_LIMIT}`);
    connection.maybePrepareSession();
    assert.deepEqual(prepared, ['old', 'latest']);
    await run('clean editor');
    assert.equal(queries.at(-1).userInstructions, 'latest');
    assert.ok(noticeClasses.has('hidden'));

    mockDocument.activeElement = editor;
    editor.value = 'local';
    listeners.get('input')();
    t.mock.timers.tick(200);
    editor.value = 'local draft';
    listeners.get('input')();
    assert.equal(count.textContent, `11/${USER_INSTRUCTIONS_LIMIT}`);
    t.mock.timers.tick(399);
    assert.deepEqual(saved, []);
    assert.deepEqual(prepared, ['old', 'latest']);
    await run('unflushed editor');
    assert.equal(queries.at(-1).userInstructions, 'local draft');
    t.mock.timers.tick(1);
    assert.deepEqual(saved, ['local draft']);
    assert.deepEqual(prepared, ['old', 'latest', 'local draft']);
    receive('local draft');
    assert.ok(noticeClasses.has('hidden'));
    receive('remote');
    assert.ok(!noticeClasses.has('hidden'));
    assert.deepEqual(saved, ['local draft']);
    assert.equal(editor.value, 'local draft');
    assert.equal(count.textContent, `11/${USER_INSTRUCTIONS_LIMIT}`);
    connection.maybePrepareSession();
    assert.deepEqual(prepared, ['old', 'latest', 'local draft', 'remote']);
    await run('edited editor');
    assert.equal(queries.at(-1).userInstructions, 'remote');

    mockDocument.activeElement = null;
    listeners.get('blur')();
    assert.equal(editor.value, 'remote');
    assert.equal(count.textContent, `6/${USER_INSTRUCTIONS_LIMIT}`);
    assert.ok(noticeClasses.has('hidden'));

    mockDocument.activeElement = editor;
    receive(undefined);
    connection.maybePrepareSession();
    assert.equal(editor.value, 'remote');
    assert.equal(prepared.at(-1), '');
    assert.ok(!noticeClasses.has('hidden'));

    editor.value = 'remote edited';
    listeners.get('input')();
    assert.deepEqual(saved, ['local draft']);
    mockDocument.activeElement = null;
    listeners.get('blur')();
    assert.equal(editor.value, 'remote edited');
    assert.deepEqual(saved, ['local draft', 'remote edited']);
    assert.equal(prepared.at(-1), 'remote edited');
    assert.ok(noticeClasses.has('hidden'));

    mockDocument.activeElement = editor;
    editor.value = 'final edit';
    listeners.get('input')();
    listeners.get('pagehide')();
    assert.equal(prepared.at(-1), 'final edit');
    t.mock.timers.tick(500);
    assert.deepEqual(saved, ['local draft', 'remote edited', 'final edit']);
  } finally {
    globalThis.chrome = previousChrome;
    globalThis.document = previousDocument;
    globalThis.window = previousWindow;
  }
});

function createPanelRunHarness({ state = createSidepanelState(), bridgeClient } = {}) {
  const queries = [];
  const history = [];
  const closedConversations = [];
  const noop = () => {};
  if (!state.conversationId) state.conversationId = 'manual-session';
  if (!state.secretVault) state.secretVault = createSecretVault();
  const resolvedBridgeClient = bridgeClient || { endConversation: (id) => closedConversations.push(id) };
  const runHistoryStore = {
    async recordTurn(record) {
      const id = record.threadId ?? `thread-${history.length}`;
      history.push({ ...record, id });
      return { id };
    },
  };
  const submitQueue = [];
  class FakeAgentLoop {
    observedHosts = new Set();

    async start(query) {
      queries.push(query);
      return { success: true, message: `${query.goal} 답변` };
    }
  }
  const btnStub = () => ({ disabled: false, classList: { toggle: noop } });
  const controller = createRunController({
    state,
    dom: {
      btnNewChat: btnStub(),
      drawerBackendSelect: btnStub(),
      tabContextPill: btnStub(),
      promptInput: { placeholder: '' },
      btnSend: btnStub(),
      btnStop: btnStub(),
      btnSteer: btnStub(),
      submitQueuePanel: { classList: { toggle: noop }, contains: () => false },
      submitQueueStatus: { textContent: '' },
      submitQueueList: { replaceChildren: noop },
    },
    services: {
      readContinuations: new Map(),
      bridgeClient: resolvedBridgeClient,
      cdpController: {},
      AgentLoopClass: FakeAgentLoop,
      submitGate: { leave: noop },
      submitQueue,
      runHistoryStore,
      historyView: { syncRetryState: noop },
      boundTabId: 1,
      lateRunUsage: { remember: noop },
    },
    api: {
      isCurrentBridgeSettings: () => true,
      createTurnMetricsRenderer: () => noop,
      hideExtractSaveTools: noop,
      renderInThreadDone: (text, turn) => Object.assign(turn, { outcome: 'done', answerText: text }),
      renderInThreadError: (message) => assert.fail(message),
      renderAgentSettingAvailability: noop,
      renderSendKeyHints: noop,
      closeTabPicker: noop,
      applyBridgeSettings: noop,
      showExtractSaveTool: noop,
      finishTurn: noop,
      refreshSecretVault: async () => {},
      finishRunGif: noop,
      refreshActiveTab: noop,
      saveTurnToHistory: (turn, params) => controller.saveTurnToHistory(turn, params),
    },
  });
  const run = (goal, options) => controller.executeAgentTurn(
    goal,
    { card: { classList: { remove: noop } } },
    { agent: {}, ...options },
    { conversationId: 'manual-session' },
  );
  return { controller, run, queries, history, closedConversations };
}

test('scheduled and MCP runs keep manual conversation and history separate', async () => {
  const previousChrome = globalThis.chrome;
  const previousDocument = globalThis.document;
  globalThis.chrome = { storage: { local: { get: async () => ({}) } } };
  globalThis.document = { visibilityState: 'visible', activeElement: null };
  try {
    const { run, queries, history, closedConversations } = createPanelRunHarness();
    await run('수동 첫 질문');
    await run('예약 목표', { isScheduled: true });
    await run('MCP 목표', { mcp: true, mcpGoal: true });
    await run('MCP 단축어', { mcp: true });
    await run('수동 후속 질문');

    assert.deepEqual(queries.map((query) => query.conversationId), ['manual-session', '', '', '', 'manual-session']);
    assert.deepEqual(closedConversations, []);
    assert.deepEqual(structuredClone(queries.map((query) => query.threadContext)), [
      [], [], [], [], [{ goal: '수동 첫 질문', result: '수동 첫 질문 답변' }],
    ]);
    assert.deepEqual(history.map(({ id, turn }) => [id, turn.result]), [
      ['thread-0', '수동 첫 질문 답변'],
      ['thread-1', '예약 목표 답변'],
      ['thread-2', 'MCP 목표 답변'],
      ['thread-3', 'MCP 단축어 답변'],
      ['thread-0', '수동 후속 질문 답변'],
    ]);
  } finally {
    globalThis.chrome = previousChrome;
    globalThis.document = previousDocument;
  }
});

test('idle and standby timers do not retain the event loop', async (t) => {
  const timers = [];
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (...args) => {
    const timer = schedule(...args);
    timers.push(timer);
    return timer;
  });
  setSessionFactory((options) => ({
    ...options, proc: { exitCode: null }, dead: false,
    async start() {},
    async close() { this.dead = true; },
  }));
  const ws = {};
  try {
    armIdleClose(ws);
    armStandbySession(ws, { scope: 'browser' });
    assert.ok(timers.length >= 2);
    assert.ok(timers.every((timer) => !timer.hasRef()));
  } finally {
    await closeSession(ws);
    await closeAllStandbySessions();
    resetSessionFactory();
  }
});

test('bridge/session-registry shares session, standby, and image cache state with server re-exports', async () => {
  const registry = await import('../bridge/core/session-registry.js');
  const server = await import('../bridge/server.js');
  const sharedExports = [
    'SESSION_IDLE_LIMIT_MS',
    'STANDBY_IDLE_LIMIT_MS',
    'armIdleClose',
    'armRunImagesIdle',
    'armStandbySession',
    'askSession',
    'claimStandbySession',
    'closeAllSessions',
    'closeAllStandbySessions',
    'closeRunSession',
    'closeSession',
    'closeStandbySession',
    'forgetClientRunImages',
    'forgetRunImages',
    'rememberRunImages',
    'rememberSession',
    'resetSessionFactory',
    'runImagesFor',
    'sessions',
    'setSessionFactory',
    'standbySessions',
    'summarizeTurnMetrics',
  ];
  for (const name of sharedExports) {
    assert.equal(server[name], registry[name], `server.${name} must re-export bridge/core/session-registry.js`);
  }
  const ws = {};
  const image = { name: 'a.png', mimeType: 'image/png', data: 'AAAA' };
  registry.rememberRunImages(ws, 'run-1', [image]);
  assert.deepEqual(server.runImagesFor(ws, 'run-1'), [image]);
  server.forgetRunImages(ws, 'run-1');
  assert.deepEqual(registry.runImagesFor(ws, 'run-1'), []);
});
