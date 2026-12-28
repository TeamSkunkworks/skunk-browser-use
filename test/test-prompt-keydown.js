import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { slashQuery } from '../extension/ui/slash-query.js';
import { headerTabId } from '../extension/ui/header-tab.js';
import { tabDomain } from '../extension/ui/tab-picker.js';
import { createSubmitGate, evaluateSubmitPrerequisites } from '../extension/ui/submit-gate.js';
import { parseAllowedHosts, resolveConfirmRiskyActions } from '../extension/agent/risky-actions.js';
import { containsSecretReference } from '../extension/schedule/scheduled-runner.js';
import { createBatchTabTracker, formatBatchRefusalReason, resolveRowOutcome, runBatchSequentially, summarizeBatchOutcome } from '../extension/schedule/shortcut-batch.js';

const entrySource = readFileSync(new URL('../extension/sidepanel.js', import.meta.url), 'utf8');
const slashSource = readFileSync(new URL('../extension/ui/slash-batch-controller.js', import.meta.url), 'utf8');
const runSource = readFileSync(new URL('../extension/ui/run-controller.js', import.meta.url), 'utf8');
const settingsSource = readFileSync(new URL('../extension/settings/settings-controller.js', import.meta.url), 'utf8');
const connSource = readFileSync(new URL('../extension/connection/sidepanel-connection.js', import.meta.url), 'utf8');
const tabPickerSource = readFileSync(new URL('../extension/ui/tab-picker.js', import.meta.url), 'utf8');
const allModularSource = [entrySource, slashSource, runSource, settingsSource, connSource, tabPickerSource].join('\n');
function extractModFn(name, fileSource = allModularSource) {
  const m = fileSource.match(new RegExp(`^  (?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?^  \\}`, 'm'));
  assert.ok(m, `${name} missing`);
  return m[0]
    .replaceAll('state.', '')
    .replaceAll('dom.', '')
    .replaceAll('api.', '')
    .replaceAll('services.', '');
}
function makeElement(id) {
  const attributes = new Map();
  const classes = new Set(['hidden']);
  const children = [];
  return {
    id,
    attributes,
    dataset: {},
    setAttribute: (name, value) => attributes.set(name, value),
    getAttribute: (name) => attributes.get(name) ?? null,
    removeAttribute: (name) => attributes.delete(name),
    classList: {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
      toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
    },
    appendChild: (child) => children.push(child),
    append: (...nodes) => children.push(...nodes),
    replaceChildren: (...nodes) => children.splice(0, children.length, ...nodes),
    addEventListener(type, listener) { this[`on${type}`] = listener; },
    focus() {},
    get firstElementChild() { return children[0]; },
    set innerHTML(value) { if (!value) children.length = 0; },
    querySelectorAll: () => children,
    scrollIntoView() {},
  };
}

function setup({ sendKey = 'enter', isMac = false, pauseState = 'none', shortcut = null } = {}) {
  const promptCombobox = makeElement('promptCombobox');
  const promptInput = makeElement('promptInput');
  const slashPopup = makeElement('slashPopup');
  const slashPopupList = makeElement('slashPopupList');
  const announcements = [];
  const slashPopupStatus = {
    ...makeElement('slashPopupStatus'),
    set textContent(text) { announcements.push(text); },
    get textContent() { return announcements.at(-1); },
  };
  const submitted = [];
  const selected = [];
  const pending = new Map();
  const names = [
    'handlePromptInput', 'refreshSlashSearch', 'renderSlashPopup', 'selectSlashItem', 'updateSlashSelection',
    'hideSlashPopup', 'resetSlashPopup', 'setSlashListStatus', 'restoreSlashPopupChrome', 'handlePromptKeydown',
  ];
  const functions = names.map((name) => extractModFn(name, slashSource));
  const context = {
    sendKey, isMac, promptCombobox, promptInput, slashPopup, slashPopupList, slashPopupStatus, slashQuery,
    promptRevision: 0,
    slashPopupLabel: makeElement('slashPopupLabel'),
    slashPopupHints: makeElement('slashPopupHints'),
    slashFillOpen: false,
    composerShortcut: shortcut,
    runningUiState: { pauseState },
    runActive: false,
    currentAgentLoop: null,
    resizePromptInput() {},
    maybePrepareSession() {},
    document: { createElement: () => makeElement() },
    escapeHtml: String,
    t: (key) => key,
    scheduler: { searchShortcuts: (query) => new Promise((resolve) => pending.set(query, resolve)) },
    parseShortcutTemplate: () => ({ slots: [] }),
    insertSlashPrompt: (text) => selected.push(text),
    handleUserSubmit: () => submitted.push(promptInput.value),
  };
  const { handlePromptInput, handlePromptKeydown } = runInNewContext(`
    let slashSearchSeq = 0, slashSelectedIndex = -1, slashCurrentItems = [], slashCurrentQuery = null;
    ${functions.join('\n')}
    ({ handlePromptInput, handlePromptKeydown });
  `, context);
  return {
    promptCombobox, promptInput, slashPopup, slashPopupList, slashPopupStatus, announcements, submitted, selected,
    get shortcut() { return context.composerShortcut; },
    input(value) {
      promptInput.value = value;
      promptInput.selectionStart = value.length;
      return handlePromptInput();
    },
    resolve(query, ...prompts) {
      pending.get(query)(prompts.map((prompt) => ({ command: query, title: prompt, prompt })));
    },
    key(key, modifiers) {
      let prevented = false;
      handlePromptKeydown({ key, ...modifiers, preventDefault() { prevented = true; } });
      return prevented;
    },
  };
}

