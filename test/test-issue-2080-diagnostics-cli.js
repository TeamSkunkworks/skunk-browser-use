import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { resolveModelAndEffort } from '../bridge/backends/agy-client.js';
import { diagnoseAgentCli } from '../bridge/backends/agent-process.js';
import { claudeBackend } from '../bridge/backends/claude-backend.js';
import { supportErrorType, classifySupportError } from '../bridge/core/dev-log-support-schema.js';
import { loadSharedToken } from '../bridge/core/auth.js';
import { createBridge } from '../bridge/core/bridge-factory.js';
import { parseBridgePort } from '../bridge/server.js';
import { validateToolArguments } from '../bridge/mcp/mcp-protocol.js';
import { postRpc } from '../bridge/mcp.js';
import { startFixtureServer } from '../scripts/evaluate-tasks.js';
import { runConnectionDiagnostics } from '../extension/connection/connection-diagnostics.js';
import { setLocale } from '../extension/shared/i18n.js';

test('support error classification covers stream limit, output limit, unsupported, and rate limit errors', () => {
  assert.equal(supportErrorType({ code: 'AGY_STREAM_LINE_LIMIT' }), 'agy_stream_line_limit');
  assert.equal(supportErrorType({ code: 'lineLimitExceeded' }), 'agent_stream_line_limit');
  assert.equal(supportErrorType({ code: 'outputLimitExceeded' }), 'agent_output_limit');
  assert.equal(supportErrorType({ code: 'unsupported' }), 'agent_unsupported');
  assert.equal(supportErrorType({ code: 'AGENT_RATE_LIMIT' }), 'agent_rate_limit');
  assert.equal(classifySupportError('CLI stream record exceeded the line limit'), 'agent_stream_line_limit');
  assert.equal(classifySupportError('HTTP 429: Too Many Requests'), 'agent_rate_limit');
  assert.equal(classifySupportError('quota exceeded for this billing period'), 'agent_rate_limit');
  assert.equal(classifySupportError('billing limit reached'), 'agent_rate_limit');
  assert.equal(classifySupportError('insufficient_quota'), 'agent_rate_limit');
  assert.equal(classifySupportError('billing 페이지를 수정했습니다'), '');
  assert.equal(supportErrorType('billing 페이지를 수정했습니다'), 'unclassified');
});

test('diagnoseAgentCli reports configuredPath and pathError for missing, non-executable, and wrapper paths', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-diag-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const missing = path.join(dir, 'does-not-exist');
  const missingResult = diagnoseAgentCli('claude', { CLAUDE_PATH: missing });
  assert.equal(missingResult.cli, null);
  assert.equal(missingResult.configuredPath, path.resolve(missing));
  assert.equal(missingResult.pathError, 'notFound');

  const dirResult = diagnoseAgentCli('claude', { CLAUDE_PATH: dir });
  assert.equal(dirResult.cli, null);
  assert.equal(dirResult.pathError, 'notExecutable');

  if (process.platform === 'win32') {
    const wrapper = path.join(dir, 'claude.ps1');
    fs.writeFileSync(wrapper, '# ps1 wrapper');
    const wrapperResult = diagnoseAgentCli('claude', { CLAUDE_PATH: wrapper });
    assert.equal(wrapperResult.cli, null);
    assert.equal(wrapperResult.pathError, 'unsupportedWrapper');
  }
});

test('connection diagnostics show configuredPath and specific pathError guidance', async () => {
  setLocale('ko');
  const result = await runConnectionDiagnostics({
    backend: 'claude',
    bridgeClient: { isConnected: () => true, getToken: () => 'tok' },
    connect: async () => true,
    fetchBridgeToken: async () => 'tok',
    extensionId: 'test-ext',
    historyStore: { getSettings: async () => ({ enabled: false }), list: async () => [] },
    checkStatus: async () => ({
      backend: 'claude',
      installed: false,
      loggedIn: false,
      reason: 'notInstalled',
      cliPath: '/bad/claude.ps1',
      configuredPath: '/bad/claude.ps1',
      pathError: 'unsupportedWrapper',
    }),
  });
  const pathRow = result.rows().find((item) => item.key === 'agyPath');
  assert.equal(pathRow.state, 'fail');
  assert.match(pathRow.value, /\/bad\/claude\.ps1/);
  assert.match(pathRow.value, /unsupportedWrapper/);
  assert.match(pathRow.guidance, /CLAUDE_PATH/);
});

test('resolveModelAndEffort does not append effort suffix when available models list is empty', () => {
  const resolved = resolveModelAndEffort([], 'claude-sonnet-4-5', 'low');
  assert.equal(resolved.model, 'claude-sonnet-4-5');
  assert.equal(resolved.effort, 'low');
  const resolvedDefault = resolveModelAndEffort([], 'default', 'high');
  assert.equal(resolvedDefault.model, '');
  assert.equal(resolvedDefault.effort, 'high');
});

