import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import WebSocket from 'ws';
import { closeAllSessions, resetSessionFactory, setSessionFactory, startBridge, wss } from '../bridge/server.js';
import {
  completeMcpResult,
  dispatchMcpTool,
  MCP_NO_PANEL_ERROR,
  MCP_PANEL_CLOSED_ERROR,
  MCP_TIMEOUT_ERROR,
  noteMcpPanel,
  resetMcpHub,
  selectMcpPanel,
  setMcpTimeouts,
} from '../bridge/mcp-hub.js';
import { runMcpStdio, takeStdioMessages } from '../bridge/mcp.js';
import {
  DENIED_MCP_TOOLS,
  handleMcpRpc,
  incomingQueryScope,
  MCP_TOOL_NAMES as BRIDGE_TOOL_NAMES,
  MCP_TOOLS,
  validateToolArguments,
} from '../bridge/mcp-protocol.js';
import {
  formatHistoryList,
  formatObservation,
  handleMcpPanelRequest,
  MCP_RUN_SCOPE,
  MCP_TOOL_NAMES as PANEL_TOOL_NAMES,
  missingShortcutMessage,
  resolveShortcut,
} from '../extension/mcp-panel.js';
import { wsAuth } from './test-helpers.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function postMcp(port, body, { token = '', origin = '', method = 'POST' } = {}) {
  const payload = body == null ? '' : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/mcp',
      method,
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(origin ? { origin } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch (_) { json = null; }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

function openSocket(port, token) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`, wsAuth(token));
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function onceMessage(ws, type) {
  return new Promise((resolve) => {
    ws.on('message', function onMessage(data) {
      const msg = JSON.parse(data.toString());
      if (msg.type !== type) return;
      ws.off('message', onMessage);
      resolve(msg);
    });
  });
}

async function openPanel(port, token, { tabId = 1, active = true } = {}) {
  const ws = await openSocket(port, token);
  const ack = onceMessage(ws, 'panel_state_ok');
  ws.send(JSON.stringify({ type: 'panel_state', tabId, active }));
  await ack;
  return ws;
}

test('MCP exposes only shortcut, history, and tab observation', async () => {
  assert.deepEqual(PANEL_TOOL_NAMES, BRIDGE_TOOL_NAMES);
  assert.deepEqual([...BRIDGE_TOOL_NAMES], ['run_shortcut', 'get_run_history', 'observe_current_tab']);
  assert.equal(MCP_RUN_SCOPE, 'browser');
  assert.equal(incomingQueryScope('full', true), 'browser');
  assert.equal(incomingQueryScope('full', false), 'full');
  const listed = await handleMcpRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.deepEqual(listed.result.tools.map((tool) => tool.name), [...BRIDGE_TOOL_NAMES]);
  const serialized = JSON.stringify(listed.result.tools);
  for (const denied of DENIED_MCP_TOOLS) assert.equal(serialized.includes(`"${denied}"`), false);
  for (const tool of MCP_TOOLS) assert.equal(tool.inputSchema.additionalProperties, false);
  assert.equal(validateToolArguments('run_shortcut', { command: '/news', scope: 'full' }).ok, false);
  assert.equal(validateToolArguments('shell', { command: 'whoami' }).ok, false);

  let called = false;
  const rejected = await handleMcpRpc({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'write_file', arguments: { path: 'x', content: 'y' } },
  }, { callTool: async () => { called = true; return { ok: true, result: {} }; } });
  assert.equal(called, false);
  assert.equal(rejected.result.isError, true);
  assert.match(rejected.result.content[0].text, /노출되지 않습니다/);

  const widened = await handleMcpRpc({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'run_shortcut', arguments: { command: '/news', scope: 'full' } },
  }, { callTool: async () => { called = true; return { ok: true, result: {} }; } });
  assert.equal(called, false);
  assert.match(widened.result.content[0].text, /scope/);
});

test('panel MCP handler stays inside the narrow tools and browser scope', async () => {
  assert.equal(resolveShortcut([{ command: '/News', prompt: '요약' }], 'news')?.prompt, '요약');
  assert.equal(resolveShortcut([{ command: '/news', prompt: '요약' }], '/missing'), null);
  const missing = missingShortcutMessage('/missing', [{ command: '/news', prompt: '비밀 프롬프트' }]);
  assert.match(missing, /\/news/);
  assert.equal(missing.includes('비밀 프롬프트'), false);

  const notFound = await handleMcpPanelRequest({ tool: 'run_shortcut', args: { command: '/missing' } }, {
    notify() {},
    getShortcuts: async () => [{ command: '/news', prompt: '비밀 프롬프트' }],
    submit: async () => { throw new Error('should not run'); },
  });
  assert.equal(notFound.ok, false);
  assert.equal(notFound.error.includes('비밀 프롬프트'), false);

  let observed = false;
  const busy = await handleMcpPanelRequest({ tool: 'observe_current_tab', args: {} }, {
    notify() {},
    tryLock: () => null,
    observeTab: async () => { observed = true; return { url: 'https://example.com' }; },
  });
  assert.equal(busy.ok, false);
  assert.match(busy.error, /진행 중/);
  assert.equal(observed, false);

  let released = false;
  await assert.rejects(handleMcpPanelRequest({ tool: 'observe_current_tab', args: {} }, {
    notify() {},
    tryLock: () => () => { released = true; },
    observeTab: async () => { throw new Error('snap failed'); },
  }), /snap failed/);
  assert.equal(released, true);

  const history = formatHistoryList([
    { id: 'h_1_ab', goal: '뉴스', searchText: 'hidden', updatedAt: 2, outcome: 'done', turnCount: 1, stepCount: 1, durationMs: 10 },
    { id: 'h_2_cd', goal: '다른 일', searchText: '', updatedAt: 1, outcome: 'error', turnCount: 1, stepCount: 0, durationMs: 1 },
  ], { query: '뉴스', limit: 10 });
  assert.deepEqual(history.threads.map((item) => item.id), ['h_1_ab']);
  assert.equal(JSON.stringify(history).includes('hidden'), false);

  const observation = formatObservation({
    url: 'https://example.com/callback?code=secret#token',
    title: 'Example',
    visibleText: '본문',
    interactiveElements: [],
    screenshot: 'raw-image',
    dialogMessage: '',
  });
  assert.equal(observation.url, 'https://example.com/callback');
  assert.equal(Object.hasOwn(observation, 'screenshot'), false);
  assert.equal(JSON.stringify(observation).includes('secret'), false);
  assert.equal(JSON.stringify(observation).includes('raw-image'), false);
});

test('the bridge routes MCP calls to the active panel and keeps browser scope', async () => {
  resetMcpHub();
  const hidden = { ws: { id: 'hidden' }, active: false, seenAt: 20 };
  const active = { ws: { id: 'active' }, active: true, seenAt: 10 };
  assert.equal(selectMcpPanel([hidden, active]).ws.id, 'active');
  assert.equal(selectMcpPanel([hidden]).ws.id, 'hidden');
  assert.equal(selectMcpPanel([]), null);

  const bridge = await startBridge(0);
  const sockets = [];
  let seenScope = null;
  setSessionFactory((msg) => {
    seenScope = msg.scope;
    return {
      runId: msg.runId,
      scope: msg.scope,
      async start() {},
      async ask() { return { action: { action: 'done' }, attempt: 1, usage: null, timings: { modelMs: 1 } }; },
      async close() {},
    };
  });
  try {
    const missing = await postMcp(bridge.port, {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_run_history', arguments: {} },
    }, { token: bridge.token });
    assert.equal(missing.status, 200);
    assert.equal(missing.json.result.isError, true);
    assert.equal(missing.json.result.content[0].text, MCP_NO_PANEL_ERROR);

    const unauthorized = await postMcp(bridge.port, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.equal(unauthorized.status, 401);
    const browserOrigin = await postMcp(bridge.port, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, {
      token: bridge.token,
      origin: 'http://evil.test',
    });
    assert.equal(browserOrigin.status, 403);
    assert.equal(browserOrigin.headers['access-control-allow-origin'], undefined);
    const extensionOrigin = await postMcp(bridge.port, { jsonrpc: '2.0', id: 4, method: 'tools/list' }, {
      token: bridge.token,
      origin: 'chrome-extension://nefibgmnajbbgfafiohbgiekcdfocaci',
    });
    assert.equal(extensionOrigin.status, 403);
    assert.equal(extensionOrigin.headers['access-control-allow-origin'], undefined);
    const wrongMethod = await postMcp(bridge.port, null, { token: bridge.token, method: 'GET' });
    assert.equal(wrongMethod.status, 405);

    const listed = await postMcp(bridge.port, { jsonrpc: '2.0', id: 5, method: 'tools/list' }, { token: bridge.token });
    assert.deepEqual(listed.json.result.tools.map((tool) => tool.name), [...BRIDGE_TOOL_NAMES]);
    const notified = await postMcp(bridge.port, { jsonrpc: '2.0', method: 'notifications/initialized' }, { token: bridge.token });
    assert.equal(notified.status, 202);
    assert.equal(notified.text, '');
    const progress = await postMcp(bridge.port, { jsonrpc: '2.0', method: 'notifications/progress', params: {} }, { token: bridge.token });
    assert.equal(progress.status, 202);
    assert.equal(progress.text, '');

    const quiet = await openPanel(bridge.port, bridge.token, { tabId: 2, active: false });
    const focused = await openPanel(bridge.port, bridge.token, { tabId: 3, active: true });
    sockets.push(quiet, focused);
    const delivered = [];
    const listeners = sockets.map((ws) => {
      const onMessage = (data) => {
        const msg = JSON.parse(data.toString());
        if (msg.type !== 'mcp_request') return;
        delivered.push(ws);
        ws.send(JSON.stringify({ type: 'mcp_result', id: msg.id, ok: true, result: { threads: [], count: 0 } }));
      };
      ws.on('message', onMessage);
      return () => ws.off('message', onMessage);
    });
    const history = await postMcp(bridge.port, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'get_run_history', arguments: { limit: 1 } },
    }, { token: bridge.token });
    assert.equal(history.json.result.isError, false);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0], focused);
    assert.deepEqual(JSON.parse(history.json.result.content[0].text), { threads: [], count: 0 });
    for (const stop of listeners) stop();

    const stolenRequest = onceMessage(focused, 'mcp_request');
    const stolen = postMcp(bridge.port, {
      jsonrpc: '2.0',
      id: 61,
      method: 'tools/call',
      params: { name: 'get_run_history', arguments: { limit: 1 } },
    }, { token: bridge.token });
    const stolenMsg = await stolenRequest;
    const quietAck = onceMessage(quiet, 'panel_state_ok');
    quiet.send(JSON.stringify({ type: 'mcp_result', id: stolenMsg.id, ok: true, result: { stolen: true } }));
    quiet.send(JSON.stringify({ type: 'panel_state', tabId: 2, active: false }));
    await quietAck;
    focused.send(JSON.stringify({ type: 'mcp_result', id: stolenMsg.id, ok: true, result: { threads: [], count: 1 } }));
    const stolenBody = await stolen;
    assert.equal(stolenBody.json.result.isError, false);
    assert.equal(JSON.parse(stolenBody.json.result.content[0].text).count, 1);

    setMcpTimeouts({ get_run_history: 40 });
    const timedResult = await postMcp(bridge.port, {
      jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'get_run_history', arguments: {} },
    }, { token: bridge.token });
    assert.equal(timedResult.json.result.isError, true);
    assert.equal(timedResult.json.result.content[0].text, MCP_TIMEOUT_ERROR);
    setMcpTimeouts();

    const closing = dispatchMcpTool('observe_current_tab', {});
    focused.close();
    const closed = await closing;
    assert.equal(closed.ok, false);
    assert.equal(closed.error, MCP_PANEL_CLOSED_ERROR);

    const scopeWs = await openSocket(bridge.port, bridge.token);
    sockets.push(scopeWs);
    const actionResult = onceMessage(scopeWs, 'action_result');
    scopeWs.send(JSON.stringify({
      type: 'query_action',
      id: 'q-mcp',
      runId: 'mcp-run',
      mcp: true,
      scope: 'full',
      step: 1,
      goal: '확인',
      url: 'https://example.com',
      interactiveElements: [],
    }));
    await actionResult;
    assert.equal(seenScope, 'browser');
    const localResult = onceMessage(scopeWs, 'local_result');
    scopeWs.send(JSON.stringify({
      type: 'local_action',
      id: 'shell-mcp',
      runId: 'mcp-run',
      scope: 'full',
      action: { action: 'shell', command: 'echo no' },
    }));
    const local = await localResult;
    assert.equal(local.success, false);
    assert.match(local.error, /wider than the "browser"/);
  } finally {
    setMcpTimeouts();
    resetMcpHub();
    resetSessionFactory();
    await closeAllSessions();
    for (const ws of sockets) ws.close();
    for (const client of wss.clients) client.close();
    await new Promise((resolve) => bridge.server.close(resolve));
  }
});

test('stdio framing accepts newline JSON and Content-Length messages', () => {
  const line = Buffer.from('{"id":1}\n{"id":2}\n');
  const lined = takeStdioMessages(line);
  assert.deepEqual(lined.messages, ['{"id":1}', '{"id":2}']);
  assert.equal(lined.rest.length, 0);
  const body = '{"id":3}';
  const framed = Buffer.concat([
    Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n`),
    Buffer.from(body),
    Buffer.from('{"id":4}\n'),
  ]);
  const mixed = takeStdioMessages(framed);
  assert.deepEqual(mixed.messages, [body, '{"id":4}']);
  const lead = takeStdioMessages(Buffer.from('\n{"id":1}\n'));
  assert.deepEqual(lead.messages, ['{"id":1}']);
  assert.equal(lead.rest.length, 0);
  const batch = takeStdioMessages(Buffer.from('[{"id":1}]\n{"id":2}\n'));
  assert.deepEqual(batch.messages, ['[{"id":1}]', '{"id":2}']);
  const partial = takeStdioMessages(Buffer.from('[{"id":1}'));
  assert.deepEqual(partial.messages, []);
  assert.equal(partial.rest.toString(), '[{"id":1}');
});

