import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRunController } from '../extension/ui/run-controller.js';
import { createSidepanelState } from '../extension/ui/sidepanel-state.js';
import { createSlashBatchController } from '../extension/ui/slash-batch-controller.js';

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function loadDraft() {
  const storageWrites = [];
  const submits = [];
  const revokedUrls = [];
  let activeTabRefreshes = 0;

  const state = createSidepanelState();
  state.chatGeneration = 3;
  state.composerDraftGeneration = 0;
  state.preparingImageCount = 0;
  state.pendingImages = [{ id: 'old', previewUrl: 'blob:old' }];
  state.selectedTargetTabId = 9;
  state.confirmRiskyActions = true;
  state.activeBatch = null;
  state.runActive = false;
  state.currentAgentLoop = null;
  state.activeSubmit = null;
  state.queueHeld = false;
  state.queueEdit = null;
  state.composerShortcut = { name: 'old' };
  state.conversationId = 'chat-1';
  state.threadTurns = [{ goal: '이전' }];
  state.chatHistory = { threadId: 'thread-1' };
  state.pendingBatchViewReset = true;
  state.preparedStandby = true;
  state.secretVault = { redact: (value) => value };

  const stubEl = () => ({
    value: '',
    textContent: '',
    innerHTML: '',
    disabled: false,
    style: {},
    scrollHeight: 20,
    classList: { add() {}, remove() {}, toggle() {}, contains: () => true },
    setAttribute() {},
    getAttribute() { return null; },
    removeAttribute() {},
    replaceChildren() {},
    querySelectorAll: () => [],
    focus() {},
  });
  const dom = new Proxy({
    promptInput: Object.assign(stubEl(), { value: '이전 목표' }),
    allowedHostsInput: Object.assign(stubEl(), { value: 'old.example' }),
  }, {
    get(target, prop) {
      if (!(prop in target)) target[prop] = stubEl();
      return target[prop];
    },
  });

  const services = {
    boundTabId: 4,
    submitQueue: [],
    readContinuations: new Map(),
    stepShots: new Map(),
    lateRunUsage: { clear() {} },
    historyView: { syncRetryState() {}, isOpen: () => false },
    submitGate: {
      tryEnter() { return true; },
      leave() {},
    },
    bridgeClient: { endConversation() {} },
  };

  const api = {
    renderSubmitControls() {},
    renderSendKeyHints() {},
    renderAgentSettingAvailability() {},
    renderModelScreenAvailability() {},
    syncChatJumpButton() {},
    hideExtractSaveTools() {},
    newConversationId: () => 'chat-2',
    handleUserSubmit: (...args) => { submits.push(args); },
    releaseSubmit() { submits.push(['release']); },
    showBusySubmitRefusal() { submits.push(['busy']); },
    clearMessageArea() {},
    clearComposerRetry() {},
    resizePromptInput() {},
    hideSlashPopup() {},
    closeTabPicker() {},
    refreshActiveTab() { activeTabRefreshes += 1; },
    setAttachmentHint() {},
    renderAttachmentStrip() {},
  };

  const runController = createRunController({ state, dom, services, api });
  const slashController = createSlashBatchController({ state, dom, services, api });
  Object.assign(api, runController, slashController);

  const prevChrome = globalThis.chrome;
  const prevUrl = globalThis.URL;
  const prevDocument = globalThis.document;
  globalThis.document = {
    activeElement: null,
    createElement: () => ({ className: '', textContent: '', append() {}, addEventListener() {}, setAttribute() {} }),
  };
  globalThis.chrome = {
    storage: {
      local: {
        set: async (items) => { storageWrites.push(items); },
        remove: async (keys) => { storageWrites.push(keys); },
      },
    },
  };
  const origRevoke = URL.revokeObjectURL;
  URL.revokeObjectURL = (url) => revokedUrls.push(url);

  const cleanup = () => {
    URL.revokeObjectURL = origRevoke;
    globalThis.chrome = prevChrome;
    globalThis.document = prevDocument;
    void prevUrl;
  };

  return {
    state,
    dom,
    runController,
    slashController,
    storageWrites,
    submits,
    revokedUrls,
    refreshCount: () => activeTabRefreshes,
    cleanup,
  };
}

test('context fill clears images and hosts and ignores a late prepared image', async (t) => {
  const { state, dom, runController, slashController, storageWrites, submits, revokedUrls, refreshCount, cleanup } = loadDraft();
  t.after(cleanup);
  const image = deferred();
  const pending = slashController.addPendingImages([new File([new Uint8Array([1])], 'a.png', { type: 'image/png' })]);
  void image;
  await Promise.resolve();

  runController.fillContextGoal({ tabId: 4, goal: '  새 목표  ' });
  assert.equal(dom.promptInput.value, '새 목표');
  assert.equal(dom.allowedHostsInput.value, '');
  assert.deepEqual([...state.pendingImages], []);
  assert.equal(state.preparingImageCount, 0);
  assert.equal(state.selectedTargetTabId, null);
  assert.equal(state.chatGeneration, 3);
  assert.equal(state.confirmRiskyActions, true);
  assert.equal(refreshCount(), 1);

  image.resolve({ previewUrl: 'blob:late', mimeType: 'image/png', data: 'late' });
  await pending;
  assert.deepEqual([...state.pendingImages], []);
  assert.equal(revokedUrls[0], 'blob:old');
  assert.equal(state.preparingImageCount, 0);
  assert.equal(dom.promptInput.value, '새 목표');
  assert.equal(dom.allowedHostsInput.value, '');
  assert.deepEqual([...submits], []);
  assert.deepEqual([...storageWrites], []);
});

test('new chat clears the one-shot tab and hosts without submitting or saving settings', (t) => {
  const { state, dom, runController, storageWrites, submits, refreshCount, cleanup } = loadDraft();
  t.after(cleanup);
  runController.startNewChat();
  assert.equal(state.selectedTargetTabId, null);
  assert.equal(refreshCount(), 1);
  assert.equal(dom.allowedHostsInput.value, '');
  assert.equal(dom.promptInput.value, '');
  assert.deepEqual([...state.pendingImages], []);
  assert.equal(state.confirmRiskyActions, true);
  assert.equal(state.chatGeneration, 4);
  assert.deepEqual([...submits], []);
  assert.deepEqual([...storageWrites], []);
});