for (const isMac of [false, true]) {
  test(`${isMac ? 'Cmd' : 'Ctrl'}+Enter sends the typed goal with slash suggestions open; Enter selects the suggestion`, async () => {
    const ui = setup({ isMac, sendKey: 'mod-enter' });
    const search = ui.input('/da');
    ui.resolve('/da', 'Daily report');
    await search;

    assert.equal(ui.key('Enter', { ctrlKey: !isMac, metaKey: isMac }), true);
    assert.deepEqual(ui.submitted, ['/da']);
    assert.deepEqual(ui.selected, []);
    assert.equal(ui.key('Enter'), true);
    assert.deepEqual(ui.selected, ['Daily report']);
  });
}

test('typing while paused keeps the next-request shortcut', async () => {
  const shortcut = { prompt: 'next request', replayPath: 'replay.json' };
  const ui = setup({ pauseState: 'paused', shortcut });
  await ui.input('   \n');
  assert.equal(ui.shortcut, shortcut);
});

test('typing while not paused drops the next-request shortcut', async () => {
  const shortcut = { prompt: 'next request', replayPath: 'replay.json' };
  const ui = setup({ shortcut });
  await ui.input('x');
  assert.equal(ui.shortcut, null);
});

test('Korean IME keys and modified keys do not select, dismiss, navigate, or submit', async () => {
  const ui = setup();
  const search = ui.input('/한');
  ui.resolve('/한', '첫 번째', '두 번째');
  await search;
  for (const [key, modifiers] of [
    ['Enter', { isComposing: true }],
    ['Enter', { keyCode: 229 }],
    ['Escape', { isComposing: true }],
    ['ArrowDown', { isComposing: true }],
    ['Enter', { shiftKey: true }],
    ['Tab', { shiftKey: true }],
    ['Enter', { altKey: true }],
    ['ArrowDown', { ctrlKey: true }],
  ]) {
    assert.equal(ui.key(key, modifiers), false, key);
  }
  assert.deepEqual(ui.submitted, []);
  assert.equal(ui.key('Tab'), true);
  assert.deepEqual(ui.selected, ['첫 번째']);
});

test('only the current query can be selected, and Escape cancels pending results', async () => {
  const ui = setup();
  const first = ui.input('/가');
  ui.resolve('/가', 'Old');
  await first;
  const oldOption = ui.slashPopupList.firstElementChild;
  const middle = ui.input('/나');
  const latest = ui.input('/다');
  assert.equal(ui.slashPopup.classList.contains('hidden'), true);
  assert.equal(ui.promptInput.attributes.has('aria-activedescendant'), false);
  assert.equal(ui.key('Tab'), false);
  oldOption.onclick();
  assert.deepEqual(ui.selected, []);

  ui.resolve('/다', 'Latest');
  await latest;
  ui.resolve('/나', 'Late');
  await middle;
  assert.equal(ui.key('Enter'), true);
  assert.deepEqual(ui.selected, ['Latest']);

  const cancelled = ui.input('/라');
  assert.equal(ui.key('Escape'), true);
  ui.resolve('/라', 'Cancelled');
  await cancelled;
  assert.equal(ui.slashPopup.classList.contains('hidden'), true);
  assert.equal(ui.key('Tab'), false);
});

test('the input points to the visible list and follows its active option until dismissal', async () => {
  const ui = setup();
  const search = ui.input('/a');
  ui.resolve('/a', 'First', 'Second');
  await search;
  const [first, second] = ui.slashPopupList.querySelectorAll();
  assert.equal(ui.promptInput.attributes.get('aria-expanded'), 'true');
  assert.equal(ui.promptInput.attributes.get('aria-controls'), ui.slashPopupList.id);
  assert.equal(ui.slashPopupStatus.textContent, 'slash.listOpened');
  assert.equal(ui.promptInput.attributes.get('aria-activedescendant'), first.id);
  assert.equal(ui.key('ArrowDown'), true);
  assert.equal(ui.promptInput.attributes.get('aria-activedescendant'), second.id);
  assert.equal(first.attributes.get('aria-selected'), 'false');
  assert.equal(second.attributes.get('aria-selected'), 'true');
  assert.equal(ui.key('Escape'), true);
  assert.equal(ui.promptInput.attributes.get('aria-expanded'), 'false');
  assert.equal(ui.promptInput.attributes.has('aria-activedescendant'), false);
  assert.equal(ui.promptInput.attributes.has('aria-controls'), false);
  assert.equal(ui.slashPopupStatus.textContent, 'slash.listClosed');

  const empty = ui.input('/missing');
  ui.resolve('/missing');
  await empty;
  assert.equal(ui.slashPopupStatus.textContent, 'slash.listClosed');
});

