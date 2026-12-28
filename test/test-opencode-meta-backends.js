import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { agentSupportsImages, resolveAgentBackend } from '../bridge/backends/agent-backends.js';
import { findAgentCli } from '../bridge/backends/agent-process.js';
import { metaBackend } from '../bridge/backends/meta-backend.js';
import { opencodeBackend } from '../bridge/backends/opencode-backend.js';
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
      path: '/fake/cli',
      env,
      spawn(args, options) {
        calls.push({ args, options });
        return onSpawn(args, options, calls.length);
      },
    },
  };
}

test('resolveAgentBackend and shared metadata include opencode and meta', () => {
  assert.equal(resolveAgentBackend('opencode', {}), 'opencode');
  assert.equal(resolveAgentBackend('meta', {}), 'meta');
  assert.equal(resolveAgentBackend('', { AGENT_BACKEND: 'opencode' }), 'opencode');
  assert.equal(resolveAgentBackend('', { AGENT_BACKEND: 'meta' }), 'meta');
  assert.equal(agentSupportsImages('opencode'), false);
  assert.equal(agentSupportsImages('meta'), false);
  assert.ok(AGENT_BACKENDS.includes('opencode'));
  assert.ok(AGENT_BACKENDS.includes('meta'));
  assert.equal(agentCliName('opencode'), 'OpenCode');
  assert.equal(agentCliName('meta'), 'Meta (Muse Code)');
  assert.equal(agentCliPathEnv('opencode'), 'OPENCODE_PATH');
  assert.equal(agentCliPathEnv('meta'), 'META_PATH');
  assert.equal(agentSettingKey('opencode', 'preferredModel'), 'preferredModelOpencode');
  assert.equal(agentSettingKey('meta', 'preferredModel'), 'preferredModelMeta');
});

test('findAgentCli resolves meta to muse binary and honors META_PATH', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meta-cli-find-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.method(os, 'homedir', () => root);
  const binName = process.platform === 'win32' ? 'muse.exe' : 'muse';
  const musePath = path.join(root, binName);
  fs.writeFileSync(musePath, '', { mode: 0o755 });
  const env = { PATH: root };
  assert.equal(findAgentCli('meta', env)?.path, musePath);
  const customPath = path.join(root, process.platform === 'win32' ? 'custom-meta.exe' : 'custom-meta');
  fs.writeFileSync(customPath, '', { mode: 0o755 });
  assert.equal(findAgentCli('meta', { ...env, META_PATH: customPath })?.path, customPath);
});

test('findAgentCli resolves opencode.cmd wrapper entries on Windows', { skip: process.platform !== 'win32' }, (t) => {
  for (const segments of [
    ['@opencode', 'cli', 'bin', 'opencode.exe'],
    ['opencode-ai', 'bin', 'opencode.exe'],
  ]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-cli-find-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const wrapperPath = path.join(root, 'opencode.cmd');
    const entryPath = path.join(root, 'node_modules', ...segments);
    fs.mkdirSync(path.dirname(entryPath), { recursive: true });
    fs.writeFileSync(wrapperPath, '');
    fs.writeFileSync(entryPath, '', { mode: 0o755 });
    assert.equal(findAgentCli('opencode', { PATH: root })?.path, wrapperPath);
  }
});

function openCodeVersion() {
  return fakeProcess(['opencode v2.5.1']);
}

function makeOpenCodeCli(onRun, env) {
  let runs = 0;
  return makeFakeCli((args) => args[0] === '--version' ? openCodeVersion() : onRun(++runs), env);
}

const OPEN_CODE_CREDENTIALS = JSON.stringify([{ connections: [{ type: 'credential' }] }]);

