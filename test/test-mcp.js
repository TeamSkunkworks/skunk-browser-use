import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import childProcess, { spawn, spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import timersPromises from 'node:timers/promises';
import WebSocket from 'ws';
import { wsAuth } from './test-helpers.js';
import { getSharedTokenFile, readSharedToken, TOKEN_LOCK_WAIT_MS, TOKEN_READY_WAIT_MS } from '../bridge/core/auth.js';
import { enqueueMessage } from '../bridge/core/session-registry.js';
import {
  completeMcpResult,
  dispatchMcpTool,
  forwardMcpProgress,
  MCP_NO_PANEL_ERROR,
  MCP_PANEL_CLOSED_ERROR,
  MCP_RUN_IN_PROGRESS_ERROR,
  MCP_RUN_STOP_PENDING_ERROR,
  MCP_TIMEOUT_ERROR,
  noteMcpPanel,
  resetMcpHub,
  selectMcpPanel,
  setMcpTimeouts,
} from '../bridge/mcp/mcp-hub.js';
import { postRpc, runMcpStdio, STDIO_BODY_LIMIT, STDIO_HEADER_LIMIT, takeStdioMessages } from '../bridge/mcp.js';
import { grokBackend } from '../bridge/backends/grok-backend.js';
import { BridgeClient } from '../extension/connection/bridge-client.js';
import { MESSAGE_CONTRACT_ID } from '../extension/build-constants.js';

process.env.AGY_BRIDGE_TOKEN ||= `agy-test-token-${process.pid}`;
const { closeAllSessions, loadSharedToken, resetSessionFactory, restrictTokenFile, setSessionFactory, startBridge, WS_MAX_PAYLOAD_BYTES, wss } = await import('../bridge/server.js');
import {
  DENIED_MCP_TOOLS,
  handleMcpRpc,
  incomingQueryScope,
  MCP_TOOL_NAMES as BRIDGE_TOOL_NAMES,
  MCP_TOOLS,
  negotiateProtocolVersion,
  validateToolArguments,
} from '../bridge/mcp/mcp-protocol.js';
import {
  arrayItemJsonDelta,
  batchPaginationValueLength,
  formatHistoryList,
  formatHistoryThread,
  formatRunResult,
  formatShortcutList,
  formatObservation,
  handleMcpPanelRequest,
  HISTORY_JSON_DEPTH,
  MCP_TOOL_NAMES as PANEL_TOOL_NAMES,
  missingShortcutMessage,
  mcpRefusalText,
  resolveShortcut,
  threadPaginationValueLength,
} from '../extension/mcp/mcp-panel.js';
import { describeRunResult } from '../extension/agent/loop/agent-loop.js';
import { RunHistoryStore } from '../extension/history/run-history.js';
import { accumulateBridgeMetrics, createStepMetric, summarizeRunMetrics } from '../extension/agent/run-metrics.js';
import { USER_IMAGE_MAX_BYTES, USER_IMAGE_MAX_COUNT } from '../extension/settings/user-images.js';
import { createSecretVault } from '../extension/settings/secret-values.js';
import { createSidepanelMcp, getFocusedMcpTabId } from '../extension/mcp/sidepanel-mcp.js';
import { MODEL_SCREEN_MAX_BYTES } from '../extension/agent/media/screen-capture.js';

const ROOT = path.join(import.meta.dirname, '..');

function postMcp(port, body, { token = '', origin = '', method = 'POST', accept = '', onEvent, rawBody, protocolVersion, sessionId, signal } = {}) {
  const payload = rawBody ?? (body == null ? '' : JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/mcp',
      method,
      signal,
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(origin ? { origin } : {}),
        ...(accept ? { accept } : {}),
        ...(protocolVersion === undefined ? {} : { 'MCP-Protocol-Version': protocolVersion }),
        ...(sessionId === undefined ? {} : { 'Mcp-Session-Id': sessionId }),
      },
    }, (res) => {
      const chunks = [];
      let eventBuffer = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        chunks.push(chunk);
        if (!onEvent) return;
        eventBuffer += chunk;
        let end;
        while ((end = eventBuffer.indexOf('\n\n')) !== -1) {
          const event = eventBuffer.slice(0, end);
          eventBuffer = eventBuffer.slice(end + 2);
          const data = event.split('\n').find((line) => line.startsWith('data: '));
          if (data) onEvent(JSON.parse(data.slice(6)));
        }
      });
      res.on('end', () => {
        const text = chunks.join('');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { json = null; }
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
  ws.send(JSON.stringify({ type: 'panel_state', tabId, focused: active }));
  await ack;
  return ws;
}

test('stdio MCP answers a bridge auth failure under the request id', async () => {
  const bridge = http.createServer((req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } }));
  });
  await new Promise((resolve) => bridge.listen(0, '127.0.0.1', resolve));
  const previousPort = process.env.AGY_BRIDGE_PORT;
  process.env.AGY_BRIDGE_PORT = String(bridge.address().port);
  try {
    const response = await postRpc('wrong-token', { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'get_run_history', arguments: {} } });
    assert.equal(response.id, 7);
    assert.equal(response.error.code, -32001);
  } finally {
    if (previousPort === undefined) delete process.env.AGY_BRIDGE_PORT;
    else process.env.AGY_BRIDGE_PORT = previousPort;
    bridge.closeAllConnections();
    bridge.close();
  }
});

test('stdio returns timeout errors and drains stdin when the HTTP bridge stalls', { timeout: 3000 }, async (t) => {
  const closed = new Map();
  const bridge = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const message = JSON.parse(body);
    closed.set(message.id ?? message.method, new Promise((resolve) => res.once('close', resolve)));
    if (message.id === 8) res.write('{"jsonrpc":"2.0",');
  });
  await new Promise((resolve) => bridge.listen(0, '127.0.0.1', resolve));
  const previousEnv = { AGY_BRIDGE_HOST: process.env.AGY_BRIDGE_HOST, AGY_BRIDGE_PORT: process.env.AGY_BRIDGE_PORT };
  process.env.AGY_BRIDGE_HOST = '127.0.0.1';
  process.env.AGY_BRIDGE_PORT = String(bridge.address().port);
  t.after(async () => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    bridge.closeAllConnections();
    await new Promise((resolve) => bridge.close(resolve));
  });
  const writes = [];
  await runMcpStdio({
    input: (async function* () {
      yield Buffer.from([
        { jsonrpc: '2.0', id: 'run-7', method: 'tools/call', params: { name: 'run_goal' } },
        { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'get_run_status' } },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
      ].map((message) => `${JSON.stringify(message)}\n`).join(''));
    })(),
    token: 'secret',
    post: (message, onNotification) => postRpc('secret', message, onNotification, { timeoutMs: 500 }),
    write: (message) => writes.push(message),
  });
  assert.equal(writes.length, 2);
  for (const id of ['run-7', 8]) {
    assert.deepEqual(writes.find((message) => message.id === id), {
      jsonrpc: '2.0',
      id,
      error: { code: -32000, message: '브리지 응답 시간이 초과되었습니다.' },
    });
  }
  assert.equal(closed.size, 3);
  await Promise.all(closed.values());
});