test('stdio header-looking lines do not block or swallow later requests', async () => {
  const ping = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
  for (const chunks of [['Foo: bar\n', `${ping}\n`], [`Foo: bar\n${ping}\n\n`]]) {
    const writes = [];
    await runMcpStdio({
      input: (async function* () {
        for (const chunk of chunks) yield Buffer.from(chunk);
      })(),
      token: 't',
      post: async (message) => ({ jsonrpc: '2.0', id: message.id, result: {} }),
      write: (message) => writes.push(message),
    });
    assert.deepEqual(writes, [{ jsonrpc: '2.0', id: 1, result: {} }], JSON.stringify(chunks));
  }
});

test('stdio framing skips header lines that precede Content-Length', () => {
  const body = '{"jsonrpc":"2.0","id":5,"method":"ping"}';
  const framed = Buffer.from(`Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  const taken = takeStdioMessages(framed);
  assert.deepEqual(taken.messages, [body]);
  assert.equal(taken.rest.length, 0);
});

test('stdio returns the JSON-RPC parse error code for malformed JSON', async () => {
  const writes = [];
  await runMcpStdio({
    input: (async function* () {
      yield Buffer.from('{bad json\n');
    })(),
    token: 't',
    write: (message) => writes.push(message),
  });
  assert.deepEqual(writes, [{
    jsonrpc: '2.0',
    id: null,
    error: { code: -32700, message: 'Parse error' },
  }]);
});

test('stdio returns invalid request error for non-request JSON values', async () => {
  for (const input of ['42\n', 'null\n', '"hello"\n', 'true\n', '[{"jsonrpc":"2.0","id":1,"method":"ping"}]\n']) {
    const label = JSON.stringify(input);
    const writes = [];
    let posted = false;
    await runMcpStdio({
      input: (async function* () {
        yield Buffer.from(input);
      })(),
      token: 't',
      post: async () => {
        posted = true;
        return null;
      },
      write: (message) => writes.push(message),
    });
    assert.deepEqual(writes, [{
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' },
    }], label);
    assert.equal(posted, false, label);
  }
});

test('stdio proxy does not block later calls or answer notifications', async () => {
  const writes = [];
  let releaseSlow;
  const gate = new Promise((resolve) => { releaseSlow = resolve; });
  const posted = [];
  const done = runMcpStdio({
    input: (async function* () {
      yield Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call' })}\n`);
      yield Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      yield Buffer.from('[{"jsonrpc":"2.0","id":8,"method":"ping"}]\n{"jsonrpc":"2.0","id":2,"method":"ping"}\n');
    })(),
    token: 't',
    write: (message) => writes.push(message),
    post: async (message) => {
      posted.push(message.id ?? message.method);
      if (message.id === 1) await gate;
      if (!Object.prototype.hasOwnProperty.call(message, 'id')) {
        return { jsonrpc: '2.0', id: null, error: { code: -32000, message: '브리지에 연결할 수 없습니다.' } };
      }
      return { jsonrpc: '2.0', id: message.id, result: {} };
    },
  });
  const deadline = Date.now() + 2000;
  while (!writes.some((message) => message.id === 2) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(writes.some((message) => message.id === 2), true);
  assert.equal(writes.some((message) => message.id === 1), false);
  assert.equal(writes.some((message) => message.id == null && message.error), true);
  assert.equal(posted.includes('notifications/initialized'), true);
  assert.equal(posted.includes(2), true);
  assert.equal(posted.includes(8), false);
  releaseSlow();
  await done;
  assert.deepEqual(writes.filter((message) => message.id != null).map((message) => message.id), [2, 1]);
});

