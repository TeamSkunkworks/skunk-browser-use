import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createConnectionController } from '../extension/connection/sidepanel-connection.js';
import { createSidepanelState } from '../extension/ui/sidepanel-state.js';

function loadReconnect(t) {
  const prevChrome = globalThis.chrome;
  const prevDocument = globalThis.document;
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;
  globalThis.document = {
    createTextNode: (text) => ({ text }),
    createElement: () => ({ textContent: '', setAttribute() {} }),
  };
  const pending = [];
  let seq = 1;
  let tokenFile = null;
  const calls = { verify: [], connect: 0 };
  const state = createSidepanelState();

  globalThis.chrome = {
    storage: { local: { async set() {} } },
    runtime: { id: 'test-ext' },
  };
  globalThis.setTimeout = (fn, ms) => {
    const id = seq++;
    pending.push({ id, fn, ms });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    const index = pending.findIndex((timer) => timer.id === id);
    if (index >= 0) pending.splice(index, 1);
  };
  t.after(() => {
    globalThis.chrome = prevChrome;
    globalThis.document = prevDocument;
    globalThis.setTimeout = prevSetTimeout;
    globalThis.clearTimeout = prevClearTimeout;
  });

  const noop = () => {};
  const stubEl = () => ({
    value: '',
    textContent: '',
    innerHTML: '',
    className: '',
    title: '',
    classList: { add: noop, remove: noop },
    setAttribute: noop,
    append: noop,
    replaceChildren: noop,
  });
  const dom = {
    globalStatusDot: stubEl(),
    connectionBanner: stubEl(),
    connectionBannerIcon: stubEl(),
    connectionBannerTitle: stubEl(),
    connectionBannerText: stubEl(),
    connectionBannerMeta: stubEl(),
    btnBannerRetry: stubEl(),
    bridgeDot: stubEl(),
    bridgeAddrText: stubEl(),
    agyDot: stubEl(),
    agyDrawerBadge: stubEl(),
    drawerCliLabel: stubEl(),
    drawerBackendSelect: stubEl(),
    drawerTokenInput: { value: 'panel-token' },
    advancedConnection: { open: false },
    diagResult: { classList: { add: noop, remove: noop } },
    promptInput: { value: '' },
  };

  let controller;
  const bridgeClient = {
    isConnected: false,
    ws: null,
    token: 'panel-token',
    port: 8765,
    host: '127.0.0.1',
    endpointRevision: 1,
    failConnect: true,
    setToken(token) {
      this.token = token;
      this.endpointRevision += 1;
    },
    async connect() {
      calls.connect += 1;
      if (this.failConnect || (this.expectedToken && this.token !== this.expectedToken)) throw new Error('down');
      if (this.isConnected) return true;
      if (this.opening) return this.opening.promise;
      this.ws = {};
      const opening = this.opening = Promise.withResolvers();
      if (!this.deferOpen) queueMicrotask(() => this.openSocket());
      return opening.promise;
    },
    openSocket() {
      this.isConnected = true;
      controller.handleBridgeStatus(true);
      this.opening.resolve(true);
      this.opening = null;
    },
  };

  controller = createConnectionController({
    state,
    dom,
    bridgeClient,
    runHistoryStore: {},
    callbacks: {
      selectedAgent: () => ({}),
      effectiveAgentBackend: () => 'agy',
      renderSubmitControls: noop,
      setDrawerPortError: noop,
      announcePanel: noop,
      renderGrokAvailability: noop,
      renderAgentModels: noop,
      renderAgentSettingAvailability: noop,
      renderModelScreenAvailability: noop,
      readBridgeTokenFile: async () => tokenFile,
    },
  });
  controller.bridgeSettings.bridgeToken = bridgeClient.token;
  controller.statusVerifier.reset = noop;
  controller.statusVerifier.verify = ({ force }) => {
    calls.verify.push(force);
    return Promise.resolve();
  };

  return {
    state,
    controller,
    bridgeClient,
    pending,
    calls,
    dom,
    setTokenFile: (value) => { tokenFile = value; },
  };
}

test('a matching token file reports an offline bridge without opening advanced settings', async (t) => {
  const { controller, bridgeClient, state, dom, setTokenFile } = loadReconnect(t);
  setTokenFile(bridgeClient.token);

  assert.equal(await controller.connectBridgeOnce(false), false);
  assert.equal(state.currentConnectionState, 'offline');
  assert.equal(dom.advancedConnection.open, false);
});