test('postRpc answers a request with an error when a header value cannot be sent', async () => {
  const secret = 'do-not-print-this-token';
  const badToken = await postRpc(`bad\n${secret}`, { jsonrpc: '2.0', id: 'bad-token-1', method: 'ping' });
  assert.equal(badToken.id, 'bad-token-1');
  assert.equal(badToken.error.code, -32000);
  assert.match(badToken.error.message, /토큰/);
  assert.equal(JSON.stringify(badToken).includes(secret), false);
  assert.equal(await postRpc(`bad\n${secret}`, { jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  const badVersion = await postRpc('good-token', { jsonrpc: '2.0', id: 12, method: 'ping' }, () => {}, { protocolVersion: `v1\n${secret}` });
  assert.equal(badVersion.id, 12);
  assert.equal(badVersion.error.code, -32000);
  assert.equal(JSON.stringify(badVersion).includes(secret), false);
});

test('postRpc answers a request with an error when the HTTP response body is empty', async () => {
  const bridge = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end();
  });
  await new Promise((resolve) => bridge.listen(0, '127.0.0.1', resolve));
  const previousPort = process.env.AGY_BRIDGE_PORT;
  process.env.AGY_BRIDGE_PORT = String(bridge.address().port);
  try {
    const response = await postRpc('token', { jsonrpc: '2.0', id: 13, method: 'ping' });
    assert.deepEqual(response, {
      jsonrpc: '2.0',
      id: 13,
      error: { code: -32000, message: '브리지 응답이 비어 있습니다.' },
    });
    assert.equal(await postRpc('token', { jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  } finally {
    if (previousPort === undefined) delete process.env.AGY_BRIDGE_PORT;
    else process.env.AGY_BRIDGE_PORT = previousPort;
    bridge.closeAllConnections();
    bridge.close();
  }
});

test('postRpc rejects oversized JSON bodies and SSE events before they finish', { timeout: 5000 }, async (t) => {
  const pad = Buffer.from('가'.repeat(1_400_000));
  const closed = new Map();
  const bridge = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { id } = JSON.parse(Buffer.concat(chunks));
    closed.set(id, once(res, 'close'));
    if (id === 1) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"jsonrpc":"2.0","id":1,"result":"');
    } else {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: {"jsonrpc":"2.0","id":${id},"result":"`);
    }
    res.write(pad);
    if (id === 3) res.end('"}\n\n');
  });
  await new Promise((resolve) => bridge.listen(0, '127.0.0.1', resolve));
  const previousPort = process.env.AGY_BRIDGE_PORT;
  process.env.AGY_BRIDGE_PORT = String(bridge.address().port);
  t.after(async () => {
    if (previousPort === undefined) delete process.env.AGY_BRIDGE_PORT;
    else process.env.AGY_BRIDGE_PORT = previousPort;
    bridge.closeAllConnections();
    await new Promise((resolve) => bridge.close(resolve));
  });
  const responses = await Promise.all([1, 2, 3].map((id) => postRpc(
    'token', { jsonrpc: '2.0', id, method: 'ping' }, undefined, { timeoutMs: 1500 },
  )));
  assert.deepEqual(responses, [1, 2, 3].map((id) => ({
    jsonrpc: '2.0',
    id,
    error: { code: -32000, message: '브리지 응답이 크기 상한을 초과했습니다.' },
  })));
  await Promise.all(closed.values());
});

test('postRpc answers a request with an error when the HTTP request cannot be created', async () => {
  const previousHost = process.env.AGY_BRIDGE_HOST;
  process.env.AGY_BRIDGE_HOST = 'bad\nhost';
  try {
    const response = await postRpc('token', { jsonrpc: '2.0', id: 71, method: 'ping' });
    assert.deepEqual(response, {
      jsonrpc: '2.0',
      id: 71,
      error: { code: -32000, message: '브리지 요청을 만들지 못했습니다. 브리지 주소와 토큰 설정을 확인하세요.' },
    });
    assert.equal(await postRpc('token', { jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  } finally {
    if (previousHost === undefined) delete process.env.AGY_BRIDGE_HOST;
    else process.env.AGY_BRIDGE_HOST = previousHost;
  }
});

test('postRpc rejects invalid AGY_BRIDGE_PORT values before sending a request', async () => {
  const previousPort = process.env.AGY_BRIDGE_PORT;
  try {
    for (const rawPort of ['0', '65536', '99999', '8765abc', '-1', '8765.5']) {
      process.env.AGY_BRIDGE_PORT = rawPort;
      const response = await postRpc('token', { jsonrpc: '2.0', id: `bad-port-${rawPort}`, method: 'ping' });
      assert.deepEqual(response, {
        jsonrpc: '2.0',
        id: `bad-port-${rawPort}`,
        error: {
          code: -32000,
          message: `AGY_BRIDGE_PORT 값("${rawPort}")이 올바르지 않습니다. 1~65535 범위의 정수를 설정하세요.`,
        },
      });
      assert.equal(await postRpc('token', { jsonrpc: '2.0', method: 'notifications/initialized' }), null);
    }
  } finally {
    if (previousPort === undefined) delete process.env.AGY_BRIDGE_PORT;
    else process.env.AGY_BRIDGE_PORT = previousPort;
  }
});

test('stdio MCP answers a request once when the token cannot be sent as a header', async () => {
  const secret = 'stdio-do-not-print-this-token';
  const previousPort = process.env.AGY_BRIDGE_PORT;
  process.env.AGY_BRIDGE_PORT = '1';
  const writes = [];
  try {
    await runMcpStdio({
      input: (async function* () {
        yield `${JSON.stringify({ jsonrpc: '2.0', id: 31, method: 'ping' })}\n${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`;
      })(),
      token: `bad\n${secret}`,
      write: (message) => writes.push(message),
    });
  } finally {
    if (previousPort === undefined) delete process.env.AGY_BRIDGE_PORT;
    else process.env.AGY_BRIDGE_PORT = previousPort;
  }
  assert.equal(writes.length, 1);
  assert.equal(writes[0].id, 31);
  assert.equal(writes[0].error.code, -32000);
  assert.match(writes[0].error.message, /토큰/);
  assert.equal(JSON.stringify(writes).includes(secret), false);
});

test('stdio MCP answers a request once when the post step throws', async () => {
  const secret = 'throw-do-not-print-this-token';
  const writes = [];
  const stderr = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk) => {
    stderr.push(String(chunk));
    return true;
  };
  try {
    await runMcpStdio({
      input: (async function* () {
        yield `${JSON.stringify({ jsonrpc: '2.0', id: 41, method: 'ping' })}\n${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`;
      })(),
      token: secret,
      post: async () => {
        throw new Error(`boom ${secret}`);
      },
      write: (message) => writes.push(message),
    });
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.deepEqual(writes, [{
    jsonrpc: '2.0',
    id: 41,
    error: { code: -32000, message: '브리지 요청을 처리하지 못했습니다.' },
  }]);
  assert.equal(stderr.join('').includes(secret), false);
  assert.match(stderr.join(''), /boom \*\*\*/);
});

test('stdio MCP still logs to stderr when answering a failed request throws', async () => {
  const secret = 'write-throws-do-not-print-this-token';
  const writes = [];
  const stderr = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk) => {
    stderr.push(String(chunk));
    return true;
  };
  try {
    await runMcpStdio({
      input: (async function* () {
        yield `${JSON.stringify({ jsonrpc: '2.0', id: 72, method: 'ping' })}\n`;
      })(),
      token: secret,
      post: async () => {
        throw new Error(`boom ${secret}`);
      },
      write: (message) => {
        writes.push(message);
        throw new Error('EPIPE broken pipe');
      },
    });
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.deepEqual(writes, [{
    jsonrpc: '2.0',
    id: 72,
    error: { code: -32000, message: '브리지 요청을 처리하지 못했습니다.' },
  }]);
  assert.equal(stderr.join('').includes(secret), false);
  assert.match(stderr.join(''), /boom \*\*\*/);
});

test('stdio MCP keeps the stderr detail readable when the token is too short to mask', async () => {
  const writes = [];
  const stderr = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk) => {
    stderr.push(String(chunk));
    return true;
  };
  try {
    await runMcpStdio({
      input: (async function* () {
        yield `${JSON.stringify({ jsonrpc: '2.0', id: 73, method: 'ping' })}\n`;
      })(),
      token: 't',
      post: async () => {
        throw new Error('timeout occurred');
      },
      write: (message) => writes.push(message),
    });
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.deepEqual(writes, [{
    jsonrpc: '2.0',
    id: 73,
    error: { code: -32000, message: '브리지 요청을 처리하지 못했습니다.' },
  }]);
  assert.match(stderr.join(''), /timeout occurred/);
});

test('stdio MCP answers a request once when the post step returns no response', async () => {
  const writes = [];
  await runMcpStdio({
    input: (async function* () {
      yield `${JSON.stringify({ jsonrpc: '2.0', id: 51, method: 'ping' })}\n${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`;
    })(),
    token: 't',
    post: async () => null,
    write: (message) => writes.push(message),
  });
  assert.deepEqual(writes, [{
    jsonrpc: '2.0',
    id: 51,
    error: { code: -32000, message: '브리지 응답이 비어 있습니다.' },
  }]);
});

test('stdio writes large UTF-8 frames in order despite EAGAIN and short writes', async (t) => {
  const chunks = [];
  let attempts = 0;
  t.mock.method(fs, 'write', (fd, buffer, offset, length, position, callback) => {
    assert.equal(fd, 1);
    assert.equal(position, null);
    setImmediate(() => {
      if (++attempts % 3 === 1) {
        callback(Object.assign(new Error('busy pipe'), { code: 'EAGAIN' }));
        return;
      }
      const size = Math.min(4093, length);
      chunks.push(buffer.subarray(offset, offset + size));
      callback(null, size);
    });
  });
  const results = ['한'.repeat(20000), 'x'.repeat(16000)];
  await runMcpStdio({
    input: (async function* () {
      yield results.map((_, id) => JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' })).join('\n') + '\n';
    })(),
    token: 't',
    post: async ({ id }) => ({ jsonrpc: '2.0', id, result: results[id] }),
  });
  assert.equal(Buffer.concat(chunks).toString(), results.map((result, id) => (
    `${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`
  )).join(''));
});

for (const code of ['EAGAIN', null]) {
  test(`stdio stops writing after persistent ${code ?? 'zero-byte writes'}`, async (t) => {
    const errors = [];
    const offsets = [];
    t.mock.method(process.stderr, 'write', (text) => { errors.push(text); return true; });
    t.mock.method(fs, 'write', (_fd, _buffer, offset, _length, _position, callback) => {
      offsets.push(offset);
      if (offsets.length === 1) callback(null, 5);
      else if (offsets.length > 200) callback(new Error('Exceeded test write limit'));
      else if (code) callback(Object.assign(new Error('busy pipe'), { code }));
      else callback(null, 0);
    });
    await runMcpStdio({
      token: 't',
      input: (async function* () {
        yield '{"jsonrpc":"2.0","id":1,"method":"ping"}\n{"jsonrpc":"2.0","id":2,"method":"ping"}\n';
      })(),
      post: async ({ id }) => ({ jsonrpc: '2.0', id, result: {} }),
    });
    assert.deepEqual(errors, ['MCP stdout write failed: no progress after repeated attempts\n']);
    assert.ok(offsets.length > 2);
    assert.ok(offsets.slice(1).every((offset) => offset === 5));
  });
}

test('stdio drains when writing a diagnostic to closed stderr throws', async (t) => {
  const stderr = t.mock.method(process.stderr, 'write', () => {
    throw new Error('EPIPE broken pipe');
  });
  await runMcpStdio({
    token: 't',
    input: (async function* () {
      yield '{"jsonrpc":"2.0","id":1,"method":"ping"}\n';
    })(),
    post: async () => { throw new Error('bridge unavailable'); },
    write: () => {},
  });
  assert.match(stderr.mock.calls[0].arguments[0], /bridge unavailable/);
});

test('stdio writes later responses after a response fails to serialize', async (t) => {
  const chunks = [];
  const errors = [];
  t.mock.method(process.stderr, 'write', (text) => { errors.push(text); return true; });
  t.mock.method(fs, 'write', (_fd, buffer, offset, length, _position, callback) => {
    chunks.push(buffer.subarray(offset, offset + length));
    callback(null, length);
  });
  await runMcpStdio({
    token: 't',
    input: (async function* () {
      yield [1, 2, 3].map((id) => `${JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' })}\n`).join('');
    })(),
    post: async ({ id }) => ({ jsonrpc: '2.0', id, result: id === 2 ? 1n : {} }),
  });
  assert.deepEqual(Buffer.concat(chunks).toString().trim().split('\n').map((line) => JSON.parse(line)), [
    { jsonrpc: '2.0', id: 1, result: {} },
    { jsonrpc: '2.0', id: 3, result: {} },
  ]);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /BigInt/);
});

test('stdio does not append another frame after a permanent partial-write failure', async (t) => {
  let writes = 0;
  const errors = [];
  t.mock.method(process.stderr, 'write', (text) => { errors.push(text); return true; });
  t.mock.method(fs, 'write', (_fd, _buffer, offset, _length, _position, callback) => {
    writes += 1;
    if (offset === 0) callback(null, 5);
    else callback(Object.assign(new Error('broken pipe'), { code: 'EPIPE' }));
  });
  await runMcpStdio({
    token: 't',
    input: (async function* () {
      yield '{"jsonrpc":"2.0","id":1,"method":"ping"}\n{"jsonrpc":"2.0","id":2,"method":"ping"}\n';
    })(),
    post: async ({ id }) => ({ jsonrpc: '2.0', id, result: {} }),
  });
  assert.equal(writes, 2);
  assert.deepEqual(errors, ['broken pipe\n']);
});

test('stdio neither replays a consumed message nor loses a partial frame when an error reply fails', async (t) => {
  const posted = [];
  const errors = [];
  t.mock.method(process.stderr, 'write', (text) => { errors.push(text); return true; });
  const ping = (id) => JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' });
  const last = ping(3);
  await runMcpStdio({
    token: 't',
    input: (async function* () {
      yield `${ping(1)}\n{bad}\n${ping(2)}\n${last.slice(0, 10)}`;
      yield `${last.slice(10)}\n`;
    })(),
    post: async ({ id }) => {
      posted.push(id);
      return { jsonrpc: '2.0', id, result: {} };
    },
    write: (message) => {
      if (message.error) throw new Error('failed error reply');
    },
  });
  assert.deepEqual(posted, [1, 2, 3]);
  assert.deepEqual(errors, ['failed error reply\n']);
});

test('stdio rejects malformed Content-Length and recovers at the next frame', async () => {
  const ping = (id) => JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' });
  const rejected = ping(1);
  const valid = ping(2);
  for (const pad of ['', `X-Pad: ${'x'.repeat(STDIO_HEADER_LIMIT)}\r\n`]) {
    const writes = [];
    await runMcpStdio({
      token: 't',
      input: (async function* () {
        yield `${pad}Content-Length: ${rejected.length}`;
        yield `abc\r\n\r\n${rejected}\nContent-Length: ${valid.length}\r\n\r\n${valid}`;
      })(),
      post: async ({ id }) => ({ jsonrpc: '2.0', id, result: {} }),
      write: (message) => writes.push(message),
    });
    assert.deepEqual(writes.map(({ id, error }) => [id, error?.code]), [[null, -32600], [2, undefined]]);
  }
});

test('MCP rejects invalid IDs and non-object params before dispatch, and checks raw shortcut length', async () => {
  const request = { jsonrpc: '2.0', id: 1, method: 'ping' };
  for (const id of [null, {}, [], true, Infinity, NaN, undefined]) {
    assert.equal((await handleMcpRpc({ ...request, id })).error.code, -32600);
  }
  for (const params of [null, [], true, 1, 'params', new Date(0), undefined]) {
    assert.equal((await handleMcpRpc({ ...request, params })).error.code, -32600);
  }
  for (const id of ['', '1', 0, 1.5]) {
    assert.equal((await handleMcpRpc({ ...request, id, params: {} })).id, id);
  }
  assert.equal(await handleMcpRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal(validateToolArguments('run_shortcut', { command: ' /read '.padEnd(201) }).ok, false);
  assert.equal(validateToolArguments('run_shortcut', { command: ' '.repeat(200) }).ok, false);
  assert.deepEqual(validateToolArguments('run_shortcut', { command: ' /read '.padEnd(200) }), {
    ok: true, args: { command: '/read' },
  });
});

test('stdio MCP sends no response or progress for a request the client cancelled', async () => {
  const writes = [];
  const { promise: gate, resolve: release } = Promise.withResolvers();
  const frame = (message) => Buffer.from(`${JSON.stringify(message)}\n`);
  await runMcpStdio({
    input: (async function* () {
      yield frame({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_run_status', arguments: {}, _meta: { progressToken: 'p' } } });
      yield frame({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 3 } });
      yield frame({ jsonrpc: '2.0', id: 4, method: 'ping' });
      release();
    })(),
    token: 't',
    post: async (message, onNotification) => {
      if (message.method === 'notifications/cancelled') return null;
      if (message.id === 3) {
        await gate;
        onNotification({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: 'p', progress: 1 } });
      }
      return { jsonrpc: '2.0', id: message.id, result: {} };
    },
    write: (message) => writes.push(message),
  });
  assert.deepEqual(writes, [{ jsonrpc: '2.0', id: 4, result: {} }]);
});

test('stdio MCP sends no response for a cancelled request when the post step throws', async () => {
  const writes = [];
  const stderr = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk) => {
    stderr.push(String(chunk));
    return true;
  };
  const { promise: gate, resolve: release } = Promise.withResolvers();
  const frame = (message) => Buffer.from(`${JSON.stringify(message)}\n`);
  try {
    await runMcpStdio({
      input: (async function* () {
        yield frame({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_run_status', arguments: {} } });
        yield frame({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 5 } });
        yield frame({ jsonrpc: '2.0', id: 6, method: 'ping' });
        release();
      })(),
      token: 't',
      post: async (message) => {
        if (message.method === 'notifications/cancelled') return null;
        if (message.id === 5) {
          await gate;
          throw new Error('boom after cancel');
        }
        return { jsonrpc: '2.0', id: message.id, result: {} };
      },
      write: (message) => writes.push(message),
    });
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.deepEqual(writes, [{ jsonrpc: '2.0', id: 6, result: {} }]);
  assert.match(stderr.join(''), /boom after cancel/);
});

test('the bridge WebSocket limit fits all attachments, a screenshot, and message overhead', () => {
  const encodedSize = (bytes) => 4 * Math.ceil(bytes / 3);
  const imageBytes = USER_IMAGE_MAX_COUNT * encodedSize(USER_IMAGE_MAX_BYTES) + encodedSize(MODEL_SCREEN_MAX_BYTES);
  assert.equal(wss.options.maxPayload, WS_MAX_PAYLOAD_BYTES);
  assert.ok(WS_MAX_PAYLOAD_BYTES >= imageBytes + 1024 * 1024);
});

test('stdio MCP ignores cancellation for a completed or unknown request id', async () => {
  const writes = [];
  const frame = (message) => Buffer.from(`${JSON.stringify(message)}\n`);
  await runMcpStdio({
    input: (async function* () {
      yield frame({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 3 } });
      yield frame({ jsonrpc: '2.0', id: 3, method: 'ping' });
      await new Promise((resolve) => setImmediate(resolve));
      yield frame({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 3 } });
      yield frame({ jsonrpc: '2.0', id: 3, method: 'ping' });
    })(),
    post: async (message) => message.id === undefined ? null : { jsonrpc: '2.0', id: message.id, result: {} },
    write: (message) => writes.push(message),
  });
  assert.equal(writes.length, 2);
  assert.ok(writes.every((message) => message.id === 3));
});

test('restrictTokenFile removes group and other permissions on POSIX', { skip: process.platform === 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-mode-'));
  const file = path.join(dir, 'secret.token');
  try {
    fs.writeFileSync(file, 'token');
    fs.chmodSync(file, 0o644);
    assert.equal(restrictTokenFile(file), true);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restrictTokenFile refuses POSIX symlinks and files owned by another user', { skip: process.platform === 'win32' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-owner-'));
  const file = path.join(dir, 'secret.token');
  const link = path.join(dir, 'token.link');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(file, 'token fixture');
  fs.chmodSync(file, 0o644);
  fs.symlinkSync(file, link);

  assert.equal(restrictTokenFile(link), false);
  assert.equal(fs.statSync(file).mode & 0o777, 0o644);
  const otherUid = fs.statSync(file).uid + 1;
  t.mock.method(process, 'getuid', () => otherUid);
  assert.equal(restrictTokenFile(file), false);
  assert.equal(fs.statSync(file).mode & 0o777, 0o644);
});

test('restrictTokenFile removes an unmapped SID from a Windows token with a Unicode path', { skip: process.platform !== 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-acl-unicode-한글-'));
  const file = path.join(dir, '토큰');
  const orphan = 'S-1-5-21-1111111111-2222222222-3333333333-9999';
  const root = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const powershell = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const run = (script) => spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    encoding: 'utf8', windowsHide: true, env: { ...process.env, AGY_TEST_ACL_FILE: file, AGY_TEST_ORPHAN: orphan },
  });
  try {
    fs.writeFileSync(file, 'agy-token fixture');
    const grant = run(`
      $ErrorActionPreference = 'Stop'
      $file = $env:AGY_TEST_ACL_FILE
      $acl = [System.IO.File]::GetAccessControl($file)
      $sid = [System.Security.Principal.SecurityIdentifier]::new($env:AGY_TEST_ORPHAN)
      $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'Read', 'Allow')
      $acl.AddAccessRule($rule)
      [System.IO.File]::SetAccessControl($file, $acl)
    `);
    assert.equal(grant.status, 0, grant.stderr);
    const readAcl = () => run(`
      $ErrorActionPreference = 'Stop'
      $acl = [System.IO.File]::GetAccessControl($env:AGY_TEST_ACL_FILE)
      [Console]::WriteLine($acl.GetSecurityDescriptorSddlForm('Access'))
    `).stdout;
    assert.match(readAcl(), new RegExp(orphan));
    assert.equal(restrictTokenFile(file), true);
    assert.equal(readAcl().includes(orphan), false);
    assert.equal(fs.readFileSync(file, 'utf8'), 'agy-token fixture');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restrictTokenFile removes inherited access on Windows and keeps the current user', { skip: process.platform !== 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-acl-'));
  const file = path.join(dir, 'secret.token');
  fs.writeFileSync(file, 'agy-test-token-value-0000');
  try {
    assert.equal(restrictTokenFile(file), true);
    const acl = spawnSync('icacls', [file], { encoding: 'utf8', windowsHide: true }).stdout;
    assert.doesNotMatch(acl, /\(I\)/);
    assert.match(acl, new RegExp(os.userInfo().username, 'i'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function windowsAclEntries(file) {
  const acl = spawnSync('icacls', [file], { encoding: 'utf8', windowsHide: true }).stdout;
  const principals = [];
  for (const line of acl.split(/\r?\n/)) {
    let text = line.trim();
    if (!text) continue;
    if (text.toLowerCase().startsWith(file.toLowerCase())) text = text.slice(file.length).trim();
    const match = text.match(/^(.*):(?:\([^)]+\))+$/);
    if (match) principals.push(match[1]);
  }
  return { acl, principals };
}

test('restrictTokenFile removes explicit Everyone access and loadSharedToken keeps the token', { skip: process.platform !== 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-acl-extra-'));
  const file = path.join(dir, 'secret.token');
  const token = 'agy-explicit-everyone-token';
  fs.writeFileSync(file, token);
  try {
    const grant = spawnSync('icacls', [file, '/grant', 'Everyone:R', '/grant', 'BUILTIN\\Administrators:R'], { encoding: 'utf8', windowsHide: true });
    assert.equal(grant.status, 0);
    assert.match(windowsAclEntries(file).acl, /Everyone:\(R\)/i);
    assert.equal(restrictTokenFile(file), true);
    const { acl, principals } = windowsAclEntries(file);
    const username = os.userInfo().username.toLowerCase();
    assert.doesNotMatch(acl, /\(I\)/);
    assert.equal(principals.some((principal) => /everyone|모든 사람|administrators|관리자/i.test(principal)), false);
    assert.ok(principals.some((principal) => principal.split('\\').pop().toLowerCase() === username));
    assert.ok(principals.every((principal) => {
      const tail = principal.split('\\').pop().toLowerCase();
      return tail === username || tail === 'system';
    }));
    assert.equal(loadSharedToken(file), token);
    assert.equal(fs.readFileSync(file, 'utf8').trim(), token);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadSharedToken returns an already secured Windows token unchanged', { skip: process.platform !== 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-acl-safe-'));
  const file = path.join(dir, 'secret.token');
  const token = 'agy-already-safe-token-00';
  fs.writeFileSync(file, token);
  try {
    assert.equal(restrictTokenFile(file), true);
    const before = fs.readFileSync(file);
    assert.equal(loadSharedToken(file), token);
    assert.deepEqual(fs.readFileSync(file), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restrictTokenFile uses the Windows system directory when PATH is empty', { skip: process.platform !== 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-system32-'));
  const file = path.join(dir, 'secret.token');
  const originalPath = process.env.PATH;
  try {
    fs.writeFileSync(file, 'test-token');
    process.env.PATH = '';
    assert.equal(restrictTokenFile(file), true);
  } finally {
    process.env.PATH = originalPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restrictTokenFile uses an absolute PowerShell path with missing or invalid system roots', { skip: process.platform !== 'win32' }, (t) => {
  const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, PATH: process.env.PATH };
  t.after(() => {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  delete process.env.SystemRoot;
  delete process.env.WINDIR;
  process.env.PATH = 'C:\\other-tools';
  const spawnAcl = t.mock.method(childProcess, 'spawnSync', () => ({ status: 0 }));
  syncBuiltinESMExports();
  assert.equal(restrictTokenFile('C:\\secret.token'), true);
  assert.equal(spawnAcl.mock.callCount(), 1);
  assert.equal(spawnAcl.mock.calls[0].arguments[0], 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  process.env.SystemRoot = 'relative';
  assert.equal(restrictTokenFile('C:\\secret.token'), true);
  assert.equal(spawnAcl.mock.callCount(), 2);
  assert.equal(spawnAcl.mock.calls[1].arguments[0], 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
});

test('loadSharedToken creates and restricts a missing Windows token file', { skip: process.platform !== 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-acl-new-'));
  const file = path.join(dir, 'secret.token');
  try {
    assert.equal(fs.existsSync(file), false);
    const token = loadSharedToken(file);
    assert.match(token, /^agy-[0-9a-f]{48}$/);
    assert.equal(fs.readFileSync(file, 'utf8').trim(), token);
    const { acl, principals } = windowsAclEntries(file);
    const username = os.userInfo().username.toLowerCase();
    assert.doesNotMatch(acl, /\(I\)/);
    assert.ok(principals.some((principal) => principal.split('\\').pop().toLowerCase() === username));
    assert.ok(principals.every((principal) => {
      const tail = principal.split('\\').pop().toLowerCase();
      return tail === username || tail === 'system';
    }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadSharedToken rejects a token file that cannot be secured without overwriting it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-acl-fail-'));
  const file = path.join(dir, 'secret.token');
  const token = 'agy-unverified-token-value';
  try {
    fs.writeFileSync(file, token);
    assert.throws(() => loadSharedToken(file, { restrict: () => false }), (err) => {
      assert.match(err.message, /Could not secure shared token file .*secret\.token/);
      assert.doesNotMatch(err.message, /agy-unverified-token-value/);
      return true;
    });
    assert.equal(fs.readFileSync(file, 'utf8'), token);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadSharedToken fails before publishing a token whose permissions cannot be restricted', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-acl-new-fail-'));
  const file = path.join(dir, 'secret.token');
  try {
    assert.throws(() => loadSharedToken(file, { restrict: () => false }), /Could not secure shared token file/);
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP exposes goal, cancellation, status, shortcuts, history, and observation in order', async () => {
  assert.deepEqual(PANEL_TOOL_NAMES, BRIDGE_TOOL_NAMES);
  assert.deepEqual([...BRIDGE_TOOL_NAMES], ['list_shortcuts', 'run_shortcut', 'run_goal', 'cancel_run', 'get_run_status', 'get_run_history', 'observe_current_tab']);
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
  assert.equal(rejected.error.code, -32602);
  assert.match(rejected.error.message, /노출되지 않습니다/);

  const widened = await handleMcpRpc({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'run_shortcut', arguments: { command: '/news', scope: 'full' } },
  }, { callTool: async () => { called = true; return { ok: true, result: {} }; } });
  assert.equal(called, false);
  assert.equal(widened.error.code, -32602);
  assert.match(widened.error.message, /scope/);
});

test('MCP rejects unknown, denied, and missing tool names as invalid parameters', async () => {
  for (const params of [{ name: 'nope' }, { name: 'shell' }, {}]) {
    let called = false;
    const response = await handleMcpRpc({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params,
    }, { callTool: () => { called = true; } });
    assert.equal(response.error.code, -32602);
    assert.match(response.error.message, params.name === 'shell' ? /노출되지 않습니다/ : /사용 가능/);
    assert.equal(called, false);
  }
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

test('observe_current_tab distinguishes output truncation from partial observation', async () => {
  const shortPartial = formatObservation({
    url: 'https://example.com/page?token=page-secret',
    title: 'Example',
    visibleText: '짧은 본문',
    interactiveElements: [],
    observationIncomplete: true,
    unreadFrames: ['https://frame.example/embed?token=frame-secret', 'about:blank #1'],
  });
  assert.equal(shortPartial.truncated, false);
  assert.equal(shortPartial.observationIncomplete, true);
  assert.equal(shortPartial.unreadFrameCount, 2);
  assert.equal(shortPartial.url, 'https://example.com/page');
  assert.equal(JSON.stringify(shortPartial).includes('page-secret'), false);
  assert.equal(JSON.stringify(shortPartial).includes('frame-secret'), false);
  assert.equal(JSON.stringify(shortPartial).includes('frame.example'), false);

  const unreadOnly = formatObservation({
    visibleText: '짧은 본문',
    interactiveElements: [],
    unreadFrames: ['https://frame.example/embed'],
  });
  assert.equal(unreadOnly.truncated, false);
  assert.equal(unreadOnly.observationIncomplete, true);
  assert.equal(unreadOnly.unreadFrameCount, 1);

  const longComplete = formatObservation({
    visibleText: 'a'.repeat(4001),
    interactiveElements: [],
  });
  assert.equal(longComplete.truncated, true);
  assert.equal(longComplete.observationIncomplete, false);
  assert.equal(longComplete.unreadFrameCount, 0);

  const both = formatObservation({
    visibleText: 'a'.repeat(4001),
    interactiveElements: [],
    observationIncomplete: true,
    unreadFrames: ['https://frame.example/embed'],
  });
  assert.equal(both.truncated, true);
  assert.equal(both.observationIncomplete, true);
  assert.equal(both.unreadFrameCount, 1);

  const complete = formatObservation({
    visibleText: '짧은 본문',
    interactiveElements: [],
    unreadFrames: ['', null],
  });
  assert.equal(complete.truncated, false);
  assert.equal(complete.observationIncomplete, false);
  assert.equal(complete.unreadFrameCount, 0);
  assert.equal(formatObservation(null).observationIncomplete, false);
  assert.equal(formatObservation(null).unreadFrameCount, 0);

  const handled = await handleMcpPanelRequest({ tool: 'observe_current_tab', args: {} }, {
    notify() {},
    tryLock: () => () => {},
    observeTab: async () => ({
      url: 'https://example.com/page?token=page-secret',
      visibleText: '본문',
      interactiveElements: [],
      observationIncomplete: true,
      unreadFrames: ['https://frame.example/embed?token=frame-secret'],
    }),
  });
  assert.equal(handled.ok, true);
  assert.equal(handled.result.truncated, false);
  assert.equal(handled.result.observationIncomplete, true);
  assert.equal(handled.result.unreadFrameCount, 1);
  assert.equal(JSON.stringify(handled.result).includes('frame-secret'), false);
  assert.match(MCP_TOOLS.find((tool) => tool.name === 'observe_current_tab').description, /observationIncomplete/);
  assert.match(MCP_TOOLS.find((tool) => tool.name === 'observe_current_tab').description, /unreadFrameCount/);
});

test('history detail pages through a full thread within the cap without changing it', () => {
  const thread = {
    id: 'h_123_full',
    goal: '꽉 찬 기록',
    scheduled: false,
    turns: Array.from({ length: 20 }, (_, t) => ({
      goal: `목표 ${t}`,
      startedAt: 1000 + t,
      endedAt: 2000 + t,
      outcome: 'done',
      label: '',
      result: `결과 ${t} ${'r'.repeat(3900)}`,
      stepCount: 100,
      steps: Array.from({ length: 100 }, (_, s) => ({
        step: s + 1,
        action: `행동 ${t}-${s} ${'a'.repeat(280)}`,
        reason: `이유 ${t}-${s} ${'b'.repeat(580)}`,
        status: 'done',
      })),
    })),
  };
  const snapshot = JSON.stringify(thread);
  const freeze = (value) => {
    if (value && typeof value === 'object') {
      for (const child of Object.values(value)) freeze(child);
      Object.freeze(value);
    }
    return value;
  };
  freeze(thread);

  const first = formatHistoryThread(thread);
  assert.ok(JSON.stringify(first).length <= 8000);
  assert.equal(first.pagination.totalTurns, 20);
  assert.equal(first.pagination.totalSteps, 2000);
  assert.equal(first.pagination.truncated, true);
  assert.ok(first.pagination.nextCursor);
  assert.ok(first.pagination.remainingSteps > 0);
  assert.ok(first.pagination.remainingTurns > 0);

  const collected = [];
  const coveredTurns = new Set();
  let cursor;
  let pages = 0;
  do {
    const page = formatHistoryThread(thread, { cursor, maxLength: 20000 });
    assert.ok(page);
    pages += 1;
    assert.ok(JSON.stringify(page).length <= 20000);
    assert.equal(page.pagination.totalTurns, 20);
    assert.equal(page.pagination.totalSteps, 2000);
    assert.equal(page.pagination.truncated, Boolean(page.pagination.nextCursor));
    for (let t = page.pagination.startTurn; t < page.pagination.endTurn; t += 1) coveredTurns.add(t);
    for (const turn of page.turns) {
      for (const step of turn.steps) collected.push(step.action);
    }
    cursor = page.pagination.nextCursor;
    assert.ok(pages < 500);
  } while (cursor);
  assert.ok(pages > 1);
  assert.equal(coveredTurns.size, 20);
  const expected = thread.turns.flatMap((turn) => turn.steps.map((step) => step.action));
  assert.deepEqual(collected, expected);
  assert.equal(JSON.stringify(thread), snapshot);
});

test('history list opens a saved batch and detail pages through its masked rows', async () => {
  const backing = {};
  const storage = {
    get: async (keys) => Object.fromEntries([keys].flat().filter((key) => Object.hasOwn(backing, key))
      .map((key) => [key, structuredClone(backing[key])])),
    set: async (items) => Object.assign(backing, structuredClone(items)),
  };
  const store = new class extends RunHistoryStore {
    get storage() { return storage; }
  }();
  const batch = {
    batchId: 'b_1710000000000_batch',
    goal: 'Batch lookup',
    command: '/lookup',
    outcome: 'error',
    totalRows: 3,
    now: 1710000000000,
    rows: [
      {
        index: 1, input: '{{secret:first}}', status: 'done', outcome: 'done',
        result: `Masked response ${'x'.repeat(1250)}`, stepCount: 3, hasTokens: true, totalTokens: 42,
        threadId: 'h_1710000000001_child',
      },
      {
        index: 2, input: '{{secret:second}}', status: 'error', outcome: 'error',
        result: `No match ${'x'.repeat(220)}`, stepCount: 1, hasTokens: false, totalTokens: 0, threadId: null,
      },
      {
        index: 3, input: '{{secret:third}}', status: 'cancelled', outcome: 'stopped',
        result: `Not run ${'y'.repeat(220)}`, stepCount: 0, hasTokens: false, totalTokens: 0, threadId: null,
      },
    ],
  };
  await store.recordBatch(batch);

  const call = (args) => handleMcpPanelRequest({ tool: 'get_run_history', args }, {
    listHistory: () => store.list(),
    getThread: (id) => store.get(id),
  });
  const list = await call({});
  assert.equal(list.ok, true);
  assert.equal(list.result.count, 1);
  const threadId = list.result.threads[0].id;
  assert.equal(threadId, batch.batchId);

  const detail = await call({ threadId });
  assert.equal(detail.ok, true);
  assert.equal(detail.result.id, threadId);
  assert.equal(detail.result.goal, batch.goal);
  assert.deepEqual(detail.result.batch, {
    command: batch.command, outcome: batch.outcome, totalRows: 3, inProgress: false, rows: batch.rows,
  });
  assert.equal(detail.result.pagination.nextCursor, null);
  const saved = await store.get(threadId);
  assert.deepEqual(formatHistoryThread({ ...saved, id: 'h_1710000000000_batch' }).batch, detail.result.batch);

  const maxLength = 1000;
  const collected = [];
  let cursor;
  let firstCursor;
  do {
    const page = await call({ threadId, cursor, maxLength });
    assert.equal(page.ok, true);
    assert.ok(JSON.stringify(page.result, null, 2).length <= maxLength);
    const { pagination } = page.result;
    assert.equal(pagination.startRow, collected.length);
    assert.ok(page.result.batch.rows.length > 0);
    collected.push(...page.result.batch.rows);
    assert.equal(pagination.endRow, collected.length);
    assert.equal(pagination.remainingRows, batch.rows.length - collected.length);
    assert.equal(pagination.truncated, Boolean(pagination.nextCursor));
    if (!cursor) {
      assert.equal(pagination.clipped, true);
      firstCursor = pagination.nextCursor;
      assert.ok(firstCursor);
    }
    cursor = pagination.nextCursor;
  } while (cursor);
  assert.deepEqual(collected.slice(1), batch.rows.slice(1));
  assert.deepEqual({ ...collected[0], result: batch.rows[0].result }, batch.rows[0]);
  assert.match(collected[0].result, /^Masked response .*…$/);

  const digest = firstCursor.split('.')[2];
  for (const invalid of ['bad-cursor', `1.1.${digest}`, `3.0.${digest}`]) {
    const refused = await call({ threadId, cursor: invalid });
    assert.equal(refused.ok, false);
    assert.match(refused.error, /cursor/);
  }

  await store.recordBatch({
    ...batch, threadId, now: batch.now + 1, rows: batch.rows.map((row) =>
      row.index === 3 ? { ...row, result: 'Updated saved result' } : row),
  });
  const stale = await call({ threadId, cursor: firstCursor });
  assert.equal(stale.ok, false);
  assert.match(stale.error, /cursor/);
});

test('history detail keeps zero-step turns and splits a turn across pages', async () => {
  const step = (name) => ({ step: name, action: `${name} ${'a'.repeat(300)}`, reason: `${name} ${'b'.repeat(600)}`, status: 'done' });
  const thread = {
    id: 'b_456_detail',
    goal: '세부 확인',
    scheduled: false,
    turns: [
      { goal: '빈 턴 앞', startedAt: 1, endedAt: 2, outcome: 'done', label: '', result: `빈 앞 ${'r'.repeat(900)}`, stepCount: 0, steps: [] },
      { goal: '본 턴', startedAt: 3, endedAt: 4, outcome: 'done', label: '', result: '본 결과', stepCount: 3, steps: [step('s1'), step('s2'), step('s3')] },
      { goal: '빈 턴 뒤', startedAt: 5, endedAt: 6, outcome: 'done', label: '', result: `빈 뒤 ${'r'.repeat(900)}`, stepCount: 0, steps: [] },
      { goal: '마지막 턴', startedAt: 7, endedAt: 8, outcome: 'done', label: '', result: '마지막 결과', stepCount: 2, steps: [step('s4'), step('s5')] },
    ],
  };
  const snapshot = JSON.stringify(thread);
  const collected = [];
  const seenTurnStarts = new Set();
  let cursor;
  let pages = 0;
  do {
    const page = formatHistoryThread(thread, { cursor, maxLength: 2000 });
    assert.ok(page);
    pages += 1;
    assert.ok(JSON.stringify(page).length <= 2000, JSON.stringify(page).length);
    assert.equal(page.pagination.clipped, false);
    assert.equal(page.pagination.returnedSteps, page.pagination.endStep - page.pagination.startStep);
    for (const turn of page.turns) {
      seenTurnStarts.add(turn.startedAt);
      collected.push(...turn.steps.map((item) => item.action));
    }
    cursor = page.pagination.nextCursor;
    assert.ok(pages < 20);
  } while (cursor);
  assert.ok(pages > 1);
  assert.deepEqual(collected, [step('s1').action, step('s2').action, step('s3').action, step('s4').action, step('s5').action]);
  assert.deepEqual([...seenTurnStarts].sort((a, b) => a - b), [1, 3, 5, 7]);
  assert.equal(JSON.stringify(thread), snapshot);

  const handler = await handleMcpPanelRequest({ tool: 'get_run_history', args: { threadId: thread.id, maxLength: 2000 } }, {
    notify() {},
    getThread: async () => thread,
    listHistory: async () => [],
  });
  assert.equal(handler.ok, true);
  assert.ok(handler.result.pagination.nextCursor);
  assert.equal(JSON.stringify(thread), snapshot);
});

test('history detail rejects malformed and stale cursors', async () => {
  const thread = {
    id: 'h_789_stale',
    goal: '커서 확인',
    scheduled: false,
    turns: [{
      goal: '턴', startedAt: 1, endedAt: 2, outcome: 'done', label: '', result: '결과', stepCount: 2,
      steps: [
        { step: 1, action: `첫째 ${'a'.repeat(300)}`, reason: `이유 1 ${'b'.repeat(600)}`, status: 'done' },
        { step: 2, action: `둘째 ${'a'.repeat(300)}`, reason: `이유 2 ${'b'.repeat(600)}`, status: 'done' },
      ],
    }],
  };
  assert.equal(formatHistoryThread(thread, { cursor: 'bogus' }), null);
  assert.equal(formatHistoryThread(thread, { cursor: '0.1.zzzzzzzz' }), null);
  assert.equal(formatHistoryThread(thread, { cursor: '9.0.abcdef12' }), null);

  const first = formatHistoryThread(thread, { maxLength: 1000 });
  assert.equal(first.pagination.clipped, true);
  assert.ok(JSON.stringify(first).length <= 1000);
  const cursor = first.pagination.nextCursor;
  assert.ok(cursor);
  const changed = structuredClone(thread);
  changed.turns[0].steps[0].reason = '바뀐 이유';
  assert.equal(formatHistoryThread(changed, { cursor }), null);

  const refused = await handleMcpPanelRequest({ tool: 'get_run_history', args: { threadId: 'h_789_stale', cursor: 'bogus' } }, {
    notify() {},
    getThread: async () => thread,
    listHistory: async () => [],
  });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /cursor/);
});

test('history detail distinguishes unrecorded schema validation from missing schema without exposing raw resultSchema', () => {
  const thread = {
    id: 'h_1681',
    goal: '스키마 구분 테스트',
    scheduled: false,
    turns: [
      {
        goal: '레거시 스키마 턴',
        startedAt: 1000,
        endedAt: 1500,
        outcome: 'done',
        label: '완료',
        result: 'ok',
        resultSchema: { fields: { title: { type: 'string', required: true } } },
        stepCount: 0,
        steps: [],
      },
      {
        goal: '스키마 없는 턴',
        startedAt: 2000,
        endedAt: 2500,
        outcome: 'done',
        label: '완료',
        result: 'ok',
        stepCount: 0,
        steps: [],
      },
    ],
  };

  const detail = formatHistoryThread(thread);
  assert.equal(detail.turns.length, 2);

  const [legacyTurn, plainTurn] = detail.turns;
  assert.equal(legacyTurn.hasResultSchema, true);
  assert.equal('structured' in legacyTurn, false);
  assert.equal('resultSchema' in legacyTurn, false);

  assert.equal(plainTurn.hasResultSchema, false);
  assert.equal('structured' in plainTurn, false);
  assert.equal('resultSchema' in plainTurn, false);

  assert.notEqual(legacyTurn.hasResultSchema, plainTurn.hasResultSchema);
});

test('history detail paginates large threads with linear pretty-print serialization and exact cursor splits', (t) => {
  const thread = {
    id: 'h_linear_thread',
    goal: '선형 직렬화 "테스트"\n줄바꿈 \\ 경로',
    scheduled: true,
    turns: Array.from({ length: 6 }, (_, idx) => ({
      goal: `턴 목표 ${idx}\n"인용"`,
      startedAt: 1000 + idx,
      endedAt: 2000 + idx,
      outcome: idx % 2 === 0 ? 'done' : 'error',
      label: `lbl-${idx}`,
      result: `결과 ${idx}\t"값"\n둘째줄`,
      structured: idx % 2 === 1
        ? { ok: false, reason: `실패\n"사유" ${idx}`, errors: [`오류1\n${idx}`, '오류2'] }
        : (idx === 0 ? { ok: true } : undefined),
      stepCount: idx % 3 === 0 ? 0 : 60,
      steps: idx % 3 === 0
        ? []
        : Array.from({ length: 60 }, (_, s) => ({
          step: s === 3 ? undefined : s + 1,
          action: `행동 ${idx}-${s}\n"클릭"`,
          reason: `이유 ${idx}-${s} ${'r'.repeat(30)}`,
          status: 'done',
        })),
    })),
  };

  const expectedSteps = thread.turns.flatMap((turn) => turn.steps.map((step) => step.action));
  const collected = [];
  const seenTurnStarts = new Set();
  const originalStringify = JSON.stringify;
  let counting = false;
  let calls = 0;
  let prettyBytes = 0;
  t.mock.method(JSON, 'stringify', (...args) => {
    const out = originalStringify.apply(JSON, args);
    if (counting) {
      calls += 1;
      if (args[2] === 2 && typeof out === 'string') prettyBytes += out.length;
    }
    return out;
  });

  let cursor;
  let pages = 0;
  do {
    calls = 0;
    prettyBytes = 0;
    counting = true;
    const page = formatHistoryThread(thread, { cursor, maxLength: 20000 });
    counting = false;
    assert.ok(page);
    pages += 1;
    const pageJsonLength = originalStringify(page, null, 2).length;
    assert.ok(pageJsonLength <= 20000, `page ${pages} exceeded budget: ${pageJsonLength}`);
    assert.equal(page.pagination.clipped, false);
    assert.equal(page.pagination.returnedSteps, page.pagination.endStep - page.pagination.startStep);
    assert.ok(prettyBytes <= pageJsonLength * 3, `expected linear pretty-print bytes, got ${prettyBytes} for ${pageJsonLength}-byte page`);
    const pageItems = page.turns.length + page.turns.reduce((sum, turn) => sum + turn.steps.length, 0);
    assert.ok(calls <= pageItems + 6, `expected linear stringify calls, got ${calls} for ${pageItems} items`);
    for (const turn of page.turns) {
      seenTurnStarts.add(turn.startedAt);
      collected.push(...turn.steps.map((step) => step.action));
    }
    cursor = page.pagination.nextCursor;
    assert.ok(pages < 50);
  } while (cursor);

  assert.ok(pages > 1);
  assert.deepEqual(collected, expectedSteps);
  assert.deepEqual([...seenTurnStarts].sort((a, b) => a - b), [1000, 1001, 1002, 1003, 1004, 1005]);
});

test('history detail paginates large batches with linear pretty-print serialization', (t) => {
  const rows = Array.from({ length: 200 }, (_, i) => ({
    index: i + 1,
    input: `입력\n"${i}"`,
    status: 'done',
    outcome: 'done',
    result: `결과\t${i} ${'z'.repeat(25)}`,
    stepCount: i % 5,
    totalTokens: i * 10,
    hasTokens: i % 2 === 0,
    threadId: i % 4 === 0 ? `h_1710000000000_r${i}` : null,
  }));
  const thread = {
    id: 'b_linear_batch',
    goal: '배치 선형 "테스트"\n줄바꿈',
    scheduled: false,
    batch: {
      command: '/lookup "arg"',
      totalRows: rows.length,
      outcome: 'done',
      inProgress: false,
      rows,
    },
  };

  const collected = [];
  const originalStringify = JSON.stringify;
  let counting = false;
  let calls = 0;
  let prettyBytes = 0;
  t.mock.method(JSON, 'stringify', (...args) => {
    const out = originalStringify.apply(JSON, args);
    if (counting) {
      calls += 1;
      if (args[2] === 2 && typeof out === 'string') prettyBytes += out.length;
    }
    return out;
  });

  let cursor;
  let pages = 0;
  do {
    calls = 0;
    prettyBytes = 0;
    counting = true;
    const page = formatHistoryThread(thread, { cursor, maxLength: 20000 });
    counting = false;
    assert.ok(page);
    pages += 1;
    const pageJsonLength = originalStringify(page, null, 2).length;
    assert.ok(pageJsonLength <= 20000, `page ${pages} exceeded budget: ${pageJsonLength}`);
    assert.equal(page.pagination.clipped, false);
    assert.equal(page.pagination.startRow, collected.length);
    collected.push(...page.batch.rows);
    assert.equal(page.pagination.endRow, collected.length);
    assert.equal(page.pagination.returnedRows, page.batch.rows.length);
    assert.equal(page.pagination.remainingRows, rows.length - collected.length);
    assert.ok(prettyBytes <= pageJsonLength * 3, `expected linear pretty-print bytes, got ${prettyBytes} for ${pageJsonLength}-byte page`);
    assert.ok(calls <= page.batch.rows.length + 5, `expected linear stringify calls, got ${calls} for ${page.batch.rows.length} rows`);
    cursor = page.pagination.nextCursor;
    assert.ok(pages < 50);
  } while (cursor);

  assert.ok(pages > 1);
  assert.deepEqual(collected, rows);
});

test('history detail clips oversized turns without duplicate serialization per clipping iteration', (t) => {
  const thread = {
    id: 'h_clip_linear',
    goal: '목표',
    scheduled: false,
    turns: [
      {
        goal: `큰 턴 ${'t'.repeat(500)}`,
        startedAt: 1,
        endedAt: 2,
        outcome: 'error',
        label: '',
        result: `큰 결과 ${'r'.repeat(3000)}`,
        structured: { ok: false, reason: `큰 사유 ${'s'.repeat(200)}`, errors: [`오류 ${'e'.repeat(200)}`] },
        stepCount: 1,
        steps: [
          { step: 1, action: `행동1 ${'a'.repeat(400)}`, reason: `이유1 ${'b'.repeat(800)}`, status: 'done' },
        ],
      },
      {
        goal: '작은 턴',
        startedAt: 3,
        endedAt: 4,
        outcome: 'done',
        label: '',
        result: 'ok',
        stepCount: 1,
        steps: [
          { step: 1, action: '행동2', reason: '이유2', status: 'done' },
        ],
      },
    ],
  };

  const originalStringify = JSON.stringify;
  let counting = true;
  let prettyCalls = 0;
  t.mock.method(JSON, 'stringify', (...args) => {
    if (counting && args[2] === 2) prettyCalls += 1;
    return originalStringify.apply(JSON, args);
  });

  const first = formatHistoryThread(thread, { maxLength: 1000 });
  counting = false;

  assert.ok(first);
  assert.equal(first.pagination.clipped, true);
  assert.equal(first.pagination.truncated, true);
  assert.ok(first.pagination.nextCursor);
  assert.ok(originalStringify(first, null, 2).length <= 1000);
  assert.ok(prettyCalls <= 11, `expected deduplicated clipping checks, got ${prettyCalls} pretty-print calls`);

  const second = formatHistoryThread(thread, { cursor: first.pagination.nextCursor, maxLength: 1000 });
  assert.ok(second);
  assert.equal(second.pagination.clipped, false);
  assert.equal(second.pagination.nextCursor, null);
  assert.equal(second.turns[0].steps[0].action, '행동2');
});

test('history incremental JSON length helpers match generic pagination and nesting invariants', () => {
  const genericPaginationValueLength = (pagination) =>
    Object.values(pagination).reduce((sum, value) => sum + JSON.stringify(value).length, 0);

  const thread = {
    id: 'h_invariant',
    goal: '불변식 "검증"\n줄바꿈',
    scheduled: true,
    turns: [
      {
        goal: '빈 스텝 턴',
        startedAt: 10,
        endedAt: 20,
        outcome: 'done',
        label: 'empty',
        result: 'ok',
        stepCount: 0,
        steps: [],
      },
      {
        goal: '여러 스텝 턴',
        startedAt: 30,
        endedAt: 40,
        outcome: 'error',
        label: 'multi',
        result: '실패\n상세',
        structured: { ok: false, reason: '검증 실패', errors: ['e1', 'e2'] },
        stepCount: 8,
        steps: Array.from({ length: 8 }, (_, s) => ({
          step: s === 0 ? undefined : s + 1,
          action: `액션 ${s}\n"인용"`,
          reason: `사유 ${s} ${'x'.repeat(80)}`,
          status: 'done',
        })),
      },
    ],
  };

  let cursor;
  let threadPages = 0;
  do {
    const page = formatHistoryThread(thread, { cursor, maxLength: 1500 });
    assert.ok(page);
    threadPages += 1;
    assert.equal(threadPaginationValueLength(page.pagination), genericPaginationValueLength(page.pagination));

    const emptyEnvelope = { ...page, turns: [] };
    let estimated = JSON.stringify(emptyEnvelope, null, 2).length;
    page.turns.forEach((turn, turnIndex) => {
      estimated += arrayItemJsonDelta({ ...turn, steps: [] }, HISTORY_JSON_DEPTH.turn, turnIndex === 0);
      turn.steps.forEach((step, stepIndex) => {
        estimated += arrayItemJsonDelta(step, HISTORY_JSON_DEPTH.step, stepIndex === 0);
      });
    });
    assert.equal(estimated, JSON.stringify(page, null, 2).length);
    cursor = page.pagination.nextCursor;
  } while (cursor);
  assert.ok(threadPages > 1);

  const batchThread = {
    id: 'b_invariant',
    goal: '배치 불변식',
    scheduled: false,
    batch: {
      command: '/run "all"',
      totalRows: 12,
      outcome: 'done',
      inProgress: false,
      rows: Array.from({ length: 12 }, (_, i) => ({
        index: i + 1,
        input: `row-${i}\n"quoted"`,
        status: 'done',
        outcome: 'done',
        result: `res-${i} ${'y'.repeat(80)}`,
        stepCount: i,
        totalTokens: i * 100,
        hasTokens: i % 2 === 0,
        threadId: i % 2 === 0 ? `h_1710000000000_r${i}` : null,
      })),
    },
  };

  cursor = undefined;
  let batchPages = 0;
  do {
    const page = formatHistoryThread(batchThread, { cursor, maxLength: 1500 });
    assert.ok(page);
    batchPages += 1;
    assert.equal(batchPaginationValueLength(page.pagination), genericPaginationValueLength(page.pagination));

    const emptyEnvelope = { ...page, batch: { ...page.batch, rows: [] } };
    let estimated = JSON.stringify(emptyEnvelope, null, 2).length;
    page.batch.rows.forEach((row, rowIndex) => {
      estimated += arrayItemJsonDelta(row, HISTORY_JSON_DEPTH.batchRow, rowIndex === 0);
    });
    assert.equal(estimated, JSON.stringify(page, null, 2).length);
    cursor = page.pagination.nextCursor;
  } while (cursor);
  assert.ok(batchPages > 1);
});

test('MCP history detail accepts batch and regular thread IDs but rejects malformed IDs', () => {
  for (const threadId of ['b_1710000000000_abc123', 'h_1710000000000_abc123']) {
    assert.deepEqual(
      validateToolArguments('get_run_history', { threadId }),
      { ok: true, args: { threadId } },
    );
  }

  for (const threadId of ['x_1710000000000_abc123', 'b_now_abc123', 'b_1710000000000_', 'b_1710000000000_abc-123']) {
    assert.deepEqual(
      validateToolArguments('get_run_history', { threadId }),
      { ok: false, error: 'threadId 형식이 올바르지 않습니다.' },
      threadId,
    );
  }
});

test('MCP history detail arguments validate cursor, maxLength, and list limit separately', async () => {
  const schema = MCP_TOOLS.find((tool) => tool.name === 'get_run_history').inputSchema.properties;
  assert.equal(schema.limit.minimum, 1);
  assert.equal(schema.limit.maximum, 20);
  assert.match(schema.limit.description, /목록/);
  assert.match(schema.limit.description, /상세/);
  assert.equal(schema.maxLength.minimum, 1000);
  assert.equal(schema.maxLength.maximum, 20000);
  assert.ok(schema.cursor);

  assert.deepEqual(validateToolArguments('get_run_history', { cursor: null, maxLength: null }), { ok: true, args: {} });
  assert.deepEqual(
    validateToolArguments('get_run_history', { threadId: 'h_1_abc', cursor: '0.1.abcdef12', maxLength: 8000 }),
    { ok: true, args: { threadId: 'h_1_abc', cursor: '0.1.abcdef12', maxLength: 8000 } },
  );
  assert.equal(validateToolArguments('get_run_history', { cursor: 'bogus' }).ok, false);
  assert.equal(validateToolArguments('get_run_history', { cursor: 12 }).ok, false);
  assert.equal(validateToolArguments('get_run_history', { maxLength: 999 }).ok, false);
  assert.equal(validateToolArguments('get_run_history', { maxLength: 20001 }).ok, false);
  assert.equal(validateToolArguments('get_run_history', { maxLength: 8000.5 }).ok, false);

  let forwarded;
  const response = await handleMcpRpc({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'get_run_history', arguments: { threadId: 'h_1_abc', cursor: '0.1.abcdef12', maxLength: 8000 } },
  }, {
    callTool: async (name, args) => {
      forwarded = [name, args];
      return { ok: true, result: { turns: [] } };
    },
  });
  assert.equal(response.result.isError, false);
  assert.deepEqual(forwarded, ['get_run_history', { threadId: 'h_1_abc', cursor: '0.1.abcdef12', maxLength: 8000 }]);
});

test('panel run results carry a machine-readable outcome through the actual conversion', () => {
  const metrics = { steps: 3, durationMs: 1200, totalTokens: 42, tokenReports: 3, tokenTotalReports: 3, tokenUsageStatus: 'complete' };
  const completed = formatRunResult(describeRunResult({
    success: true,
    message: '목표를 마쳤습니다.',
    structured: { ok: true, value: { title: '뉴스' } },
    metrics,
  }));
  assert.deepEqual(completed, {
    ok: true,
    outcome: 'done',
    text: '목표를 마쳤습니다.',
    steps: 3,
    durationMs: 1200,
    totalTokens: 42,
    tokenUsageStatus: 'complete',
    tokenReports: 3,
    tokenTotalReports: 3,
    structured: { ok: true, value: { title: '뉴스' } },
  });

  const schemaFailed = formatRunResult(describeRunResult({
    success: true,
    message: '{"title":1}',
    structured: { ok: false, reason: '형식 오류' },
    metrics,
  }));
  assert.equal(schemaFailed.ok, true);
  assert.equal(schemaFailed.outcome, 'done');
  assert.equal(schemaFailed.text, '{"title":1}');
  assert.deepEqual(schemaFailed.structured, { ok: false, reason: '형식 오류' });

  const cancelled = formatRunResult(describeRunResult({
    success: false,
    outcome: 'stopped',
    reason: '작업이 중지되었습니다.',
    metrics,
  }));
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.outcome, 'stopped');
  assert.equal(cancelled.text, '작업이 중지되었습니다.');

  const stepLimit = formatRunResult(describeRunResult({
    success: false,
    outcome: 'paused_steps',
    reason: '스텝 상한에 도달했습니다.',
    metrics,
  }));
  assert.equal(stepLimit.ok, false);
  assert.equal(stepLimit.outcome, 'paused_steps');
  assert.equal(stepLimit.text, '스텝 상한에 도달했습니다.');

  const failed = formatRunResult(describeRunResult({
    success: false,
    reason: 'agy session timed out',
    metrics,
  }));
  assert.equal(failed.ok, false);
  assert.equal(failed.outcome, 'error');
  assert.equal(failed.text, 'agy session timed out');

  assert.equal(formatRunResult({ ok: true, text: '완료' }).outcome, 'done');
  assert.equal(formatRunResult({ ok: false, text: '실패' }).outcome, 'error');
  assert.equal(formatRunResult(undefined).outcome, 'error');
  assert.equal(formatRunResult({ ok: false, outcome: 'needs_confirm', text: '확인 필요' }).outcome, 'needs_confirm');
});

test('panel run results distinguish unreported, partial, explicit zero and complete token usage', () => {
  const stepWith = (stepNumber, usage) => {
    const step = createStepMetric(stepNumber);
    if (usage) accumulateBridgeMetrics(step, { usage });
    return step;
  };
  const formatWithSteps = (steps) => formatRunResult(describeRunResult({
    success: true,
    message: '완료',
    metrics: summarizeRunMetrics(steps),
  }));

  const unreported = formatWithSteps([stepWith(1), stepWith(2)]);
  assert.equal(unreported.totalTokens, 0);
  assert.equal(unreported.tokenUsageStatus, 'unreported');
  assert.equal(unreported.tokenReports, 0);
  assert.equal(unreported.tokenTotalReports, 0);

  const partial = formatWithSteps([stepWith(1, { totalTokens: 30 }), stepWith(2)]);
  assert.equal(partial.totalTokens, 30);
  assert.equal(partial.tokenUsageStatus, 'partial');
  assert.equal(partial.tokenReports, 1);
  assert.equal(partial.tokenTotalReports, 1);
  assert.equal(partial.steps, 2);

  const partialWithoutTotal = formatWithSteps([stepWith(1, { inputTokens: 5 }), stepWith(2, { totalTokens: 7 })]);
  assert.equal(partialWithoutTotal.totalTokens, 7);
  assert.equal(partialWithoutTotal.tokenUsageStatus, 'partial');
  assert.equal(partialWithoutTotal.tokenReports, 2);
  assert.equal(partialWithoutTotal.tokenTotalReports, 1);

  const zero = formatWithSteps([stepWith(1, { totalTokens: 0 }), stepWith(2, { totalTokens: 0 })]);
  assert.equal(zero.totalTokens, 0);
  assert.equal(zero.tokenUsageStatus, 'zero');
  assert.equal(zero.tokenTotalReports, 2);

  const complete = formatWithSteps([stepWith(1, { totalTokens: 10 }), stepWith(2, { totalTokens: 5 })]);
  assert.equal(complete.totalTokens, 15);
  assert.equal(complete.tokenUsageStatus, 'complete');
  assert.equal(complete.tokenTotalReports, 2);

  assert.equal(formatRunResult({ ok: true, text: '완료' }).tokenUsageStatus, 'unreported');
  assert.equal(formatRunResult(undefined).tokenUsageStatus, 'unreported');

  const legacyPartial = formatRunResult({ ok: true, text: '완료', metrics: { steps: 2, tokenReports: 2, totalTokens: 7 } });
  assert.equal(legacyPartial.tokenUsageStatus, 'partial');
  assert.equal(legacyPartial.tokenReports, 2);
  assert.equal(legacyPartial.tokenTotalReports, 0);

  const inconsistentStatus = formatRunResult({ ok: true, text: '완료', metrics: { steps: 2, tokenTotalReports: 1, totalTokens: 9, tokenUsageStatus: 'complete' } });
  assert.equal(inconsistentStatus.tokenUsageStatus, 'partial');
  assert.equal(inconsistentStatus.tokenTotalReports, 1);
});

test('object done messages stay strings through panel and MCP run results', () => {
  const described = describeRunResult({ success: true, message: { title: '뉴스', count: 2 } });
  assert.equal(typeof described.text, 'string');
  assert.deepEqual(JSON.parse(described.text), { title: '뉴스', count: 2 });

  const formatted = formatRunResult(described);
  assert.equal(typeof formatted.text, 'string');
  assert.equal(formatted.text, described.text);

  const direct = formatRunResult({ ok: true, text: { title: '뉴스' } });
  assert.equal(typeof direct.text, 'string');
  assert.deepEqual(JSON.parse(direct.text), { title: '뉴스' });

  const failed = formatRunResult(describeRunResult({ success: false, reason: { detail: '실패' } }));
  assert.equal(typeof failed.text, 'string');
  assert.deepEqual(JSON.parse(failed.text), { detail: '실패' });
});

test('list_shortcuts returns names without prompt bodies and does not take the run lock', async () => {
  const secret = 'office-floor-code-8841';
  const vault = createSecretVault([{ name: 'floor', value: secret, domains: [] }]);
  let notices = 0;
  let locked = false;
  const listed = await handleMcpPanelRequest({ tool: 'list_shortcuts', args: {} }, {
    notify() { notices += 1; },
    getShortcuts: async () => [
      {
        command: '/news',
        title: `뉴스 ${secret}`,
        prompt: `분기-실적-메모 ${secret} {{topic}} {{room|12층-회의실}} {{secret:api}}`,
        schedule: { enabled: true, time: '09:00' },
        replayPath: 'replay-secret-path',
      },
      { command: '/broken', title: '깨진 단축어', prompt: '{{|기본없음}}' },
      { command: `/${'a'.repeat(200)}`, title: '너무 김', prompt: '본문' },
      { command: secret, title: '비밀 명령', prompt: '본문' },
      { command: '/secret-only', title: '비밀만', prompt: '{{secret:api}}' },
    ],
    redact: (value) => vault.redact(value),
    tryLock() { locked = true; return () => {}; },
    submit: async () => { throw new Error('should not run'); },
  });
  assert.equal(listed.ok, true);
  assert.equal(notices, 1);
  assert.equal(locked, false);
  assert.equal(listed.result.omitted, 1);
  assert.deepEqual(listed.result.shortcuts.map((item) => item.command), ['/news', '/broken', '/{{secret:floor}}', '/secret-only']);
  const news = listed.result.shortcuts[0];
  assert.equal(news.title.includes(secret), false);
  assert.match(news.title, /\{\{secret:floor\}\}/);
  assert.deepEqual(news.placeholders, [
    { name: 'topic', hasDefault: false },
    { name: 'room', hasDefault: true },
  ]);
  assert.equal(listed.result.shortcuts[1].placeholders, null);
  assert.deepEqual(listed.result.shortcuts[3].placeholders, []);
  const packed = JSON.stringify(listed.result);
  for (const hidden of [secret, '분기-실적-메모', '12층-회의실', 'secret:api', '09:00', 'replay-secret-path', '기본없음', '너무 김']) {
    assert.equal(packed.includes(hidden), false, hidden);
  }
  assert.equal(formatShortcutList(null).count, 0);
});

test('prompts list shortcut names without bodies and tell the client to call run_shortcut', async () => {
  const planted = {
    count: 1,
    omitted: 0,
    shortcuts: [{
      command: '/news',
      title: '뉴스',
      placeholders: [
        { name: 'topic', hasDefault: false, defaultValue: '12층-회의실' },
        { name: 'room', hasDefault: true },
      ],
      prompt: '비밀 본문',
    }],
  };
  const calls = [];
  const callTool = async (name, args) => {
    calls.push(name);
    assert.deepEqual(args, {});
    assert.equal(name, 'list_shortcuts');
    return { ok: true, result: planted };
  };
  const init = await handleMcpRpc({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18' },
  });
  assert.equal(init.result.capabilities.prompts.listChanged, false);
  assert.equal(init.result.capabilities.tools.listChanged, false);
  assert.match(init.result.instructions, /list_shortcuts/);
  assert.equal(validateToolArguments('list_shortcuts', null).ok, true);

  let called = false;
  const cursor = await handleMcpRpc({
    jsonrpc: '2.0', id: 2, method: 'prompts/list', params: { cursor: 'next' },
  }, { callTool: () => { called = true; } });
  assert.equal(called, false);
  assert.equal(cursor.error.code, -32602);

  const listed = await handleMcpRpc({ jsonrpc: '2.0', id: 3, method: 'prompts/list' }, { callTool });
  assert.equal(listed.result.prompts[0].name, 'news');
  assert.equal(listed.result.prompts[0].arguments[0].required, false);
  assert.equal(JSON.stringify(listed.result).includes('비밀 본문'), false);
  assert.equal(JSON.stringify(listed.result).includes('12층-회의실'), false);

  const got = await handleMcpRpc({
    jsonrpc: '2.0',
    id: 4,
    method: 'prompts/get',
    params: { name: 'News', arguments: { topic: '비밀입력값' } },
  }, { callTool });
  assert.equal(got.result.messages[0].role, 'user');
  assert.equal(got.result.messages[0].content.type, 'text');
  assert.match(got.result.messages[0].content.text, /run_shortcut/);
  assert.match(got.result.messages[0].content.text, /\/news/);
  assert.match(got.result.messages[0].content.text, /기본값이 없는 자리표시자/);
  const packed = JSON.stringify(got);
  assert.equal(packed.includes('비밀 본문'), false);
  assert.equal(packed.includes('12층-회의실'), false);
  assert.equal(packed.includes('비밀입력값'), false);
  assert.deepEqual(calls, ['list_shortcuts', 'list_shortcuts']);

  const missing = await handleMcpRpc({
    jsonrpc: '2.0', id: 5, method: 'prompts/get', params: { name: 'missing' },
  }, { callTool: async () => ({ ok: true, result: { shortcuts: [] } }) });
  assert.equal(missing.error.code, -32602);

  const down = await handleMcpRpc({
    jsonrpc: '2.0', id: 6, method: 'prompts/list',
  }, { callTool: async () => ({ ok: false, error: '사이드 패널이 열려 있지 않습니다.' }) });
  assert.equal(down.error.code, -32603);
  assert.match(down.error.message, /사이드 패널/);

  const extra = await handleMcpRpc({
    jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'list_shortcuts', arguments: { command: '/news' } },
  }, { callTool: () => { throw new Error('should not call'); } });
  assert.equal(extra.error.code, -32602);
});

test('the bridge lists shortcuts from the panel without prompt bodies', async () => {
  resetMcpHub();
  const bridge = await startBridge(0);
  const sockets = [];
  try {
    const panel = await openPanel(bridge.port, bridge.token);
    sockets.push(panel);
    const summary = {
      count: 1,
      omitted: 0,
      shortcuts: [{
        command: '/news',
        title: '뉴스',
        placeholders: [{ name: 'topic', hasDefault: false }],
        prompt: '비밀 본문',
      }],
    };
    const listedRequest = onceMessage(panel, 'mcp_request');
    const listedPromise = postMcp(bridge.port, {
      jsonrpc: '2.0', id: 8, method: 'prompts/list',
    }, { token: bridge.token });
    const listedMsg = await listedRequest;
    assert.equal(listedMsg.tool, 'list_shortcuts');
    assert.deepEqual(listedMsg.args, {});
    panel.send(JSON.stringify({ type: 'mcp_result', id: listedMsg.id, ok: true, result: summary }));
    const listed = await listedPromise;
    assert.equal(listed.json.result.prompts[0].name, 'news');
    assert.equal(JSON.stringify(listed.json).includes('비밀 본문'), false);

    const toolRequest = onceMessage(panel, 'mcp_request');
    const toolPromise = postMcp(bridge.port, {
      jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'list_shortcuts', arguments: null },
    }, { token: bridge.token });
    const toolMsg = await toolRequest;
    assert.equal(toolMsg.tool, 'list_shortcuts');
    assert.deepEqual(toolMsg.args, {});
    panel.send(JSON.stringify({
      type: 'mcp_result',
      id: toolMsg.id,
      ok: true,
      result: { count: 0, omitted: 0, shortcuts: [] },
    }));
    const tool = await toolPromise;
    assert.equal(tool.json.result.isError, false);
    assert.deepEqual(JSON.parse(tool.json.result.content[0].text), { count: 0, omitted: 0, shortcuts: [] });
  } finally {
    resetMcpHub();
    await closeAllSessions();
    for (const ws of sockets) ws.close();
    for (const client of wss.clients) client.close();
    await new Promise((resolve) => bridge.server.close(resolve));
  }
});

test('MCP observes and starts on the focused window tab without a tab switch', async (t) => {
  const previousDocument = globalThis.document;
  globalThis.document = { createElement: () => ({}) };
  t.after(() => { globalThis.document = previousDocument; });
  resetMcpHub();
  let focusedWindow = 1;
  const snapshots = [];
  const executions = [];
  const vault = createSecretVault([]);
  const idleStatus = { running: false, runId: null, step: 0, statusText: 'idle', startedAt: null };
  const makePanel = (windowId, tabId) => {
    const windows = { getCurrent: async () => ({
      focused: focusedWindow === windowId,
      tabs: [{ id: tabId, active: true }],
    }) };
    const getFocusedTabId = () => getFocusedMcpTabId(windows);
    const ws = { send: (raw) => panel.handleIncomingMcp(JSON.parse(raw), ws), readyState: 1 };
    const panel = createSidepanelMcp({
      elements: { messageStream: { appendChild() {} } },
      bridgeClient: { replyMcp: (msg) => completeMcpResult(msg, ws) },
      cdpController: {
        takeSnapshot: async (id) => {
          snapshots.push(id);
          return { title: `Tab ${id}` };
        },
      },
      scheduler: { getShortcuts: () => [{ command: '/read', prompt: 'read' }] },
      runHistoryStore: { list: async () => [] },
      submitGate: { tryEnter: () => true, leave() {} },
      mcpRuns: {
        reserve: () => ({}),
        complete() {},
        release() {},
        getStatus: () => idleStatus,
      },
      getSecretVault: () => vault,
      refreshSecretVault: async () => {},
      isExecutionBusy: () => false,
      getCurrentAgentLoop: () => null,
      getFocusedTabId,
      handleUserSubmit: async (_goal, options) => {
        executions.push(options.mcpTargetTabId);
        options.onComplete({ ok: true, text: 'done' });
        return true;
      },
      scrollChatToBottom() {},
    });
    return {
      async announce() {
        const id = await getFocusedTabId();
        noteMcpPanel(ws, { tabId: id, focused: Boolean(id) });
      },
    };
  };
  const first = makePanel(1, 11);
  const second = makePanel(2, 22);
  try {
    await first.announce();
    await second.announce();
    assert.equal((await dispatchMcpTool('observe_current_tab', {})).result.title, 'Tab 11');

    focusedWindow = 2;
    const shortcuts = await dispatchMcpTool('list_shortcuts', {});
    assert.equal(shortcuts.ok, true);
    assert.deepEqual(shortcuts.result.shortcuts.map(({ command }) => command), ['/read']);
    const history = await dispatchMcpTool('get_run_history', {});
    assert.equal(history.ok, true);
    assert.deepEqual(history.result.threads, []);
    const observation = await dispatchMcpTool('observe_current_tab', {});
    assert.equal(observation.ok, false);
    assert.equal(observation.error, mcpRefusalText('no_tab'));
    assert.equal((await dispatchMcpTool('run_goal', { goal: 'read' })).ok, false);

    await second.announce();
    assert.equal((await dispatchMcpTool('observe_current_tab', {})).ok, false);
    await first.announce();
    assert.equal((await dispatchMcpTool('observe_current_tab', {})).result.title, 'Tab 22');
    assert.equal((await dispatchMcpTool('run_goal', { goal: 'read' })).ok, true);
    assert.equal((await dispatchMcpTool('run_shortcut', { command: '/read' })).ok, true);

    focusedWindow = null;
    await first.announce();
    await second.announce();

    const unfocusedShortcuts = await dispatchMcpTool('list_shortcuts', {});
    assert.equal(unfocusedShortcuts.ok, true);
    assert.deepEqual(unfocusedShortcuts.result.shortcuts.map(({ command }) => command), ['/read']);
    const unfocusedHistory = await dispatchMcpTool('get_run_history', {});
    assert.equal(unfocusedHistory.ok, true);
    assert.deepEqual(unfocusedHistory.result.threads, []);
    assert.deepEqual(await dispatchMcpTool('get_run_status', {}), { ok: true, result: idleStatus });

    for (const [tool, args] of [
      ['observe_current_tab', {}],
      ['run_goal', { goal: 'read' }],
      ['run_shortcut', { command: '/read' }],
    ]) {
      const result = await dispatchMcpTool(tool, args);
      assert.equal(result.ok, false, tool);
      assert.match(result.error, /^현재 포커스된 Chrome 창/, tool);
    }
    assert.deepEqual(snapshots, [11, 22]);
    assert.deepEqual(executions, [22, 22]);
  } finally {
    resetMcpHub();
  }
});

test('MCP distinguishes disconnected panels from open panels without a focused tab', async (t) => {
  t.after(resetMcpHub);
  const panel = { readyState: WebSocket.OPEN, send() { assert.fail('should not send to this panel'); } };
  noteMcpPanel(panel, { tabId: 1, focused: false });
  assert.match((await dispatchMcpTool('observe_current_tab', {})).error, /^현재 포커스된 Chrome 창/);

  for (const readyState of [WebSocket.CLOSING, WebSocket.CLOSED]) {
    panel.readyState = readyState;
    assert.deepEqual(await dispatchMcpTool('observe_current_tab', {}), { ok: false, error: MCP_NO_PANEL_ERROR });
  }
});

test('MCP does not target an inactive bound tab or guess when Chrome cannot identify the active tab', async () => {
  const getTabId = (tabs, boundTabId) => getFocusedMcpTabId({
    getCurrent: async () => ({ focused: true, tabs }),
  }, boundTabId);
  const active = { id: 22, active: true };
  const inactive = { id: 21, active: false };
  assert.equal(await getTabId([active, inactive], 22), 22);
  assert.equal(await getTabId([active, inactive], 21), null);
  assert.equal(await getTabId([inactive]), null);
  assert.equal(await getTabId([active, { id: 23, active: true }]), null);
  assert.equal(await getFocusedMcpTabId({
    getCurrent: async () => { throw new Error('No current window'); },
  }), null);
});

test('the bridge routes MCP calls to the active panel and keeps browser scope', async () => {
  resetMcpHub();
  const hidden = { ws: { readyState: WebSocket.OPEN }, tabId: 2, focused: false };
  const focusedPanel = { ws: { readyState: WebSocket.OPEN }, tabId: 1, focused: true };
  const closing = { ws: { readyState: WebSocket.CLOSING }, tabId: 3, focused: true };
  assert.equal(selectMcpPanel([closing, focusedPanel]), focusedPanel);
  assert.equal(selectMcpPanel([closing]), null);
  assert.equal(selectMcpPanel([focusedPanel, hidden]), focusedPanel);
  assert.equal(selectMcpPanel([hidden]), null);
  assert.equal(selectMcpPanel([hidden, { ...focusedPanel, tabId: null }]), null);
  assert.equal(selectMcpPanel([focusedPanel, { ...hidden, focused: true }]), null);
  assert.equal(selectMcpPanel([]), null);
  assert.equal(selectMcpPanel(null), null);
  assert.equal(selectMcpPanel({}), null);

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
    const invalidRequest = { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    for (const body of [{ jsonrpc: '1.0', method: 'ping' }, { jsonrpc: '2.0', method: 1 }, { jsonrpc: '2.0' }, { id: 5 }]) {
      const invalid = await postMcp(bridge.port, body, { token: bridge.token });
      assert.deepEqual(invalid.json, invalidRequest, JSON.stringify(body));
    }
    const malformed = await postMcp(bridge.port, null, { token: bridge.token, rawBody: '{bad json' });
    assert.equal(malformed.status, 400);
    assert.deepEqual(malformed.json, {
      jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' },
    });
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
    quiet.send(JSON.stringify({ type: 'panel_state', tabId: 2, focused: false }));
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

test('takeStdioMessages recovers after complete and partial body skips for untrusted lengths and oversized frames', async (t) => {
  const limits = { bodyLimit: 16, headerLimit: 32 };
  const next = '{"id":1}';
  const pad = `X-Pad: ${'a'.repeat(32)}\r\n`;

  await t.test('untrusted complete', () => {
    const taken = takeStdioMessages(
      Buffer.from(`Content-Length: nope\r\n\r\nignored-body\n${next}\n`),
      limits,
    );
    assert.deepEqual(taken.errors, ['Request too large']);
    assert.deepEqual(taken.messages, [next]);
    assert.equal(taken.rest.length, 0);
    assert.equal(taken.skipBytes, 0);
    assert.equal(taken.skipUntilNewline, false);
  });

  await t.test('untrusted partial', () => {
    const taken = takeStdioMessages(
      Buffer.from('Content-Length: nope\r\n\r\nignored-without-newline'),
      limits,
    );
    assert.deepEqual(taken.errors, ['Request too large']);
    assert.deepEqual(taken.messages, []);
    assert.equal(taken.rest.length, 0);
    assert.equal(taken.skipBytes, 0);
    assert.equal(taken.skipUntilNewline, true);
  });

  await t.test('body at exact bodyLimit is delivered', () => {
    const exactBody = 'x'.repeat(16);
    const taken = takeStdioMessages(
      Buffer.from(`Content-Length: 16\r\n\r\n${exactBody}${next}\n`),
      limits,
    );
    assert.deepEqual(taken.errors, []);
    assert.deepEqual(taken.messages, [exactBody, next]);
    assert.equal(taken.rest.length, 0);
    assert.equal(taken.skipBytes, 0);
    assert.equal(taken.skipUntilNewline, false);
  });

  await t.test('body at bodyLimit + 1 is rejected', () => {
    const taken = takeStdioMessages(
      Buffer.from(`Content-Length: 17\r\n\r\n${'x'.repeat(17)}${next}\n`),
      limits,
    );
    assert.deepEqual(taken.errors, ['Request too large']);
    assert.deepEqual(taken.messages, [next]);
    assert.equal(taken.rest.length, 0);
    assert.equal(taken.skipBytes, 0);
    assert.equal(taken.skipUntilNewline, false);
  });

  await t.test('oversized body complete', () => {
    const taken = takeStdioMessages(
      Buffer.from(`Content-Length: 20\r\n\r\n${'x'.repeat(20)}${next}\n`),
      limits,
    );
    assert.deepEqual(taken.errors, ['Request too large']);
    assert.deepEqual(taken.messages, [next]);
    assert.equal(taken.rest.length, 0);
    assert.equal(taken.skipBytes, 0);
    assert.equal(taken.skipUntilNewline, false);
  });

  await t.test('oversized body partial', () => {
    const taken = takeStdioMessages(
      Buffer.from(`Content-Length: 20\r\n\r\n${'x'.repeat(7)}`),
      limits,
    );
    assert.deepEqual(taken.errors, ['Request too large']);
    assert.deepEqual(taken.messages, []);
    assert.equal(taken.rest.length, 0);
    assert.equal(taken.skipBytes, 13);
    assert.equal(taken.skipUntilNewline, false);
  });

  await t.test('oversized header with trusted length complete', () => {
    const taken = takeStdioMessages(
      Buffer.from(`Content-Length: 10\r\n${pad}\r\n${'y'.repeat(10)}${next}\n`),
      limits,
    );
    assert.deepEqual(taken.errors, ['Header too large']);
    assert.deepEqual(taken.messages, [next]);
    assert.equal(taken.rest.length, 0);
    assert.equal(taken.skipBytes, 0);
    assert.equal(taken.skipUntilNewline, false);
  });

  await t.test('oversized header with trusted length partial', () => {
    const taken = takeStdioMessages(
      Buffer.from(`Content-Length: 10\r\n${pad}\r\n${'y'.repeat(4)}`),
      limits,
    );
    assert.deepEqual(taken.errors, ['Header too large']);
    assert.deepEqual(taken.messages, []);
    assert.equal(taken.rest.length, 0);
    assert.equal(taken.skipBytes, 6);
    assert.equal(taken.skipUntilNewline, false);
  });

  await t.test('oversized header with untrusted length complete', () => {
    const taken = takeStdioMessages(
      Buffer.from(`Content-Length: bad\r\n${pad}\r\nignored\n${next}\n`),
      limits,
    );
    assert.deepEqual(taken.errors, ['Header too large']);
    assert.deepEqual(taken.messages, [next]);
    assert.equal(taken.rest.length, 0);
    assert.equal(taken.skipBytes, 0);
    assert.equal(taken.skipUntilNewline, false);
  });

  await t.test('oversized header with untrusted length partial', () => {
    const taken = takeStdioMessages(
      Buffer.from(`Content-Length: bad\r\n${pad}\r\nstill-no-newline`),
      limits,
    );
    assert.deepEqual(taken.errors, ['Header too large']);
    assert.deepEqual(taken.messages, []);
    assert.equal(taken.rest.length, 0);
    assert.equal(taken.skipBytes, 0);
    assert.equal(taken.skipUntilNewline, true);
  });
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

test('stdio returns invalid request errors for malformed envelopes and non-object JSON', async () => {
  for (const input of [
    '{"jsonrpc":"1.0","method":"ping"}\n', '{"jsonrpc":"2.0","method":1}\n', '{"jsonrpc":"2.0"}\n', '{"id":5}\n',
    '42\n', 'null\n', '"hello"\n', 'true\n', '[{"jsonrpc":"2.0","id":1,"method":"ping"}]\n',
  ]) {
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
  const { promise: gate, resolve: releaseSlow } = Promise.withResolvers();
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
      if (!Object.hasOwn(message, 'id')) {
        return { jsonrpc: '2.0', id: null, error: { code: -32000, message: '브리지에 연결할 수 없습니다.' } };
      }
      return { jsonrpc: '2.0', id: message.id, result: {} };
    },
  });
  const deadline = Date.now() + 2000;
  while (!writes.some((message) => message.id === 2) && Date.now() < deadline) {
    await timersPromises.setTimeout(10);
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
    await timersPromises.setTimeout(20);
  }
  child.kill();
  assert.match(stdout, /"id":9/);
  assert.equal(stdout.includes('"id":null'), false);
});

test('stdio forwards the negotiated protocol version on every follow-up HTTP request', { timeout: 5000 }, async (t) => {
  const requests = [];
  const bridge = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const response = await handleMcpRpc(message, {});
    requests.push([message.method, req.headers['mcp-protocol-version']]);
    res.writeHead(response ? 200 : 202, { 'content-type': 'application/json' });
    res.end(response ? JSON.stringify(response) : undefined);
  });
  await new Promise((resolve) => bridge.listen(0, '127.0.0.1', resolve));
  const previousEnv = { AGY_BRIDGE_HOST: process.env.AGY_BRIDGE_HOST, AGY_BRIDGE_PORT: process.env.AGY_BRIDGE_PORT };
  process.env.AGY_BRIDGE_HOST = '127.0.0.1';
  process.env.AGY_BRIDGE_PORT = String(bridge.address().port);
  t.after(async () => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await new Promise((resolve) => bridge.close(resolve));
  });
  for (const [requested, negotiated] of [['2025-11-25', '2025-06-18'], ['2024-11-05', '2024-11-05']]) {
    const { promise, resolve } = Promise.withResolvers();
    const writes = [];
    await runMcpStdio({
      token: 'secret',
      input: (async function* () {
        yield `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: requested } })}\n`;
        assert.equal((await promise).result.protocolVersion, negotiated);
        yield '{"jsonrpc":"2.0","method":"notifications/initialized"}\n{"jsonrpc":"2.0","id":2,"method":"ping"}\n';
      })(),
      write: (response) => {
        writes.push(response);
        if (response.id === 1) resolve(response);
      },
    });
    assert.deepEqual(writes.find((response) => response.id === 2)?.result, {});
    assert.deepEqual(requests.splice(0).sort(), [
      ['initialize', undefined],
      ['notifications/initialized', negotiated],
      ['ping', negotiated],
    ]);
  }
});

test('the extension receives the shared message contract in bridge status replies', async (t) => {
  t.mock.method(grokBackend, 'checkStatus', async () => ({ installed: true, loggedIn: true }));
  const bridge = await startBridge(0, '127.0.0.1');
  const client = new BridgeClient({ port: bridge.port, token: bridge.token, statusTimeoutMs: 2000 });
  t.after(async () => {
    client.resetSocket();
    await new Promise((resolve) => bridge.server.close(resolve));
  });

  const ready = await client.checkStatus({ backend: 'grok' });
  assert.equal(ready.loggedIn, true);
  const invalid = await client.checkStatus({ backend: 'unknown' });
  assert.equal(invalid.loggedIn, false);
  assert.equal(invalid.reason, 'exited');

  for (const reply of [ready, invalid]) {
    assert.match(reply.messageContract, /^bridge-messages-[1-9]\d*$/);
    assert.equal(reply.messageContract, MESSAGE_CONTRACT_ID);
  }
});

test('HTTP MCP accepts negotiated and omitted versions but rejects unsupported headers', async (t) => {
  const bridge = await startBridge(0);
  t.after(() => new Promise((resolve) => bridge.server.close(resolve)));
  const token = bridge.token;
  const send = (method, id, options, params) => postMcp(bridge.port, { jsonrpc: '2.0', method, id, params }, { token, ...options });
  const init = await send('initialize', 1, {}, { protocolVersion: '2025-03-26' });
  assert.equal(init.status, 200);
  const protocolVersion = init.json.result.protocolVersion;
  assert.equal(protocolVersion, '2025-03-26');
  assert.equal((await send('notifications/initialized', undefined, { protocolVersion })).status, 202);
  assert.equal((await send('ping', 2, { protocolVersion })).status, 200);
  assert.equal((await send('ping', 3, {})).status, 200);
  for (const unsupported of ['2025-11-25', '']) {
    const response = await send('ping', 4, { protocolVersion: unsupported });
    assert.equal(response.status, 400);
    assert.equal(response.json.error.code, -32600);
  }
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
      await timersPromises.setTimeout(20);
    }
    const response = JSON.parse(stdout.split('\n')[0]);
    assert.equal(response.id, 1);
    assert.equal(response.result.serverInfo.name, 'skunk-browser-use');
    assert.match(response.result.instructions, /run_shortcut/);
    assert.equal(response.result.capabilities.prompts.listChanged, false);
    assert.equal(response.result.capabilities.tools.listChanged, false);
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
  noteMcpPanel(ws, { tabId: 4, focused: true });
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

test('only expired execution requests send a timeout to their owning panel', async (t) => {
  resetMcpHub();
  setMcpTimeouts({ run_goal: 20, run_shortcut: 20, get_run_history: 20 });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ws = { readyState: 1, sent: [], send(text) { this.sent.push(JSON.parse(text)); } };
  const other = { readyState: 1, sent: [], send(text) { this.sent.push(JSON.parse(text)); } };
  noteMcpPanel(other, { tabId: 2, focused: false });
  noteMcpPanel(ws, { tabId: 1, focused: true });
  try {
    for (const name of ['run_goal', 'run_shortcut']) {
      const outcome = dispatchMcpTool(name, {});
      const request = ws.sent.at(-1);
      t.mock.timers.tick(20);
      assert.equal((await outcome).error, MCP_TIMEOUT_ERROR);
      assert.deepEqual(ws.sent.at(-1), { type: 'mcp_timeout', id: request.id });
      completeMcpResult({ id: request.id, ok: false, error: 'stopped' }, ws);
    }
    const read = dispatchMcpTool('get_run_history', {});
    const request = ws.sent.at(-1);
    t.mock.timers.tick(20);
    assert.equal((await read).error, MCP_TIMEOUT_ERROR);
    assert.equal(ws.sent.at(-1), request);
    assert.deepEqual(other.sent, []);
  } finally {
    resetMcpHub();
    t.mock.timers.reset();
  }
});

test('MCP request and stop deadlines do not keep a process alive', () => {
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { dispatchMcpTool, noteMcpPanel } from ${JSON.stringify(new URL('../bridge/mcp/mcp-hub.js', import.meta.url).href)};

    noteMcpPanel({
      readyState: 1,
      send(raw) {
        const request = JSON.parse(raw);
        console.log(request.tool ?? request.type);
      },
    }, { tabId: 1, focused: true });
    const controller = new AbortController();
    void dispatchMcpTool('run_goal', {}, { signal: controller.signal });
    controller.abort();
    void dispatchMcpTool('get_run_history', {});
  `], { encoding: 'utf8', timeout: 4000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(child.stdout.trim().split(/\r?\n/), ['run_goal', 'mcp_timeout', 'get_run_history']);
});

test('HTTP /mcp closes a connection when the request body stalls', { timeout: 3000 }, async (t) => {
  const { server, port, token } = await startBridge(0, '127.0.0.1');
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const parsed = once(server, 'request');
  const disconnected = Promise.withResolvers();
  const response = new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/mcp',
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-length': 40 },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (part) => { text += part; });
      res.on('end', () => resolve({ status: res.statusCode, connection: res.headers.connection, text }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.once('socket', (socket) => socket.once('close', disconnected.resolve));
    req.write('{');
  });
  await parsed;
  t.mock.timers.tick(60_000);
  const { status, connection, text } = await response;
  assert.equal(status, 408);
  assert.equal(connection, 'close');
  assert.equal(JSON.parse(text).error.code, -32700);
  await disconnected.promise;
});

test('HTTP /mcp returns 413 JSON-RPC error when body exceeds 64KiB limit', async () => {
  resetMcpHub();
  const bridge = await startBridge(0, '127.0.0.1');
  try {
    const oversized = await postMcp(bridge.port, {
      jsonrpc: '2.0',
      id: 1,
      method: 'ping',
      params: { pad: 'x'.repeat(70000) },
    }, { token: bridge.token });
    assert.equal(oversized.status, 413);
    assert.equal(oversized.headers.connection, 'close');
    assert.deepEqual(oversized.json, {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: '요청 본문이 65536바이트 상한을 초과했습니다.' },
    });
  } finally {
    resetMcpHub();
    for (const client of wss.clients) client.close();
    await new Promise((resolve) => bridge.server.close(resolve));
  }
});

test('HTTP and stdio /mcp accept max allowed 50-field multi-byte resultSchema with 500-char goal', async () => {
  resetMcpHub();
  const bridge = await startBridge(0, '127.0.0.1');
  const fields = {};
  for (let i = 0; i < 50; i += 1) {
    const prefix = `필드${String(i).padStart(2, '0')}_`;
    fields[prefix + '가'.repeat(100 - prefix.length)] = { type: 'string', required: false };
  }
  const request = {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'run_goal',
      arguments: {
        goal: '목표'.repeat(250),
        allowedHosts: ['example.com', 'sub.example.org'],
        resultSchema: { fields },
      },
    },
  };
  assert.ok(Buffer.byteLength(JSON.stringify(request), 'utf8') > 16384);
  try {
    const panel = await openPanel(bridge.port, bridge.token);
    panel.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.type === 'mcp_request') {
        panel.send(JSON.stringify({
          type: 'mcp_result',
          id: msg.id,
          ok: true,
          result: { content: [{ type: 'text', text: 'ok' }] },
        }));
      }
    });

    const httpRes = await postMcp(bridge.port, request, { token: bridge.token });
    assert.equal(httpRes.status, 200);
    assert.equal(httpRes.json.result.isError, false);
    assert.match(httpRes.json.result.content[0].text, /ok/);

    const prevHost = process.env.AGY_BRIDGE_HOST;
    const prevPort = process.env.AGY_BRIDGE_PORT;
    process.env.AGY_BRIDGE_HOST = '127.0.0.1';
    process.env.AGY_BRIDGE_PORT = String(bridge.port);
    try {
      const stdioRes = await postRpc(bridge.token, { ...request, id: 2 });
      assert.equal(stdioRes.result.isError, false);
      assert.match(stdioRes.result.content[0].text, /ok/);
    } finally {
      if (prevHost === undefined) delete process.env.AGY_BRIDGE_HOST;
      else process.env.AGY_BRIDGE_HOST = prevHost;
      if (prevPort === undefined) delete process.env.AGY_BRIDGE_PORT;
      else process.env.AGY_BRIDGE_PORT = prevPort;
    }
  } finally {
    resetMcpHub();
    for (const client of wss.clients) client.close();
    await new Promise((resolve) => bridge.server.close(resolve));
  }
});

test('MCP validates required goals, budgets, hostnames, and cancellation ids strictly', async () => {
  for (const name of ['run_goal', 'run_shortcut']) {
    for (const args of [undefined, null, {}, [], 'goal']) {
      assert.equal(validateToolArguments(name, args).ok, false);
    }
  }
  for (const goal of ['', ' ', 'x'.repeat(501), 1, null]) {
    assert.equal(validateToolArguments('run_goal', { goal }).ok, false);
  }
  for (const key of ['maxSteps', 'maxTokens']) {
    for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Infinity, '2', null]) {
      assert.equal(validateToolArguments('run_goal', { goal: 'read', [key]: value }).ok, false);
    }
  }
  for (const host of ['*.example.com', 'example.com.', 'https://example.com', 'example.com/path', 'user@example.com', 'example.com:443', 'example.com?x', ' example.com', 'example.com\\evil']) {
    assert.equal(validateToolArguments('run_goal', { goal: 'read', allowedHosts: [host] }).ok, false, host);
  }
  assert.equal(validateToolArguments('run_goal', { goal: 'read', allowedHosts: null }).ok, false);
  assert.equal(validateToolArguments('run_goal', { goal: 'read', scope: 'full' }).ok, false);
  assert.deepEqual(validateToolArguments('run_goal', { goal: ' read ', allowedHosts: ['EXAMPLE.com', 'example.com'], maxSteps: 1, maxTokens: Number.MAX_SAFE_INTEGER }).args, {
    goal: 'read', allowedHosts: ['example.com'], maxSteps: 1, maxTokens: Number.MAX_SAFE_INTEGER,
  });
  assert.equal(validateToolArguments('run_goal', { goal: 'x'.repeat(500) }).ok, true);
  assert.equal(validateToolArguments('run_goal', { goal: 'read', resultSchema: { fields: {} } }).ok, false);
  assert.equal(validateToolArguments('run_goal', { goal: 'read', resultSchema: { fields: { x: { type: 'date' } } } }).ok, false);
  assert.deepEqual(validateToolArguments('run_goal', {
    goal: 'read',
    resultSchema: { fields: { title: { type: 'string', required: true }, count: { type: 'number' } } },
  }).args.resultSchema, {
    fields: { title: { type: 'string', required: true }, count: { type: 'number', required: false } },
  });
  for (const runId of ['', ' ', 'x'.repeat(101), null, 1]) {
    assert.equal(validateToolArguments('cancel_run', { runId }).ok, false);
  }
  assert.deepEqual(validateToolArguments('cancel_run').args, {});
  assert.equal(validateToolArguments('get_run_status', { query: 'private' }).ok, false);
  let called = false;
  assert.equal(await handleMcpRpc({
    jsonrpc: '2.0', method: 'tools/call', params: { name: 'cancel_run', arguments: {} },
  }, { callTool: () => { called = true; } }), null);
  assert.equal(called, false);
});

test('MCP preserves null arguments and nullable history filters for existing clients', async () => {
  for (const name of ['get_run_history', 'observe_current_tab', 'get_run_status', 'cancel_run']) {
    let dispatched = false;
    const response = await handleMcpRpc({
      jsonrpc: '2.0', id: name, method: 'tools/call', params: { name, arguments: null },
    }, {
      callTool: async (tool, args) => {
        dispatched = true;
        assert.equal(tool, name);
        assert.deepEqual(args, {});
        return { ok: true, result: { status: 'not_running' } };
      },
    });
    assert.equal(dispatched, true, name);
    assert.equal(response.result.isError, false);
  }
  assert.deepEqual(validateToolArguments('get_run_history', { query: null, threadId: null, limit: null }), { ok: true, args: {} });
  assert.equal(validateToolArguments('get_run_history', { query: 1 }).ok, false);
});

test('MCP progress requires a token and stays owned by its pending panel request', async () => {
  resetMcpHub();
  const ws = { readyState: 1, send(text) { this.request = JSON.parse(text); } };
  const other = { readyState: 1, send() {} };
  noteMcpPanel(ws, { tabId: 1, focused: true });
  const progress = [];
  const status = { running: true, runId: 'run-1', step: 2, statusText: 'running', startedAt: 10 };
  const result = handleMcpRpc({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'run_goal', arguments: { goal: 'read' }, _meta: { progressToken: 0 } },
  }, { callTool: dispatchMcpTool, onProgress: (message) => progress.push(message) });
  const id = ws.request.id;
  assert.equal(forwardMcpProgress({ id, status }, other), false);
  assert.equal(forwardMcpProgress({ id, status: { ...status, statusText: 'private page content' } }, ws), false);
  assert.equal(forwardMcpProgress({ id, status: { ...status, step: Infinity } }, ws), false);
  assert.equal(forwardMcpProgress({ id, status: { ...status, goal: 'private goal' } }, ws), true);
  assert.deepEqual(progress, [{
    jsonrpc: '2.0', method: 'notifications/progress',
    params: { progressToken: 0, progress: 0, message: 'running', _meta: { step: 2 } },
  }]);
  completeMcpResult({ id, ok: true, result: { outcome: 'done' } }, ws);
  assert.equal((await result).result.isError, false);
  assert.equal(forwardMcpProgress({ id, status }, ws), false);
  for (const token of [undefined, '']) {
    const messages = [];
    await handleMcpRpc({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'run_shortcut', arguments: { command: '/read' }, _meta: { progressToken: token } },
    }, {
      onProgress: (message) => messages.push(message),
      callTool: async (name, args, context) => {
        context.onProgress?.(status);
        return { ok: true, result: {} };
      },
    });
    assert.equal(messages.length, token === undefined ? 0 : 1);
  }
  resetMcpHub();
});

test('goal restrictions survive omitted metadata and validate all result actions', async () => {
  const bridge = await startBridge(0);
  let action = { action: 'snapshot' };
  const seen = [];
  let calls = 0;
  setSessionFactory((msg) => ({
    runId: msg.runId, scope: msg.scope, mcpAllowedHosts: msg.mcpAllowedHosts,
    async start() {},
    async ask(query) {
      calls += 1;
      seen.push({ scope: query.scope, screenToModel: query.screenToModel, allowedHosts: query.mcpAllowedHosts, siteTools: query.siteTools });
      return { action, attempt: 1 };
    },
    async close() {},
  }));
  const ws = await openSocket(bridge.port, bridge.token);
  let nextId = 0;
  const query = async (extra = {}) => {
    const result = onceMessage(ws, 'action_result');
    ws.send(JSON.stringify({
      type: 'query_action', id: `goal-${++nextId}`, runId: 'restricted',
      step: nextId, scope: 'full', screenToModel: true,
      goal: 'read', url: 'https://example.com/start', interactiveElements: [], siteTools: ['add_to_cart'], ...extra,
    }));
    return result;
  };
  try {
    const callsWithoutRunId = calls;
    const missingRunId = await query({ runId: undefined, mcpGoal: true, allowedHosts: ['example.com'] });
    assert.equal(missingRunId.success, false);
    assert.match(missingRunId.error, /runId is required/);
    assert.equal(calls, callsWithoutRunId);
    assert.equal((await query({ mcp: true, mcpGoal: true, allowedHosts: [] })).success, true);
    assert.equal((await query({ runId: undefined })).success, false);
    assert.equal(calls, callsWithoutRunId + 1);
    for (const name of ['navigate', 'new_tab', 'switch_tab', 'close_tab', 'history']) {
      action = { action: name, url: 'https://example.com/next', go: 'back' };
      const result = await query();
      assert.equal(result.success, false, name);
      assert.match(result.error, /current tab/);
    }
    action = { action: 'batch', actions: [{ action: 'click', ref: 1 }, { action: 'navigate', url: 'https://example.com' }] };
    assert.equal((await query({ mcpGoal: false, allowedHosts: ['example.com'] })).success, false);
    assert.ok(seen.every((item) => item.allowedHosts?.length === 0 && item.siteTools === undefined));
    action = { action: 'done' };
    const callsBefore = calls;
    assert.equal((await query({ screenshot: 'private screenshot' })).success, false);
    assert.equal(calls, callsBefore);
    const local = onceMessage(ws, 'local_result');
    ws.send(JSON.stringify({ type: 'local_action', id: 'local', runId: 'restricted', scope: 'full', action: { action: 'shell', command: 'echo forbidden' } }));
    assert.equal((await local).success, false);
    assert.equal(seen.every((item) => item.scope === 'browser' && item.screenToModel === false), true);
    action = { action: 'navigate', url: 'https://EXAMPLE.com/next' };
    assert.equal((await query({ runId: 'allowed', mcpGoal: true, allowedHosts: ['EXAMPLE.com'] })).success, true);
    assert.deepEqual(seen.at(-1).allowedHosts, ['example.com']);
    for (const url of ['https://evil.test', 'https://sub.example.com', 'https://example.com.evil.test', 'file:///tmp/x', 'javascript:alert(1)', '/relative', 'https://user:password@example.com']) {
      action = { action: 'navigate', url };
      assert.equal((await query({ runId: 'allowed' })).success, false, url);
    }
    action = { action: 'batch', actions: [{ action: 'click', ref: 1 }, { action: 'batch', actions: [{ action: 'new_tab', url: 'https://evil.test' }] }] };
    assert.equal((await query({ runId: 'allowed' })).success, false);
    for (const name of ['shell', 'read_file', 'write_file', 'list_dir', 'system_info', 'screenshot', 'save_pdf', 'upload', 'javascript', 'list_tools', 'call_tool']) {
      action = { action: 'batch', actions: [{ action: name }] };
      assert.equal((await query({ runId: 'allowed' })).success, false, name);
    }
    action = { action: 'history', go: 'back', url: 'https://example.com' };
    assert.equal((await query({ runId: 'allowed' })).success, false);
    action = { action: 'history', go: 'reload' };
    assert.equal((await query({ runId: 'allowed', url: 'https://example.com/start?view=next#result' })).success, true);
    action = { action: 'history', go: 'RELOAD' };
    const credentialedReload = await query({ runId: 'allowed', url: 'https://user:password@example.com/start?view=next#result' });
    assert.equal(credentialedReload.success, false);
    assert.match(credentialedReload.error, /outside allowedHosts/);
    action = { action: 'new_tab', url: 'http://example.com:8080/path' };
    assert.equal((await query({ runId: 'allowed' })).success, true);
  } finally {
    resetSessionFactory();
    await closeAllSessions();
    ws.close();
    for (const client of wss.clients) client.close();
    await new Promise((resolve) => bridge.server.close(resolve));
  }
});

test('HTTP run status and cancellation follow the owning panel across focus changes', async () => {
  resetMcpHub();
  const bridge = await startBridge(0);
  const panel = await openPanel(bridge.port, bridge.token);
  const other = await openPanel(bridge.port, bridge.token, { tabId: 2, active: false });
  const events = [];
  const { promise: progressed, resolve: receiveProgress } = Promise.withResolvers();
  let runRequest;
  let stopped = false;
  panel.on('message', (data) => {
    const request = JSON.parse(data.toString());
    if (request.type !== 'mcp_request') return;
    if (request.tool === 'run_goal') {
      runRequest = request;
      panel.send(JSON.stringify({
        type: 'mcp_progress', id: request.id,
        status: { running: true, runId: 'live-run', step: 0, statusText: 'starting', startedAt: 10 },
      }));
      return;
    }
    const result = request.tool === 'get_run_status'
      ? { running: true, runId: 'live-run', step: 0, statusText: 'starting', startedAt: 10 }
      : { status: request.args.runId === 'other-run' ? 'not_running' : 'stopped' };
    if (request.tool === 'cancel_run' && request.args.runId !== 'other-run') stopped = true;
    panel.send(JSON.stringify({ type: 'mcp_result', id: request.id, ok: true, result }));
  });
  try {
    let complete = false;
    const run = postMcp(bridge.port, {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'run_goal', arguments: { goal: 'read' }, _meta: { progressToken: 'live' } },
    }, {
      token: bridge.token, accept: 'application/json, text/event-stream',
      onEvent: (event) => { events.push(event); if (event.method) receiveProgress(); },
    }).then((result) => { complete = true; return result; });
    await progressed;
    assert.equal(complete, false);
    assert.equal(events[0].params.progressToken, 'live');
    const ownerAck = onceMessage(panel, 'panel_state_ok');
    panel.send(JSON.stringify({ type: 'panel_state', tabId: 1, focused: false }));
    await ownerAck;
    const otherAck = onceMessage(other, 'panel_state_ok');
    other.send(JSON.stringify({ type: 'panel_state', tabId: 2, focused: true }));
    await otherAck;
    assert.match((await dispatchMcpTool('run_shortcut', { command: '/other' })).error, /진행 중/);
    const observationRequest = onceMessage(other, 'mcp_request');
    const observation = dispatchMcpTool('observe_current_tab', {});
    const observationMsg = await observationRequest;
    assert.equal(observationMsg.tool, 'observe_current_tab');
    other.send(JSON.stringify({ type: 'mcp_result', id: observationMsg.id, ok: true, result: { title: 'Other window' } }));
    assert.equal((await observation).result.title, 'Other window');
    const status = await postMcp(bridge.port, {
      jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_run_status', arguments: {} },
    }, { token: bridge.token });
    assert.deepEqual(Object.keys(JSON.parse(status.json.result.content[0].text)), ['running', 'runId', 'step', 'statusText', 'startedAt']);
    assert.equal(JSON.parse(status.json.result.content[0].text).runId, 'live-run');
    const notification = await postMcp(bridge.port, {
      jsonrpc: '2.0', method: 'tools/call', params: { name: 'cancel_run', arguments: {} },
    }, { token: bridge.token, accept: 'text/event-stream' });
    assert.equal(notification.status, 202);
    assert.equal(stopped, false);
    const mismatch = await postMcp(bridge.port, {
      jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'cancel_run', arguments: { runId: 'other-run' } },
    }, { token: bridge.token });
    assert.equal(JSON.parse(mismatch.json.result.content[0].text).status, 'not_running');
    assert.equal(stopped, false);
    const cancel = await postMcp(bridge.port, {
      jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'cancel_run', arguments: { runId: 'live-run' } },
    }, { token: bridge.token });
    assert.equal(cancel.json.result.isError, false);
    assert.equal(stopped, true);
    assert.equal(complete, false);
    panel.send(JSON.stringify({ type: 'mcp_result', id: runRequest.id, ok: true, result: { outcome: 'stopped' } }));
    const response = await run;
    assert.equal(response.headers['content-type'], 'text/event-stream');
    assert.equal(events.length, 2);
    assert.equal(events[1].id, 1);
    assert.equal(JSON.parse(events[1].result.content[0].text).outcome, 'stopped');

    const nextRequest = onceMessage(other, 'mcp_request');
    const next = dispatchMcpTool('run_goal', { goal: 'next' });
    const nextId = (await nextRequest).id;
    const nextStatus = onceMessage(other, 'mcp_request');
    const reading = dispatchMcpTool('get_run_status', {});
    assert.equal((await nextStatus).tool, 'get_run_status');
    other.close();
    assert.equal((await next).error, MCP_PANEL_CLOSED_ERROR);
    assert.equal((await reading).error, MCP_PANEL_CLOSED_ERROR);
    assert.deepEqual(await dispatchMcpTool('cancel_run', { runId: 'live-run' }), {
      ok: true, result: { status: 'not_running' },
    });
    const recovered = await openPanel(bridge.port, bridge.token, { tabId: 2, active: true });
    const recoveredAck = onceMessage(recovered, 'panel_state_ok');
    recovered.send(JSON.stringify({ type: 'mcp_result', id: nextId, ok: true, result: { stale: true } }));
    recovered.send(JSON.stringify({ type: 'panel_state', tabId: 2, focused: true }));
    await recoveredAck;
    const freshRequest = onceMessage(recovered, 'mcp_request');
    const fresh = dispatchMcpTool('run_goal', { goal: 'fresh' });
    recovered.send(JSON.stringify({ type: 'mcp_result', id: (await freshRequest).id, ok: true }));
    assert.equal((await fresh).ok, true);
  } finally {
    resetMcpHub();
    panel.close();
    for (const client of wss.clients) client.close();
    await new Promise((resolve) => bridge.server.close(resolve));
  }
});

function cancellationRun(id, name = 'run_goal') {
  return {
    jsonrpc: '2.0', id, method: 'tools/call',
    params: { name, arguments: name === 'run_goal' ? { goal: 'read' } : { command: '/read' }, _meta: { progressToken: 'p' } },
  };
}

function cancellationNotice(requestId) {
  return { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } };
}

async function openCancellationBridge(t) {
  resetMcpHub();
  const bridge = await startBridge(0);
  t.after(async () => {
    resetMcpHub();
    for (const client of wss.clients) client.terminate();
    bridge.server.closeAllConnections();
    await new Promise((resolve) => bridge.server.close(resolve));
  });
  const panel = await openPanel(bridge.port, bridge.token);
  const stops = [];
  panel.on('message', (data) => {
    const msg = JSON.parse(data.toString());
    if (msg.type === 'mcp_timeout') stops.push(msg.id);
  });
  return { bridge, panel, stops };
}

function reportCancellationProgress(panel, id, step) {
  panel.send(JSON.stringify({
    type: 'mcp_progress', id,
    status: { running: true, runId: 'live', step, statusText: 'running', startedAt: 10 },
  }));
}

function confirmCancellation(panel, id) {
  panel.send(JSON.stringify({ type: 'mcp_result', id, ok: true, result: { outcome: 'stopped' } }));
}

test('stdio cancellation closes stalled read HTTP requests and allows immediate ID reuse', { timeout: 5000 }, async (t) => {
  const reads = new Map(['observe_current_tab', 'get_run_history'].map((name) => [
    name, { started: Promise.withResolvers(), closed: Promise.withResolvers() },
  ]));
  const proxy = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const message = JSON.parse(Buffer.concat(chunks));
    const read = reads.get(message.params?.name);
    if (read) {
      res.once('close', read.closed.resolve);
      read.started.resolve();
    } else {
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }));
    }
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const oldPort = process.env.AGY_BRIDGE_PORT;
  const oldHost = process.env.AGY_BRIDGE_HOST;
  process.env.AGY_BRIDGE_PORT = String(proxy.address().port);
  process.env.AGY_BRIDGE_HOST = '127.0.0.1';
  t.after(async () => {
    if (oldPort === undefined) delete process.env.AGY_BRIDGE_PORT; else process.env.AGY_BRIDGE_PORT = oldPort;
    if (oldHost === undefined) delete process.env.AGY_BRIDGE_HOST; else process.env.AGY_BRIDGE_HOST = oldHost;
    proxy.closeAllConnections();
    await new Promise((resolve) => proxy.close(resolve));
  });
  const writes = [];
  await runMcpStdio({
    token: 't',
    input: (async function* () {
      let id = 0;
      for (const [name, read] of reads) {
        id += 1;
        yield `${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name } })}\n`;
        await read.started.promise;
        yield `${JSON.stringify(cancellationNotice(id))}\n${JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' })}\n`;
        await read.closed.promise;
      }
    })(),
    write: (message) => writes.push(message),
  });
  assert.deepEqual(writes.sort((a, b) => a.id - b.id), [1, 2].map((id) => ({ jsonrpc: '2.0', id, result: {} })));
});

test('cancel_run without an owner reports not_running and a failed send evicts the panel', async (t) => {
  resetMcpHub();
  t.after(resetMcpHub);
  const notRunning = { ok: true, result: { status: 'not_running' } };
  assert.deepEqual(await dispatchMcpTool('cancel_run', {}), notRunning);
  for (const asynchronous of [false, true]) {
    let terminated = false;
    const broken = {
      readyState: WebSocket.OPEN,
      send(_text, callback) {
        const error = new Error('socket send failed');
        if (asynchronous) queueMicrotask(() => callback(error));
        else throw error;
      },
      terminate() { terminated = true; },
    };
    noteMcpPanel(broken, { tabId: 1, focused: true });
    assert.deepEqual(await dispatchMcpTool('run_goal', { goal: 'read' }), { ok: false, error: MCP_PANEL_CLOSED_ERROR });
    assert.equal(terminated, true);
    assert.deepEqual(await dispatchMcpTool('cancel_run', {}), notRunning);
    assert.deepEqual(await dispatchMcpTool('run_goal', { goal: 'read again' }), { ok: false, error: MCP_NO_PANEL_ERROR });
  }
});

test('MCP ends an SSE response if writing the result throws after headers are sent', { timeout: 5000 }, async (t) => {
  const { bridge } = await openCancellationBridge(t);
  let headersSentAtFailure = false;
  bridge.server.prependOnceListener('request', (_req, res) => {
    res.write = () => {
      headersSentAtFailure = res.headersSent;
      throw new Error('SSE write failed');
    };
  });
  const response = await postMcp(bridge.port, {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'cancel_run' },
  }, { token: bridge.token, accept: 'text/event-stream' });
  assert.equal(headersSentAtFailure, true);
  assert.equal(response.status, 200);
  assert.equal(response.headers['content-type'], 'text/event-stream');
  assert.equal(response.text, '');
});

