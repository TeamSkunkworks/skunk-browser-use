import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../extension/sidepanel.js', import.meta.url), 'utf8');

function extract(name) {
  const match = source.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^\\}`, 'm'));
  assert.ok(match, name);
  return match[0];
}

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
  const context = {
    GOAL_CHAR_LIMIT: 4000,
    USER_IMAGE_MAX_COUNT: 4,
    chatGeneration: 3,
    composerDraftGeneration: 0,
    preparingImageCount: 0,
    pendingImages: [{ id: 'old', previewUrl: 'blob:old' }],
    selectedTargetTabId: 9,
    boundTabId: 4,
    confirmRiskyActions: true,
    activeBatch: null,
    runActive: false,
    currentAgentLoop: null,
    activeSubmit: null,
    submitQueue: [],
    queueHeld: false,
    queueEdit: null,
    renderSubmitControls() {},
    composerShortcut: { name: 'old' },
    conversationId: 'chat-1',
    threadTurns: [{ goal: '이전' }],
    chatHistory: { threadId: 'thread-1' },
    pendingBatchViewReset: true,
    preparedStandby: true,
    welcomeHero: { classList: { remove() {} } },
    promptInput: { value: '이전 목표', focus() {} },
    settingsDrawer: { classList: { contains: () => true } },
    historyView: { isOpen: () => false },
    allowedHostsInput: { value: 'old.example' },
    submitGate: {
      tryEnter() { return true; },
      leave() {},
    },
    secretVault: { redact: (value) => value },
    bridgeClient: { endConversation() {} },
    chrome: {
      storage: {
        local: {
          set: async (items) => { storageWrites.push(items); },
          remove: async (keys) => { storageWrites.push(keys); },
        },
      },
    },
    URL: { revokeObjectURL(url) { revokedUrls.push(url); } },
    crypto: { randomUUID: () => 'should-not-land' },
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
    newConversationId: () => 'chat-2',
    t: (key) => key,
  };
  runInNewContext([
    extract('clearPendingImages'),
    extract('addPendingImages'),
    extract('fillContextGoal'),
    extract('startNewChat'),
  ].join('\n'), context);
  return { context, storageWrites, submits, revokedUrls, refreshCount: () => activeTabRefreshes };
}

test('context fill clears images and hosts and ignores a late prepared image', async () => {
  const { context, storageWrites, submits, revokedUrls, refreshCount } = loadDraft();
  const image = deferred();
  context.prepareUserImage = () => image.promise;
  const pending = context.addPendingImages([new Uint8Array([1])]);
  await Promise.resolve();
  assert.equal(context.preparingImageCount, 1);

  context.fillContextGoal({ tabId: 4, goal: '  새 목표  ' });
  assert.equal(context.promptInput.value, '새 목표');
  assert.equal(context.allowedHostsInput.value, '');
  assert.deepEqual([...context.pendingImages], []);
  assert.equal(context.preparingImageCount, 0);
  assert.equal(context.selectedTargetTabId, null);
  assert.equal(context.chatGeneration, 3);
  assert.equal(context.confirmRiskyActions, true);
  assert.equal(refreshCount(), 1);

  image.resolve({ previewUrl: 'blob:late', mimeType: 'image/png', data: 'late' });
  await pending;
  assert.deepEqual([...context.pendingImages], []);
  assert.deepEqual([...revokedUrls], ['blob:old', 'blob:late']);
  assert.equal(context.preparingImageCount, 0);
  assert.equal(context.promptInput.value, '새 목표');
  assert.equal(context.allowedHostsInput.value, '');
  assert.deepEqual([...submits], []);
  assert.deepEqual([...storageWrites], []);
});

test('late image from the previous draft does not decrement a new preparing image count', async () => {
  const { context, revokedUrls } = loadDraft();
  context.pendingImages = [];
  const first = deferred();
  const second = deferred();
  const prepares = [first, second];
  context.prepareUserImage = () => prepares.shift().promise;

  const firstPending = context.addPendingImages([new Uint8Array([1])]);
  await Promise.resolve();
  assert.equal(context.preparingImageCount, 1);

  context.fillContextGoal({ tabId: 4, goal: '새 목표' });
  assert.equal(context.preparingImageCount, 0);

  const secondPending = context.addPendingImages([new Uint8Array([2])]);
  await Promise.resolve();
  assert.equal(context.preparingImageCount, 1);

  first.resolve({ previewUrl: 'blob:late', mimeType: 'image/png', data: 'late' });
  await firstPending;
  assert.equal(context.preparingImageCount, 1);
  assert.deepEqual([...revokedUrls], ['blob:late']);

  second.resolve({ previewUrl: 'blob:new', mimeType: 'image/png', data: 'new' });
  await secondPending;
  assert.equal(context.preparingImageCount, 0);
  assert.deepEqual([...context.pendingImages].map((image) => image.previewUrl), ['blob:new']);
});

test('new chat clears the one-shot tab and hosts without submitting or saving settings', () => {
  const { context, storageWrites, submits, refreshCount } = loadDraft();
  context.startNewChat();
  assert.equal(context.selectedTargetTabId, null);
  assert.equal(refreshCount(), 1);
  assert.equal(context.allowedHostsInput.value, '');
  assert.equal(context.promptInput.value, '');
  assert.deepEqual([...context.pendingImages], []);
  assert.equal(context.confirmRiskyActions, true);
  assert.equal(context.chatGeneration, 4);
  assert.deepEqual([...submits], []);
  assert.deepEqual([...storageWrites], []);
});