test('refining a slash search announces neither close nor reopen until the list actually closes', async () => {
  const ui = setup();
  ui.slashPopupStatus.setAttribute('data-i18n', 'slash.listClosed');
  const initial = ui.input('/a');
  ui.resolve('/a', 'First');
  await initial;

  const refined = ui.input('/ab');
  assert.equal(ui.slashPopup.classList.contains('hidden'), true);
  assert.equal(ui.promptInput.attributes.get('aria-expanded'), 'false');
  assert.deepEqual(ui.announcements, ['slash.listOpened']);
  ui.resolve('/ab', 'Refined');
  await refined;
  assert.equal(ui.slashPopup.classList.contains('hidden'), false);
  assert.equal(ui.promptInput.attributes.get('aria-expanded'), 'true');
  assert.deepEqual(ui.announcements, ['slash.listOpened']);

  const empty = ui.input('/abc');
  assert.deepEqual(ui.announcements, ['slash.listOpened']);
  ui.resolve('/abc');
  await empty;
  assert.equal(ui.slashPopup.classList.contains('hidden'), true);
  assert.equal(ui.promptInput.attributes.get('aria-expanded'), 'false');
  assert.deepEqual(ui.announcements, ['slash.listOpened', 'slash.listClosed']);
});

function submitFixture() {
  const queries = [];
  const messages = [];
  const errors = [];
  const removed = [];
  const fixture = {
    activeSubmit: null,
    submitQueue: [],
    queueHeld: false,
    queueEdit: null,
    steering: false,
    submitQueuePanel: makeElement(),
    submitQueueStatus: makeElement(),
    submitQueueList: makeElement(),
    activeBatch: null,
    readContinuations: new Map(),
    readContinuationGeneration: 0,
    clearReadContinuation() {},
    isLimitOutcome: () => false,
    currentAgentLoop: null,
    runActive: false,
    promptRevision: 0,
    preparingImageCount: 0,
    chatGeneration: 0,
    conversationId: 'first-chat',
    currentTab: { id: 1 },
    boundTabId: null,
    selectedTargetTabId: 2,
    secretVaultLoaded: true,
    secretVault: { redact: (value) => value, entries: [] },
    bridgeClient: { isConnected: true, port: 8765, token: '', endConversation() {} },
    agentState: { installed: true, loggedIn: true },
    currentConnectionState: 'ready',
    agentCheckPending: null,
    composerRetry: null,
    composerShortcut: null,
    bridgeSettingsDeferred: false,
    allowedHostsInput: null,
    welcomeHero: null,
    pendingBatchViewReset: false,
    currentTurnElements: null,
    pendingImages: [{ mimeType: 'image/png', data: 'first-image' }],
    promptInput: { value: 'first goal', focus() {} },
    cdpController: {},
    confirmRiskyActions: false,
    execScope: 'default',
    RISKY_HOST_RULES_KEY: 'riskyHostRules',
    drawerVisionToggle: null,
    drawerModelScreenToggle: null,
    userInstructions: '',
    applyUserInstructionsToScheduled: false,
    threadTurns: [],
    preparedStandby: false,
    chatHistory: {},
    mcpRuns: { cancel: () => ({ status: 'not_running' }) },
    chrome: {
      tabs: {
        get: async (id) => ({ id }),
        create: async () => ({ id: 3 }),
        remove: async (id) => { removed.push(id); },
      },
      storage: { local: { get: async () => ({}) } },
    },
    containsSecretReference,
    submitGate: createSubmitGate(),
    evaluateSubmitPrerequisites,
    selectedAgent: () => ({ backend: 'agy', supportsImages: true }),
    effectiveAgentBackend: () => 'agy',
    agentCliName: (backend) => backend,
    newConversationId: () => 'next-chat',
    t: (key) => key,
    positiveTokenBudget: () => undefined,
    parseAllowedHosts,
    resolveConfirmRiskyActions,
    normalizeRiskyHostRules: () => [],
    normalizeExecScope: (scope) => scope ?? 'default',
    imageAttachmentsAllowed: () => true,
    instructionsForRun: () => '',
    appendUserMessage: (goal) => messages.push(goal),
    createAssistantTurn: () => ({ card: { classList: { remove() {} } } }),
    createTurnMetricsRenderer: () => () => {},
    AgentLoopClass: null,
    AgentLoop: class {
      observedHosts = [];
      takeReadContinuation() {}
      start(options) {
        queries.push(options);
        return { ok: true, text: 'done' };
      }
    },
    describeRunResult: (result) => result,
    renderInThreadDone() {},
    renderInThreadError: (_message, turn, { outcome }) => {
      turn.outcome = outcome;
      errors.push(outcome);
    },
    clearPendingImages: () => { fixture.pendingImages = []; },
    renderSubmitControls: () => fixture.renderSubmitQueue(),
    clearComposerRetry() {},
    clearMessageArea() {},
    attachmentHint: { textContent: '' },
    setAttachmentHint() {},
    setTurnStatus() {},
    setRunningUI() {},
    resizePromptInput() {},
    hideSlashPopup() {},
    hideExtractSaveTools() {},
    showExtractSaveTool() {},
    finishTurn() {},
    refreshSecretVault: async () => {},
    saveTurnToHistory: async () => ({}),
    notifyInteractiveRun() {},
    notifyScheduledRunFinished() {},
    DEFAULT_EXEC_SCOPE: 'default',
    document: { visibilityState: 'visible', createElement: () => makeElement() },
    finishRunGif: async () => {},
    refreshActiveTab: async () => {},
  };
  const names = [
    'handleUserSubmit', 'prepareAgentSubmit', 'validateSubmitPrerequisites', 'prepareSubmitUI',
    'executeAgentTurn', 'redactReply', 'submitStopped', 'ensureSubmitNotStopped', 'releaseSubmit',
    'stopCurrentExecution', 'startNewChat', 'runBatchShortcut',
    'isCurrentBridgeSettings', 'submitBusy', 'canSteer', 'removeQueuedSubmit', 'renderSubmitQueue',
    'runQueuedSubmit', 'composerDraft', 'enqueueSubmit', 'clearQueuedComposerDraft', 'steerCurrentExecution',
  ];
  loadPanelFunctions(fixture, names);
  return { fixture, queries, messages, errors, removed };
}