test('stop skips its acknowledgement if the socket closes while the session is closing', { timeout: 5000 }, async (t) => {
  const { panel } = await openCancellationBridge(t);
  const serverSocket = [...wss.clients][0];
  const closing = Promise.withResolvers();
  const finishClose = Promise.withResolvers();
  let session;
  setSessionFactory((msg) => {
    session = {
      runId: msg.runId,
      async start() {},
      async ask() { return { action: { action: 'done' }, attempt: 1 }; },
      async close() { closing.resolve(); await finishClose.promise; },
    };
    return session;
  });
  t.after(() => {
    finishClose.resolve();
    resetSessionFactory();
  });
  const result = onceMessage(panel, 'action_result');
  panel.send(JSON.stringify({
    type: 'query_action', id: 'query', runId: 'closing', step: 1,
    goal: 'read', url: 'https://example.com/', interactiveElements: [],
  }));
  assert.equal((await result).success, true);
  const send = t.mock.method(serverSocket, 'send', () => { throw new Error('socket write failed'); });
  session.onDiscardedUsage({ totalTokens: 1 }, 'closing', 1, 'query');
  assert.equal(send.mock.callCount(), 1);

  panel.send(JSON.stringify({ type: 'stop', id: 'stop' }));
  await closing.promise;
  const closed = new Promise((resolve) => serverSocket.once('close', resolve));
  panel.terminate();
  await closed;
  finishClose.resolve();
  await enqueueMessage(serverSocket, () => {});
  session.onDiscardedUsage({ totalTokens: 1 }, 'closing', 1, 'query');
  assert.equal(send.mock.callCount(), 1);
});

