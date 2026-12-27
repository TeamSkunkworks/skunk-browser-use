import test from 'node:test';
import assert from 'node:assert/strict';
import { createRunController } from '../extension/ui/run-controller.js';
import { createSidepanelState } from '../extension/ui/sidepanel-state.js';
import { createSubmitGate } from '../extension/ui/submit-gate.js';
import { createTurnRenderer } from '../extension/ui/turn-renderer.js';

function setup(t, handleUserSubmit) {
  const previousDocument = globalThis.document;
  const previousRaf = globalThis.requestAnimationFrame;
  const classes = () => ({ toggle() {} });
  const button = { disabled: false, classList: classes() };
  const reselect = { classList: classes(), focus() { this.focused = true; } };
  const target = { textContent: '' };
  globalThis.document = {
    activeElement: null,
    createElement: () => ({
      setAttribute() {},
      querySelector(selector) {
        return { '.btn-continue-turn': button, '.btn-reselect-continue-tab': reselect, '.continue-target': target }[selector];
      },
    }),
  };
  globalThis.requestAnimationFrame = () => 1;
  t.after(() => { globalThis.document = previousDocument; globalThis.requestAnimationFrame = previousRaf; });
  const renderer = createTurnRenderer({
    state: { secretVault: { redact: (value) => value }, readContinuationGeneration: 0, pendingChatScrollFrame: null },
    dom: {}, services: {}, api: { handleUserSubmit },
  });
  renderer.renderInThreadError('limit', {
    cardsContainer: { appendChild() {} },
    resumeFrom: { targetTabId: 1, confirmedOrigins: [], permissionGeneration: 0 },
  }, { outcome: 'paused_steps', canContinue: true, resumeTab: { id: 1, url: 'https://example.com' } });
  return { button, reselect };
}

test('continue button is available again after a refusal or failed submission', async (t) => {
  for (const handle of [async () => false, async () => { throw new Error('failed'); }]) {
    const { button } = setup(t, handle);
    await button.onclick();
    assert.equal(button.disabled, false);
  }
});

test('continue button stays disabled during submission and after success', async (t) => {
  let resolve;
  let calls = 0;
  const { button } = setup(t, () => { calls++; return new Promise((done) => { resolve = done; }); });
  const pending = button.onclick();
  assert.equal(button.disabled, true);
  await button.onclick();
  assert.equal(calls, 1);
  resolve(true);
  await pending;
  assert.equal(button.disabled, true);
});

test('unavailable resume tab focuses the reselect button', async (t) => {
  const { button, reselect } = setup(t, async (_prompt, options) => { options.onResumeTabUnavailable(); return false; });
  await button.onclick();
  assert.equal(button.disabled, false);
  assert.equal(reselect.focused, true);
});

test('continue button recovers when submission fails before the agent starts', async (t) => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  globalThis.chrome = {
    storage: { local: { get: async (keys) => {
      if (Array.isArray(keys) && keys.includes('interactiveMaxSteps')) throw new Error('storage unavailable');
      return {};
    } } },
    tabs: { get: async (id) => ({ id, url: 'https://example.com' }) },
  };
  const noop = () => {};
  const element = () => ({
    value: '',
    textContent: '',
    classList: { toggle: noop, add: noop, remove: noop },
    contains: () => false,
    replaceChildren: noop,
  });
  const dom = new Proxy({}, {
    get(target, key) {
      return target[key] ??= element();
    },
  });
  const state = createSidepanelState();
  state.agentState = { installed: true, loggedIn: true };
  state.currentConnectionState = 'ready';
  state.secretVaultLoaded = true;
  const errors = [];
  const api = {
    isCurrentBridgeSettings: () => true,
    selectedAgent: () => ({ backend: 'agy' }),
    renderSendKeyHints: noop,
    renderAgentSettingAvailability: noop,
    closeTabPicker: noop,
    clearComposerRetry: noop,
    appendUserMessage: noop,
    createAssistantTurn: () => ({ card: element(), startedAt: Date.now() }),
    renderInThreadError: (message) => errors.push(message),
    showExtractSaveTool: noop,
    finishTurn: noop,
    saveTurnToHistory: async () => ({ thread: null }),
    finishRunGif: async () => {},
    refreshActiveTab: async () => {},
  };
  const controller = createRunController({
    state, dom, api,
    services: {
      boundTabId: 1,
      bridgeClient: { isConnected: true },
      cdpController: { withDebugger: async (_id, callback) => callback() },
      submitGate: createSubmitGate(),
      submitQueue: [],
      readContinuations: new Map(),
      historyView: { syncRetryState: noop },
    },
  });
  const { button } = setup(t, controller.handleUserSubmit);
  await button.onclick();
  assert.equal(button.disabled, false);
  assert.deepEqual(errors, ['storage unavailable']);
});