function controlledSubmit() {
  const state = submitFixture();
  const { fixture, queries } = state;
  const entered = Promise.withResolvers();
  const response = Promise.withResolvers();
  const notes = [];
  fixture.chrome.tabs.query = async () => [{ id: 2 }];
  fixture.AgentLoop = class extends fixture.AgentLoop {
    isRunning = true;
    isPaused = false;
    async steer(note) {
      notes.push(note);
      return 'accepted';
    }
    async start(options) {
      queries.push(options);
      if (queries.length === 1) {
        entered.resolve();
        const result = await response.promise;
        this.isRunning = false;
        return result;
      }
      this.isRunning = false;
      return { ok: true, text: 'done' };
    }
  };
  fixture.stopAgentExecution = (loop) => {
    loop.isRunning = false;
    response.resolve({ ok: false, outcome: 'stopped', text: 'stopped' });
  };
  return { ...state, entered: entered.promise, response, notes };
}

test('Queue accepts distinct drafts during preparation and drains FIFO without consuming a newer draft', async () => {
  const { fixture, queries, messages, entered, response } = controlledSubmit();
  const tab = Promise.withResolvers();
  fixture.chrome.tabs.get = () => tab.promise;
  const first = fixture.handleUserSubmit();
  assert.equal(await fixture.handleUserSubmit(), false);
  fixture.promptInput.value = 'second';
  fixture.pendingImages = [{ mimeType: 'image/png', data: 'queued-image' }];
  assert.equal(await fixture.handleUserSubmit(), true);
  assert.equal(fixture.promptInput.value, '');
  tab.resolve({ id: 2 });
  await entered;

  fixture.promptInput.value = 'third';
  assert.equal(await fixture.handleUserSubmit(), true);
  fixture.promptInput.value = 'unsent draft';
  assert.deepEqual(messages, ['first goal']);
  response.resolve({ ok: true, text: 'done' });
  await first;
  await new Promise(setImmediate);

  assert.deepEqual(messages, ['first goal', 'second', 'third']);
  assert.equal(queries[1].attachments[0].data, 'queued-image');
  assert.equal(queries[2].conversationId, queries[0].conversationId);
  assert.equal(fixture.promptInput.value, 'unsent draft');
  assert.equal(fixture.submitQueue.length, 0);
});

test('Queue rejects invalid allowed hosts without clearing the composer', async () => {
  const { fixture } = submitFixture();
  fixture.runActive = true;
  fixture.confirmRiskyActions = true;
  fixture.allowedHostsInput = { value: 'https://example.com', disabled: true };
  assert.equal(await fixture.handleUserSubmit(), false);
  assert.equal(fixture.submitQueue.length, 0);
  assert.equal(fixture.promptInput.value, 'first goal');
});

test('Queue renders and runs a text-only draft without optional fields', async () => {
  const { fixture, queries } = submitFixture();
  fixture.enqueueSubmit({ prompt: 'queued goal' });
  assert.deepEqual(structuredClone(fixture.submitQueue[0].draft), {
    prompt: 'queued goal', revision: 0, images: [], retry: null, shortcut: null, hosts: '',
  });
  await fixture.runQueuedSubmit(true);
  assert.equal(queries[0].goal, 'queued goal');
  assert.equal(fixture.promptInput.value, 'first goal');
});

for (const outcome of ['stopped', 'error']) {
  test(`Queue holds follow-ups after ${outcome} until explicitly started`, async () => {
    const { fixture, queries, entered, response } = controlledSubmit();
    const first = fixture.handleUserSubmit();
    await entered;
    fixture.promptInput.value = 'follow-up';
    await fixture.handleUserSubmit();
    if (outcome === 'stopped') fixture.stopCurrentExecution();
    else response.resolve({ ok: false, outcome, text: 'failed' });
    await first;
    await new Promise(setImmediate);

    assert.equal(queries.length, 1);
    assert.match(fixture.submitQueueStatus.textContent, /queue.held/);
    await fixture.submitQueueList.firstElementChild.querySelectorAll().at(-1).onclick();
    await new Promise(setImmediate);
    assert.equal(queries[1].goal, 'follow-up');
    assert.equal(fixture.submitQueue.length, 0);
  });
}