test('a denied token file still reports the token state', async (t) => {
  const { controller, state, dom, setTokenFile } = loadReconnect(t);
  setTokenFile({ denied: true });

  assert.equal(await controller.connectBridgeOnce(false), false);
  assert.equal(state.currentConnectionState, 'token');
  assert.equal(dom.advancedConnection.open, true);
});

test('a newly read token file reports offline consistently while the bridge is down', async (t) => {
  const { controller, bridgeClient, state, dom, setTokenFile } = loadReconnect(t);
  bridgeClient.token = '';
  dom.drawerTokenInput.value = '';
  setTokenFile('valid-file-token');

  assert.equal(await controller.connectBridgeOnce(false), false);
  assert.equal(bridgeClient.token, 'valid-file-token');
  assert.equal(dom.drawerTokenInput.value, 'valid-file-token');
  assert.equal(state.currentConnectionState, 'offline');
  assert.equal(dom.advancedConnection.open, false);

  assert.equal(await controller.connectBridgeOnce(false), false);
  assert.equal(state.currentConnectionState, 'offline');
  assert.equal(dom.advancedConnection.open, false);
});

async function capBackoff({ state, controller, bridgeClient, pending }) {
  bridgeClient.isConnected = false;
  bridgeClient.failConnect = true;
  controller.handleBridgeStatus(false);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].ms, 5000);
  for (let i = 0; i < 3; i += 1) {
    const timer = pending.shift();
    await timer.fn();
  }
  assert.equal(state.reconnectDelayMs, 30000);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].ms, 30000);
}

test('status callback resets the capped delay and drops the pending timer', async (t) => {
  const loaded = loadReconnect(t);
  const { state, controller, bridgeClient, pending, calls } = loaded;
  await capBackoff(loaded);

  bridgeClient.isConnected = true;
  bridgeClient.ws = {};
  controller.handleBridgeStatus(true);

  assert.equal(state.reconnectDelayMs, 5000);
  assert.equal(state.reconnectTimer, null);
  assert.equal(pending.length, 0);
  assert.deepEqual(calls.verify, [false]);

  bridgeClient.isConnected = false;
  bridgeClient.failConnect = true;
  controller.handleBridgeStatus(false);
  assert.equal(pending[0].ms, 5000);
  const timer = pending.shift();
  await timer.fn();
  assert.equal(state.reconnectDelayMs, 10000);
  assert.equal(pending[0].ms, 10000);
});

test('a timer that fires after an outside connect resets instead of keeping 30s', async (t) => {
  const loaded = loadReconnect(t);
  const { state, bridgeClient, pending, calls } = loaded;
  await capBackoff(loaded);
  const connectsBefore = calls.connect;

  bridgeClient.isConnected = true;
  const timer = pending.shift();
  await timer.fn();

  assert.equal(calls.connect, connectsBefore);
  assert.equal(state.reconnectDelayMs, 5000);
  assert.equal(pending.length, 0);
});

test('reconnect uses the newly rotated token from the approved file', async (t) => {
  const { controller, bridgeClient, pending, calls, setTokenFile } = loadReconnect(t);
  bridgeClient.failConnect = false;
  bridgeClient.expectedToken = 'rotated-token';
  setTokenFile(bridgeClient.expectedToken);

  controller.handleBridgeStatus(false);
  await pending.shift().fn();

  assert.equal(bridgeClient.isConnected, true);
  assert.equal(pending.length, 0);
  assert.deepEqual(calls.verify, [false]);
});

test('diagnostics and reconnect share a single forced status check when joining the same handshake', async (t) => {
  for (const firstForce of [false, true]) {
    const { controller, bridgeClient, calls } = loadReconnect(t);
    bridgeClient.failConnect = false;
    bridgeClient.deferOpen = true;
    const first = controller.connectBridgeOnce(true, { forceStatus: firstForce });
    const second = controller.connectBridgeOnce(true, { forceStatus: !firstForce });

    bridgeClient.openSocket();
    assert.deepEqual(await Promise.all([first, second]), [true, true]);
    assert.deepEqual(calls.verify, [true]);
  }
});

test('connectBridgeOnce resets the delay when the socket is already open', async (t) => {
  const loaded = loadReconnect(t);
  const { state, controller, bridgeClient, pending } = loaded;
  await capBackoff(loaded);

  bridgeClient.isConnected = true;
  bridgeClient.failConnect = false;
  assert.equal(await controller.connectBridgeOnce(true), true);
  assert.equal(state.reconnectDelayMs, 5000);
  assert.equal(state.reconnectTimer, null);
  assert.equal(pending.length, 0);
});
