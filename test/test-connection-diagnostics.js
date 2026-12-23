import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createInlineCopyButton, runConnectionDiagnostics } from '../extension/connection/connection-diagnostics.js';
import { BridgeClient } from '../extension/connection/bridge-client.js';
import { chooseBridgeTokenFile } from '../extension/connection/bridge-token-file.js';
import { createStatusVerifier } from '../extension/connection/status-verifier.js';
import { setLocale, t } from '../extension/shared/i18n.js';
import { formatTokenCount } from '../extension/agent/run-metrics.js';
import { summarizeThread } from '../extension/history/run-history.js';
import { extensionRevision, MESSAGE_CONTRACT_ID } from '../extension/build-identity.js';

const LOCAL_TOKEN = 'local-token-value';
const EXTENSION_ID = 'abcdefghijklmnopabcdefghijklmnop';
const ROW_KEYS = ['bridge', 'build', 'token', 'agyPath', 'agyLogin', 'usage', 'budget'];

function bridge({ connected = true, connectError = null, token = LOCAL_TOKEN } = {}) {
  const client = {
    isConnected: connected,
    token,
    connect: async () => {
      if (connectError) throw connectError;
      client.isConnected = true;
    },
  };
  return client;
}

async function connectClient(client) {
  try {
    await client.connect();
    return true;
  } catch {
    return false;
  }
}

function historyStore({ enabled = true, entries = [], error = null } = {}) {
  return {
    getSettings: async () => ({ enabled }),
    list: async () => {
      if (error) throw error;
      return entries;
    },
  };
}

function readyStatus(extra = {}) {
  return { installed: true, loggedIn: true, cliPath: '/opt/agy', availableModels: ['m1', 'm2'], ...extra };
}

function runEntry(extra = {}) {
  return { hasTokens: true, scheduled: false, outcome: 'done', updatedAt: 1, totalTokens: 0, ...extra };
}

function collectDiagnostics(overrides = {}) {
  const bridgeClient = overrides.bridgeClient ?? bridge();
  return runConnectionDiagnostics({
    bridgeClient,
    connect: () => connectClient(bridgeClient),
    fetchBridgeToken: async () => LOCAL_TOKEN,
    extensionId: EXTENSION_ID,
    checkStatus: async () => readyStatus(),
    historyStore: historyStore(),
    tokenBudget: null,
    ...overrides,
  });
}

async function run(overrides) {
  return (await collectDiagnostics(overrides)).rows();
}

function byKey(rows) {
  return Object.fromEntries(rows.map((row) => [row.key, row]));
}

test('an oversized UTF-8 token is encoded without overflowing before the handshake can reject it', async (context) => {
  const token = '🦊가+/'.repeat(18000);
  let protocol;
  const originalWebSocket = globalThis.WebSocket;
  context.after(() => { globalThis.WebSocket = originalWebSocket; });
  globalThis.WebSocket = class {
    constructor(_url, protocols) {
      protocol = protocols[1];
      throw new Error('oversized handshake');
    }
  };
  const client = new BridgeClient({ token });

  await assert.rejects(client.connect(), /oversized handshake/);
  assert.equal(protocol, `agy-auth.${Buffer.from(token).toString('base64url')}`);
});

test('an encoding failure rejects the connection attempt and allows retry on the same client', async (context) => {
  const originalBtoa = globalThis.btoa;
  const encode = context.mock.method(globalThis, 'btoa', () => { throw new Error('encoding failed'); });
  const originalWebSocket = globalThis.WebSocket;
  let socket;
  context.after(() => { globalThis.WebSocket = originalWebSocket; });
  globalThis.WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this; }
  };
  const client = new BridgeClient({ token: LOCAL_TOKEN });

  await assert.rejects(client.connect(), /encoding failed/);
  encode.mock.mockImplementation(originalBtoa);
  const retry = client.connect();
  socket.onopen();
  assert.equal(await retry, true);
});