test('starting a new chat cancels preparation and discards its queue', async () => {
  const { fixture, queries } = controlledSubmit();
  const tab = Promise.withResolvers();
  fixture.chrome.tabs.get = () => tab.promise;
  const first = fixture.handleUserSubmit();
  fixture.promptInput.value = 'old follow-up';
  await fixture.handleUserSubmit();
  fixture.startNewChat();
  tab.resolve({ id: 2 });
  await first;
  assert.equal(fixture.submitQueue.length, 0);
  assert.deepEqual(queries, []);
  fixture.AgentLoop = class {
    observedHosts = [];
    start(options) {
      queries.push(options);
      return { ok: true, text: 'done' };
    }
  };
  fixture.promptInput.value = 'new goal';
  await fixture.handleUserSubmit();
  assert.deepEqual(queries.map(({ goal, conversationId }) => [goal, conversationId]), [['new goal', 'next-chat']]);
});

test('Steer sends text without a new turn, keeps attachments intact and is unavailable while paused', async () => {
  const { fixture, notes, messages, entered, response } = controlledSubmit();
  const first = fixture.handleUserSubmit();
  await entered;
  fixture.promptInput.value = '  ';
  assert.equal(await fixture.handleUserSubmit(), false);
  assert.equal(await fixture.steerCurrentExecution(), false);

  fixture.promptInput.value = 'live note';
  fixture.pendingImages = [{ mimeType: 'image/png', data: 'next-image' }];
  assert.equal(await fixture.steerCurrentExecution(), false);
  assert.equal(fixture.pendingImages.length, 1);
  fixture.pendingImages = [];
  fixture.currentAgentLoop.isPaused = true;
  assert.equal(await fixture.steerCurrentExecution(), false);
  assert.equal(fixture.promptInput.value, 'live note');
  fixture.currentAgentLoop.isPaused = false;
  assert.equal(await fixture.steerCurrentExecution(), true);
  assert.equal(fixture.promptInput.value, '');

  fixture.promptInput.value = 'queued note';
  await fixture.handleUserSubmit();
  const steer = fixture.submitQueueList.firstElementChild.querySelectorAll().find((node) => node.textContent === 'queue.steer');
  await steer.onclick();
  response.resolve({ ok: true, text: 'done' });
  await first;
  assert.deepEqual(notes, ['live note', 'queued note']);
  assert.deepEqual(messages, ['first goal']);
  assert.equal(fixture.submitQueue.length, 0);
});

function loadPanelFunctions(fixture, names) {
  const functions = names.map((name) => extractModFn(name, allModularSource));
  runInNewContext(functions.join('\n'), fixture);
}

for (const [kind, replayPath, resultSchema] of [
  ['replay path', { steps: [] }, null],
  ['result schema', null, { type: 'object', properties: { count: { type: 'number' } } }],
]) {
  test(`reusing the same history goal drops the shortcut ${kind} until the shortcut is selected again`, async () => {
    const { fixture, queries } = submitFixture();
    const goal = fixture.promptInput.value;
    fixture.chrome.tabs.query = async () => [{ id: 1 }];
    fixture.promptInput.setRangeText = (text) => { fixture.promptInput.value = text; };
    fixture.collectReplayInputs = () => ({});
    loadPanelFunctions(fixture, ['insertSlashPrompt']);
    const reuseGoal = runInNewContext(
      entrySource.match(/^  onReuseGoal: (\(goal\) => \{[\s\S]*?^  \}),$/m)[1]
        .replaceAll('state.', '')
        .replaceAll('dom.', '')
        .replaceAll('api.', ''),
      fixture,
    );
    const selectShortcut = () => fixture.insertSlashPrompt(
      goal, { start: 0, end: fixture.promptInput.value.length }, { replayPath, resultSchema },
    );

    selectShortcut();
    reuseGoal(goal);
    assert.equal(await fixture.handleUserSubmit(), true);
    assert.equal(queries[0].goal, goal);
    assert.equal(queries[0].replayPath, undefined);
    assert.equal(queries[0].resultSchema, null);

    selectShortcut();
    assert.equal(await fixture.handleUserSubmit(), true);
    assert.equal(queries[1].goal, goal);
    assert.deepEqual(queries[1].replayPath, replayPath ?? undefined);
    assert.deepEqual(queries[1].resultSchema, resultSchema);
  });
}

function tabPickerFixture() {
  const { fixture, queries } = submitFixture();
  Object.assign(fixture, {
    selectedTargetTabId: null,
    tabRefreshGeneration: 0,
    tabPickerGeneration: 0,
    tabPicker: makeElement(),
    tabPickerList: makeElement(),
    tabPickerStatus: makeElement(),
    btnResetTargetTab: makeElement(),
    tabContextPill: makeElement(),
    contextHost: makeElement(),
    contextIcon: makeElement(),
    headerTabId,
    tabDomain,
    URL,
    icon: () => '',
    maybePrepareSession() {},
  });
  fixture.document.createElement = () => makeElement();
  loadPanelFunctions(fixture, ['showTabIcon', 'closeTabPicker', 'openTabPicker', 'refreshActiveTab']);
  const refresh = fixture.refreshActiveTab;
  const refreshes = [];
  fixture.refreshActiveTab = () => {
    const pending = refresh();
    refreshes.push(pending);
    return pending;
  };
  return { fixture, queries, refreshes };
}

