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

test('opencode checkStatus reports notInstalled, notLoggedIn, and loggedIn with models', async () => {
  const missing = await opencodeBackend.checkStatus({ cli: null });
  assert.equal(missing.installed, false);
  assert.equal(missing.reason, 'notInstalled');
  assert.equal(missing.errorKey, 'bridge.status.opencode.notInstalled');

  const loggedOut = await opencodeBackend.checkStatus({
    cli: { path: '/fake/opencode', env: {} },
    run: async () => ({ code: 0, stdout: 'No credentials stored\n', stderr: '' }),
  });
  assert.equal(loggedOut.installed, true);
  assert.equal(loggedOut.loggedIn, false);
  assert.equal(loggedOut.reason, 'notLoggedIn');
  assert.equal(loggedOut.errorKey, 'bridge.status.opencode.notLoggedIn');

  const ready = await opencodeBackend.checkStatus({
    cli: { path: '/fake/opencode', env: {} },
    run: async (args) => {
      if (args[0] === 'auth') return { code: 0, stdout: 'OpenAI    OAuth    stored\n', stderr: '' };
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

test('opencode transport streams text, reasoning, usage, and resumes session ID', async () => {
  const { cli, calls } = makeFakeCli((_args, _options, callIndex) => {
    const sid = 'ses_abc123def456';
    return fakeProcess([
      { type: 'reasoning', sessionID: sid, part: { type: 'reasoning', text: 'thinking...' } },
      { type: 'text', sessionID: sid, part: { type: 'text', text: callIndex === 1 ? '{"action":"done","message":"ok"}' : '{"action":"done","message":"second"}' } },
      { type: 'step_finish', sessionID: sid, part: { type: 'step-finish', reason: 'stop', tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 10, write: 2 } } } },
    ]);
  });

  const transport = opencodeBackend.createTransport({ cli, cwd: os.tmpdir(), model: 'openai/gpt-6-sol', effort: 'high' });
  const first = await transport.request('hello');
  assert.equal(first.text, '{"action":"done","message":"ok"}');
  assert.equal(first.reasoning, 'thinking...');
  assert.deepEqual(first.usage, {
    inputTokens: 100,
    outputTokens: 20,
    thinkingTokens: 5,
    cacheReadTokens: 10,
    cacheWriteTokens: 2,
    totalTokens: 132,
  });
  assert.ok(calls[0].args.includes('--model'));
  assert.ok(calls[0].args.includes('openai/gpt-6-sol#high'));
  assert.ok(!calls[0].args.includes('--session'));

  const second = await transport.request('next');
  assert.equal(second.text, '{"action":"done","message":"second"}');
  assert.ok(calls[1].args.includes('--session'));
  assert.ok(calls[1].args.includes('ses_abc123def456'));
  await transport.close();
});

test('opencode transport rejects tool events in isolated session', async () => {
  const { cli } = makeFakeCli(() => fakeProcess([
    { type: 'tool_use', sessionID: 'ses_tooltest1', part: { type: 'tool', name: 'bash' } },
  ]));
  const transport = opencodeBackend.createTransport({ cli, cwd: os.tmpdir() });
  await assert.rejects(() => transport.request('hello'), /tool event/i);
  await transport.close();
});

test('meta checkStatus reports notInstalled, launch failure, and ready default models', async () => {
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

  const ready = await metaBackend.checkStatus({
    cli: { path: '/fake/muse', env: { META_API_KEY: 'secret' } },
    run: async () => ({ code: 0, stdout: 'muse 1.3.0\n', stderr: '' }),
  });
  assert.equal(ready.installed, true);
  assert.equal(ready.loggedIn, true);
  assert.equal(ready.cliVersion, '1.3.0');
  assert.deepEqual(ready.availableModels, ['muse-spark-1.3', 'muse-spark-1.2']);
  assert.equal(ready.defaultModel, 'muse-spark-1.3');
});

test('meta transport parses envelope events, usage, and resumes session ID', async () => {
  const { cli, calls } = makeFakeCli((_args, _options, callIndex) => fakeProcess([
    {
      stream: { kind: 'session', id: 'muse-session-1' },
      payload: {
        kind: 'run',
        event: {
          kind: 'model_completed',
          assistant_message: { content: callIndex === 1 ? '{"action":"done","message":"meta-ok"}' : '{"action":"done","message":"meta-2"}' },
          usage: { input_tokens: 50, output_tokens: 15, cache_read_tokens: 5, reasoning_tokens: 3 },
        },
      },
    },
  ]));

  const transport = metaBackend.createTransport({ cli, cwd: os.tmpdir(), model: 'muse-spark-1.3' });
  const first = await transport.request('hello');
  assert.equal(first.text, '{"action":"done","message":"meta-ok"}');
  assert.deepEqual(first.usage, {
    inputTokens: 50,
    outputTokens: 15,
    cacheReadTokens: 5,
    thinkingTokens: 3,
    totalTokens: 65,
  });
  assert.ok(calls[0].args.includes('--model'));
  assert.ok(calls[0].args.includes('muse-spark-1.3'));
  assert.ok(!calls[0].args.includes('--session-id'));

  const second = await transport.request('again');
  assert.equal(second.text, '{"action":"done","message":"meta-2"}');
  assert.ok(calls[1].args.includes('--session-id'));
  assert.ok(calls[1].args.includes('muse-session-1'));
  await transport.close();
});

test('meta transport rejects tool events and classifies auth errors as notLoggedIn', async () => {
  const toolRun = makeFakeCli(() => fakeProcess([
    { stream: { kind: 'session', id: 'muse-session-2' }, payload: { event: { kind: 'tool_call' } } },
  ]));
  const toolTransport = metaBackend.createTransport({ cli: toolRun.cli, cwd: os.tmpdir() });
  await assert.rejects(() => toolTransport.request('hello'), /tool event/i);
  await toolTransport.close();

  const authRun = makeFakeCli(() => fakeProcess([], { code: 1, stderr: 'Unauthorized: missing api key' }));
  const authTransport = metaBackend.createTransport({ cli: authRun.cli, cwd: os.tmpdir() });
  await assert.rejects(() => authTransport.request('hello'), { code: 'notLoggedIn' });
  await authTransport.close();
});