test('opencode checkStatus reports notInstalled, notLoggedIn, and loggedIn with models', async () => {
  const missing = await opencodeBackend.checkStatus({ cli: null });
  assert.equal(missing.installed, false);
  assert.equal(missing.reason, 'notInstalled');
  assert.equal(missing.errorKey, 'bridge.status.opencode.notInstalled');

  for (const stdout of ['Auth file: …\nWarning: 0 credentials\n', '[]', '[{"connections":[]}]']) {
    const loggedOut = await opencodeBackend.checkStatus({
      cli: { path: '/fake/opencode', env: {} },
      run: async ([command]) => ({
        code: 0,
        stdout: command === '--version' ? 'opencode v2.5.1' : stdout,
        stderr: '',
      }),
    });
    assert.equal(loggedOut.installed, true);
    assert.equal(loggedOut.loggedIn, false);
    assert.equal(loggedOut.reason, 'notLoggedIn');
  }

  const ready = await opencodeBackend.checkStatus({
    cli: { path: '/fake/opencode', env: {} },
    run: async (args) => {
      if (args[0] === 'auth') {
        assert.deepEqual(args, ['auth', 'list', '--format', 'json', '--standalone']);
        return { code: 0, stdout: OPEN_CODE_CREDENTIALS, stderr: '' };
      }
      if (args[0] === '--version') return { code: 0, stdout: 'opencode v2.5.1\n', stderr: '' };
      if (args[0] === 'models') return { code: 0, stdout: 'openai/gpt-6-sol\nopencode/flint-v1.1-free\ninvalid line!\n', stderr: '' };
      return { code: 1, stdout: '', stderr: '' };
    },
  });
  assert.equal(ready.installed, true);
  assert.equal(ready.loggedIn, true);
  assert.equal(ready.cliVersion, '2.5.1');
  assert.deepEqual(ready.availableModels, ['openai/gpt-6-sol', 'opencode/flint-v1.1-free']);
});

test('opencode status propagates aborts during version and model probes', async () => {
  for (const abortDuring of ['--version', 'models']) {
    const controller = new AbortController();
    const reason = new Error('status cancelled');
    await assert.rejects(opencodeBackend.checkStatus({
      cli: { env: {} },
      signal: controller.signal,
      run: async ([command]) => {
        if (command === abortDuring) {
          controller.abort(reason);
          throw reason;
        }
        return { code: 0, stdout: command === 'auth' ? OPEN_CODE_CREDENTIALS : 'opencode v2.5.1', stderr: '' };
      },
    }), (err) => err === reason);
  }
});

test('opencode checkStatus accepts any version when --version exits cleanly', async () => {
  for (const [stdout, expectedVersion] of [
    ['1.19.3\n', '1.19.3'],
    ['opencode v2.5.0\n', '2.5.0'],
  ]) {
    const status = await opencodeBackend.checkStatus({
      cli: { path: '/fake/opencode', env: {} },
      run: async (args) => {
        if (args[0] === '--version') return { code: 0, stdout, stderr: '' };
        if (args[0] === 'auth') return { code: 0, stdout: OPEN_CODE_CREDENTIALS, stderr: '' };
        return { code: 0, stdout: 'openai/gpt-6-sol\n', stderr: '' };
      },
    });
    assert.equal(status.installed, true);
    assert.equal(status.loggedIn, true);
    assert.equal(status.cliVersion, expectedVersion);
  }

  const failed = await opencodeBackend.checkStatus({
    cli: { path: '/fake/opencode', env: {} },
    run: async () => ({ code: 1, stdout: '', stderr: 'broken binary' }),
  });
  assert.equal(failed.installed, true);
  assert.equal(failed.loggedIn, false);
  assert.equal(failed.reason, 'exited');
  assert.match(failed.error, /broken binary/);
});

