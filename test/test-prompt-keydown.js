import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { slashQuery } from '../extension/slash-query.js';
import { createSubmitGate, evaluateSubmitPrerequisites } from '../extension/submit-gate.js';

const source = readFileSync(new URL('../extension/sidepanel.js', import.meta.url), 'utf8');
const handler = source.match(/^function handlePromptKeydown\(e\) \{[\s\S]*?^\}/m)?.[0];

for (const isMac of [false, true]) {
  test(`${isMac ? 'Cmd' : 'Ctrl'}+Enter sends the typed goal with slash suggestions open; Enter selects the suggestion`, () => {
    const promptInput = { value: '/da', selectionStart: 3 };
    const submitted = [];
    const suggestion = { prompt: 'Daily report' };
    const handlePromptKeydown = runInNewContext(`(${handler})`, {
      sendKey: 'mod-enter',
      isMac,
      promptInput,
      slashPopup: { classList: { contains: () => false } },
      slashCurrentItems: [suggestion],
      slashSelectedIndex: 0,
      slashQuery,
      currentAgentLoop: null,
      selectSlashItem: (item) => { promptInput.value = item.prompt; },
      handleUserSubmit: () => submitted.push(promptInput.value),
    });

    handlePromptKeydown({ key: 'Enter', ctrlKey: !isMac, metaKey: isMac, preventDefault() {} });
    assert.deepEqual(submitted, ['/da']);
    assert.equal(promptInput.value, '/da');

    handlePromptKeydown({ key: 'Enter', preventDefault() {} });
    assert.equal(promptInput.value, suggestion.prompt);
    assert.deepEqual(submitted, ['/da']);
  });
}

function submitFixture() {
  const queries = [];
  const messages = [];
  const errors = [];
  const fixture = {
    activeSubmit: null,
    activeBatch: null,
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
    bridgeClient: { isConnected: true, endConversation() {} },
    agentState: { installed: true, loggedIn: true },
    currentConnectionState: 'ready',
    agentCheckPending: null,
    composerRetry: null,
    composerShortcut: null,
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
    historyThreadId: null,
    mcpRuns: { cancel: () => ({ status: 'not_running' }) },
    chrome: { tabs: { get: async (id) => ({ id }) }, storage: { local: { get: async () => ({}) } } },
    submitGate: createSubmitGate(),
    evaluateSubmitPrerequisites,
    selectedAgent: () => ({ backend: 'agy', supportsImages: true }),
    effectiveAgentBackend: () => 'agy',
    agentCliName: (backend) => backend,
    newConversationId: () => 'next-chat',
    t: (key) => key,
    positiveTokenBudget: () => undefined,
    normalizeRiskyHostRules: () => [],
    imageAttachmentsAllowed: () => true,
    instructionsForRun: () => '',
    appendUserMessage: (goal) => messages.push(goal),
    createAssistantTurn: () => ({ card: { classList: { remove() {} } } }),
    AgentLoop: class {
      observedHosts = [];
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
    clearComposerRetry() {},
    clearMessageArea() {},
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
    finishRunGif: async () => {},
    refreshActiveTab: async () => {},
  };
  const names = [
    'handleUserSubmit', 'prepareAgentSubmit', 'validateSubmitPrerequisites', 'prepareSubmitUI',
    'executeAgentTurn', 'redactReply', 'submitStopped', 'ensureSubmitNotStopped', 'releaseSubmit',
    'stopCurrentExecution', 'startNewChat',
  ];
  const functions = names.map((name) => source.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^\\}`, 'm'))[0]);
  runInNewContext(functions.join('\n'), fixture);
  return { fixture, queries, messages, errors };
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

test('stop after the run card appears prevents the first model query while settings are loading', async () => {
  const { fixture, queries, messages, errors } = submitFixture();
  const settings = Promise.withResolvers();
  const reading = Promise.withResolvers();
  fixture.chrome.storage.local.get = () => {
    reading.resolve();
    return settings.promise;
  };
  const pending = fixture.handleUserSubmit();
  await reading.promise;
  assert.deepEqual(messages, ['first goal']);
  fixture.stopCurrentExecution();
  settings.resolve({});

  assert.equal(await pending, true);
  assert.deepEqual(queries, []);
  assert.deepEqual(errors, ['stopped']);
});
