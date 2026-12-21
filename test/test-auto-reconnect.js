import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

function loadReconnect() {
  const source = fs.readFileSync(new URL('../extension/sidepanel.js', import.meta.url), 'utf8');
  const startMarker = 'let reconnectTimer = null;';
  const endMarker = 'const statusVerifier = createStatusVerifier(';
  const startIdx = source.indexOf(startMarker);
  const endIdx = source.indexOf(endMarker, startIdx === -1 ? 0 : startIdx);
  assert.notEqual(startIdx, -1, `Expected "${startMarker}" in extension/sidepanel.js`);
  assert.notEqual(endIdx, -1, `Expected "${endMarker}" after "${startMarker}" in extension/sidepanel.js`);
  const pending = [];
  let seq = 1;
  const calls = { verify: [], connect: 0 };
  const bridgeClient = {
    isConnected: false,
    ws: null,
    token: 'panel-token',
    port: 8765,
    host: '127.0.0.1',
    failConnect: true,
    setToken(token) { this.token = token; },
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
      context.handleBridgeStatus(true);
      this.opening.resolve(true);
      this.opening = null;
    },
  };
  const context = vm.createContext({
    bridgeClient,
    drawerTokenInput: { value: bridgeClient.token },
    bridgeSettings: { bridgeToken: bridgeClient.token },
    chrome: { storage: { local: { async set() {} } } },
    readBridgeTokenFile: async () => null,
    setTimeout(fn, ms) {
      const id = seq++;
      pending.push({ id, fn, ms });
      return id;
    },
    clearTimeout(id) {
      const index = pending.findIndex((timer) => timer.id === id);
      if (index >= 0) pending.splice(index, 1);
    },
    statusVerifier: { reset() {} },
    setAgentStatus() {},
    setBridgeIndicator() {},
    setAgyBadge() {},
    setConnectionState() {},
    diagResult: { classList: { add() {}, remove() {} } },
    announcePanel() {},
    verifyAgentStatus({ force }) { calls.verify.push(force); },
    t: (key) => key,
    trackAgentCheck: (attempt) => attempt,
    pending,
    calls,
  });
  vm.runInContext(`${source.slice(startIdx, endIdx)}
    globalThis.readReconnectDelay = () => reconnectDelayMs;
    globalThis.readReconnectTimer = () => reconnectTimer;
    globalThis.handleBridgeStatus = handleBridgeStatus;
    globalThis.connectBridgeOnce = connectBridgeOnce;
  `, context);
  return { context, bridgeClient, pending, calls };
}

async function capBackoff({ context, bridgeClient, pending }) {
  bridgeClient.isConnected = false;
  bridgeClient.failConnect = true;
  context.handleBridgeStatus(false);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].ms, 5000);
  for (let i = 0; i < 3; i += 1) {
    const timer = pending.shift();
    await timer.fn();
  }
  assert.equal(context.readReconnectDelay(), 30000);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].ms, 30000);
}

test('status callback resets the capped delay and drops the pending timer', async () => {
  const loaded = loadReconnect();
  const { context, bridgeClient, pending, calls } = loaded;
  await capBackoff(loaded);

  bridgeClient.isConnected = true;
  bridgeClient.ws = {};
  context.handleBridgeStatus(true);

  assert.equal(context.readReconnectDelay(), 5000);
  assert.equal(context.readReconnectTimer(), null);
  assert.equal(pending.length, 0);
  assert.deepEqual(calls.verify, [false]);

  bridgeClient.isConnected = false;
  bridgeClient.failConnect = true;
  context.handleBridgeStatus(false);
  assert.equal(pending[0].ms, 5000);
  const timer = pending.shift();
  await timer.fn();
  assert.equal(context.readReconnectDelay(), 10000);
  assert.equal(pending[0].ms, 10000);
});

test('a timer that fires after an outside connect resets instead of keeping 30s', async () => {
  const loaded = loadReconnect();
  const { context, bridgeClient, pending, calls } = loaded;
  await capBackoff(loaded);
  const connectsBefore = calls.connect;

  bridgeClient.isConnected = true;
  const timer = pending.shift();
  await timer.fn();

  assert.equal(calls.connect, connectsBefore);
  assert.equal(context.readReconnectDelay(), 5000);
  assert.equal(pending.length, 0);
});

test('reconnect uses the newly rotated token from the approved file', async () => {
  const { context, bridgeClient, pending, calls } = loadReconnect();
  bridgeClient.failConnect = false;
  bridgeClient.expectedToken = 'rotated-token';
  context.readBridgeTokenFile = async () => bridgeClient.expectedToken;

  context.handleBridgeStatus(false);
  await pending.shift().fn();

  assert.equal(bridgeClient.isConnected, true);
  assert.equal(pending.length, 0);
  assert.deepEqual(calls.verify, [false]);
});

test('diagnostics and reconnect share a single forced status check when joining the same handshake', async () => {
  for (const firstForce of [false, true]) {
    const { context, bridgeClient, calls } = loadReconnect();
    bridgeClient.failConnect = false;
    bridgeClient.deferOpen = true;
    const first = context.connectBridgeOnce(true, { forceStatus: firstForce });
    const second = context.connectBridgeOnce(true, { forceStatus: !firstForce });

    bridgeClient.openSocket();
    assert.deepEqual(await Promise.all([first, second]), [true, true]);
    assert.deepEqual(calls.verify, [true]);
  }
});

test('connectBridgeOnce resets the delay when the socket is already open', async () => {
  const loaded = loadReconnect();
  const { context, bridgeClient, pending } = loaded;
  await capBackoff(loaded);

  bridgeClient.isConnected = true;
  bridgeClient.failConnect = false;
  assert.equal(await context.connectBridgeOnce(true), true);
  assert.equal(context.readReconnectDelay(), 5000);
  assert.equal(context.readReconnectTimer(), null);
  assert.equal(pending.length, 0);
});