test('port and token changes discard old status and diagnostics wait for the new handshake', async (context) => {
  const sockets = [];
  const originalWebSocket = globalThis.WebSocket;
  context.after(() => { globalThis.WebSocket = originalWebSocket; });
  globalThis.WebSocket = class {
    static OPEN = 1;
    readyState = 0;
    constructor() { sockets.push(this); }
    send(data) { this.lastRequest = JSON.parse(data); }
    close() { this.readyState = 3; }
    open() {
      this.readyState = 1;
      this.onopen();
    }
  };
  const client = new BridgeClient({ token: LOCAL_TOKEN });
  const states = [];
  const verifier = createStatusVerifier({ bridgeClient: client, onStateChange: (state) => states.push(state) });
  client.onStatusChange = (connected) => { if (!connected) verifier.reset(); };
  const initial = client.connect();
  sockets[0].open();
  await initial;
  const oldResult = verifier.verify();
  const staleMessage = sockets[0].onmessage;
  const staleClose = sockets[0].onclose;

  client.setPort(8766);
  assert.equal(client.isConnected, false);
  assert.equal(await oldResult, undefined);
  assert.deepEqual(states, []);
  const portConnection = client.connect();
  sockets[1].open();
  await portConnection;
  client.setToken('new-token');
  assert.equal(client.isConnected, false);

  let notifyStatusRequested;
  const statusRequested = new Promise((resolve) => { notifyStatusRequested = resolve; });
  const diagnostics = run({
    bridgeClient: client,
    checkStatus: (options) => {
      const result = verifier.verify(options);
      notifyStatusRequested();
      return result;
    },
  });
  const current = sockets[2];
  assert.ok(current, 'diagnostics starts a socket handshake instead of reusing readiness');
  assert.equal(current.lastRequest, undefined);
  current.open();
  await statusRequested;
  const { id } = current.lastRequest;
  const response = (status) => ({ data: JSON.stringify({ ...status, id, type: 'status_result' }) });
  staleClose();
  staleMessage(response({ installed: false }));
  current.onmessage(response(readyStatus()));
  const rows = byKey(await diagnostics);
  assert.deepEqual(states, ['ready']);
  assert.equal(rows.bridge.state, 'ok');
  assert.equal(rows.token.state, 'ok');
});

test('only an authentication failure for the selected CLI clears readiness and supersedes pending checks', async (context) => {
  let socket;
  const originalWebSocket = globalThis.WebSocket;
  context.after(() => { globalThis.WebSocket = originalWebSocket; });
  globalThis.WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this; }
    send(data) { this.request = JSON.parse(data); }
  };
  const client = new BridgeClient({ token: LOCAL_TOKEN });
  const states = [];
  let status;
  const verifier = createStatusVerifier({
    bridgeClient: client,
    onStatus: (next) => { status = next; },
    onStateChange: (state) => states.push(state),
  });
  client.onAgentAuthFailure = (backend) => verifier.markLoginRequired(backend, status);
  const connected = client.connect();
  socket.onopen();
  await connected;
  const receive = (msg) => socket.onmessage({ data: JSON.stringify(msg) });
  const ready = () => receive({ type: 'status_result', id: socket.request.id, ...readyStatus({ backend: 'agy' }) });
  const initial = verifier.verify({ backend: 'agy' });
  ready();
  await initial;
  const failure = { type: 'action_result', id: 'query', success: false };
  receive({ ...failure, error: 'No JSON object found in response: Please sign in to the website' });
  receive({ ...failure, authFailedBackend: 'codex' });
  assert.equal(status.loggedIn, true);
  assert.deepEqual(states, ['ready']);

  const pending = verifier.verify({ backend: 'agy' });
  receive({ ...failure, authFailedBackend: 'agy' });
  ready();
  await pending;
  assert.equal(client.isConnected, true);
  assert.equal(status.loggedIn, false);
  assert.deepEqual(states, ['ready', 'notLoggedIn']);

  const retry = verifier.verify({ backend: 'agy', force: true });
  ready();
  await retry;
  assert.equal(status.loggedIn, true);
  assert.equal(states.at(-1), 'ready');
});

test('reports all seven checks in order when the bridge is connected and agy is ready', async () => {
  const rows = await run();
  assert.deepEqual(rows.map((row) => row.key), ROW_KEYS);
  assert.deepEqual(Object.fromEntries(rows.map((row) => [row.key, row.state])), {
    bridge: 'ok',
    build: 'warn',
    token: 'ok',
    agyPath: 'ok',
    agyLogin: 'ok',
    usage: 'skip',
    budget: 'ok',
  });
});