for (const staleFails of [false, true]) {
  test(`latest tab choice stays on the chip and in the submission when the earlier lookup ${staleFails ? 'fails' : 'finishes'} late`, async () => {
    const { fixture, queries, refreshes } = tabPickerFixture();
    const active = { id: 1, url: 'https://active.example' };
    const a = { id: 2, title: 'A', url: 'https://a.example' };
    const b = { id: 3, title: 'B', url: 'https://b.example' };
    const aStarted = Promise.withResolvers();
    const aLookup = Promise.withResolvers();
    fixture.chrome.tabs.query = async ({ active: activeOnly }) => activeOnly ? [active] : [a, b];
    fixture.chrome.tabs.get = async (id) => {
      if (id === b.id) return b;
      assert.equal(id, a.id);
      aStarted.resolve();
      return aLookup.promise;
    };

    await fixture.openTabPicker();
    fixture.tabPickerList.querySelectorAll()[0].onclick();
    await aStarted.promise;
    await fixture.openTabPicker();
    fixture.tabPickerList.querySelectorAll()[1].onclick();
    await refreshes[1];
    if (staleFails) aLookup.reject(new Error('Tab closed'));
    else aLookup.resolve(a);
    await refreshes[0];

    assert.match(fixture.contextHost.textContent, /b\.example$/);
    assert.match(fixture.tabContextPill.title, / · B$/);
    assert.equal(await fixture.handleUserSubmit(), true);
    assert.equal(queries[0].targetTabId, b.id);
  });

  test(`a closed continue picker cannot overwrite the normal picker when its query ${staleFails ? 'fails' : 'finishes'} late`, async () => {
    const { fixture, refreshes } = tabPickerFixture();
    const continueQuery = Promise.withResolvers();
    const continueSelect = test.mock.fn();
    const normalTab = { id: 3, url: 'https://b.example' };
    fixture.chrome.tabs.query = () => continueQuery.promise;
    fixture.chrome.tabs.get = async () => normalTab;

    const pending = fixture.openTabPicker({ onSelect: continueSelect, targetTabId: 2 });
    fixture.closeTabPicker();
    fixture.chrome.tabs.query = async () => [normalTab];
    await fixture.openTabPicker();
    if (staleFails) continueQuery.reject(new Error('Query failed'));
    else continueQuery.resolve([{ id: 2, url: 'https://a.example' }]);
    await pending;

    const buttons = fixture.tabPickerList.querySelectorAll();
    assert.deepEqual(buttons.map((button) => button.dataset.tabId), [normalTab.id]);
    assert.equal(fixture.tabPickerStatus.textContent, 'tabPicker.hint');
    buttons[0].onclick();
    await refreshes[0];
    assert.equal(continueSelect.mock.callCount(), 0);
    assert.match(fixture.contextHost.textContent, /b\.example$/);
  });
}

test('new chat cancels a submit waiting for CLI readiness without clearing the new draft', async () => {
  const { fixture, queries, messages } = submitFixture();
  const cli = Promise.withResolvers();
  fixture.agentCheckPending = cli.promise;
  const pending = fixture.handleUserSubmit();
  fixture.startNewChat();
  fixture.promptInput.value = 'next draft';
  fixture.agentCheckPending = null;
  cli.resolve();

  assert.equal(await pending, false);
  assert.equal(fixture.promptInput.value, 'next draft');
  assert.deepEqual(messages, []);
  assert.deepEqual(queries, []);
});

test('new chat cancels a submit waiting for onStarted before executing it', async () => {
  const { fixture, queries, messages, removed } = submitFixture();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const pending = fixture.handleUserSubmit('scheduled goal', {
    isScheduled: true,
    onStarted: async () => {
      entered.resolve();
      await release.promise;
    },
  });
  await entered.promise;
  fixture.startNewChat();
  fixture.promptInput.value = 'next draft';
  release.resolve();

  assert.equal(await pending, false);
  assert.equal(fixture.runActive, false);
  assert.deepEqual(removed, [3]);
  assert.equal(fixture.promptInput.value, 'next draft');
  assert.deepEqual(messages, []);
  assert.deepEqual(queries, []);
});

for (const [name, cancel, expectedRefusals] of [
  ['batch row storage failure returns false without reporting a stop', false, []],
  ['stopping during batch row preparation returns false and reports a stop', true, ['stopped']],
]) {
  test(name, async (t) => {
    const { fixture, queries, messages } = submitFixture();
    fixture.activeBatch = { cancelled: false };
    const refusals = [];
    const beforeBatchRowStart = t.mock.fn(async () => {
      if (cancel) fixture.stopCurrentExecution();
      return false;
    });

    const started = await fixture.handleUserSubmit('batch row goal', {
      batchMeta: { rowIndex: 1, totalRows: 1 },
      beforeBatchRowStart,
      onRefused: (reason) => refusals.push(reason),
    });

    assert.equal(beforeBatchRowStart.mock.callCount(), 1);
    assert.equal(started, false);
    assert.deepEqual(refusals, expectedRefusals);
    assert.deepEqual(messages, []);
    assert.deepEqual(queries, []);
  });
}