test('HTTP standard cancellation releases a pending read without waiting for its panel result', { timeout: 5000 }, async (t) => {
  const { bridge, panel, stops } = await openCancellationBridge(t);
  const init = await postMcp(bridge.port, { jsonrpc: '2.0', id: 0, method: 'initialize' }, { token: bridge.token });
  const send = (message) => postMcp(bridge.port, message, { token: bridge.token, sessionId: init.headers['mcp-session-id'] });
  const read = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_run_history' } };
  const requested = onceMessage(panel, 'mcp_request');
  const pending = send(read);
  await requested;
  assert.equal((await send(read)).json.error.code, -32600);
  assert.equal((await send(cancellationNotice(1))).status, 202);
  const cancelled = await pending;
  assert.equal(cancelled.status, 202);
  assert.equal(cancelled.text, '');
  assert.deepEqual((await send({ jsonrpc: '2.0', id: 1, method: 'ping' })).json, {
    jsonrpc: '2.0', id: 1, result: {},
  });
  assert.deepEqual(stops, []);
});

test('HTTP standard cancellation matches the session and typed request ID, then waits for panel confirmation', { timeout: 5000 }, async (t) => {
  const { bridge, panel, stops } = await openCancellationBridge(t);
  const send = (message, options) => postMcp(bridge.port, message, { token: bridge.token, ...options });
  const init = async () => {
    const response = await send({ jsonrpc: '2.0', id: 0, method: 'initialize' });
    assert.equal(response.status, 200);
    assert.ok(response.headers['mcp-session-id']);
    return response.headers['mcp-session-id'];
  };
  const sessionId = await init();
  const otherSession = await init();
  assert.notEqual(sessionId, otherSession);
  const events = [];
  const progress = Promise.withResolvers();
  const requested = onceMessage(panel, 'mcp_request');
  const run = send(cancellationRun(7), {
    sessionId, accept: 'text/event-stream',
    onEvent: (event) => { events.push(event); progress.resolve(); },
  });
  const { id } = await requested;
  reportCancellationProgress(panel, id, 0);
  await progress.promise;
  const other = await send(cancellationRun(7), { sessionId: otherSession });
  assert.match(other.json.result.content[0].text, /진행 중/);
  assert.equal((await send(cancellationRun(7), { sessionId })).status, 400);
  assert.equal((await send(cancellationNotice('7'), { sessionId })).status, 202);
  assert.equal((await send(cancellationNotice(7), { sessionId: otherSession })).status, 202);
  assert.equal((await send(cancellationNotice(7))).status, 202);
  assert.equal((await send({ ...cancellationNotice(7), id: 8 }, { sessionId })).json.error.code, -32601);
  assert.equal((await send(cancellationNotice(7), { sessionId: `0${sessionId}` })).status, 404);
  assert.deepEqual(stops, []);

  const stop = onceMessage(panel, 'mcp_timeout');
  assert.equal((await send(cancellationNotice(7), { sessionId })).status, 202);
  assert.equal((await stop).id, id);
  reportCancellationProgress(panel, id, 1);
  assert.equal((await send(cancellationNotice(7), { sessionId })).status, 202);
  assert.equal((await send(cancellationRun(9), { sessionId })).json.result.content[0].text, MCP_RUN_STOP_PENDING_ERROR);
  assert.equal((await run).status, 200);
  assert.deepEqual(events.map((event) => event.method), ['notifications/progress']);
  confirmCancellation(panel, id);
  const ack = onceMessage(panel, 'panel_state_ok');
  panel.send(JSON.stringify({ type: 'panel_state', tabId: 1, focused: true }));
  await ack;

  const nextRequested = onceMessage(panel, 'mcp_request');
  const next = send(cancellationRun(10, 'run_shortcut'), { sessionId });
  const nextId = (await nextRequested).id;
  await send(cancellationNotice(7), { sessionId });
  const nextStop = onceMessage(panel, 'mcp_timeout');
  await send(cancellationNotice(10), { sessionId });
  assert.equal((await nextStop).id, nextId);
  assert.equal((await next).text, '');
  confirmCancellation(panel, nextId);
  assert.deepEqual(stops, [id, nextId]);
});