test('claude backend exposes cliVersion and default availableModels', async () => {
  const cli = { path: '/fake/claude', env: {} };
  const run = async (args) => {
    if (args[0] === 'auth') return { code: 0, stdout: '{"loggedIn":true}', stderr: '' };
    return { code: 0, stdout: '2.2.10 (Claude Code)', stderr: '' };
  };
  const status = await claudeBackend.checkStatus({ cli, run });
  assert.equal(status.loggedIn, true);
  assert.equal(status.cliVersion, '2.2.10');
  assert.ok(Array.isArray(status.availableModels) && status.availableModels.length > 0);
  assert.equal(status.defaultModel, status.availableModels[0]);
});

test('parseBridgePort validates AGY_BRIDGE_PORT strictly', () => {
  assert.equal(parseBridgePort(undefined), 8765);
  assert.equal(parseBridgePort(''), 8765);
  assert.equal(parseBridgePort('0'), 0);
  assert.equal(parseBridgePort('9000'), 9000);
  assert.throws(() => parseBridgePort('-1'), /Invalid AGY_BRIDGE_PORT/);
  assert.throws(() => parseBridgePort('70000'), /Invalid AGY_BRIDGE_PORT/);
  assert.throws(() => parseBridgePort('8765abc'), /Invalid AGY_BRIDGE_PORT/);
});

test('createBridge throws on invalid AGY_BRIDGE_PORT when port option is omitted', (t) => {
  const prevPort = process.env.AGY_BRIDGE_PORT;
  process.env.AGY_BRIDGE_PORT = 'not-a-port';
  t.after(() => {
    if (prevPort === undefined) delete process.env.AGY_BRIDGE_PORT;
    else process.env.AGY_BRIDGE_PORT = prevPort;
  });

  assert.throws(() => createBridge({ host: '127.0.0.1' }), /Invalid AGY_BRIDGE_PORT/);
  assert.doesNotThrow(() => createBridge({ host: '127.0.0.1', port: 0 }));
});

test('loadSharedToken explains missing parent directory clearly without creating it', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-token-dir-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tokenFile = path.join(root, 'nested', 'dir', 'secret.token');
  assert.throws(() => loadSharedToken(tokenFile, { restrict: () => true }), /Parent directory .* does not exist/);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('validateToolArguments returns type error for non-string get_run_history.query', () => {
  const invalid = validateToolArguments('get_run_history', { query: 123 });
  assert.equal(invalid.ok, false);
  assert.match(invalid.error, /문자열/);
  const tooLong = validateToolArguments('get_run_history', { query: 'a'.repeat(201) });
  assert.equal(tooLong.ok, false);
  assert.match(tooLong.error, /200/);
});

test('postRpc surfaces plain-text HTTP error status and reason', async (t) => {
  const server = http.createServer((_req, res) => {
    res.writeHead(503, 'Service Unavailable', { 'Content-Type': 'text/plain' });
    res.end('Bridge shutting down');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const prevPort = process.env.AGY_BRIDGE_PORT;
  const prevHost = process.env.AGY_BRIDGE_HOST;
  process.env.AGY_BRIDGE_HOST = '127.0.0.1';
  process.env.AGY_BRIDGE_PORT = String(server.address().port);
  t.after(() => {
    if (prevPort === undefined) delete process.env.AGY_BRIDGE_PORT;
    else process.env.AGY_BRIDGE_PORT = prevPort;
    if (prevHost === undefined) delete process.env.AGY_BRIDGE_HOST;
    else process.env.AGY_BRIDGE_HOST = prevHost;
  });

  const response = await postRpc('test-token', { jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.match(response.error.message, /503/);
  assert.match(response.error.message, /Bridge shutting down/);
});

test('scripts support --help and evaluate-tasks returns 400/413 for bad JSON and oversized bodies', async (t) => {
  const scripts = [
    'scripts/evaluate-tasks.js',
    'scripts/measure-agy-session.js',
    'scripts/test-coverage.js',
    'scripts/check-docs.js',
    'scripts/check-test-registry.js',
    'scripts/check-chromium-125.js',
  ];
  for (const script of scripts) {
    const out = execFileSync(process.execPath, [script, '--help'], { encoding: 'utf8' });
    assert.match(out, /Usage:/i, script);
    assert.throws(() => {
      execFileSync(process.execPath, [script, '--unknown-flag-xyz'], { encoding: 'utf8', stdio: 'pipe' });
    }, script);
  }

  const fixture = await startFixtureServer();
  t.after(() => fixture.close());
  const createRes = await fetch(`http://${fixture.host}:${fixture.port}/__eval/runs`, { method: 'POST' });
  const { runPath } = await createRes.json();

  const badJsonRes = await fetch(`http://${fixture.host}:${fixture.port}${runPath}api/form/submit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{invalid json',
  });
  assert.equal(badJsonRes.status, 400);

  const bigRes = await fetch(`http://${fixture.host}:${fixture.port}${runPath}api/form/submit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'x'.repeat(70000) }),
  });
  assert.equal(bigRes.status, 413);
});