test('reports a matching build as ok', async () => {
  const loaded = await extensionRevision();
  const rows = byKey(await run({
    checkStatus: async () => readyStatus({
      bridgeRevision: loaded,
      bridgeSourceRevision: loaded,
      extensionSourceRevision: loaded,
      messageContract: MESSAGE_CONTRACT_ID,
    }),
  }));
  assert.equal(rows.build.state, 'ok');
  assert.equal(rows.build.guidance, '');
});

test('shows the agy path and the model count for a ready agy', async () => {
  const rows = byKey(await run());
  assert.equal(rows.agyPath.value, '/opt/agy');
  assert.match(rows.agyLogin.value, /2/);
});

test('formats the same diagnostics in the selected language without checking CLI status again', async (context) => {
  context.after(() => setLocale('ko'));
  const checkStatus = context.mock.fn(async () => readyStatus({
    backend: 'codex',
    cliPath: '/opt/codex',
    defaultModel: 'gpt-default',
    modelCatalogReason: 'configuration',
    details: 'CLI 원문',
  }));
  const diagnostics = await collectDiagnostics({ checkStatus });
  const ko = byKey(diagnostics.rows());
  setLocale('en');
  const en = byKey(diagnostics.rows());
  assert.equal(ko.bridge.label, '브리지 연결');
  assert.equal(en.bridge.label, 'Bridge connection');
  assert.equal(ko.build.label, '빌드');
  assert.equal(en.build.label, 'Build');
  assert.notEqual(en.build.value, ko.build.value);
  assert.notEqual(en.build.guidance, ko.build.guidance);
  assert.notEqual(en.token.value, ko.token.value);
  assert.equal(en.agyPath.value, '/opt/codex');
  assert.match(en.agyLogin.value, /gpt-default/);
  assert.notEqual(en.agyLogin.guidance, ko.agyLogin.guidance);
  assert.match(en.agyLogin.guidance, /CLI 원문$/);
  assert.equal(checkStatus.mock.callCount(), 1);
});

test('re-translates status errorKey and detailsKey immediately when locale changes after or during checkStatus', async (context) => {
  context.after(() => setLocale('ko'));
  setLocale('ko');
  let resolveStatus;
  const pendingStatus = new Promise((resolve) => { resolveStatus = resolve; });
  const checkStatus = context.mock.fn(() => pendingStatus);
  const diagnosticsPromise = collectDiagnostics({ checkStatus });

  setLocale('en');
  resolveStatus({
    backend: 'claude',
    installed: true,
    loggedIn: false,
    reason: 'notLoggedIn',
    cliPath: '/opt/claude',
    error: 'claude auth login을 실행하거나 Claude Code 인증 정보를 설정하세요.',
    errorKey: 'bridge.status.claude.notLoggedIn',
    details: 'agy 정상 연결됨',
    detailsKey: 'bridge.status.agy.connected',
  });
  const diagnostics = await diagnosticsPromise;
  const enRows = byKey(diagnostics.rows());
  assert.match(enRows.agyLogin.guidance, /Run claude auth login/);
  assert.match(enRows.agyLogin.guidance, /agy connected/);
  assert.doesNotMatch(enRows.agyLogin.guidance, /[가-힣]/);

  setLocale('ko');
  const koRows = byKey(diagnostics.rows());
  assert.match(koRows.agyLogin.guidance, /claude auth login을 실행하거나/);
  assert.match(koRows.agyLogin.guidance, /agy 정상 연결됨/);

  const agyDiagnostics = await collectDiagnostics({
    checkStatus: async () => ({
      backend: 'agy',
      installed: true,
      loggedIn: false,
      reason: 'exited',
      cliPath: '/opt/agy',
      error: 'agy CLI가 비정상 종료했습니다 (종료 코드 없음): 출력이 없습니다',
      errorKey: 'bridge.status.agy.exited',
      errorParams: { code: null, summary: '' },
    }),
  });
  const agyKo = byKey(agyDiagnostics.rows());
  assert.match(agyKo.agyLogin.guidance, /종료 코드 없음.*출력이 없습니다/);
  setLocale('en');
  const agyEn = byKey(agyDiagnostics.rows());
  assert.match(agyEn.agyLogin.guidance, /exit code none.*no output/);
  assert.doesNotMatch(agyEn.agyLogin.guidance, /[가-힣]/);
  assert.equal(checkStatus.mock.callCount(), 1);
});

