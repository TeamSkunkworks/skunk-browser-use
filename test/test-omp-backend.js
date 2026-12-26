import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { agentSupportsImages, resolveAgentBackend } from '../bridge/backends/agent-backends.js';
import { findAgentCli } from '../bridge/backends/agent-process.js';
import { ompBackend } from '../bridge/backends/omp-backend.js';
import { AGENT_BACKENDS, agentCliName, agentCliPathEnv, agentSettingKey } from '../extension/shared/agent-backend.js';

function fakeProcess(lines, { code = 0, stderr = '' } = {}) {
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.stdin = new PassThrough();
  proc.stdin.on('finish', () => {
    setImmediate(() => {
      for (const line of lines) {
        proc.stdout.write(`${typeof line === 'string' ? line : JSON.stringify(line)}\n`);
      }
      if (stderr) proc.stderr.write(stderr);
      proc.stdout.end();
      proc.stderr.end();
      proc.emit('close', code);
    });
  });
  return proc;
}

function makeFakeCli(onSpawn, env = {}) {
  const calls = [];
  return {
    calls,
    cli: {
      path: '/fake/omp',
      env,
      spawn(args, options) {
        calls.push({ args, options });
        return onSpawn(args, options, calls.length);
      },
    },
  };
}

function makeOmpCli(onRun, env) {
  let runs = 0;
  return makeFakeCli((args, options) => args[0] === '--version'
    ? fakeProcess(['omp/19.6.1'])
    : onRun(++runs, args, options), env);
}

const OMP_SESSION_ID = 'd289ba68-741b-45ba-aeb4-03c3f3dfa059';

test('resolveAgentBackend and shared metadata include omp', () => {
  assert.equal(resolveAgentBackend('omp', {}), 'omp');
  assert.equal(resolveAgentBackend('', { AGENT_BACKEND: 'omp' }), 'omp');
  assert.equal(agentSupportsImages('omp'), false);
  assert.ok(AGENT_BACKENDS.includes('omp'));
  assert.equal(agentCliName('omp'), 'OMP');
  assert.equal(agentCliPathEnv('omp'), 'OMP_PATH');
  assert.equal(agentSettingKey('omp', 'preferredModel'), 'preferredModelOmp');
  assert.equal(agentSettingKey('omp', 'preferredEffort'), 'preferredEffortOmp');
});

test('findAgentCli resolves omp binary and honors OMP_PATH', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-cli-find-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.method(os, 'homedir', () => root);
  const binName = process.platform === 'win32' ? 'omp.exe' : 'omp';
  const ompPath = path.join(root, binName);
  fs.writeFileSync(ompPath, '', { mode: 0o755 });
  const env = { PATH: root };
  assert.equal(findAgentCli('omp', env)?.path, ompPath);
  const customPath = path.join(root, process.platform === 'win32' ? 'custom-omp.exe' : 'custom-omp');
  fs.writeFileSync(customPath, '', { mode: 0o755 });
  assert.equal(findAgentCli('omp', { ...env, OMP_PATH: customPath })?.path, customPath);
});