test('HTTP disconnect alone leaves the execution running and explicitly cancellable', { timeout: 5000 }, async (t) => {
  const { bridge, panel, stops } = await openCancellationBridge(t);
  const send = (message, options) => postMcp(bridge.port, message, { token: bridge.token, ...options });
  const init = await send({ jsonrpc: '2.0', id: 0, method: 'initialize' });
  const sessionId = init.headers['mcp-session-id'];
  const disconnected = new AbortController();
  const requested = onceMessage(panel, 'mcp_request');
  const run = assert.rejects(send(cancellationRun(1), { sessionId, signal: disconnected.signal }), { code: 'ABORT_ERR' });
  const { id } = await requested;
  disconnected.abort();
  await run;
  assert.match((await send(cancellationRun(2), { sessionId })).json.result.content[0].text, /진행 중/);
  assert.deepEqual(stops, []);
  const stop = onceMessage(panel, 'mcp_timeout');
  await send(cancellationNotice(1), { sessionId });
  assert.equal((await stop).id, id);
  confirmCancellation(panel, id);
});

test('stdio standard cancellation reaches the owning execution without borrowing another stdio stream’s ID', { timeout: 5000 }, async (t) => {
  const { bridge, panel, stops } = await openCancellationBridge(t);
  const previousPort = process.env.AGY_BRIDGE_PORT;
  process.env.AGY_BRIDGE_PORT = String(bridge.port);
  t.after(() => {
    if (previousPort === undefined) delete process.env.AGY_BRIDGE_PORT;
    else process.env.AGY_BRIDGE_PORT = previousPort;
  });
  const frame = (message) => `${JSON.stringify(message)}\n`;
  const requested = onceMessage(panel, 'mcp_request');
  const writes = [];
  await runMcpStdio({
    token: bridge.token, write: (event) => writes.push(event),
    input: (async function* () {
      yield frame(cancellationRun(7, 'run_shortcut'));
      const { id } = await requested;
      const otherWrites = [];
      await runMcpStdio({
        token: bridge.token, write: (event) => otherWrites.push(event),
        input: (async function* () {
          yield frame(cancellationNotice(7)) + frame(cancellationRun(7));
        })(),
      });
      assert.match(otherWrites[0].result.content[0].text, /진행 중/);
      assert.deepEqual(stops, []);

      const stop = onceMessage(panel, 'mcp_timeout');
      yield frame(cancellationNotice(7));
      assert.equal((await stop).id, id);
      reportCancellationProgress(panel, id, 1);
      yield frame({ jsonrpc: '2.0', id: 8, method: 'ping' });
      confirmCancellation(panel, id);
    })(),
  });
  assert.deepEqual(writes, [{ jsonrpc: '2.0', id: 8, result: {} }]);
});