test('uses the selected CLI path, sign-in details, and default model when no models are listed', async () => {
  const status = {
    backend: 'codex',
    installed: true,
    loggedIn: true,
    cliPath: '/opt/codex',
    availableModels: [],
    details: 'Signed in with ChatGPT',
  };
  const ready = byKey(await run({ checkStatus: async () => status }));
  assert.equal(ready.agyPath.label, t('diag.row.agyPath', { cli: 'Codex' }));
  assert.equal(ready.agyPath.value, '/opt/codex');
  assert.equal(ready.agyLogin.value, t('diag.login.cliDefault'));
  assert.match(ready.agyLogin.guidance, /Signed in with ChatGPT/);
  assert.match(ready.agyLogin.guidance, /기본 모델 이름/);
  const named = byKey(await run({ checkStatus: async () => ({ ...status, defaultModel: 'gpt-default' }) }));
  assert.equal(named.agyLogin.value, t('diag.login.namedDefault', { model: 'gpt-default' }));
  const unavailable = byKey(await run({ checkStatus: async () => ({ ...status, modelCatalogReason: 'configuration' }) }));
  assert.equal(unavailable.agyLogin.state, 'ok');
  assert.match(unavailable.agyLogin.guidance, /격리 실행/);

  const failed = byKey(await run({
    checkStatus: async () => ({ ...status, loggedIn: false, reason: 'notLoggedIn', error: 'Authentication required' }),
  }));
  assert.equal(failed.agyLogin.state, 'fail');
  assert.match(failed.agyLogin.guidance, /Codex/);
  assert.match(failed.agyLogin.guidance, /Authentication required/);
});

test('reports Grok as unsupported without asking the user to install it', async () => {
  const rows = byKey(await run({
    checkStatus: async () => ({ backend: 'grok', installed: false, loggedIn: false, reason: 'unsupported' }),
  }));
  assert.equal(rows.agyPath.state, 'skip');
  assert.equal(rows.agyLogin.value, t('diag.login.unsupported'));
  assert.match(rows.agyLogin.guidance, /도구 격리와 턴 종료/);
});

test('marks the bridge failed and skips the agy checks when the connection cannot be opened', async () => {
  let statusCalls = 0;
  const rows = byKey(await run({
    bridgeClient: bridge({ connected: false, connectError: new Error('refused') }),
    fetchBridgeToken: async () => 'different-token',
    checkStatus: async () => {
      statusCalls += 1;
      return readyStatus();
    },
  }));
  assert.equal(statusCalls, 0);
  assert.equal(rows.bridge.state, 'fail');
  assert.ok(rows.bridge.guidance);
  assert.equal(rows.agyPath.state, 'skip');
  assert.equal(rows.agyLogin.state, 'skip');
  assert.equal(rows.build.state, 'skip');
  assert.equal(rows.build.value, t('diag.build.extensionOnly', { extension: await extensionRevision() }));
  assert.equal(rows.build.guidance, '');
});