test('delayed submit keeps the original goal, attachment, tab and conversation without consuming the next draft', async () => {
  const { fixture, queries } = submitFixture();
  const tab = Promise.withResolvers();
  fixture.chrome.tabs.get = () => tab.promise;
  const pending = fixture.handleUserSubmit();
  const nextImages = [{ mimeType: 'image/png', data: 'next-image' }];
  fixture.promptInput.value = 'next draft';
  fixture.pendingImages = nextImages;
  fixture.selectedTargetTabId = 3;
  tab.resolve({ id: 2 });

  assert.equal(await pending, true);
  const [query] = queries;
  assert.equal(query.goal, 'first goal');
  assert.equal(query.attachments[0].data, 'first-image');
  assert.equal(query.targetTabId, 2);
  assert.equal(query.conversationId, 'first-chat');
  assert.equal(fixture.promptInput.value, 'next draft');
  assert.equal(fixture.pendingImages, nextImages);
  assert.equal(fixture.selectedTargetTabId, 3);
});

test('normal side panel submits to the active tab at send time even when the header is stale', async () => {
  const { fixture, queries } = submitFixture();
  const cli = Promise.withResolvers();
  let activeTabId = 2;
  fixture.selectedTargetTabId = null;
  fixture.agentCheckPending = cli.promise;
  fixture.chrome.tabs.query = async () => [{ id: activeTabId }];

  const pending = fixture.handleUserSubmit();
  activeTabId = 3;
  fixture.currentTab = { id: activeTabId };
  fixture.agentCheckPending = null;
  cli.resolve();

  assert.equal(await pending, true);
  assert.equal(queries[0].targetTabId, 2);
});

function batchFixture() {
  const { fixture, queries } = submitFixture();
  let batch;
  Object.assign(fixture, {
    boundTabId: 1,
    applyBridgeSettings() {},
    createBatchTabTracker,
    formatBatchRefusalReason,
    resolveRowOutcome,
    runBatchSequentially,
    summarizeBatchOutcome,
    runHistoryStore: {
      withActiveBatch: async (_id, execute) => execute(),
      recordBatch: async (record) => {
        batch = structuredClone(record);
        return { id: 'batch-thread' };
      },
    },
  });
  fixture.chrome.tabs.onRemoved = { addListener() {}, removeListener() {} };
  const rows = ['a', 'b'].map((input, i) => ({ index: i + 1, input, prompt: input }));
  return { fixture, queries, run: async () => {
    await fixture.runBatchShortcut({ command: '/batch' }, rows);
    return batch;
  } };
}

test('batch records a bridge settings change after preflight as not started and skips later rows', async () => {
  const { fixture, queries, run } = batchFixture();
  fixture.chrome.storage.local.get = async (keys) => ({
    bridgePort: keys.includes('execScope') ? 8766 : 8765,
  });
  fixture.saveTurnToHistory = async () => assert.fail('an unstarted row must not save a run');

  const batch = await run();

  assert.equal(batch.outcome, 'error');
  assert.deepEqual(batch.rows.map((row) => row.status), ['not_started', 'cancelled']);
  assert.equal(batch.rows[0].result, 'refuse.bridgeOffline');
  assert.equal(batch.rows[0].threadId, null);
  assert.deepEqual(queries, []);
});

test('batch continues when a row throws after execution starts', async () => {
  const { fixture, queries, run } = batchFixture();
  fixture.AgentLoop = class extends fixture.AgentLoop {
    async start(options) {
      await options.onExecutionStarted();
      queries.push(options.goal);
      if (options.goal === 'a') throw new Error('run failed');
      return { ok: true, text: 'done', executionStarted: true };
    }
  };

  const batch = await run();

  assert.deepEqual(queries, ['a', 'b']);
  assert.equal(batch.outcome, 'error');
  assert.deepEqual(batch.rows.map((row) => row.status), ['error', 'done']);
  assert.equal(batch.rows[0].result, 'run failed');
});

test('batch saves a started row when the result omits the execution flag', async () => {
  const { fixture } = submitFixture();
  const events = [];
  let savedThread;
  fixture.AgentLoop = class extends fixture.AgentLoop {
    async start(options) {
      await options.onExecutionStarted();
      events.push('result');
      return { ok: true, text: 'done' };
    }
  };
  fixture.saveTurnToHistory = async (_turn, { prepareTurn }) => ({
    thread: { id: 'saved-row' },
    turnData: await prepareTurn(),
  });

  assert.equal(await fixture.handleUserSubmit('batch row', {
    batchMeta: { index: 1 },
    onExecutionStarted: async () => {
      await Promise.resolve();
      await Promise.resolve();
      events.push('started');
    },
    onSaved: (thread) => { savedThread = thread; },
  }), true);

  assert.deepEqual(events, ['started', 'result']);
  assert.equal(savedThread?.id, 'saved-row');
});

test('stop after the run card appears prevents the first model query while settings are loading', async () => {
  const { fixture, queries, messages, errors } = submitFixture();
  const settings = Promise.withResolvers();
  const reading = Promise.withResolvers();
  fixture.chrome.storage.local.get = async (keys) => {
    if (!keys.includes('interactiveMaxSteps')) return {};
    reading.resolve();
    return settings.promise;
  };
  const pending = fixture.handleUserSubmit();
  await reading.promise;
  assert.deepEqual(messages, ['first goal']);
  fixture.stopCurrentExecution();
  settings.resolve({});

  assert.equal(await pending, false);
  assert.deepEqual(queries, []);
  assert.deepEqual(errors, ['stopped']);
});