test('omp checkStatus reports notInstalled, incompatible, notLoggedIn, and loggedIn with models', async () => {
  const missing = await ompBackend.checkStatus({ cli: null });
  assert.equal(missing.installed, false);
  assert.equal(missing.reason, 'notInstalled');
  assert.equal(missing.errorKey, 'bridge.status.omp.notInstalled');

  const incompatible = await ompBackend.checkStatus({
    cli: { path: '/fake/omp', env: {} },
    run: async () => ({ code: 0, stdout: 'unknown-cli 1.0\n', stderr: '' }),
  });
  assert.equal(incompatible.installed, true);
  assert.equal(incompatible.loggedIn, false);
  assert.equal(incompatible.reason, 'incompatible');
  assert.equal(incompatible.errorKey, 'bridge.status.omp.incompatible');

  for (const stdout of ['not-json', '{}', '[]', '{"data":[]}']) {
    const invalidModels = await ompBackend.checkStatus({
      cli: { path: '/fake/omp', env: {} },
      run: async ([command]) => ({
        code: 0,
        stdout: command === '--version' ? 'omp/19.6.1\n' : stdout,
        stderr: '',
      }),
    });
    assert.equal(invalidModels.installed, true);
    assert.equal(invalidModels.loggedIn, false);
    assert.equal(invalidModels.cliVersion, '19.6.1');
    assert.equal(invalidModels.reason, 'exited');
    assert.equal(invalidModels.errorKey, 'bridge.status.omp.launchFailed');
    assert.match(invalidModels.error, /invalid JSON/i);
  }

  for (const stdout of ['{"models":[]}', '{"models":[{"kind":"embedding","id":"embed-1"}]}']) {
    const loggedOut = await ompBackend.checkStatus({
      cli: { path: '/fake/omp', env: {} },
      run: async ([command]) => ({
        code: 0,
        stdout: command === '--version' ? 'omp/19.6.1\n' : stdout,
        stderr: '',
      }),
    });
    assert.equal(loggedOut.installed, true);
    assert.equal(loggedOut.loggedIn, false);
    assert.equal(loggedOut.reason, 'notLoggedIn');
    assert.equal(loggedOut.errorKey, 'bridge.status.omp.notLoggedIn');
  }

  const ready = await ompBackend.checkStatus({
    cli: { path: '/fake/omp', env: {} },
    run: async (args) => {
      if (args[0] === '--version') return { code: 0, stdout: 'omp/19.6.1\n', stderr: '' };
      assert.deepEqual(args, ['models', '--json', '--no-extensions']);
      return {
        code: 0,
        stdout: JSON.stringify({
          models: [
            { provider: 'openai-codex', kind: 'chat', id: 'gpt-5.6-luna', selector: 'openai-codex/gpt-5.6-luna' },
            { provider: 'xai-oauth', kind: 'chat', id: 'grok-4.3' },
            { provider: 'openai-codex', kind: 'embedding', id: 'text-embedding-3' },
          ],
        }),
        stderr: '',
      };
    },
  });
  assert.equal(ready.installed, true);
  assert.equal(ready.loggedIn, true);
  assert.equal(ready.cliVersion, '19.6.1');
  assert.deepEqual(ready.availableModels, ['openai-codex/gpt-5.6-luna', 'xai-oauth/grok-4.3']);
});

test('omp status propagates aborts during version and model probes', async () => {
  for (const abortDuring of ['--version', 'models']) {
    const controller = new AbortController();
    const reason = new Error('status cancelled');
    await assert.rejects(ompBackend.checkStatus({
      cli: { env: {} },
      signal: controller.signal,
      run: async ([command]) => {
        if (command === abortDuring) {
          controller.abort(reason);
          throw reason;
        }
        return { code: 0, stdout: 'omp/19.6.1\n', stderr: '' };
      },
    }), (err) => err === reason);
  }
});

test('omp refuses to send a turn when version cannot be verified', async (t) => {
  const { cli, calls } = makeFakeCli(() => fakeProcess(['invalid-version']));
  const transport = await ompBackend.createTransport({ cli, cwd: os.tmpdir() });
  t.after(() => transport.close());
  await assert.rejects(transport.request('hello'), { code: 'unsupported' });
  assert.deepEqual(calls.map(({ args }) => args), [['--version']]);
});

test('omp transport streams text, reasoning, usage without double counting, and resumes session ID', async (t) => {
  const { cli, calls } = makeOmpCli((run) => fakeProcess([
    { type: 'session', version: 3, id: OMP_SESSION_ID },
    { type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } },
    { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'step ' } },
    { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '1' } },
    { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'ok' } },
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: run === 1 ? '{"action":"done","message":"ok"}' : '{"action":"done","message":"second"}' }],
        usage: { input: 100, output: 20, reasoningTokens: 8, cacheRead: 10, cacheWrite: 5, totalTokens: 135 },
        stopReason: 'stop',
      },
    },
    {
      type: 'turn_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: run === 1 ? '{"action":"done","message":"ok"}' : '{"action":"done","message":"second"}' }],
        usage: { input: 100, output: 20, reasoningTokens: 8, cacheRead: 10, cacheWrite: 5, totalTokens: 135 },
        stopReason: 'stop',
      },
      toolResults: [],
    },
  ]));

  const transport = await ompBackend.createTransport({
    cli,
    cwd: os.tmpdir(),
    model: 'openai-codex/gpt-5.6-luna',
    effort: 'high',
  });
  t.after(() => transport.close());

  const first = await transport.request('hello');
  assert.equal(first.text, '{"action":"done","message":"ok"}');
  assert.equal(first.reasoning, 'step 1');
  assert.deepEqual(first.usage, {
    inputTokens: 100,
    outputTokens: 20,
    thinkingTokens: 8,
    cacheReadTokens: 10,
    cacheWriteTokens: 5,
    totalTokens: 135,
  });

  const [, firstRun] = calls;
  assert.ok(firstRun.args.includes('-p'));
  assert.ok(firstRun.args.includes('--mode=json'));
  assert.ok(firstRun.args.includes('--no-tools'));
  assert.ok(firstRun.args.includes('--no-lsp'));
  assert.ok(firstRun.args.includes('--no-extensions'));
  assert.ok(firstRun.args.includes('--model'));
  assert.ok(firstRun.args.includes('openai-codex/gpt-5.6-luna'));
  assert.ok(firstRun.args.includes('--thinking'));
  assert.ok(firstRun.args.includes('high'));
  assert.ok(!firstRun.args.includes('--resume'));

  const second = await transport.request('next');
  assert.equal(second.text, '{"action":"done","message":"second"}');
  assert.deepEqual(calls[2].args.slice(-2), ['--resume', OMP_SESSION_ID]);
});