test('checks CLI status once after opening a new connection', async ({ mock }) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const result = run({
    bridgeClient: bridge({ connected: false }),
    force: true,
    checkStatus: (options) => {
      calls.push(options);
      return new Promise((resolve) => setTimeout(() => resolve(readyStatus()), 20));
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  mock.timers.tick(20);
  const rows = byKey(await result);
  assert.deepEqual(calls, [{ force: true }]);
  assert.equal(rows.bridge.state, 'ok');
  assert.equal(rows.agyLogin.state, 'ok');
});

test('recovers a changed token through the connect dependency and shows the token as matching', async () => {
  let connectCalls = 0;
  const bridgeClient = bridge({ connected: false, connectError: new Error('refused'), token: 'stale-token' });
  const rows = byKey(await run({
    bridgeClient,
    connect: async () => {
      connectCalls += 1;
      bridgeClient.token = LOCAL_TOKEN;
      bridgeClient.isConnected = true;
      return true;
    },
  }));
  assert.equal(connectCalls, 1);
  assert.equal(rows.bridge.state, 'ok');
  assert.equal(rows.token.state, 'ok');
});

test('marks the token as a mismatch when the served token differs from the client token', async () => {
  const rows = byKey(await run({
    bridgeClient: bridge({ connected: false, connectError: new Error('refused') }),
    fetchBridgeToken: async () => 'other-token',
  }));
  assert.equal(rows.token.state, 'fail');
  assert.ok(rows.token.guidance);
});

for (const [name, fetchBridgeToken, state, value, guidance] of [
  ['unreadable response', async () => { throw new TypeError('Failed to fetch'); }, 'skip', 'diag.token.unknown'],
  ['missing response', async () => null, 'skip', 'diag.token.unknown'],
  ['denied request', async () => ({ denied: true }), 'fail', 'diag.token.denied', 'diag.token.guidance'],
]) {
  test(`shows both connection checks for a ${name} without claiming a token mismatch`, async () => {
    const rows = byKey(await run({
      bridgeClient: bridge({ connected: false, connectError: new Error('connection failed') }),
      fetchBridgeToken,
    }));
    assert.equal(rows.bridge.state, 'fail');
    assert.match(rows.bridge.guidance, /브리지가 실행 중인지.*포트/);
    assert.match(rows.bridge.guidance, /chrome:\/\/extensions/);
    assert.ok(rows.bridge.guidance.includes(EXTENSION_ID));
    assert.match(rows.bridge.guidance, /AGY_EXTENSION_ID/);
    assert.equal(rows.token.state, state);
    assert.equal(rows.token.value, t(value));
    assert.equal(rows.token.guidance, guidance ? t(guidance) : '');
  });
}

for (const event of ['onerror', 'onabort']) {
  test(`saving a bridge token file rejects and closes the database on ${event}`, async (context) => {
    const error = new DOMException('Could not save the token file handle', 'QuotaExceededError');
    const close = context.mock.fn();
    const transaction = {
      error: event === 'onabort' ? error : null,
      objectStore: () => ({
        put: () => {
          queueMicrotask(() => transaction[event]?.());
          return { error };
        },
      }),
    };
    const globals = {
      showOpenFilePicker: async () => [{
        getFile: async () => ({ size: 52, text: async () => `agy-${'a'.repeat(48)}` }),
      }],
      indexedDB: {
        open() {
          const request = { result: { transaction: () => transaction, close } };
          queueMicrotask(() => request.onsuccess());
          return request;
        },
      },
    };
    for (const [key, value] of Object.entries(globals)) {
      const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
      context.after(() => {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      });
      Object.defineProperty(globalThis, key, { configurable: true, value });
    }

    await assert.rejects(chooseBridgeTokenFile(), (reason) => reason === error);
    assert.equal(close.mock.callCount(), 1);
  });
}

test('never exposes either token value in any row', async () => {
  const rows = await run({
    bridgeClient: bridge({ connected: false, connectError: new Error('refused'), token: 'SECRET-CLIENT-TOKEN' }),
    fetchBridgeToken: async () => 'SECRET-SERVED-TOKEN',
  });
  const serialized = JSON.stringify(rows);
  assert.ok(!serialized.includes('SECRET-CLIENT-TOKEN'));
  assert.ok(!serialized.includes('SECRET-SERVED-TOKEN'));
});

test('passes force through to the status check', async () => {
  const calls = [];
  const checkStatus = async (options) => {
    calls.push(options);
    return readyStatus();
  };
  await run({ checkStatus, force: true });
  await run({ checkStatus });
  assert.deepEqual(calls, [{ force: true }, { force: false }]);
});

for (const newerCheck of [false, true]) {
  test(`reports a forced status response timeout without retrying (${newerCheck ? 'with' : 'without'} a newer success)`, async ({ mock }) => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const requests = [];
    const states = [];
    const bridgeClient = new BridgeClient();
    bridgeClient.isConnected = true;
    bridgeClient.ws = { send: (message) => requests.push(JSON.parse(message)) };
    const { verify: checkStatus } = createStatusVerifier({
      bridgeClient,
      onStateChange: (state) => states.push(state),
    });
    const result = run({ bridgeClient, checkStatus, force: true });

    await new Promise((resolve) => setImmediate(resolve));
    if (newerCheck) {
      const newer = checkStatus({ force: false });
      bridgeClient.pendingRequests.get(requests[1].id).resolve(readyStatus());
      await newer;
    }
    mock.timers.tick(35000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(requests.map(({ type, force }) => ({ type, force })), [
      { type: 'check_status', force: true },
      ...(newerCheck ? [{ type: 'check_status', force: false }] : []),
    ]);
    const rows = byKey(await result);
    assert.deepEqual(states, [newerCheck ? 'ready' : 'checkTimeout']);
    for (const key of ['agyPath', 'agyLogin']) {
      assert.equal(rows[key].state, 'fail');
      assert.equal(rows[key].value, t('conn.statusResponseTimeout'));
    }
  });
}

test('fails the login row with a distinct value for each login failure reason', async () => {
  const reasons = ['notLoggedIn', 'timeout', 'noModels'];
  const values = [];
  for (const reason of reasons) {
    const row = byKey(await run({
      checkStatus: async () => readyStatus({ loggedIn: false, reason }),
    })).agyLogin;
    assert.equal(row.state, 'fail');
    assert.ok(row.guidance);
    values.push(row.value);
  }
  assert.equal(new Set(values).size, reasons.length);
});

test('reports a missing agy install as a failed path row and a skipped login row', async () => {
  const rows = byKey(await run({
    checkStatus: async () => ({ installed: false, loggedIn: false, reason: 'notInstalled', cliPath: '/missing/agy' }),
  }));
  assert.equal(rows.agyPath.state, 'fail');
  assert.equal(rows.agyPath.value, '/missing/agy');
  assert.equal(rows.agyLogin.state, 'skip');
});

test('fails both agy rows when the status check returns nothing', async () => {
  const rows = byKey(await run({ checkStatus: async () => undefined }));
  assert.equal(rows.agyPath.state, 'fail');
  assert.equal(rows.agyLogin.state, 'fail');
});

test('reads the agy status again when a newer check overlapped the first one', async () => {
  const calls = [];
  const checkStatus = async (options) => {
    calls.push(options);
    return options.force ? undefined : readyStatus();
  };
  const rows = byKey(await run({ checkStatus, force: true }));
  assert.deepEqual(calls, [{ force: true }, { force: false }]);
  assert.equal(rows.agyPath.state, 'ok');
  assert.equal(rows.agyLogin.state, 'ok');
});

test('warns near the token budget and at or over it without failing the budget row', async () => {
  const budgetState = (totalTokens, outcome = 'error') => run({
    tokenBudget: 10000,
    historyStore: historyStore({ entries: [runEntry({ totalTokens, lastTurnTokens: totalTokens, outcome })] }),
  }).then((rows) => byKey(rows).budget.state);

  assert.equal(await budgetState(7999), 'ok');
  assert.equal(await budgetState(8000), 'warn');
  assert.equal(await budgetState(9999), 'warn');
  assert.equal(await budgetState(10000), 'warn');
});

test('warns when a finished run reached the budget', async () => {
  const budgetRow = (totalTokens) => run({
    tokenBudget: 10000,
    historyStore: historyStore({ entries: [runEntry({ totalTokens, lastTurnTokens: totalTokens, outcome: 'done' })] }),
  }).then((rows) => byKey(rows).budget);

  const atBudget = await budgetRow(10000);
  assert.equal(atBudget.state, 'warn');
  assert.equal(atBudget.guidance, t('diag.budget.atLimitGuidance'));
  assert.equal((await budgetRow(12000)).state, 'warn');
});

test('compares the budget against the most recently updated run', async () => {
  const rows = byKey(await run({
    tokenBudget: 10000,
    historyStore: historyStore({
      entries: [
        runEntry({ totalTokens: 100, lastTurnTokens: 100, updatedAt: 1 }),
        runEntry({ totalTokens: 9000, lastTurnTokens: 9000, updatedAt: 5, outcome: 'error' }),
      ],
    }),
  }));
  assert.equal(rows.budget.state, 'warn');
  assert.equal(rows.usage.state, 'ok');
});

test('compares the budget against the latest manual run when a newer run is scheduled', async () => {
  const rows = byKey(await run({
    tokenBudget: 10000,
    historyStore: historyStore({
      entries: [
        runEntry({ totalTokens: 9000, lastTurnTokens: 9000, updatedAt: 1, outcome: 'error' }),
        runEntry({ totalTokens: 99999, updatedAt: 5, scheduled: true }),
      ],
    }),
  }));
  assert.equal(rows.budget.state, 'warn');
  assert.ok(rows.usage.value.includes(formatTokenCount(99999)));
});

test('compares the budget against the last turn of the latest manual run, not the thread total', async () => {
  const rows = byKey(await run({
    tokenBudget: 10000,
    historyStore: historyStore({
      entries: [runEntry({ totalTokens: 25000, lastTurnTokens: 4000, updatedAt: 5, outcome: 'error' })],
    }),
  }));
  assert.equal(rows.budget.state, 'ok');
  assert.equal(rows.budget.value, t('diag.budget.used', { used: formatTokenCount(4000), budget: formatTokenCount(10000) }));
  assert.ok(rows.usage.value.includes(formatTokenCount(25000)));
});

test('distinguishes a minimum thread sum from the last turn budget and retains confirmed warnings', async () => {
  const turn = (totalTokens, partial) => ({
    outcome: 'done',
    metrics: { totals: { totalTokens, tokenReports: 1, tokenTotalReports: 1, steps: partial ? 2 : 1 } },
  });
  const diagnose = async (...turns) => byKey(await run({
    tokenBudget: 10000,
    historyStore: historyStore({ entries: [summarizeThread({ turns })] }),
  }));
  const exactLast = await diagnose(turn(1051, true), turn(4000, false));
  assert.equal(exactLast.usage.value, '전체 최소 5,051 토큰 · 성공');
  assert.equal(exactLast.budget.state, 'ok');
  assert.equal(exactLast.budget.value, t('diag.budget.used', { used: '4.0k', budget: '10k' }));

  for (const [used, label, state, guidance] of [
    [0, '0', 'skip', 'diag.budget.partialGuidance'],
    [7999, '7,999', 'skip', 'diag.budget.partialGuidance'],
    [8000, '8,000', 'warn', 'diag.budget.nearGuidance'],
    [10000, '10,000', 'warn', 'diag.budget.atLimitGuidance'],
  ]) {
    const { budget } = await diagnose(turn(200, false), turn(used, true));
    assert.equal(budget.state, state);
    assert.equal(budget.value, `최근 수동 실행 마지막 턴 최소 ${label} / 현재 예산 10k 토큰`);
    assert.equal(budget.guidance, t(guidance));
  }
});

test('skips the budget when the latest manual run has no last-turn tokens', async () => {
  const rows = byKey(await run({
    tokenBudget: 10000,
    historyStore: historyStore({ entries: [runEntry({ totalTokens: 9000, lastTurnTokens: null, outcome: 'error' })] }),
  }));
  assert.equal(rows.budget.state, 'skip');
});

test('compares stopped batch usage against the last executed row, even when it reports no tokens', async () => {
  const reported = { index: 1, input: 'a', status: 'done', totalTokens: 9000, hasTokens: true };
  const stopped = { index: 2, input: 'b', status: 'stopped', totalTokens: 0, hasTokens: false };
  const cancelled = [3, 4].map((index) => ({ index, input: 'c', status: 'cancelled', totalTokens: 0, hasTokens: false }));
  const tokenBudget = 10000;
  const budget = formatTokenCount(tokenBudget);
  const diagnose = async (batchRows) => byKey(await run({
    tokenBudget,
    historyStore: historyStore({ entries: [summarizeThread({ batch: { rows: batchRows } })] }),
  })).budget;

  const used = await diagnose([reported, ...cancelled]);
  assert.equal(used.state, 'warn');
  assert.equal(used.value, t('diag.budget.used', { used: formatTokenCount(9000), budget }));

  for (const batchRows of [[reported, stopped, ...cancelled], cancelled]) {
    const unreported = await diagnose(batchRows);
    assert.equal(unreported.state, 'skip');
    assert.equal(unreported.value, t('diag.budget.noUsage', { budget }));
  }
});

test('skips the budget comparison when every run is scheduled', async () => {
  const rows = byKey(await run({
    tokenBudget: 10000,
    historyStore: historyStore({ entries: [runEntry({ totalTokens: 99999, scheduled: true })] }),
  }));
  assert.equal(rows.budget.state, 'skip');
});

test('skips usage and budget when run history is turned off', async () => {
  const rows = byKey(await run({
    tokenBudget: 10000,
    historyStore: historyStore({ enabled: false }),
  }));
  assert.equal(rows.usage.state, 'skip');
  assert.equal(rows.budget.state, 'skip');
  assert.equal(rows.budget.value, t('diag.usage.historyOff'));
});

test('fails the usage row and skips the budget row when run history cannot be read', async () => {
  const rows = byKey(await run({
    tokenBudget: 10000,
    historyStore: historyStore({ error: new Error('db unavailable') }),
  }));
  assert.equal(rows.usage.state, 'fail');
  assert.equal(rows.budget.state, 'skip');
});

test('reports no budget as ok when no token budget is configured', async () => {
  const rows = byKey(await run({
    tokenBudget: null,
    historyStore: historyStore({ entries: [runEntry({ totalTokens: 999999 })] }),
  }));
  assert.equal(rows.budget.state, 'ok');
});

function mockButtonDocument() {
  return {
    createElement(tag) {
      const attributes = {};
      return {
        tagName: tag.toUpperCase(),
        type: '',
        className: '',
        textContent: '',
        onclick: null,
        attributes,
        setAttribute(name, value) {
          attributes[name] = String(value);
        },
      };
    },
  };
}

function stubNavigator(context, value) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  context.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'navigator', descriptor);
    else delete globalThis.navigator;
  });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value });
}