test('opencode transport streams text, reasoning, usage, and resumes session ID', async () => {
  const { cli, calls } = makeOpenCodeCli((callIndex) => {
    const sid = 'ses_abc123def456';
    return fakeProcess([
      { type: 'reasoning', sessionID: sid, part: { type: 'reasoning', text: 'thinking...' } },
      { type: 'text', sessionID: sid, part: { type: 'text', text: callIndex === 1 ? '{"action":"done","message":"ok"}' : '{"action":"done","message":"second"}' } },
      { type: 'step_finish', sessionID: sid, part: { type: 'step-finish', reason: 'stop', tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 10, write: 2 } } } },
      { type: 'step_finish', sessionID: sid, part: { type: 'step-finish', tokens: { input: 10, output: 2, reasoning: 1, cache: { read: 3, write: 4 } } } },
    ]);
  }, { OPENCODE_CONFIG_CONTENT: '{"policies":[]}' });

  const transport = opencodeBackend.createTransport({ cli, cwd: os.tmpdir(), model: 'openai/gpt-6-sol', effort: 'high' });
  const first = await transport.request('hello');
  assert.equal(first.text, '{"action":"done","message":"ok"}');
  assert.equal(first.reasoning, 'thinking...');
  assert.deepEqual(first.usage, {
    inputTokens: 110,
    outputTokens: 22,
    thinkingTokens: 6,
    cacheReadTokens: 13,
    cacheWriteTokens: 6,
    totalTokens: 157,
  });
  const [firstRun] = calls;
  const config = JSON.parse(firstRun.options.env.OPENCODE_CONFIG_CONTENT);
  assert.ok(firstRun.args.includes('--standalone'));
  assert.ok(firstRun.args.includes('--thinking'));
  const agent = firstRun.args[firstRun.args.indexOf('--agent') + 1];
  assert.deepEqual(config.agents[agent].permissions, [{ action: '*', resource: '*', effect: 'deny' }]);
  for (const action of ['tool.use', 'mcp.use', 'plugin.use']) {
    assert.ok(config.policies.some((rule) => rule.action === action && rule.resource === '*' && rule.effect === 'deny'));
  }
  assert.ok(firstRun.args.includes('openai/gpt-6-sol#high'));
  assert.ok(!firstRun.args.includes('--session'));

  const second = await transport.request('next');
  assert.equal(second.text, '{"action":"done","message":"second"}');
  assert.ok(calls[1].args.includes('--session'));
  assert.ok(calls[1].args.includes('ses_abc123def456'));
  await transport.close();
});

test('opencode transport rejects tool events in isolated session', async () => {
  const { cli } = makeOpenCodeCli(() => fakeProcess([
    { type: 'tool_use', sessionID: 'ses_tooltest1', part: { type: 'tool', name: 'bash' } },
  ]));
  const transport = opencodeBackend.createTransport({ cli, cwd: os.tmpdir() });
  await assert.rejects(() => transport.request('hello'), /tool event/i);
  await transport.close();
});

test('opencode checkStatus surfaces stderr when auth list fails unexpectedly', async () => {
  const failed = await opencodeBackend.checkStatus({
    cli: { path: '/fake/opencode', env: {} },
    run: async ([command]) => command === '--version'
      ? { code: 0, stdout: 'opencode v2.5.1', stderr: '' }
      : { code: 1, stdout: '', stderr: 'database is locked\n' },
  });
  assert.equal(failed.installed, true);
  assert.equal(failed.loggedIn, false);
  assert.equal(failed.reason, 'exited');
  assert.match(failed.error, /database is locked/);
});

test('opencode transport computes totalTokens when optional usage fields are omitted', async () => {
  const { cli } = makeOpenCodeCli(() => fakeProcess([
    { type: 'text', sessionID: 'ses_usageopt1', part: { type: 'text', text: 'ok' } },
    { type: 'step_finish', sessionID: 'ses_usageopt1', part: { type: 'step-finish', tokens: { input: 40, output: 10 } } },
  ]));
  const transport = opencodeBackend.createTransport({ cli, cwd: os.tmpdir() });
  const result = await transport.request('hello');
  assert.deepEqual(result.usage, {
    inputTokens: 40,
    outputTokens: 10,
    totalTokens: 50,
  });
  await transport.close();
});