test('stdio does not dispatch an execution cancelled within the same input chunk', async () => {
  const calls = [];
  const writes = [];
  await runMcpStdio({
    token: 't',
    input: (async function* () {
      yield [cancellationRun(7), cancellationNotice(7), { jsonrpc: '2.0', id: 8, method: 'ping' }]
        .map(JSON.stringify).join('\n') + '\n';
    })(),
    post: async (message) => {
      calls.push(message.id);
      return { jsonrpc: '2.0', id: message.id, result: {} };
    },
    write: (message) => writes.push(message),
  });
  assert.deepEqual(calls, [8]);
  assert.deepEqual(writes, [{ jsonrpc: '2.0', id: 8, result: {} }]);
});

test('stdio parses fragmented SSE and forwards only requested progress before completion', async () => {
  const received = [];
  let finishRun;
  const proxy = http.createServer((req, res) => {
    assert.match(req.headers.accept, /text\/event-stream/);
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      received.push(message);
      if (message.params.name === 'get_run_status') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { running: true } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      const progressEvent = (progressToken) => JSON.stringify({
        jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken, progress: 1, message: 'running' },
      });
      const progress = progressEvent(message.params._meta.progressToken);
      res.write(`data: ${progressEvent('unsolicited')}\n\n`);
      res.write(`: heartbeat\r\n\r\nevent: message\r\ndata: ${progress.slice(0, 25)}`);
      res.write(`${progress.slice(25)}\r\n\r\n`);
      finishRun = () => res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} })}\n\n`);
    });
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const oldPort = process.env.AGY_BRIDGE_PORT;
  const oldHost = process.env.AGY_BRIDGE_HOST;
  process.env.AGY_BRIDGE_HOST = '127.0.0.1';
  process.env.AGY_BRIDGE_PORT = String(proxy.address().port);
  try {
    const writes = [];
    const messages = [
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run_goal', _meta: { progressToken: 'token' } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_run_status' } },
    ];
    await runMcpStdio({
      token: 'secret',
      input: (async function* () { for (const message of messages) yield Buffer.from(`${JSON.stringify(message)}\n`); })(),
      post: (message, onNotification) => postRpc('secret', message, onNotification, { timeoutMs: 1500 }),
      write: (message) => {
        writes.push(message);
        if (writes.some((entry) => entry.id === 2) && writes.some((entry) => entry.method === 'notifications/progress')) {
          finishRun?.();
          finishRun = undefined;
        }
      },
    });
    assert.equal(received.length, 2);
    assert.deepEqual(writes.filter((message) => message.method === 'notifications/progress').map((message) => message.params.progressToken), ['token']);
    assert.deepEqual(writes.filter((message) => Object.hasOwn(message, 'id')), [
      { jsonrpc: '2.0', id: 2, result: { running: true } },
      { jsonrpc: '2.0', id: 1, result: {} },
    ]);
    assert.ok(writes.findIndex((message) => message.method === 'notifications/progress') < writes.findIndex((message) => message.id === 1));
  } finally {
    if (oldPort === undefined) delete process.env.AGY_BRIDGE_PORT; else process.env.AGY_BRIDGE_PORT = oldPort;
    if (oldHost === undefined) delete process.env.AGY_BRIDGE_HOST; else process.env.AGY_BRIDGE_HOST = oldHost;
    await new Promise((resolve) => proxy.close(resolve));
  }
});

test('status responses discard private fields and reject unsafe status text', async () => {
  resetMcpHub();
  const ws = { readyState: 1, send(text) { this.request = JSON.parse(text); } };
  noteMcpPanel(ws, { tabId: 1, focused: true });
  const status = { running: false, runId: null, step: 0, statusText: 'idle', startedAt: null };
  try {
    const pending = dispatchMcpTool('get_run_status', {});
    completeMcpResult({ id: ws.request.id, ok: true, result: { ...status, goal: 'private', url: 'https://example.com?secret', pageContent: 'private' } }, ws);
    assert.deepEqual(await pending, { ok: true, result: status });
    const unsafe = dispatchMcpTool('get_run_status', {});
    completeMcpResult({ id: ws.request.id, ok: true, result: { ...status, statusText: 'private goal' } }, ws);
    assert.deepEqual(await unsafe, { ok: false, error: 'Invalid run status' });
    for (const token of [null, {}, [], Infinity, true]) {
      let called = false;
      const response = await handleMcpRpc({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'run_goal', arguments: { goal: 'read' }, _meta: { progressToken: token } },
      }, { callTool: () => { called = true; } });
      assert.equal(response.error.code, -32602);
      assert.equal(called, false);
    }
  } finally {
    resetMcpHub();
  }
});

test('MCP negotiates the latest supported protocol version for versions it does not know', () => {
  assert.equal(negotiateProtocolVersion('2025-11-25'), '2025-06-18');
  assert.equal(negotiateProtocolVersion('2025-03-26'), '2025-03-26');
  const schema = MCP_TOOLS.find((tool) => tool.name === 'get_run_history').inputSchema.properties.limit;
  assert.equal(schema.minimum, 1);
  assert.equal(schema.maximum, 20);
});

test('MCP progress values increase strictly, so repeated panel updates are not forwarded', async () => {
  resetMcpHub();
  const ws = { readyState: 1, send(text) { this.request = JSON.parse(text); } };
  noteMcpPanel(ws, { tabId: 1, focused: true });
  const progress = [];
  const result = handleMcpRpc({
    jsonrpc: '2.0', id: 9, method: 'tools/call',
    params: { name: 'run_goal', arguments: { goal: 'read' }, _meta: { progressToken: 'p' } },
  }, { callTool: dispatchMcpTool, onProgress: (message) => progress.push(message.params.progress) });
  const id = ws.request.id;
  for (const step of [0, 0, 0, 1, 1]) {
    forwardMcpProgress({ id, status: { running: true, runId: 'run-9', step, statusText: 'running', startedAt: 10 } }, ws);
  }
  assert.deepEqual(progress, [0, 1]);
  completeMcpResult({ id, ok: true, result: { outcome: 'done' } }, ws);
  assert.equal((await result).result.isError, false);
});

test('MCP progress forwards pause and resume at the same step with strictly increasing values', async () => {
  resetMcpHub();
  const ws = { readyState: 1, send(text) { this.request = JSON.parse(text); } };
  noteMcpPanel(ws, { tabId: 1, focused: true });
  const progress = [];
  const result = handleMcpRpc({
    jsonrpc: '2.0', id: 10, method: 'tools/call',
    params: { name: 'run_goal', arguments: { goal: 'read' }, _meta: { progressToken: 'p' } },
  }, { callTool: dispatchMcpTool, onProgress: (message) => progress.push(message) });
  const id = ws.request.id;
  const send = (step, statusText) => forwardMcpProgress({
    id, status: { running: true, runId: 'run-10', step, statusText, startedAt: 10 },
  }, ws);
  send(1, 'running');
  send(1, 'running');
  send(1, 'paused');
  send(1, 'paused');
  send(1, 'running');
  send(2, 'running');
  assert.deepEqual(progress.map((message) => message.params.progress), [0, 1, 2, 3]);
  assert.deepEqual(progress.map((message) => message.params.message), ['running', 'paused', 'running', 'running']);
  assert.deepEqual(progress.map((message) => message.params._meta.step), [1, 1, 1, 2]);
  for (let index = 1; index < progress.length; index += 1) {
    assert.ok(progress[index].params.progress > progress[index - 1].params.progress);
  }
  completeMcpResult({ id, ok: true, result: { outcome: 'done' } }, ws);
  const response = await result;
  assert.equal(response.result.isError, false);
  assert.equal(JSON.parse(response.result.content[0].text).outcome, 'done');
  resetMcpHub();
});

test('stdio framing rejects oversized newline JSON without forwarding to HTTP and recovers on next frame', async () => {
  const big = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'a'.repeat(STDIO_BODY_LIMIT) } });
  const ok = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' });
  const posted = [];
  const writes = [];
  await runMcpStdio({
    input: (async function* () {
      const half = Math.floor(big.length / 2);
      yield Buffer.from(big.slice(0, half));
      yield Buffer.from(`${big.slice(half)}\n${ok}\n`);
    })(),
    token: 't',
    post: async (message) => {
      posted.push(message.id);
      return { jsonrpc: '2.0', id: message.id, result: {} };
    },
    write: (message) => writes.push(message),
  });
  assert.deepEqual(posted, [2]);
  assert.deepEqual(writes, [
    { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request too large' } },
    { jsonrpc: '2.0', id: 2, result: {} },
  ]);
});

test('stdio framing rejects oversized Content-Length header and body without forwarding to HTTP', async () => {
  const ok = JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' });
  const bigBody = 'x'.repeat(STDIO_BODY_LIMIT + 100);
  const posted = [];
  const writes = [];
  await runMcpStdio({
    input: (async function* () {
      yield Buffer.from(`X-Pad: ${'a'.repeat(STDIO_HEADER_LIMIT)}\r\n\r\n`);
      yield Buffer.from(`Content-Length: ${bigBody.length}\r\n\r\n`);
      yield Buffer.from(bigBody.slice(0, 1000));
      yield Buffer.from(bigBody.slice(1000));
      yield Buffer.from(`Content-Length: ${Buffer.byteLength(ok)}\r\n\r\n`);
      yield Buffer.from(ok.slice(0, 10));
      yield Buffer.from(ok.slice(10));
    })(),
    token: 't',
    post: async (message) => {
      posted.push(message.id);
      return { jsonrpc: '2.0', id: message.id, result: {} };
    },
    write: (message) => writes.push(message),
  });
  assert.deepEqual(posted, [3]);
  assert.deepEqual(writes, [
    { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Header too large' } },
    { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request too large' } },
    { jsonrpc: '2.0', id: 3, result: {} },
  ]);
});

test('stdio framing discards body of Content-Length frame whose header exceeds limit', async () => {
  const rejectedBody = `${JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' })}\n`;
  const ok = JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping' });
  const extraHeader = `X-Pad: ${'a'.repeat(STDIO_HEADER_LIMIT)}\r\n`;
  const fullFrame = `Content-Length: ${Buffer.byteLength(rejectedBody)}\r\n${extraHeader}\r\n${rejectedBody}`;
  const posted = [];
  const writes = [];
  await runMcpStdio({
    input: (async function* () {
      yield Buffer.from(fullFrame);
      yield Buffer.from(`Content-Length: ${Buffer.byteLength(ok)}\r\n\r\n${ok}`);
    })(),
    token: 't',
    post: async (message) => {
      posted.push(message.id);
      return { jsonrpc: '2.0', id: message.id, result: {} };
    },
    write: (message) => writes.push(message),
  });
  assert.deepEqual(posted, [4]);
  assert.deepEqual(writes, [
    { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Header too large' } },
    { jsonrpc: '2.0', id: 4, result: {} },
  ]);
});

test('stdio framing discards body when oversized Content-Length header is split across chunks', async () => {
  const rejectedBody = `${JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'ping' })}\n`;
  const ok = JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'ping' });
  const headerPrefix = `Content-Length: ${Buffer.byteLength(rejectedBody)}\r\nX-Pad: ${'b'.repeat(STDIO_HEADER_LIMIT + 10)}\r\n`;
  const posted = [];
  const writes = [];
  await runMcpStdio({
    input: (async function* () {
      yield Buffer.from(headerPrefix);
      yield Buffer.from(`\r\n${rejectedBody.slice(0, 15)}`);
      yield Buffer.from(`${rejectedBody.slice(15)}${ok}\n`);
    })(),
    token: 't',
    post: async (message) => {
      posted.push(message.id);
      return { jsonrpc: '2.0', id: message.id, result: {} };
    },
    write: (message) => writes.push(message),
  });
  assert.deepEqual(posted, [5]);
  assert.deepEqual(writes, [
    { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Header too large' } },
    { jsonrpc: '2.0', id: 5, result: {} },
  ]);
});

test('stdio framing discards body when headers before Content-Length exceed the limit in total', async () => {
  const rejectedBody = JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' });
  const ok = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' });
  const contentLength = `Content-Length: ${Buffer.byteLength(rejectedBody)}\r\n`;
  const afterContentLength = `\r\n${rejectedBody}\n${ok}\n`;
  const oversizedLine = `X-Pad: ${'a'.repeat(9000)}\r\n`;
  const beforeContentLength = `Content-Type: application/json\r\n${oversizedLine}`;
  const singlePadFrame = `${beforeContentLength}${contentLength}${afterContentLength}`;
  const smallPadLine = `X-Pad: ${'a'.repeat(171)}\r\n`;
  const manySmallLinesFrame = `${smallPadLine.repeat(60)}${contentLength}${afterContentLength}`;
  for (const chunks of [
    [singlePadFrame],
    [singlePadFrame.slice(0, 5000), singlePadFrame.slice(5000)],
    ['Content-Type: application/json\r\n', oversizedLine, contentLength, afterContentLength],
    [manySmallLinesFrame],
    [...Array.from({ length: 60 }, () => smallPadLine), contentLength, afterContentLength],
  ]) {
    const posted = [];
    const writes = [];
    await runMcpStdio({
      input: (async function* () {
        for (const chunk of chunks) yield Buffer.from(chunk);
      })(),
      token: 't',
      post: async (message) => {
        posted.push(message.id);
        return { jsonrpc: '2.0', id: message.id, result: {} };
      },
      write: (message) => writes.push(message),
    });
    assert.deepEqual(posted, [7]);
    assert.deepEqual(writes, [
      { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Header too large' } },
      { jsonrpc: '2.0', id: 7, result: {} },
    ]);
  }
});

test('stdio framing reports Request too large for oversized JSON lines during skipHeader recovery', async (t) => {
  const oversizedHeader = `X-Pad: ${'a'.repeat(STDIO_HEADER_LIMIT + 100)}\r\n`;
  const bigJson = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', pad: 'p'.repeat(STDIO_BODY_LIMIT + 100) });
  const ok = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' });
  const bigArray = `[${bigJson}]`;
  for (const [name, chunks] of [
    ['JSON object', [`${bigJson}\n`]],
    ['JSON array', [`${bigArray}\n`]],
    ['JSON array split across scan limit', [bigArray.slice(0, STDIO_BODY_LIMIT - 1), bigArray.slice(STDIO_BODY_LIMIT - 1, STDIO_BODY_LIMIT + 1), `${bigArray.slice(STDIO_BODY_LIMIT + 1)}\n`]],
  ]) {
    await t.test(name, async () => {
      const posted = [];
      const writes = [];
      await runMcpStdio({
        input: (async function* () {
          yield Buffer.from(oversizedHeader);
          for (const chunk of chunks) yield Buffer.from(chunk);
          yield Buffer.from(`${ok}\n`);
        })(),
        token: 't',
        post: async (message) => {
          posted.push(message.id);
          return { jsonrpc: '2.0', id: message.id, result: {} };
        },
        write: (message) => writes.push(message),
      });
      assert.deepEqual(posted, [2]);
      assert.deepEqual(writes, [
        { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Header too large' } },
        { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request too large' } },
        { jsonrpc: '2.0', id: 2, result: {} },
      ]);
    });
  }

  const nonJsonPosted = [];
  const nonJsonWrites = [];
  await runMcpStdio({
    input: (async function* () {
      yield Buffer.from(oversizedHeader);
      yield Buffer.from(`${'x'.repeat(STDIO_BODY_LIMIT + 100)}\n`);
      yield Buffer.from(`${ok}\n`);
    })(),
    token: 't',
    post: async (message) => {
      nonJsonPosted.push(message.id);
      return { jsonrpc: '2.0', id: message.id, result: {} };
    },
    write: (message) => nonJsonWrites.push(message),
  });
  assert.deepEqual(nonJsonPosted, [2]);
  assert.deepEqual(nonJsonWrites, [
    { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Header too large' } },
    { jsonrpc: '2.0', id: 2, result: {} },
  ]);
});

test('timed-out MCP execution keeps run lock across two panels until panel confirms stop', async (t) => {
  resetMcpHub();
  setMcpTimeouts({ run_goal: 20, run_stop: 100 });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const makePanel = () => ({
    readyState: 1,
    sent: [],
    terminated: false,
    send(raw) {
      this.sent.push(JSON.parse(raw));
    },
    terminate() {
      this.terminated = true;
      this.readyState = 3;
    },
  });
  const ws1 = makePanel();
  const ws2 = makePanel();
  noteMcpPanel(ws1, { tabId: 1, focused: true });
  noteMcpPanel(ws2, { tabId: 2, focused: false });
  try {
    const first = dispatchMcpTool('run_goal', { goal: 'slow' });
    const firstId = ws1.sent[0].id;
    const busyRunning = await dispatchMcpTool('run_goal', { goal: 'concurrent' });
    assert.equal(busyRunning.ok, false);
    assert.equal(busyRunning.error, MCP_RUN_IN_PROGRESS_ERROR);

    t.mock.timers.tick(20);
    const firstResult = await first;
    assert.equal(firstResult.ok, false);
    assert.equal(firstResult.error, MCP_TIMEOUT_ERROR);
    assert.deepEqual(ws1.sent[1], { type: 'mcp_timeout', id: firstId });

    const blocked = await dispatchMcpTool('run_goal', { goal: 'second' });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error, MCP_RUN_STOP_PENDING_ERROR);
    assert.notEqual(blocked.error, MCP_RUN_IN_PROGRESS_ERROR);
    assert.equal(ws2.sent.length, 0);

    const statusPending = dispatchMcpTool('get_run_status', {});
    const statusReq = ws1.sent.at(-1);
    assert.equal(statusReq.tool, 'get_run_status');
    completeMcpResult({
      id: statusReq.id,
      ok: true,
      result: { running: true, runId: 'slow-1', step: 1, statusText: 'running', startedAt: 10 },
    }, ws1);
    assert.deepEqual(await statusPending, {
      ok: true,
      result: { running: true, runId: 'slow-1', step: 1, statusText: 'running', startedAt: 10, stopPending: true },
    });
    assert.equal(forwardMcpProgress({
      id: firstId,
      status: { running: true, runId: 'slow-1', step: 2, statusText: 'running', startedAt: 10 },
    }, ws1), false);

    assert.equal(completeMcpResult({ id: firstId, ok: false, error: '중지됨' }, ws1), true);
    assert.equal(ws1.terminated, false);

    const second = dispatchMcpTool('run_goal', { goal: 'second' });
    const secondReq = ws1.sent.find((m) => m.type === 'mcp_request' && m.tool === 'run_goal' && m.id !== firstId);
    assert.ok(secondReq);
    assert.equal(completeMcpResult({ id: secondReq.id, ok: true, result: { outcome: 'done' } }, ws1), true);
    assert.deepEqual(await second, { ok: true, result: { outcome: 'done' } });
  } finally {
    t.mock.timers.reset();
    resetMcpHub();
  }
});

test('stdio framing discards body when the Content-Length line itself exceeds the limit', async () => {
  const rejectedBody = JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' });
  const ok = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' });
  const longDigits = '9'.repeat(9000);
  const unsafeLength = '9'.repeat(25);
  const padLine = `X-Pad: ${'a'.repeat(9000)}\r\n`;
  const afterHeader = `\r\n${rejectedBody}\n${ok}\n`;
  for (const chunks of [
    [`Content-Length:${longDigits}\r\n${afterHeader}`],
    [`Content-Length: ${longDigits}`, `\r\n${afterHeader}`],
    [`Content-Length: ${unsafeLength}\r\n${padLine}${afterHeader}`],
    [`Content-Length: ${unsafeLength}\r\n`, padLine, afterHeader],
  ]) {
    const posted = [];
    const writes = [];
    await runMcpStdio({
      input: (async function* () {
        for (const chunk of chunks) yield Buffer.from(chunk);
      })(),
      token: 't',
      post: async (message) => {
        posted.push(message.id);
        return { jsonrpc: '2.0', id: message.id, result: {} };
      },
      write: (message) => writes.push(message),
    });
    assert.deepEqual(posted, [7]);
    assert.deepEqual(writes, [
      { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Header too large' } },
      { jsonrpc: '2.0', id: 7, result: {} },
    ]);
  }
});

test('late cancellation preserves the timed-out panel’s original stop grace period', async (t) => {
  resetMcpHub();
  setMcpTimeouts({ run_goal: 20, run_stop: 50 });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const makePanel = () => ({
    readyState: 1,
    sent: [],
    terminated: false,
    send(raw) {
      this.sent.push(JSON.parse(raw));
    },
    terminate() {
      this.terminated = true;
      this.readyState = 3;
    },
  });
  const ws1 = makePanel();
  const ws2 = makePanel();
  noteMcpPanel(ws1, { tabId: 1, focused: true });
  noteMcpPanel(ws2, { tabId: 2, focused: false });
  try {
    const controller = new AbortController();
    const first = dispatchMcpTool('run_goal', { goal: 'hang' }, { signal: controller.signal });
    const firstId = ws1.sent[0].id;
    t.mock.timers.tick(20);
    assert.deepEqual(await first, { ok: false, error: MCP_TIMEOUT_ERROR });
    t.mock.timers.tick(10);
    controller.abort();
    assert.deepEqual(ws1.sent.slice(1), [{ type: 'mcp_timeout', id: firstId }]);

    noteMcpPanel(ws1, { tabId: 1, focused: false });
    noteMcpPanel(ws2, { tabId: 2, focused: true });
    t.mock.timers.tick(39);
    const stillBlocked = await dispatchMcpTool('run_goal', { goal: 'next' });
    assert.deepEqual(stillBlocked, { ok: false, error: MCP_RUN_STOP_PENDING_ERROR });
    assert.equal(ws1.terminated, false);
    assert.equal(ws2.sent.length, 0);

    t.mock.timers.tick(1);
    assert.equal(ws1.terminated, true);
    assert.equal(noteMcpPanel(ws1, { tabId: 1, focused: true }), null);
    assert.equal(completeMcpResult({ id: firstId, ok: false, error: 'late' }, ws1), false);

    const second = dispatchMcpTool('run_goal', { goal: 'next' });
    const secondReq = ws2.sent[0];
    assert.equal(secondReq?.tool, 'run_goal');
    assert.equal(completeMcpResult({ id: secondReq.id, ok: true, result: { outcome: 'done' } }, ws2), true);
    assert.deepEqual(await second, { ok: true, result: { outcome: 'done' } });
  } finally {
    t.mock.timers.reset();
    resetMcpHub();
  }
});

test('cancelled execution reports stop pending and isolates an unresponsive panel at the stop deadline', async (t) => {
  resetMcpHub();
  t.after(resetMcpHub);
  setMcpTimeouts({ run_goal: 20, run_stop: 50 });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [];
  const ws = {
    readyState: 1,
    send(raw) { sent.push(JSON.parse(raw)); },
    terminate() { this.readyState = 3; },
  };
  noteMcpPanel(ws, { tabId: 1, focused: true });

  const controller = new AbortController();
  const run = dispatchMcpTool('run_goal', { goal: 'hang' }, { signal: controller.signal });
  const { id } = sent[0];
  controller.abort();
  assert.deepEqual(await run, { ok: false, error: 'MCP 요청이 취소되었습니다.' });

  const status = dispatchMcpTool('get_run_status', {});
  const running = { running: true, runId: 'cancelled-run', step: 1, statusText: 'running', startedAt: 10 };
  completeMcpResult({ id: sent.at(-1).id, ok: true, result: running }, ws);
  assert.deepEqual(await status, { ok: true, result: { ...running, stopPending: true } });

  t.mock.timers.tick(49);
  assert.deepEqual(sent.filter((msg) => msg.type === 'mcp_timeout'), [{ type: 'mcp_timeout', id }]);
  assert.equal(ws.readyState, 1);
  assert.deepEqual(await dispatchMcpTool('run_shortcut', { command: '/next' }), {
    ok: false, error: MCP_RUN_STOP_PENDING_ERROR,
  });
  t.mock.timers.tick(1);
  assert.equal(ws.readyState, 3);
  assert.equal(noteMcpPanel(ws, { tabId: 1, focused: true }), null);
  assert.deepEqual(await dispatchMcpTool('run_shortcut', { command: '/next' }), {
    ok: false, error: MCP_NO_PANEL_ERROR,
  });
});

test('timed-out execution isolates panel immediately when stop signal cannot be sent', async (t) => {
  resetMcpHub();
  setMcpTimeouts({ run_goal: 20, run_stop: 500 });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let failSend = false;
  const ws1 = {
    readyState: 1,
    sent: [],
    closed: false,
    send(raw) {
      if (failSend) throw new Error('broken socket');
      this.sent.push(JSON.parse(raw));
    },
    close() {
      this.closed = true;
      this.readyState = 3;
    },
  };
  const ws2 = {
    readyState: 1,
    sent: [],
    send(raw) {
      this.sent.push(JSON.parse(raw));
    },
  };
  noteMcpPanel(ws1, { tabId: 1, focused: true });
  noteMcpPanel(ws2, { tabId: 2, focused: false });
  try {
    const first = dispatchMcpTool('run_goal', { goal: 'hang' });
    failSend = true;
    t.mock.timers.tick(20);
    assert.deepEqual(await first, { ok: false, error: MCP_TIMEOUT_ERROR });
    assert.equal(ws1.closed, true);

    noteMcpPanel(ws2, { tabId: 2, focused: true });
    const second = dispatchMcpTool('run_goal', { goal: 'recovered' });
    assert.equal(ws2.sent[0]?.tool, 'run_goal');
    completeMcpResult({ id: ws2.sent[0].id, ok: true, result: { outcome: 'done' } }, ws2);
    assert.deepEqual(await second, { ok: true, result: { outcome: 'done' } });
  } finally {
    t.mock.timers.reset();
    resetMcpHub();
  }
});

test('cancel_run handles stop failure, non-response, stopped, and not_running during stop-pending', async (t) => {
  const makePanel = () => ({
    readyState: 1,
    sent: [],
    terminated: false,
    send(raw) {
      if (this.failSend) throw new Error('broken socket');
      this.sent.push(JSON.parse(raw));
    },
    terminate() {
      this.terminated = true;
      this.readyState = 3;
    },
  });

  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    for (const [explicit, mode] of [
      [false, 'error'], [false, 'timeout'],
      [true, 'error'], [true, 'timeout'], [true, 'send-failure'],
    ]) {
      resetMcpHub();
      setMcpTimeouts({ run_goal: 20, run_stop: 500, cancel_run: 30 });
      const ws1 = makePanel();
      const ws2 = makePanel();
      noteMcpPanel(ws1, { tabId: 1, focused: true });
      noteMcpPanel(ws2, { tabId: 2, focused: false });

      const controller = new AbortController();
      const first = dispatchMcpTool('run_goal', { goal: 'hang' }, { signal: controller.signal });
      if (explicit) controller.abort();
      else t.mock.timers.tick(20);
      assert.deepEqual(await first, {
        ok: false, error: explicit ? 'MCP 요청이 취소되었습니다.' : MCP_TIMEOUT_ERROR,
      });

      ws1.failSend = mode === 'send-failure';
      const cancel = dispatchMcpTool('cancel_run', {});
      if (mode === 'send-failure') {
        assert.deepEqual(await cancel, { ok: false, error: MCP_PANEL_CLOSED_ERROR });
      } else if (mode === 'error') {
        completeMcpResult({ id: ws1.sent.at(-1).id, ok: false, error: '중지 실패' }, ws1);
        assert.deepEqual(await cancel, { ok: false, error: '중지 실패' });
      } else {
        assert.equal(ws1.sent.at(-1).tool, 'cancel_run');
        t.mock.timers.tick(30);
        assert.deepEqual(await cancel, { ok: false, error: MCP_TIMEOUT_ERROR });
      }
      assert.equal(ws1.terminated, true);

      noteMcpPanel(ws2, { tabId: 2, focused: true });
      const second = dispatchMcpTool('run_goal', { goal: 'recovered' });
      assert.equal(ws2.sent[0]?.tool, 'run_goal');
      completeMcpResult({ id: ws2.sent[0].id, ok: true, result: { outcome: 'done' } }, ws2);
      assert.deepEqual(await second, { ok: true, result: { outcome: 'done' } });
    }

    resetMcpHub();
    setMcpTimeouts({ run_goal: 20, run_stop: 500, cancel_run: 30 });
    const ws1 = makePanel();
    const ws2 = makePanel();
    noteMcpPanel(ws1, { tabId: 1, focused: true });
    noteMcpPanel(ws2, { tabId: 2, focused: false });
    const first = dispatchMcpTool('run_goal', { goal: 'hang' });
    t.mock.timers.tick(20);
    assert.deepEqual(await first, { ok: false, error: MCP_TIMEOUT_ERROR });

    const cancelInvalid = dispatchMcpTool('cancel_run', { runId: '   ' });
    completeMcpResult({ id: ws1.sent.at(-1).id, ok: false, error: '유효하지 않은 runId입니다.' }, ws1);
    assert.deepEqual(await cancelInvalid, { ok: false, error: '유효하지 않은 runId입니다.' });
    assert.equal(ws1.terminated, false);
    assert.deepEqual(await dispatchMcpTool('run_goal', { goal: 'after-invalid-cancel' }), { ok: false, error: MCP_RUN_STOP_PENDING_ERROR });
    assert.equal(ws2.sent.length, 0);

    const cancelStopped = dispatchMcpTool('cancel_run', {});
    completeMcpResult({ id: ws1.sent.at(-1).id, ok: true, result: { status: 'stopped' } }, ws1);
    assert.deepEqual(await cancelStopped, { ok: true, result: { status: 'stopped' } });
    assert.equal(ws1.terminated, false);
    assert.deepEqual(await dispatchMcpTool('run_goal', { goal: 'too-soon' }), { ok: false, error: MCP_RUN_STOP_PENDING_ERROR });
    assert.equal(ws2.sent.length, 0);

    const cancelNotRunning = dispatchMcpTool('cancel_run', {});
    completeMcpResult({ id: ws1.sent.at(-1).id, ok: true, result: { status: 'not_running' } }, ws1);
    assert.deepEqual(await cancelNotRunning, { ok: true, result: { status: 'not_running' } });
    assert.equal(ws1.terminated, false);
    assert.deepEqual(await dispatchMcpTool('run_goal', { goal: 'still-pending' }), { ok: false, error: MCP_RUN_STOP_PENDING_ERROR });
    assert.equal(ws2.sent.length, 0);

    t.mock.timers.tick(500);
    assert.equal(ws1.terminated, true);

    noteMcpPanel(ws2, { tabId: 2, focused: true });
    const next = dispatchMcpTool('run_goal', { goal: 'fresh' });
    const nextReq = ws2.sent[0];
    assert.equal(nextReq?.tool, 'run_goal');
    completeMcpResult({ id: nextReq.id, ok: true, result: { outcome: 'done' } }, ws2);
    assert.deepEqual(await next, { ok: true, result: { outcome: 'done' } });
  } finally {
    t.mock.timers.reset();
    resetMcpHub();
  }
});

test('bridge terminates an unresponsive timed-out panel socket before routing new runs to another panel', async () => {
  resetMcpHub();
  setMcpTimeouts({ run_goal: 40, run_stop: 60 });
  const bridge = await startBridge(0);
  const panel1 = await openPanel(bridge.port, bridge.token, { tabId: 1, active: true });
  const panel2 = await openPanel(bridge.port, bridge.token, { tabId: 2, active: false });
  const panel1Closed = new Promise((resolve) => panel1.once('close', resolve));
  const panel2Requests = [];
  panel2.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.type !== 'mcp_request') return;
    panel2Requests.push(msg);
    panel2.send(JSON.stringify({ type: 'mcp_result', id: msg.id, ok: true, result: { outcome: 'done' } }));
  });
  try {
    const timed = await postMcp(bridge.port, {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run_goal', arguments: { goal: 'stuck' } },
    }, { token: bridge.token });
    assert.equal(timed.json.result.isError, true);
    assert.equal(timed.json.result.content[0].text, MCP_TIMEOUT_ERROR);

    const ack2 = onceMessage(panel2, 'panel_state_ok');
    panel2.send(JSON.stringify({ type: 'panel_state', tabId: 2, focused: true }));
    await ack2;

    const pending = await postMcp(bridge.port, {
      jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'run_goal', arguments: { goal: 'blocked' } },
    }, { token: bridge.token });
    assert.equal(pending.json.result.isError, true);
    assert.equal(pending.json.result.content[0].text, MCP_RUN_STOP_PENDING_ERROR);
    assert.equal(panel2Requests.length, 0);

    await panel1Closed;

    const recovered = await postMcp(bridge.port, {
      jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'run_goal', arguments: { goal: 'recovered' } },
    }, { token: bridge.token });
    assert.equal(recovered.json.result.isError, false);
    assert.deepEqual(JSON.parse(recovered.json.result.content[0].text), { outcome: 'done' });
    assert.equal(panel2Requests.length, 1);
  } finally {
    setMcpTimeouts();
    resetMcpHub();
    panel1.close();
    panel2.close();
    for (const client of wss.clients) client.close();
    await new Promise((resolve) => bridge.server.close(resolve));
  }
});