test('createInlineCopyButton renders default and custom labels with expected attributes and resets after copying', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const copied = [];
  stubNavigator(context, {
    clipboard: {
      writeText: async (text) => { copied.push(text); },
    },
  });
  const doc = mockButtonDocument();

  const defaultButton = createInlineCopyButton('npm start', { doc });
  assert.equal(defaultButton.tagName, 'BUTTON');
  assert.equal(defaultButton.type, 'button');
  assert.equal(defaultButton.className, 'btn btn-secondary btn-sm inline-copy-btn');
  assert.equal(defaultButton.textContent, t('diag.copy'));
  assert.equal(defaultButton.attributes['aria-label'], t('diag.copyValueAria', { value: 'npm start' }));

  await defaultButton.onclick();
  assert.deepEqual(copied, ['npm start']);
  assert.equal(defaultButton.textContent, t('diag.copied'));
  context.mock.timers.tick(1499);
  assert.equal(defaultButton.textContent, t('diag.copied'));
  context.mock.timers.tick(1);
  assert.equal(defaultButton.textContent, t('diag.copy'));

  const customLabel = t('diag.copyValue', { value: 'bridge/secret.token' });
  const customButton = createInlineCopyButton('bridge/secret.token', { label: customLabel, doc });
  assert.equal(customButton.textContent, customLabel);
  assert.equal(customButton.attributes['aria-label'], t('diag.copyValueAria', { value: 'bridge/secret.token' }));

  await customButton.onclick();
  assert.deepEqual(copied, ['npm start', 'bridge/secret.token']);
  assert.equal(customButton.textContent, t('diag.copied'));
  context.mock.timers.tick(1500);
  assert.equal(customButton.textContent, customLabel);
});

for (const [name, navigatorValue] of [
  ['clipboard rejection', { clipboard: { writeText: async () => { throw new Error('denied'); } } }],
  ['unavailable clipboard', {}],
]) {
  test(`createInlineCopyButton shows copyFailed and resets after 1500ms on ${name}`, async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    stubNavigator(context, navigatorValue);
    const doc = mockButtonDocument();
    const customLabel = t('diag.copyValue', { value: 'npm start' });

    const button = createInlineCopyButton('npm start', { label: customLabel, doc });
    await button.onclick();
    assert.equal(button.textContent, t('diag.copyFailed'));
    context.mock.timers.tick(1499);
    assert.equal(button.textContent, t('diag.copyFailed'));
    context.mock.timers.tick(1);
    assert.equal(button.textContent, customLabel);
  });
}