test('stdio writes no error for a notification when the bridge is down', async () => {
  const child = spawn(process.execPath, ['bridge/mcp.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      AGY_BRIDGE_HOST: '127.0.0.1',
      AGY_BRIDGE_PORT: '1',
      AGY_BRIDGE_TOKEN: 'token',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping' })}\n`);
  child.stdin.end();
  const deadline = Date.now() + 8000;
  while (!stdout.includes('"id":9') && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  child.kill();
  assert.match(stdout, /"id":9/);
  assert.equal(stdout.includes('"id":null'), false);
});

test('stdio MCP proxies initialize to the running bridge', async () => {
  resetMcpHub();
  const bridge = await startBridge(0);
  const child = spawn(process.execPath, ['bridge/mcp.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      AGY_BRIDGE_HOST: '127.0.0.1',
      AGY_BRIDGE_PORT: String(bridge.port),
      AGY_BRIDGE_TOKEN: bridge.token,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
  try {
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
    })}\n`);
    const deadline = Date.now() + 5000;
    while (!stdout.includes('\n') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const response = JSON.parse(stdout.split('\n')[0]);
    assert.equal(response.id, 1);
    assert.equal(response.result.serverInfo.name, 'agy-browser-use');
    assert.match(response.result.instructions, /run_shortcut/);
    assert.equal(stdout.includes(bridge.token), false);
  } finally {
    child.kill();
    resetMcpHub();
    for (const client of wss.clients) client.close();
    await new Promise((resolve) => bridge.server.close(resolve));
  }
});

test('a direct hub result is ignored when the id is unknown', () => {
  resetMcpHub();
  const ws = { readyState: 1, sent: [], send(text) { this.sent.push(JSON.parse(text)); } };
  noteMcpPanel(ws, { tabId: 4, active: true });
  assert.equal(completeMcpResult({ id: 'missing', ok: true, result: {} }), false);
  const pending = dispatchMcpTool('get_run_history', { query: '뉴스' });
  assert.equal(ws.sent[0].tool, 'get_run_history');
  assert.equal(ws.sent[0].args.query, '뉴스');
  const other = { readyState: 1, send() {} };
  assert.equal(completeMcpResult({ id: ws.sent[0].id, ok: true, result: { stolen: true } }, other), false);
  completeMcpResult({ id: ws.sent[0].id, ok: false, error: '거절' }, ws);
  return pending.then((result) => {
    assert.deepEqual(result, { ok: false, error: '거절' });
    resetMcpHub();
  });
});

test('HTTP /mcp returns 413 JSON-RPC error when body exceeds 16KB limit', async () => {
  resetMcpHub();
  const bridge = await startBridge(0, '127.0.0.1');
  try {
    const oversized = await postMcp(bridge.port, {
      jsonrpc: '2.0',
      id: 1,
      method: 'ping',
      params: { pad: 'x'.repeat(20000) },
    }, { token: bridge.token });
    assert.equal(oversized.status, 413);
    assert.equal(oversized.headers.connection, 'close');
    assert.deepEqual(oversized.json, {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error' },
    });
  } finally {
    resetMcpHub();
    for (const client of wss.clients) client.close();
    await new Promise((resolve) => bridge.server.close(resolve));
  }
});