test('bridge/auth exports match server re-exports and classify loopback addresses', async () => {
  const auth = await import('../bridge/core/auth.js');
  const server = await import('../bridge/server.js');
  const sharedExports = [
    'AUTH_SUBPROTOCOL',
    'AUTH_TOKEN_PREFIX',
    'DEFAULT_EXTENSION_ID',
    'extractHttpToken',
    'extractWsToken',
    'getAllowedExtensionOrigins',
    'getOrCreateSharedToken',
    'isAllowedExtensionOrigin',
    'isAllowedHost',
    'loadSharedToken',
    'maskToken',
    'restrictTokenFile',
    'tokensMatch',
  ];
  for (const name of sharedExports) {
    assert.equal(server[name], auth[name], `server.${name} must re-export bridge/core/auth.js`);
  }
  assert.equal(auth.isLoopbackAddress('127.0.0.1'), true);
  assert.equal(auth.isLoopbackAddress('::1'), true);
  assert.equal(auth.isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.equal(auth.isLoopbackAddress('192.168.0.1'), false);
  assert.equal(auth.isLoopbackAddress(''), false);
  assert.equal(auth.extractHttpToken({ headers: { authorization: 'Bearer test-token' } }), 'test-token');
  assert.equal(auth.extractHttpToken({ headers: { 'x-bridge-token': 'header-token', authorization: 'Bearer ignored' } }), 'header-token');
});

function createEntryLink(target) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'entry-link-'));
  const linkPath = path.join(dir, path.basename(target));
  try {
    fs.symlinkSync(target, linkPath, 'file');
    return { dir, entryPath: linkPath };
  } catch (err) {
    if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
  }
  const dirLink = path.join(dir, 'entry-dir-link');
  fs.symlinkSync(path.dirname(target), dirLink, 'junction');
  return { dir, entryPath: path.join(dirLink, path.basename(target)) };
}

async function waitForChildExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 3000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