test('opencode rejects an empty response and a resumed turn that omits its session ID', async () => {
  const sid = 'ses_abc123def456';
  const { cli } = makeOpenCodeCli((run) => fakeProcess([
    { type: 'text', ...(run === 2 ? {} : { sessionID: sid }), part: { type: 'text', text: run === 3 ? '  ' : 'ok' } },
  ]));
  const transport = opencodeBackend.createTransport({ cli, cwd: os.tmpdir() });
  assert.equal((await transport.request('first')).text, 'ok');
  await assert.rejects(transport.request('second'), /did not report a session ID/);
  await assert.rejects(transport.request('third'), /empty response/);
  await transport.close();
});

test('meta checkStatus uses the model catalog to detect credentials and accepts any version', async () => {
  const missing = await metaBackend.checkStatus({ cli: null });
  assert.equal(missing.installed, false);
  assert.equal(missing.reason, 'notInstalled');
  assert.equal(missing.errorKey, 'bridge.status.meta.notInstalled');

  const failed = await metaBackend.checkStatus({
    cli: { path: '/fake/muse', env: {} },
    run: async () => ({ code: 1, stdout: '', stderr: 'broken binary' }),
  });
  assert.equal(failed.installed, true);
  assert.equal(failed.loggedIn, false);
  assert.equal(failed.errorKey, 'bridge.status.meta.launchFailed');

  const cli = { env: {} };
  const version = { code: 0, stdout: 'Muse Code 1.5.5 (1.5.5-R11585.1)\n', stderr: '' };
  const old = await metaBackend.checkStatus({
    cli,
    run: async (args) => args[0] === '--version'
      ? { ...version, stdout: 'Muse Code 1.5.4' }
      : { code: 0, stdout: 'muse-spark-1.3\n', stderr: '' },
  });
  assert.equal(old.loggedIn, true);
  assert.equal(old.cliVersion, '1.5.4');

  for (const [catalog, loggedIn] of [
    [{ code: 1, stdout: '', stderr: 'missing meta credentials: run muse login or set META_API_KEY' }, false],
    [{ code: 1, stdout: '', stderr: 'authentication failed: your API key from META_API_KEY was rejected' }, false],
    [{ code: 0, stdout: 'muse-spark-1.3\nmuse-spark-1.2\n', stderr: '' }, true],
  ]) {
    const status = await metaBackend.checkStatus({
      cli,
      run: async (args) => {
        if (args[0] === '--version') return version;
        assert.deepEqual(args, ['exec', '--provider', 'meta', '--list-models']);
        return catalog;
      },
    });
    assert.equal(status.loggedIn, loggedIn);
    assert.equal(status.cliVersion, '1.5.5');
    if (loggedIn) assert.deepEqual(status.availableModels, ['muse-spark-1.3', 'muse-spark-1.2']);
    else assert.equal(status.reason, 'notLoggedIn');
  }
});

const MUSE_SESSION_ID = '01a2aea8-8833-7541-8832-64c78d889da3';

function museRecord(payloadType, payload, stream = { kind: 'session', id: MUSE_SESSION_ID }) {
  return { schema_version: 1, stream, payload_type: payloadType, payload };
}

function makeMuseCli(onRun, env) {
  return makeFakeCli((args, options) => args[0] === '--version'
    ? fakeProcess(['Muse Code 1.5.5 (1.5.5-R11585.1)'])
    : onRun(args, options), env);
}