test('omp transport rejects tool events, turn errors, auth failures, missing sessions, and missing session IDs', async (t) => {
  for (const [lines, options, expected] of [
    [[{ type: 'session', id: OMP_SESSION_ID }, { type: 'tool_execution_start', toolName: 'bash' }], {}, /tool event/i],
    [[{ type: 'session', id: OMP_SESSION_ID }, { type: 'message_update', assistantMessageEvent: { type: 'toolcall_start' } }], {}, /tool event/i],
    [[{ type: 'session', id: OMP_SESSION_ID }, { type: 'turn_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Unknown model ID' }, toolResults: [] }], { code: 1 }, /Unknown model ID/],
    [[], { code: 1, stderr: 'Unauthorized: invalid api key' }, { code: 'notLoggedIn' }],
    [[], { code: 1, stderr: 'No default model selected. Use /login, set an API key environment variable, or select a local model with /model or --model.' }, { code: 'notLoggedIn' }],
    [[], { code: 1, stderr: 'error: No API key found for openai-codex.' }, { code: 'notLoggedIn' }],
    [[], { code: 1, stderr: 'Error: Session "11111111-2222-4333-4444-555555555555" not found.' }, { code: 'sessionEnded' }],
    [[{ type: 'turn_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], stopReason: 'stop' }, toolResults: [] }], {}, /did not report a session ID/],
    [[{ type: 'session', id: OMP_SESSION_ID }, { type: 'turn_end', message: { role: 'assistant', content: [{ type: 'text', text: '  ' }], stopReason: 'stop' }, toolResults: [] }], {}, /empty response/],
  ]) {
    const { cli } = makeOmpCli(() => fakeProcess(lines, options));
    const transport = await ompBackend.createTransport({ cli, cwd: os.tmpdir() });
    t.after(() => transport.close());
    await assert.rejects(transport.request('hello'), expected);
  }
});

test('omp transport falls back to turn_end thinking blocks without thinking_delta', async (t) => {
  const { cli } = makeOmpCli(() => fakeProcess([
    { type: 'session', version: 3, id: OMP_SESSION_ID },
    {
      type: 'turn_end',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'first thought' },
          { type: 'thinking', thinking: 'second thought' },
          { type: 'text', text: '{"action":"done","message":"ok"}' },
        ],
        stopReason: 'stop',
      },
      toolResults: [],
    },
  ]));
  const transport = await ompBackend.createTransport({ cli, cwd: os.tmpdir() });
  t.after(() => transport.close());
  const result = await transport.request('hello');
  assert.equal(result.reasoning, 'first thought\nsecond thought');
});

test('omp transport rejects a different session ID after resume', async (t) => {
  const { cli } = makeOmpCli((run) => fakeProcess([
    { type: 'session', version: 3, id: run === 1 ? OMP_SESSION_ID : '11111111-2222-3333-4444-555555555555' },
    {
      type: 'turn_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: '{"action":"done","message":"ok"}' }],
        stopReason: 'stop',
      },
      toolResults: [],
    },
  ]));
  const transport = await ompBackend.createTransport({ cli, cwd: os.tmpdir() });
  t.after(() => transport.close());
  await transport.request('first');
  await assert.rejects(transport.request('second'), /different session ID after resume/i);
});