test('stopping while the scheduled tab is being created closes only that tab without querying the model', async () => {
  const { fixture, queries, removed } = submitFixture();
  const creating = Promise.withResolvers();
  const created = Promise.withResolvers();
  fixture.chrome.tabs.create = () => {
    creating.resolve();
    return created.promise;
  };

  const pending = fixture.handleUserSubmit('scheduled goal', { isScheduled: true });
  await creating.promise;
  fixture.stopCurrentExecution();
  created.resolve({ id: 3 });

  assert.equal(await pending, false);
  assert.deepEqual(removed, [3]);
  assert.deepEqual(queries, []);
});

test('stopping during scheduled run settings lookup closes only the prepared tab without querying the model', async () => {
  const { fixture, queries, errors, removed } = submitFixture();
  const reading = Promise.withResolvers();
  const settings = Promise.withResolvers();
  fixture.chrome.storage.local.get = async (keys) => {
    if (!keys.includes('confirmRiskyActions')) return {};
    reading.resolve();
    return settings.promise;
  };

  const pending = fixture.handleUserSubmit('scheduled goal', { isScheduled: true });
  await reading.promise;
  fixture.stopCurrentExecution();
  settings.resolve({});

  await pending;
  assert.deepEqual(removed, [3]);
  assert.deepEqual(queries, []);
  assert.deepEqual(errors, ['stopped']);
});

for (const outcome of ['error', 'stopped']) {
  test(`a scheduled run that already started keeps its tab on ${outcome}`, async () => {
    const { fixture, queries, errors, removed } = submitFixture();
    fixture.AgentLoop = class extends fixture.AgentLoop {
      async start(options) {
        super.start(options);
        return { ok: false, outcome, text: outcome, executionStarted: true };
      }
    };

    assert.equal(await fixture.handleUserSubmit('scheduled goal', { isScheduled: true }), true);
    assert.equal(queries[0].targetTabId, 3);
    assert.deepEqual(errors, [outcome]);
    assert.deepEqual(removed, []);
  });
}

test('validateSubmitPrerequisites renders refusal cards for bridge_offline, agy_not_ready, and no_tab', async () => {
  const cases = [
    {
      name: 'bridge_offline',
      setupFixture: (fixture) => { fixture.bridgeClient.isConnected = false; },
      options: { note: 'offline note' },
      expectedMessage: 'refuse.bridgeOffline',
      expectedForceScroll: true,
    },
    {
      name: 'agy_not_ready',
      setupFixture: (fixture) => { fixture.agentState.loggedIn = false; },
      options: { agent: { backend: 'codex' }, mcp: true },
      expectedMessage: 'refuse.agyNotReady:codex-cli',
      expectedForceScroll: false,
    },
    {
      name: 'no_tab',
      setupFixture: (fixture) => { fixture.chrome.tabs.get = async () => null; },
      options: { note: 'missing tab' },
      expectedMessage: 'refuse.noTab',
      expectedForceScroll: true,
    },
  ];

  for (const { name, setupFixture, options, expectedMessage, expectedForceScroll } of cases) {
    const { fixture } = submitFixture();
    const shown = [];
    const refused = [];
    fixture.t = (key, params) => (params?.cli ? `${key}:${params.cli}` : key);
    fixture.agentCliName = (backend) => `${backend}-cli`;
    fixture.showSubmitRefusal = (goal, message, refusalOptions) => shown.push({ goal, message, refusalOptions });
    setupFixture(fixture);

    const valid = await fixture.validateSubmitPrerequisites(
      'test goal',
      { ...options, onRefused: (reason) => refused.push(reason) },
      { targetTabId: name === 'no_tab' ? 99 : 2, cancelled: false },
    );

    assert.equal(valid, false, name);
    assert.deepEqual(refused, [name], name);
    assert.deepEqual(structuredClone(shown), [{
      goal: 'test goal',
      message: expectedMessage,
      refusalOptions: {
        badge: 'refuse.badge',
        title: 'refuse.title',
        note: options.note || '',
        forceScroll: expectedForceScroll,
      },
    }], name);
  }
});

test('validateSubmitPrerequisites skips refusal rendering and lazy message formatting when silentRefusal is set', async () => {
  for (const [name, setupFixture] of [
    ['bridge_offline', (fixture) => { fixture.bridgeClient.isConnected = false; }],
    ['agy_not_ready', (fixture) => { fixture.agentState.loggedIn = false; }],
    ['no_tab', (fixture) => { fixture.chrome.tabs.get = async () => null; }],
  ]) {
    const { fixture } = submitFixture();
    const shown = [];
    const refused = [];
    let tLookupCount = 0;
    let cliLookupCount = 0;
    fixture.t = (key) => {
      tLookupCount++;
      return key;
    };
    fixture.agentCliName = (backend) => {
      cliLookupCount++;
      return backend;
    };
    fixture.showSubmitRefusal = (...args) => shown.push(args);
    setupFixture(fixture);

    const valid = await fixture.validateSubmitPrerequisites(
      'silent goal',
      { silentRefusal: true, onRefused: (reason) => refused.push(reason) },
      { targetTabId: name === 'no_tab' ? 99 : 2, cancelled: false },
    );

    assert.equal(valid, false, name);
    assert.deepEqual(refused, [name], name);
    assert.deepEqual(shown, [], name);
    assert.equal(tLookupCount, 0, name);
    assert.equal(cliLookupCount, 0, name);
  }
});