test('meta transport consumes the terminal text and totals usage without double counting, then resumes', async (t) => {
  const prompts = [];
  const { cli, calls } = makeMuseCli((args, options) => {
    const promptPath = args[args.indexOf('--prompt-file') + 1];
    prompts.push(fs.readFileSync(promptPath, 'utf8'));
    assert.equal(options.env.META_API_KEY, 'test-key');
    assert.notEqual(options.env.XDG_CONFIG_HOME, os.tmpdir());
    return fakeProcess([
      museRecord('turn.input.user', {}),
      museRecord('run.output.delta', { text: 'partial' }),
      museRecord('run.usage', { models: [
        { input_tokens: 50, output_tokens: 15, cached_tokens: 5, reasoning_tokens: 3 },
        { input_tokens: 20, output_tokens: 10, cached_tokens: 2, reasoning_tokens: 1 },
      ] }, { kind: 'exec.usage', id: MUSE_SESSION_ID }),
      museRecord('run.terminal.completed', { text: `answer ${prompts.length}` }),
    ]);
  }, { META_API_KEY: 'test-key', XDG_CONFIG_HOME: os.tmpdir() });
  const transport = await metaBackend.createTransport({ cli, cwd: os.tmpdir(), model: 'muse-spark-1.3' });
  t.after(() => transport.close());

  const first = await transport.request('hello');
  assert.equal(first.text, 'answer 1');
  assert.deepEqual(first.usage, {
    inputTokens: 70,
    outputTokens: 25,
    cacheReadTokens: 7,
    thinkingTokens: 4,
    totalTokens: 95,
  });
  const [{ args: firstArgs, options: firstOptions }] = calls;
  const workspace = firstArgs[firstArgs.indexOf('--workspace') + 1];
  assert.notEqual(workspace, path.dirname(firstOptions.env.XDG_CONFIG_HOME));
  assert.equal(path.basename(workspace), 'workspace');
  assert.equal(fs.readdirSync(workspace).length, 0);
  assert.ok(firstArgs.includes('muse-spark-1.3'));
  assert.ok(firstArgs.includes('run.toolset=[]'));
  assert.ok(firstArgs.includes('--disable-shell'));
  assert.ok(firstArgs.includes('--disable-write'));
  assert.ok(!firstArgs.includes('--session-id'));
  assert.ok(!firstArgs.includes('--no-session-log'));

  assert.equal((await transport.request('again')).text, 'answer 2');
  assert.deepEqual(prompts, ['hello', 'again']);
  assert.deepEqual(calls[1].args.slice(-2), ['--session-id', MUSE_SESSION_ID]);
});

test('meta rejects tool events, auth failures and incomplete successful exits', async (t) => {
  for (const [lines, options, error] of [
    [[museRecord('task.lifecycle.proposed', { event: { task_kind: 'tool.shell' } })], {}, /tool event/i],
    [[], { code: 1, stderr: 'Unauthorized: missing api key' }, { code: 'notLoggedIn' }],
    [[museRecord('run.terminal.completed', { text: 'ok' }, { kind: 'other' })], {}, /did not report a session ID/],
    [[museRecord('run.terminal.completed', { text: '  ' })], {}, /empty response/],
    [[museRecord('run.output.delta', { text: 'partial' })], {}, /empty response/],
    [[museRecord('run.terminal.completed', { text: 'answer' }), museRecord('run.terminal.failed', { reason: '' })], {}, /Muse Code turn failed/],
    [[museRecord('run.terminal.failed', { reason: '   ' })], {}, /Muse Code turn failed/],
  ]) {
    const { cli } = makeMuseCli(() => fakeProcess(lines, options));
    const transport = await metaBackend.createTransport({ cli, cwd: os.tmpdir() });
    t.after(() => transport.close());
    await assert.rejects(transport.request('hello'), error);
  }
});


test('meta marks malformed usage counts incomplete without coercing them', async (t) => {
  for (const model of [
    { input_tokens: null, output_tokens: null },
    { input_tokens: null, output_tokens: 150 },
    { input_tokens: -10, output_tokens: 100 },
    { input_tokens: true, output_tokens: true },
  ]) {
    const { cli } = makeMuseCli(() => fakeProcess([
      museRecord('run.usage', { models: [model] }),
      museRecord('run.terminal.completed', { text: 'answer' }),
    ]));
    const transport = await metaBackend.createTransport({ cli });
    t.after(() => transport.close());
    const { usage } = await transport.request('hello');
    assert.equal(usage.totalTokens, undefined);
    assert.equal(usage.incomplete, true);
  }
});