test('stdio MCP starts when launched through a symlink entry', { timeout: 10000 }, async () => {
  resetMcpHub();
  const bridge = await startBridge(0);
  const { dir, entryPath } = createEntryLink(path.join(ROOT, 'bridge', 'mcp.js'));
  const child = spawn(process.execPath, [entryPath], {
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
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  try {
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
    })}\n`);
    const deadline = Date.now() + 8000;
    while (!stdout.includes('\n') && child.exitCode === null && Date.now() < deadline) {
      await timersPromises.setTimeout(20);
    }
    assert.equal(child.exitCode, null, `stdout: ${stdout}\nstderr: ${stderr}`);
    assert.ok(stdout.includes('\n'), `stdout: ${stdout}\nstderr: ${stderr}`);
    const response = JSON.parse(stdout.split('\n')[0]);
    assert.equal(response.id, 1);
    assert.equal(response.result.serverInfo.name, 'skunk-browser-use');
    assert.equal(typeof response.result.protocolVersion, 'string');
    assert.equal(stdout.includes(bridge.token), false);
  } finally {
    child.kill();
    await waitForChildExit(child);
    fs.rmSync(dir, { recursive: true, force: true });
    resetMcpHub();
    for (const client of wss.clients) client.close();
    await new Promise((resolve) => bridge.server.close(resolve));
  }
});

test('get_run_history preserves thread id and nextCursor when short secrets collide while redacting body text', async (t) => {
  const previousDocument = globalThis.document;
  globalThis.document = {
    createElement: () => ({ className: '', textContent: '' }),
  };
  t.after(() => {
    globalThis.document = previousDocument;
  });

  const threadId = 'h_1710000000000_abc123';
  const bodySecret = 'topsecret-99';
  const idPartSecret = '1710';
  const idSuffixSecret = 'abc';
  const cursorPrefixSecret = '0.1';
  const padding = 'p'.repeat(260);
  const rawThread = {
    id: threadId,
    goal: `Goal ${idPartSecret} ${idSuffixSecret} ${bodySecret}`,
    scheduled: false,
    updatedAt: 1710000000000,
    outcome: 'done',
    label: `Label ${bodySecret}`,
    turnCount: 1,
    stepCount: 3,
    durationMs: 500,
    turns: [
      {
        goal: `Turn goal ${idPartSecret} ${cursorPrefixSecret} ${bodySecret}`,
        startedAt: 1710000000000,
        endedAt: 1710000000500,
        outcome: 'done',
        label: `Turn label ${bodySecret}`,
        result: `Result ${cursorPrefixSecret} ${bodySecret}`,
        stepCount: 3,
        steps: [
          { step: 1, action: `click ${idSuffixSecret}`, reason: `step1 ${idPartSecret} ${padding}`, status: 'ok' },
          { step: 2, action: `type ${bodySecret}`, reason: `step2 ${cursorPrefixSecret} ${padding}`, status: 'ok' },
          { step: 3, action: `done ${idPartSecret}`, reason: `step3 ${idSuffixSecret} ${bodySecret} ${padding}`, status: 'ok' },
        ],
      },
    ],
  };

  let vault = createSecretVault([
    { name: 'idPart', value: idPartSecret, domains: [] },
    { name: 'idSuffix', value: idSuffixSecret, domains: [] },
    { name: 'cursorPrefix', value: cursorPrefixSecret, domains: [] },
    { name: 'body', value: bodySecret, domains: [] },
  ]);

  const replies = [];
  const cdpController = { secretVault: vault };
  const sidepanelMcp = createSidepanelMcp({
    elements: {
      welcomeHero: { classList: { add() {} } },
      messageStream: { appendChild() {} },
    },
    bridgeClient: {
      replyMcp: (payload) => replies.push(payload),
    },
    cdpController,
    scheduler: { getShortcuts: () => [] },
    runHistoryStore: {
      list: async () => [structuredClone({
        id: rawThread.id,
        goal: rawThread.goal,
        scheduled: rawThread.scheduled,
        updatedAt: rawThread.updatedAt,
        outcome: rawThread.outcome,
        label: rawThread.label,
        turnCount: rawThread.turnCount,
        stepCount: rawThread.stepCount,
        durationMs: rawThread.durationMs,
        result: rawThread.turns[0].result,
        searchText: rawThread.turns[0].goal.toLowerCase(),
        domains: [],
      })],
      get: async (id) => (id === threadId ? structuredClone(rawThread) : null),
    },
    submitGate: { tryEnter: () => true, leave() {} },
    mcpRuns: {
      reserve: () => null,
      complete() {},
      release() {},
      cancelRequest() {},
      getStatus: () => ({}),
      cancel: () => ({}),
    },
    getSecretVault: () => vault,
    refreshSecretVault: async () => {},
    isExecutionBusy: () => false,
    getCurrentAgentLoop: () => null,
    getFocusedTabId: async () => 1,
    effectiveAgentBackend: () => 'agy',
    handleUserSubmit: async () => false,
    scrollChatToBottom() {},
  });

  const callHistory = async (id, args) => {
    const validated = validateToolArguments('get_run_history', args);
    assert.equal(validated.ok, true, validated.error);
    await sidepanelMcp.handleIncomingMcp({ id, tool: 'get_run_history', args: validated.args }, null);
    return replies.at(-1);
  };

  const listReply = await callHistory('req-list', {});
  assert.equal(listReply.ok, true);
  assert.equal(listReply.result.count, 1);
  assert.equal(listReply.result.threads[0].id, threadId);
  assert.equal(listReply.result.threads[0].goal, 'Goal {{secret:idPart}} {{secret:idSuffix}} {{secret:body}}');
  assert.equal(listReply.result.threads[0].label, 'Label {{secret:body}}');

  const secretSearchReply = await callHistory('req-search', { query: bodySecret });
  assert.equal(secretSearchReply.ok, true);
  assert.equal(secretSearchReply.result.count, 0);

  const probePage = await callHistory('req-probe', { threadId: listReply.result.threads[0].id, maxLength: 1000 });
  assert.equal(probePage.ok, true);
  assert.equal(probePage.result.id, threadId);
  assert.equal(probePage.result.pagination.truncated, true);
  const digestSlice = probePage.result.pagination.nextCursor.split('.')[2].slice(0, 4);

  vault = createSecretVault([
    { name: 'idPart', value: idPartSecret, domains: [] },
    { name: 'idSuffix', value: idSuffixSecret, domains: [] },
    { name: 'cursorPrefix', value: cursorPrefixSecret, domains: [] },
    { name: 'cursorDigest', value: digestSlice, domains: [] },
    { name: 'body', value: bodySecret, domains: [] },
  ]);

  const collectBodyTexts = (res) => [
    res.goal,
    ...res.turns.flatMap((turn) => [
      turn.goal,
      turn.label,
      turn.result,
      ...turn.steps.flatMap((step) => [step.action, step.reason]),
    ]),
  ].join('\n');

  const page1 = await callHistory('req-page-1', { threadId: listReply.result.threads[0].id, maxLength: 1000 });
  assert.equal(page1.ok, true);
  assert.equal(page1.result.id, threadId);
  assert.equal(page1.result.pagination.truncated, true);
  assert.ok(page1.result.pagination.nextCursor.startsWith(`${cursorPrefixSecret}.`));
  assert.ok(page1.result.pagination.nextCursor.includes(digestSlice));
  assert.equal(page1.result.goal.includes(idPartSecret), false);
  assert.equal(page1.result.goal.includes(idSuffixSecret), false);
  assert.equal(page1.result.goal.includes(bodySecret), false);
  const page1Body = collectBodyTexts(page1.result);
  for (const secret of [idPartSecret, idSuffixSecret, cursorPrefixSecret, bodySecret]) {
    assert.equal(page1Body.includes(secret), false, `page 1 leaked ${secret}`);
  }

  const page2 = await callHistory('req-page-2', {
    threadId: page1.result.id,
    cursor: page1.result.pagination.nextCursor,
    maxLength: 1000,
  });
  assert.equal(page2.ok, true);
  assert.equal(page2.result.id, threadId);
  assert.ok(page2.result.turns[0].steps.length > 0);
  const page2Body = collectBodyTexts(page2.result);
  for (const secret of [idPartSecret, idSuffixSecret, cursorPrefixSecret, bodySecret]) {
    assert.equal(page2Body.includes(secret), false, `page 2 leaked ${secret}`);
  }
});

test('get_run_history keeps batch child thread IDs usable and redacts malformed rows and IDs', async (t) => {
  const previousDocument = globalThis.document;
  globalThis.document = { createElement: () => ({}) };
  t.after(() => {
    globalThis.document = previousDocument;
  });

  const vault = createSecretVault([{ name: 'code', value: 'abc' }]);
  const childId = 'h_1710000000001_abc123';
  const batchId = 'b_1710000000000_batch';
  const threads = new Map([
    [batchId, {
      id: batchId,
      batch: {
        rows: [
          { index: 1, input: 'Input abc', result: 'Result abc', threadId: childId },
          { index: 2, input: 'abc', threadId: null },
          null,
          undefined,
          'abc',
          ['abc'],
          { index: 7, threadId: { value: 'abc' } },
          { index: 8, threadId: ['abc'] },
          { index: 9 },
        ],
      },
    }],
    [childId, { id: childId, goal: 'Child goal abc', turns: [] }],
  ]);
  let reply;
  const panel = createSidepanelMcp({
    elements: { messageStream: { appendChild() {} } },
    bridgeClient: { replyMcp: (payload) => { reply = payload; } },
    cdpController: {},
    runHistoryStore: { get: async (id) => threads.get(id) },
    getSecretVault: () => vault,
    refreshSecretVault: async () => {},
    scrollChatToBottom() {},
  });
  const getDetail = async (threadId) => {
    const validated = validateToolArguments('get_run_history', { threadId });
    assert.equal(validated.ok, true, validated.error);
    await panel.handleIncomingMcp({ id: threadId, tool: 'get_run_history', args: validated.args }, null);
    assert.equal(reply.ok, true, reply.error);
    return reply.result;
  };

  const { batch } = await getDetail(batchId);
  assert.equal(batch.rows[0].threadId, childId);
  assert.equal(batch.rows[0].input, 'Input {{secret:code}}');
  assert.equal(batch.rows[0].result, 'Result {{secret:code}}');
  assert.equal(batch.rows[1].threadId, null);
  const emptyRow = {
    index: 0, input: '', status: '', outcome: '', result: '',
    stepCount: 0, totalTokens: 0, hasTokens: false, threadId: null,
  };
  assert.deepEqual(batch.rows.slice(2, 6), Array(4).fill(emptyRow));
  assert.deepEqual(batch.rows[6].threadId, { value: '{{secret:code}}' });
  assert.deepEqual(batch.rows[7].threadId, ['{{secret:code}}']);
  assert.equal(batch.rows[8].threadId, null);
  const child = await getDetail(batch.rows[0].threadId);
  assert.equal(child.id, childId);
  assert.equal(child.goal, 'Child goal {{secret:code}}');
});

test('bridge server starts when launched through a symlink entry', { timeout: 10000 }, async () => {
  const { dir, entryPath } = createEntryLink(path.join(ROOT, 'bridge', 'server.js'));
  const child = spawn(process.execPath, [entryPath], {
    cwd: ROOT,
    env: {
      ...process.env,
      AGY_BRIDGE_HOST: '127.0.0.1',
      AGY_BRIDGE_PORT: '0',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let output = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { output += chunk.toString('utf8'); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  try {
    const deadline = Date.now() + 8000;
    while (!/Listening on:/.test(output) && child.exitCode === null && Date.now() < deadline) {
      await timersPromises.setTimeout(20);
    }
    assert.equal(child.exitCode, null, `stdout: ${output}\nstderr: ${stderr}`);
    assert.ok(/Listening on: ws:\/\/127\.0\.0\.1:\d+/.test(output), `stdout: ${output}\nstderr: ${stderr}`);
  } finally {
    child.kill();
    await waitForChildExit(child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function pickFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

test('loadSharedToken does not overwrite a token file created concurrently by another process', { timeout: 15000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-race-'));
  const file = path.join(dir, 'secret.token');
  const authUrl = pathToFileURL(path.join(ROOT, 'bridge', 'core', 'auth.js')).href;
  const workerCode = [
    `import crypto from 'node:crypto';`,
    `import { loadSharedToken } from ${JSON.stringify(authUrl)};`,
    `const value = loadSharedToken(process.env.TARGET_TOKEN_FILE, { restrict: () => true });`,
    `process.stdout.write(crypto.createHash('sha256').update(value).digest('hex'));`,
  ].join('\n');

  const runWorker = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', workerCode], {
      cwd: ROOT,
      env: { ...process.env, TARGET_TOKEN_FILE: file },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.once('error', reject);
    // 'exit'는 stdio flush보다 먼저 오므로 'close'에서 stderr를 읽어야 잘리지 않는다.
    child.once('close', (code) => resolve({ code, stdout: stdout.trim(), stderr }));
  });

  try {
    const results = await Promise.all([runWorker(), runWorker(), runWorker(), runWorker()]);
    const saved = fs.readFileSync(file, 'utf8').trim();
    assert.ok(/^agy-[0-9a-f]{48}$/.test(saved));
    const expectedDigest = sha256Hex(saved);

    for (const result of results) {
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout, expectedDigest);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadSharedToken replaces an empty token file left by a crashed startup', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-empty-'));
  const file = path.join(dir, 'secret.token');
  try {
    fs.writeFileSync(file, '', 'utf8');
    const token = loadSharedToken(file);
    assert.match(token, /^agy-[0-9a-f]{48}$/);
    assert.equal(fs.readFileSync(file, 'utf8').trim(), token);
    assert.deepEqual(fs.readdirSync(dir), ['secret.token']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a generated token prefix long enough to be a custom token is rejected and repaired', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-truncated-'));
  const file = path.join(dir, 'secret.token');
  const prefix = `agy-${'a'.repeat(32)}`;
  try {
    fs.writeFileSync(file, prefix, 'utf8');
    assert.equal(readSharedToken(file, { retry: false }).state, 'short');
    const token = loadSharedToken(file);
    assert.match(token, /^agy-[0-9a-f]{48}$/);
    assert.equal(fs.readFileSync(file, 'utf8').trim(), token);
    assert.deepEqual(fs.readdirSync(dir), ['secret.token']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadSharedToken repairs a truncated token file shared by concurrent processes', { timeout: 15000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-repair-race-'));
  const file = path.join(dir, 'secret.token');
  const authUrl = pathToFileURL(path.join(ROOT, 'bridge', 'core', 'auth.js')).href;
  const workerCode = [
    `import crypto from 'node:crypto';`,
    `import { loadSharedToken } from ${JSON.stringify(authUrl)};`,
    `const value = loadSharedToken(process.env.TARGET_TOKEN_FILE, { restrict: () => true });`,
    `process.stdout.write(crypto.createHash('sha256').update(value).digest('hex'));`,
  ].join('\n');
  const runWorker = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', workerCode], {
      cwd: ROOT,
      env: { ...process.env, TARGET_TOKEN_FILE: file },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout: stdout.trim(), stderr }));
  });

  try {
    const truncated = 'agy-truncated';
    fs.writeFileSync(file, truncated, 'utf8');
    const results = await Promise.all([runWorker(), runWorker(), runWorker(), runWorker()]);
    const saved = fs.readFileSync(file, 'utf8').trim();
    assert.ok(/^agy-[0-9a-f]{48}$/.test(saved));
    const expectedDigest = sha256Hex(saved);
    for (const result of results) {
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout, expectedDigest, `a process kept a token that was not in the file (stderr: ${result.stderr})`);
    }
    assert.deepEqual(fs.readdirSync(dir), ['secret.token']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadSharedToken restricts the token temp file before the token is written', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-temp-order-'));
  const file = path.join(dir, 'secret.token');
  const restrictedContents = [];
  const restrict = (target) => {
    if (target.endsWith('.tmp')) restrictedContents.push(fs.readFileSync(target, 'utf8'));
    return true;
  };
  try {
    const token = loadSharedToken(file, { restrict });
    assert.deepEqual(restrictedContents, ['']);
    assert.equal(fs.readFileSync(file, 'utf8').trim(), token);
    assert.deepEqual(fs.readdirSync(dir), ['secret.token']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadSharedToken restricts the temp file ACL before the token is written', { skip: process.platform !== 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-temp-acl-'));
  const file = path.join(dir, 'secret.token');
  const observed = [];
  const restrict = (target) => {
    if (!target.endsWith('.tmp')) return restrictTokenFile(target);
    const content = fs.readFileSync(target, 'utf8');
    const ok = restrictTokenFile(target);
    observed.push({ content, ok, ...windowsAclEntries(target) });
    return ok;
  };
  try {
    const token = loadSharedToken(file, { restrict });
    const username = os.userInfo().username.toLowerCase();
    assert.equal(observed.length, 1);
    assert.equal(observed[0].content, '');
    assert.equal(observed[0].ok, true);
    assert.doesNotMatch(observed[0].acl, /\(I\)/);
    assert.ok(observed[0].principals.every((principal) => {
      const tail = principal.split('\\').pop().toLowerCase();
      return tail === username || tail === 'system';
    }));
    assert.equal(fs.readFileSync(file, 'utf8').trim(), token);
    assert.deepEqual(fs.readdirSync(dir), ['secret.token']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadSharedToken adopts a valid token that appears during a failed repair', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-repair-adopt-'));
  const file = path.join(dir, 'secret.token');
  const publishedByOther = `agy-${'b'.repeat(48)}`;
  t.mock.method(fs, 'renameSync', () => {
    fs.writeFileSync(file, publishedByOther);
    throw Object.assign(new Error('destination is busy'), { code: 'EBUSY' });
  });
  try {
    fs.writeFileSync(file, 'agy-truncated', 'utf8');
    const token = loadSharedToken(file, { restrict: () => true });
    assert.equal(token, publishedByOther);
    assert.equal(fs.readFileSync(file, 'utf8'), publishedByOther);
    assert.deepEqual(fs.readdirSync(dir), ['secret.token']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadSharedToken does not delete a new owner lock during a handoff', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-lock-handoff-'));
  const file = path.join(dir, 'secret.token');
  const lock = `${file}.lock`;
  const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  const replacement = JSON.stringify({ host: os.hostname(), pid: process.pid });
  const publishedByOwner = `agy-${'b'.repeat(48)}`;
  const read = fs.readFileSync;
  const write = fs.writeFileSync;
  let contended = false;
  let handedOff = false;
  const handoff = () => {
    if (handedOff) return;
    fs.unlinkSync(lock);
    write(lock, replacement);
    handedOff = true;
  };

  try {
    assert.equal(dead.status, 0);
    write(file, 'agy-truncated');
    write(lock, JSON.stringify({ host: os.hostname(), pid: dead.pid }));
    t.mock.method(fs, 'readFileSync', (target, ...args) => {
      const value = read(target, ...args);
      if (target === lock) handoff();
      return value;
    });
    t.mock.method(fs, 'writeFileSync', (target, ...args) => {
      if (target !== lock) return write(target, ...args);
      if (contended) {
        handoff();
        assert.equal(read(lock, 'utf8'), replacement);
        write(file, publishedByOwner);
      }
      try {
        return write(target, ...args);
      } catch (err) {
        if (err.code === 'EEXIST') contended = true;
        throw err;
      }
    });
    assert.equal(loadSharedToken(file, { restrict: () => true }), publishedByOwner);
    assert.equal(read(file, 'utf8'), publishedByOwner);
    assert.equal(read(lock, 'utf8'), replacement);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadSharedToken retries transient Windows lock creation errors', { skip: process.platform !== 'win32' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-lock-permission-'));
  const file = path.join(dir, 'secret.token');
  const lock = `${file}.lock`;
  const write = fs.writeFileSync;
  let attempts = 0;
  try {
    t.mock.method(fs, 'writeFileSync', (target, ...args) => {
      if (target === lock && attempts++ === 0) {
        throw Object.assign(new Error('lock is being deleted'), { code: 'EPERM' });
      }
      return write(target, ...args);
    });
    const token = loadSharedToken(file, { restrict: () => true });
    assert.match(token, /^agy-[0-9a-f]{48}$/);
    assert.equal(fs.readFileSync(file, 'utf8'), token);
    assert.equal(attempts, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadSharedToken reports persistent Windows lock creation errors', { skip: process.platform !== 'win32' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-lock-denied-'));
  const file = path.join(dir, 'secret.token');
  const write = fs.writeFileSync;
  let now = Date.now();
  try {
    t.mock.method(Date, 'now', () => (now += 1000));
    t.mock.method(fs, 'writeFileSync', (target, ...args) => {
      if (target === `${file}.lock`) throw Object.assign(new Error('access denied'), { code: 'EACCES' });
      return write(target, ...args);
    });
    assert.throws(() => loadSharedToken(file, { restrict: () => true }), (err) =>
      /Could not lock shared token file/.test(err.message) && err.cause?.code === 'EACCES');
    assert.equal(fs.existsSync(file), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadSharedToken fails without reclaiming a stale lock of unknown ownership', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-lock-stale-'));
  const file = path.join(dir, 'secret.token');
  const lock = `${file}.lock`;
  try {
    fs.writeFileSync(file, 'agy-truncated');
    fs.writeFileSync(lock, 'unreadable-owner');
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, past, past);
    let now = Date.now();
    t.mock.method(Date, 'now', () => (now += 60_000));
    assert.throws(() => loadSharedToken(file, { restrict: () => true }), /Timed out waiting for shared token lock/);
    assert.equal(fs.readFileSync(lock, 'utf8'), 'unreadable-owner');
    assert.equal(fs.readFileSync(file, 'utf8'), 'agy-truncated');
    assert.deepEqual(fs.readdirSync(dir).sort(), ['secret.token', 'secret.token.lock']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadSharedToken includes owner host and pid in lock timeout error', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-lock-owner-'));
  const file = path.join(dir, 'secret.token');
  const lock = `${file}.lock`;
  try {
    fs.writeFileSync(lock, JSON.stringify({ host: 'dev-box', pid: 4242 }));
    let now = Date.now();
    t.mock.method(Date, 'now', () => (now += 60_000));
    assert.throws(
      () => loadSharedToken(file, { restrict: () => true }),
      /Timed out waiting for shared token lock .* \(owner: host=dev-box, pid=4242\)\./,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('getSharedTokenFile rejects relative AGY_BRIDGE_TOKEN_FILE paths', () => {
  const original = process.env.AGY_BRIDGE_TOKEN_FILE;
  try {
    process.env.AGY_BRIDGE_TOKEN_FILE = 'relative/secret.token';
    assert.throws(() => getSharedTokenFile(), /AGY_BRIDGE_TOKEN_FILE must be an absolute path/);
  } finally {
    if (original === undefined) delete process.env.AGY_BRIDGE_TOKEN_FILE;
    else process.env.AGY_BRIDGE_TOKEN_FILE = original;
  }
});

test('getSharedTokenFile rejects drive-less root AGY_BRIDGE_TOKEN_FILE paths on Windows', {
  skip: process.platform !== 'win32',
}, () => {
  const original = process.env.AGY_BRIDGE_TOKEN_FILE;
  try {
    process.env.AGY_BRIDGE_TOKEN_FILE = '\\shared\\secret.token';
    assert.throws(() => getSharedTokenFile(), /AGY_BRIDGE_TOKEN_FILE must be an absolute path/);
    process.env.AGY_BRIDGE_TOKEN_FILE = '/shared/secret.token';
    assert.throws(() => getSharedTokenFile(), /AGY_BRIDGE_TOKEN_FILE must be an absolute path/);
  } finally {
    if (original === undefined) delete process.env.AGY_BRIDGE_TOKEN_FILE;
    else process.env.AGY_BRIDGE_TOKEN_FILE = original;
  }
});

test('getSharedTokenFile accepts drive-qualified and UNC AGY_BRIDGE_TOKEN_FILE paths on Windows', {
  skip: process.platform !== 'win32',
}, () => {
  const original = process.env.AGY_BRIDGE_TOKEN_FILE;
  try {
    process.env.AGY_BRIDGE_TOKEN_FILE = 'C:\\shared\\secret.token';
    assert.equal(getSharedTokenFile(), 'C:\\shared\\secret.token');
    process.env.AGY_BRIDGE_TOKEN_FILE = '\\\\server\\share\\secret.token';
    assert.equal(getSharedTokenFile(), '\\\\server\\share\\secret.token');
  } finally {
    if (original === undefined) delete process.env.AGY_BRIDGE_TOKEN_FILE;
    else process.env.AGY_BRIDGE_TOKEN_FILE = original;
  }
});

test('readSharedToken retries while the token file is still empty', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-retry-'));
  const file = path.join(dir, 'secret.token');
  const token = `agy-${'a'.repeat(48)}`;
  const originalReadFileSync = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = (...args) => {
    if (args[0] === file) {
      // 브리지가 파일을 만든 직후처럼 처음 두 번은 빈 내용이 보인다고 가정한다.
      reads += 1;
      return reads < 3 ? '' : `${token}\n`;
    }
    return originalReadFileSync(...args);
  };
  try {
    const read = readSharedToken(file);
    assert.equal(read.state, 'valid');
    assert.equal(read.token, token);
    assert.ok(reads >= 3);
  } finally {
    fs.readFileSync = originalReadFileSync;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadSharedToken preserves the valid token that wins publication', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-replace-race-'));
  const file = path.join(dir, 'secret.token');
  const publishedByOther = `agy-${'c'.repeat(48)}`;
  t.mock.method(fs, 'linkSync', (_source, target) => {
    fs.writeFileSync(target, publishedByOther, { flag: 'wx' });
    throw Object.assign(new Error('file exists'), { code: 'EEXIST' });
  });
  try {
    assert.equal(loadSharedToken(file, { restrict: () => true }), publishedByOther);
    assert.equal(fs.readFileSync(file, 'utf8'), publishedByOther);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadSharedToken preserves a restricted token once a reader has adopted it', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-published-'));
  const file = path.join(dir, 'secret.token');
  let adopted;
  for (const publish of ['linkSync', 'renameSync']) {
    const original = fs[publish];
    t.mock.method(fs, publish, (source, target) => {
      original(source, target);
      adopted = loadSharedToken(file, { restrict: () => true });
    });
  }
  try {
    const token = loadSharedToken(file, { restrict: (target) => target !== file });
    assert.equal(token, adopted);
    assert.equal(fs.readFileSync(file, 'utf8'), adopted);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readSharedToken with retryMissing retries when token file is temporarily missing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-retry-missing-'));
  const file = path.join(dir, 'secret.token');
  const token = `agy-${'d'.repeat(48)}`;
  const originalReadFileSync = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = (...args) => {
    if (args[0] === file) {
      reads += 1;
      if (reads < 3) {
        const err = new Error('ENOENT');
        err.code = 'ENOENT';
        throw err;
      }
      return `${token}\n`;
    }
    return originalReadFileSync(...args);
  };
  try {
    const read = readSharedToken(file, { retryMissing: true });
    assert.equal(read.state, 'valid');
    assert.equal(read.token, token);
    assert.ok(reads >= 3);
  } finally {
    fs.readFileSync = originalReadFileSync;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadSharedToken publishes a complete staged token when hard links are unsupported', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-fallback-'));
  const file = path.join(dir, 'secret.token');
  const rename = fs.renameSync;
  let beforePublish;
  let staged;
  t.mock.method(fs, 'linkSync', () => {
    throw Object.assign(new Error('hard links are unsupported'), { code: 'ENOTSUP' });
  });
  t.mock.method(fs, 'renameSync', (source, target) => {
    beforePublish = readSharedToken(file, { retry: false }).state;
    staged = fs.readFileSync(source, 'utf8');
    rename(source, target);
  });
  try {
    const token = loadSharedToken(file, { restrict: () => true });
    assert.equal(beforePublish, 'missing');
    assert.match(staged, /^agy-[0-9a-f]{48}$/);
    assert.equal(token, staged);
    assert.equal(fs.readFileSync(file, 'utf8'), token);
    assert.deepEqual(fs.readdirSync(dir), ['secret.token']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadSharedToken leaves the short file intact when links and rename-over-existing fail', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-repair-failed-'));
  const file = path.join(dir, 'secret.token');
  const rename = fs.renameSync;
  t.mock.method(fs, 'linkSync', () => {
    throw Object.assign(new Error('hard links are unsupported'), { code: 'ENOTSUP' });
  });
  t.mock.method(fs, 'renameSync', (source, target) => {
    if (fs.existsSync(target)) throw Object.assign(new Error('destination exists'), { code: 'EEXIST' });
    rename(source, target);
  });
  try {
    fs.writeFileSync(file, 'agy-truncated');
    assert.throws(() => loadSharedToken(file, { restrict: () => true }), /Could not persist shared token file/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'agy-truncated');
    assert.deepEqual(fs.readdirSync(dir), ['secret.token']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadSharedToken never publishes a partially written staging file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-partial-write-'));
  const file = path.join(dir, 'secret.token');
  const write = fs.writeFileSync;
  let whileWriting;
  t.mock.method(fs, 'writeFileSync', (target, value, ...options) => {
    if (typeof value !== 'string' || !/^agy-[0-9a-f]{48}$/.test(value)) {
      return write(target, value, ...options);
    }
    write(target, value.slice(0, 25), ...options);
    whileWriting = readSharedToken(file, { retry: false }).state;
    throw Object.assign(new Error('disk write failed'), { code: 'EIO' });
  });
  try {
    assert.throws(() => loadSharedToken(file, { restrict: () => true }), /Could not persist shared token file/);
    assert.equal(whileWriting, 'missing');
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the bridge entrypoint fails startup when the shared token cannot be persisted', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-start-failed-'));
  try {
    const env = {
      ...process.env,
      AGY_BRIDGE_HOST: '127.0.0.1',
      AGY_BRIDGE_PORT: '0',
      AGY_BRIDGE_TOKEN_FILE: path.join(dir, 'missing', 'secret.token'),
    };
    delete env.AGY_BRIDGE_TOKEN;
    const child = spawnSync(process.execPath, [path.join(ROOT, 'bridge', 'server.js')], {
      cwd: ROOT, env, encoding: 'utf8', timeout: 8000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 1);
    assert.match(child.stderr, /Failed to start bridge: Error: Could not lock shared token file/);
    assert.doesNotMatch(child.stdout, /Listening on:/);
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('concurrent first-run bridge startup preserves the shared token for stdio MCP', { timeout: 20000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-first-run-'));
  const tokenFile = path.join(dir, 'secret.token');
  const bridges = [];
  let mcpChild = null;
  try {
    const port = await pickFreePort();
    const baseEnv = {
      ...process.env,
      AGY_BRIDGE_HOST: '127.0.0.1',
      AGY_BRIDGE_PORT: String(port),
      AGY_BRIDGE_TOKEN_FILE: tokenFile,
    };
    delete baseEnv.AGY_BRIDGE_TOKEN;

    const launchBridge = () => {
      const child = spawn(process.execPath, [path.join(ROOT, 'bridge', 'server.js')], {
        cwd: ROOT,
        env: baseEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const state = { child, stdout: '', stderr: '' };
      state.closed = new Promise((resolve) => { child.once('close', resolve); });
      child.stdout.on('data', (chunk) => { state.stdout += chunk.toString('utf8'); });
      child.stderr.on('data', (chunk) => { state.stderr += chunk.toString('utf8'); });
      return state;
    };

    bridges.push(launchBridge());
    bridges.push(launchBridge());
    const deadline = Date.now() + 12000;
    const listeningLine = `Listening on: ws://127.0.0.1:${port}`;
    const isListening = (b) => b.stdout.includes(listeningLine) && b.child.exitCode === null;
    while (Date.now() < deadline) {
      const winner = bridges.find(isListening);
      const loser = bridges.find((b) => b !== winner && b.child.exitCode !== null);
      if (winner && loser) break;
      await timersPromises.setTimeout(25);
    }

    const winner = bridges.find(isListening);
    const loser = bridges.find((b) => b !== winner && b.child.exitCode !== null);
    assert.ok(winner, 'expected one bridge process to bind the port');
    assert.ok(loser, 'expected the competing bridge process to exit on port conflict');
    assert.notEqual(loser.child.exitCode, 0);
    // 'exit'는 stdio flush보다 먼저 오므로 마지막 오류 줄까지 읽은 뒤에 확인한다.
    await loser.closed;
    assert.match(loser.stderr, /EADDRINUSE|already in use/i);

    const savedToken = fs.readFileSync(tokenFile, 'utf8').trim();
    assert.match(savedToken, /^agy-[0-9a-f]{48}$/);

    for (const b of bridges) {
      assert.equal(b.stdout.includes(savedToken), false);
      assert.equal(b.stderr.includes(savedToken), false);
    }

    mcpChild = spawn(process.execPath, [path.join(ROOT, 'bridge', 'mcp.js')], {
      cwd: ROOT,
      env: baseEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let mcpStdout = '';
    let mcpStderr = '';
    mcpChild.stdout.on('data', (chunk) => { mcpStdout += chunk.toString('utf8'); });
    mcpChild.stderr.on('data', (chunk) => { mcpStderr += chunk.toString('utf8'); });

    mcpChild.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'race-test', version: '0' } },
    })}\n`);

    const mcpDeadline = Date.now() + 8000;
    while (!mcpStdout.includes('\n') && mcpChild.exitCode === null && Date.now() < mcpDeadline) {
      await timersPromises.setTimeout(20);
    }

    assert.equal(mcpChild.exitCode, null, `MCP exited early: ${mcpStderr.replaceAll(savedToken, '[redacted]')}`);
    assert.ok(mcpStdout.includes('\n'), `MCP produced no response: ${mcpStderr.replaceAll(savedToken, '[redacted]')}`);
    const response = JSON.parse(mcpStdout.split('\n')[0]);
    assert.equal(response.id, 1);
    assert.equal(response.error, undefined);
    assert.equal(response.result.serverInfo.name, 'skunk-browser-use');
    assert.equal(mcpStdout.includes(savedToken), false);
    assert.equal(mcpStderr.includes(savedToken), false);
  } finally {
    if (mcpChild) {
      mcpChild.kill();
      await waitForChildExit(mcpChild);
    }
    for (const b of bridges) {
      b.child.kill();
      await waitForChildExit(b.child);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadSharedToken only removes stale temp files matching the generated pattern', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-temp-cleanup-'));
  const file = path.join(dir, 'secret.token');
  const staleTemp = path.join(dir, 'secret.token.12345.deadbeef.tmp');
  const backupTmp = path.join(dir, 'secret.token.backup.tmp');
  const wrongHexTmp = path.join(dir, 'secret.token.12345.nothex.tmp');
  const past = new Date(Date.now() - 15 * 60 * 1000);
  try {
    for (const target of [staleTemp, backupTmp, wrongHexTmp]) {
      fs.writeFileSync(target, 'keep-or-clean', 'utf8');
      fs.utimesSync(target, past, past);
    }
    const token = loadSharedToken(file, { restrict: () => true });
    assert.match(token, /^agy-[0-9a-f]{48}$/);
    assert.equal(fs.existsSync(staleTemp), false);
    assert.equal(fs.readFileSync(backupTmp, 'utf8'), 'keep-or-clean');
    assert.equal(fs.readFileSync(wrongHexTmp, 'utf8'), 'keep-or-clean');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readSharedToken with maxWaitMs keeps waiting past the default retry window', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-wait-deadline-'));
  const file = path.join(dir, 'secret.token');
  const token = `agy-${'e'.repeat(48)}`;
  const start = Date.now();
  const originalReadFileSync = fs.readFileSync;
  fs.readFileSync = (...args) => {
    if (args[0] === file) {
      if (Date.now() - start < 650) return 'agy-truncated';
      return `${token}\n`;
    }
    return originalReadFileSync(...args);
  };
  try {
    const read = readSharedToken(file, { retryMissing: true, maxWaitMs: 2000 });
    assert.equal(read.state, 'valid');
    assert.equal(read.token, token);
    assert.ok(Date.now() - start >= 650);
  } finally {
    fs.readFileSync = originalReadFileSync;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('simultaneous bridge and stdio MCP startup recovers a truncated token file', { timeout: 20000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-simultaneous-mcp-'));
  const tokenFile = path.join(dir, 'secret.token');
  let bridgeChild = null;
  let mcpChild = null;
  try {
    fs.writeFileSync(tokenFile, 'agy-truncated', 'utf8');
    const port = await pickFreePort();
    const env = {
      ...process.env,
      AGY_BRIDGE_HOST: '127.0.0.1',
      AGY_BRIDGE_PORT: String(port),
      AGY_BRIDGE_TOKEN_FILE: tokenFile,
    };
    delete env.AGY_BRIDGE_TOKEN;

    bridgeChild = spawn(process.execPath, [path.join(ROOT, 'bridge', 'server.js')], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    mcpChild = spawn(process.execPath, [path.join(ROOT, 'bridge', 'mcp.js')], {
      cwd: ROOT,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let mcpStdout = '';
    let mcpStderr = '';
    let bridgeStderr = '';
    bridgeChild.stderr.on('data', (chunk) => { bridgeStderr += chunk.toString('utf8'); });
    mcpChild.stdout.on('data', (chunk) => { mcpStdout += chunk.toString('utf8'); });
    mcpChild.stderr.on('data', (chunk) => { mcpStderr += chunk.toString('utf8'); });

    mcpChild.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'simultaneous-test', version: '0' } },
    })}\n`);

    const deadline = Date.now() + 12000;
    while (!mcpStdout.includes('\n') && mcpChild.exitCode === null && Date.now() < deadline) {
      await timersPromises.setTimeout(20);
    }

    const savedToken = fs.readFileSync(tokenFile, 'utf8').trim();
    assert.match(savedToken, /^agy-[0-9a-f]{48}$/);
    assert.equal(mcpChild.exitCode, null, `MCP exited early: ${mcpStderr.replaceAll(savedToken, '[redacted]')} (bridge stderr: ${bridgeStderr.replaceAll(savedToken, '[redacted]')})`);
    assert.ok(mcpStdout.includes('\n'), `MCP produced no response: ${mcpStderr.replaceAll(savedToken, '[redacted]')}`);
    const response = JSON.parse(mcpStdout.split('\n')[0]);
    assert.equal(response.id, 1);
    assert.equal(response.error, undefined);
    assert.equal(response.result.serverInfo.name, 'skunk-browser-use');
    assert.equal(mcpStdout.includes(savedToken), false);
    assert.equal(mcpStderr.includes(savedToken), false);
  } finally {
    if (mcpChild) {
      mcpChild.kill();
      await waitForChildExit(mcpChild);
    }
    if (bridgeChild) {
      bridgeChild.kill();
      await waitForChildExit(bridgeChild);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('simultaneous bridge and stdio MCP startup waits past TOKEN_LOCK_WAIT_MS when recovery publish is delayed', { timeout: 25000 }, async () => {
  assert.ok(TOKEN_READY_WAIT_MS > TOKEN_LOCK_WAIT_MS);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-delayed-publish-mcp-'));
  const tokenFile = path.join(dir, 'secret.token');
  const lockFile = `${tokenFile}.lock`;
  let bridgeChild = null;
  let mcpChild = null;
  let releaseTimer = null;
  try {
    fs.writeFileSync(tokenFile, 'agy-truncated', 'utf8');
    fs.writeFileSync(lockFile, JSON.stringify({ host: os.hostname(), pid: process.pid }), 'utf8');
    const port = await pickFreePort();
    const env = {
      ...process.env,
      AGY_BRIDGE_HOST: '127.0.0.1',
      AGY_BRIDGE_PORT: String(port),
      AGY_BRIDGE_TOKEN_FILE: tokenFile,
    };
    delete env.AGY_BRIDGE_TOKEN;

    mcpChild = spawn(process.execPath, [path.join(ROOT, 'bridge', 'mcp.js')], {
      cwd: ROOT,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let mcpStdout = '';
    let mcpStderr = '';
    let bridgeStderr = '';
    mcpChild.stdout.on('data', (chunk) => { mcpStdout += chunk.toString('utf8'); });
    mcpChild.stderr.on('data', (chunk) => { mcpStderr += chunk.toString('utf8'); });

    mcpChild.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'delayed-publish-test', version: '0' } },
    })}\n`);

    const start = Date.now();
    releaseTimer = setTimeout(() => {
      try {
        fs.unlinkSync(lockFile);
      } catch {
      }
    }, TOKEN_LOCK_WAIT_MS + 150);

    await timersPromises.setTimeout(1000);
    bridgeChild = spawn(process.execPath, [path.join(ROOT, 'bridge', 'server.js')], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    bridgeChild.stderr.on('data', (chunk) => { bridgeStderr += chunk.toString('utf8'); });

    const deadline = Date.now() + TOKEN_READY_WAIT_MS + 5000;
    while (!mcpStdout.includes('\n') && mcpChild.exitCode === null && Date.now() < deadline) {
      await timersPromises.setTimeout(20);
    }

    const elapsedMs = Date.now() - start;
    const savedToken = fs.readFileSync(tokenFile, 'utf8').trim();
    assert.match(savedToken, /^agy-[0-9a-f]{48}$/, `MCP stderr: ${mcpStderr.replaceAll(savedToken, '[redacted]')} (bridge stderr: ${bridgeStderr.replaceAll(savedToken, '[redacted]')})`);
    assert.ok(elapsedMs >= TOKEN_LOCK_WAIT_MS + 150);
    assert.equal(mcpChild.exitCode, null, `MCP exited early: ${mcpStderr.replaceAll(savedToken, '[redacted]')} (bridge stderr: ${bridgeStderr.replaceAll(savedToken, '[redacted]')})`);
    assert.ok(mcpStdout.includes('\n'), `MCP produced no response: ${mcpStderr.replaceAll(savedToken, '[redacted]')}`);
    const response = JSON.parse(mcpStdout.split('\n')[0]);
    assert.equal(response.id, 1);
    assert.equal(response.error, undefined);
    assert.equal(response.result.serverInfo.name, 'skunk-browser-use');
    assert.equal(mcpStdout.includes(savedToken), false);
    assert.equal(mcpStderr.includes(savedToken), false);
  } finally {
    if (releaseTimer) clearTimeout(releaseTimer);
    if (mcpChild) {
      mcpChild.kill();
      await waitForChildExit(mcpChild);
    }
    if (bridgeChild) {
      bridgeChild.kill();
      await waitForChildExit(bridgeChild);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
