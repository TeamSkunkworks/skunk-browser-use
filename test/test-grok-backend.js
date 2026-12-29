import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { CliSession } from '../bridge/backends/agent-backends.js';
import { PAUSE_ABORT_REASON } from '../bridge/backends/agent-process.js';
import { AgentSessionError } from '../bridge/backends/agent-session-error.js';
import { spawnCliProcess, stopCliGroup } from '../bridge/backends/cli-process-group.js';
import { REASONING_TURN_LIMIT, STREAM_LINE_LIMIT } from '../bridge/backends/cli-output-limits.js';
import { createGrokBackend, grokBackend } from '../bridge/backends/grok-backend.js';
import { resetSessionFactory, setSessionFactory } from '../bridge/core/session-registry.js';
import { createWsConnectionHandler } from '../bridge/core/ws-connection.js';
import { tForLocale } from '../extension/shared/i18n.js';

const SESSION = 'grok-session-1';
const withRpc = (message) => ({ jsonrpc: '2.0', ...message });
const chunk = (text, sessionUpdate = 'agent_message_chunk', sessionId = SESSION) => ({
  method: 'session/update',
  params: { sessionId, update: { sessionUpdate, content: { type: 'text', text } } },
});
const complete = (requestId) => ({ method: 'test/turn_complete', params: { sessionId: SESSION, requestId } });
const grokComplete = (frame, overrides) => ({
  method: '_x.ai/session/prompt_complete',
  params: { sessionId: SESSION, promptId: frame.params._meta.promptId, stopReason: 'end_turn', ...overrides },
});
const verifiedBackend = createGrokBackend({
  supportsCli: () => true,
  effectiveTools: (session) => session.testEffectiveTools,
  isTurnComplete: (frame, sessionId, requestId) => frame.method === 'test/turn_complete' &&
    frame.params?.sessionId === sessionId && frame.params?.requestId === requestId,
});

async function fixture(t, {
  apiKey, authMethods, authError, effectiveTools = [], availableCommandTools, foreignCommandTools,
  version = 'grok 1.0.45 (c33bff361a6f) [stable]', versionExitCode = 0,
  exitBeforeInitialize = false, keepPipesOpenOnExit = false, onPrompt, onCancel, stallPromptWrite = false,
} = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'grok-user-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const launches = [];
  const cli = {
    env: {
      GROK_HOME: home,
      GROK_CONFIG: '{"features":{"web_fetch":true}}',
      GROK_SANDBOX: 'off',
      GROK_CLAUDE_MCPS_ENABLED: '1',
      GROK_CURSOR_HOOKS_ENABLED: '1',
      GROK_AUTH_PROVIDER_COMMAND: 'should-not-run',
      GIT_WORK_TREE: home,
      AGY_BRIDGE_TOKEN: 'fake-bridge-token',
      CODEX_API_KEY: 'fake-codex-key',
      ANTHROPIC_API_KEY: 'fake-claude-key',
      GROK_FORCE_LOGIN_TEAM_ID: 'example-team',
      HTTPS_PROXY: 'http://proxy.example.test:8080',
      ...(apiKey && { XAI_API_KEY: apiKey }),
    },
    spawn(args, options) {
      const proc = new EventEmitter();
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      if (args[0] === '--version') {
        queueMicrotask(() => {
          proc.stdout.end(`${version}\r\n`);
          proc.stderr.end();
          proc.emit('close', versionExitCode);
        });
        return proc;
      }
      const frames = [];
      const launch = { args, options, frames, killed: false, proc };
      launches.push(launch);
      const reader = createInterface({ input: proc.stdin, crlfDelay: Infinity });
      const emit = (...messages) => proc.stdout.write(messages.map((message) => `${JSON.stringify(withRpc(message))}\r\n`).join(''));
      let exited = false;
      const exit = (code) => {
        if (exited) return;
        exited = true;
        reader.close();
        if (keepPipesOpenOnExit) {
          queueMicrotask(() => proc.emit('exit', code, null));
          return;
        }
        proc.stdout.end();
        proc.stderr.end();
        queueMicrotask(() => proc.emit('close', code));
      };
      proc.kill = () => {
        if (launch.killed || exited) return false;
        launch.killed = true;
        exit(null);
        return true;
      };
      if (stallPromptWrite) {
        const write = proc.stdin.write.bind(proc.stdin);
        proc.stdin.write = (chunkToWrite, callback) => {
          if (typeof callback === 'function' && String(chunkToWrite).includes('"session/prompt"') && !launch.releasedPromptWrite) {
            launch.releasePromptWrite = () => {
              launch.releasedPromptWrite = true;
              callback();
            };
            return write(chunkToWrite);
          }
          return write(chunkToWrite, callback);
        };
      }
      reader.on('line', (line) => {
        const frame = JSON.parse(line);
        frames.push(frame);
        queueMicrotask(() => {
          if (exitBeforeInitialize) {
            exit(1);
            return;
          }
          const { id } = frame;
          switch (frame.method) {
            case 'initialize':
              emit({ id, result: { protocolVersion: 1, authMethods: authMethods ?? [{ id: 'cached_token' }] } });
              break;
            case 'authenticate':
              emit(authError ? { id, error: authError } : { id, result: {} });
              break;
            case 'session/new':
              for (const [sessionId, tools] of [[SESSION, availableCommandTools], ['another-session', foreignCommandTools]]) {
                if (tools === undefined) continue;
                emit({
                  method: 'session/update',
                  params: { sessionId, update: { sessionUpdate: 'available_commands_update', _meta: { tools } } },
                });
              }
              emit({ id, result: {
                sessionId: SESSION,
                testEffectiveTools: effectiveTools ?? undefined,
                models: { currentModelId: 'grok-build', availableModels: [{ modelId: 'grok-build', name: 'Grok Build' }] },
              } });
              break;
            case 'session/prompt':
              onPrompt({ emit, frame, frames, exit });
              break;
            case 'session/cancel':
              onCancel?.({ emit, frame });
              break;
          }
        });
      });
      return proc;
    },
  };
  return { cli, launches, home };
}

test('closing a Grok session waits for its interrupted version probe to exit', { timeout: 5000 }, async (t) => {
  const { cli } = await fixture(t);
  const killed = Promise.withResolvers();
  const proc = new EventEmitter();
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.kill = () => killed.resolve();
  cli.spawn = (args) => {
    assert.deepEqual(args, ['--version']);
    return proc;
  };
  const session = new CliSession({ backend: 'grok' }, grokBackend, cli);
  await session.start();
  const start = assert.rejects(session.transportIdentity.start(), /grok session ended/);
  let closed = false;
  const close = session.close().then(() => { closed = true; });
  try {
    await Promise.race([killed.promise, close]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(closed, false);
  } finally {
    proc.emit('close', 1);
    await Promise.all([start, close]);
  }
});

test('Grok rejects unverified CLI versions before starting the process', async () => {
  const cli = { spawn() { assert.fail('Unverified CLI process started'); } };
  const unverifiedBackend = createGrokBackend();
  const status = await unverifiedBackend.checkStatus({ cli });
  assert.equal(status.installed, true);
  assert.equal(status.loggedIn, false);
  assert.equal(status.reason, 'unsupported');
  assert.match(status.error, /empty model tool registry before the first prompt/);
  assert.match(status.error, /turn-completion notification guaranteed to follow all tool events/);
  assert.match(status.error, /Select another provider/);
  const missing = await unverifiedBackend.checkStatus({ cli: null });
  assert.equal(missing.installed, false);
  assert.equal(missing.reason, 'unsupported');
  const transport = unverifiedBackend.createTransport({ cli });
  await assert.rejects(transport.request('page text'), { code: 'unsupported', message: status.error });
  await transport.close();
});

test('Grok rejects a custom protocol without a turn completion function before probing the CLI', async () => {
  const backend = createGrokBackend({
    supportsCli() { assert.fail('Incomplete protocol probed the CLI'); },
  });
  const cli = { spawn() { assert.fail('Incomplete protocol started the CLI'); } };
  const status = await backend.checkStatus({ cli });
  assert.equal(status.installed, true);
  assert.equal(status.loggedIn, false);
  assert.equal(status.reason, 'unsupported');

  const transport = backend.createTransport({ cli });
  try {
    await assert.rejects(transport.request('page text'), { code: 'unsupported', message: status.error });
  } finally {
    await transport.close();
  }
});

test('Default Grok classifies version probe timeouts as timeout without opening ACP', async () => {
  const cli = { spawn() { assert.fail('ACP started after a version timeout'); } };
  for (const error of [
    Object.assign(new Error('Version probe timed out'), { code: 'timeout' }),
    new DOMException('Status check timed out', 'TimeoutError'),
  ]) {
    const status = await grokBackend.checkStatus({
      cli,
      async run(args, { timeoutMs }) {
        assert.deepEqual(args, ['--version']);
        assert.equal(timeoutMs, 5_000);
        throw error;
      },
    });
    assert.deepEqual(status, { installed: true, loggedIn: false, reason: 'timeout', error: error.message });
  }
});

test('Default Grok reuses version results only for matching executable paths, mtimes, and sizes', { timeout: 5000 }, async (t) => {
  const { cli, home } = await fixture(t, { availableCommandTools: [] });
  const first = path.join(home, 'grok-first');
  const second = path.join(home, 'grok-second');
  const mtime = new Date('2026-01-01T00:00:00.000Z');
  const newer = new Date('2026-01-01T00:00:10.000Z');
  for (const file of [first, second]) {
    await writeFile(file, 'original');
    await utimes(file, mtime, mtime);
  }

  const supported = 'grok 1.0.45 (c33bff361a6f) [stable]';
  const unsupported = 'grok 1.0.46 (another-build)';
  const probes = [];
  const check = (cliPath, stdout, code = 0) => grokBackend.checkStatus({
    cli: { ...cli, path: cliPath },
    async run(args) {
      assert.deepEqual(args, ['--version']);
      probes.push(cliPath);
      return { code, stdout };
    },
  });

  assert.equal((await check(first, supported)).loggedIn, true);
  assert.equal((await check(first, unsupported)).loggedIn, true);
  assert.equal((await check(second, supported, 1)).reason, 'unsupported');
  assert.equal((await check(second, unsupported)).loggedIn, true);
  assert.equal((await check(second, supported)).loggedIn, true);
  assert.equal((await check(first, unsupported)).loggedIn, true);

  await utimes(first, newer, newer);
  assert.equal((await check(first, unsupported, 1)).reason, 'unsupported');
  await writeFile(first, 'replacement of a different size');
  await utimes(first, newer, newer);
  assert.equal((await check(first, supported)).loggedIn, true);
  assert.deepEqual(probes, [first, second, second, first, first]);
});

test('Default Grok waits for the matching completion and end_turn in either order', { timeout: 5000 }, async (t) => {
  let turns = 0;
  const earlyFrames = Promise.withResolvers();
  const finishTurn = Promise.withResolvers();
  const { cli, launches } = await fixture(t, {
    availableCommandTools: [],
    foreignCommandTools: ['foreign-tool'],
    onPrompt({ emit, frame }) {
      const result = { id: frame.id, result: { stopReason: 'end_turn' } };
      if (++turns === 1) {
        emit(chunk('{"action":'), chunk('"done"}'), grokComplete(frame), result);
        return;
      }
      emit(chunk('{"action":"done"'), result, grokComplete(frame, { sessionId: 'another-session' }),
        grokComplete(frame, { promptId: 'browser-bridge-4' }), grokComplete(frame, { stopReason: 'cancelled' }));
      earlyFrames.resolve();
      void finishTurn.promise.then(() => emit(chunk('}'), grokComplete(frame)));
    },
  });

  assert.deepEqual(await grokBackend.checkStatus({ cli }), {
    installed: true,
    loggedIn: true,
    availableModels: ['grok-build'],
    defaultModel: 'grok-build',
  });
  const transport = grokBackend.createTransport({ cli });
  t.after(() => transport.close());
  assert.deepEqual(await transport.request('page text'), { text: '{"action":"done"}' });
  let delivered = false;
  const response = transport.request('next page').then((value) => {
    delivered = true;
    return value;
  });
  await earlyFrames.promise;
  await new Promise((resolve) => setImmediate(resolve));
  try {
    assert.equal(delivered, false);
  } finally {
    finishTurn.resolve();
  }
  assert.deepEqual(await response, { text: '{"action":"done"}' });
  assert.equal(launches.length, 2);
});

test('Default Grok requires an empty registry from its own session', { timeout: 5000 }, async (t) => {
  for (const [availableCommandTools, expectedKey, expectedParams] of [
    [undefined, 'bridge.status.grok.toolsUnreported', undefined],
    [['run_terminal_command'], 'bridge.status.grok.toolsNotEmpty', { count: 1 }],
  ]) {
    const { cli } = await fixture(t, { availableCommandTools, foreignCommandTools: [] });
    const status = await grokBackend.checkStatus({ cli });
    assert.equal(status.installed, true);
    assert.equal(status.loggedIn, false);
    assert.equal(status.reason, 'unsupported');
    assert.equal(status.errorKey, expectedKey);
    assert.deepEqual(status.errorParams, expectedParams);
    assert.match(status.error, /empty effective tool list/);
  }
});

test('Default Grok accepts verified versions regardless of stable or alpha channel tag', { timeout: 5000 }, async (t) => {
  const cases = [
    [
      'grok 1.0.104 (c886b8920efa) [stable]',
      { inputTokens: 100, outputTokens: 10, reasoningTokens: 4, cachedReadTokens: 20, totalTokens: 110 },
      { inputTokens: 100, outputTokens: 10, thinkingTokens: 4, cacheReadTokens: 20, totalTokens: 110 },
    ],
    [
      'grok 1.0.118 (679acdc20aa7) [alpha]',
      { inputTokens: 120, outputTokens: 12, reasoningTokens: 5, cachedReadTokens: 24, totalTokens: 132 },
      { inputTokens: 120, outputTokens: 12, thinkingTokens: 5, cacheReadTokens: 24, totalTokens: 132 },
    ],
    [
      'grok 1.0.118 (679acdc20aa7) [stable]',
      { inputTokens: 120, outputTokens: 12, reasoningTokens: 5, cachedReadTokens: 24, totalTokens: 132 },
      { inputTokens: 120, outputTokens: 12, thinkingTokens: 5, cacheReadTokens: 24, totalTokens: 132 },
    ],
  ];
  for (const [version, rawUsage, expectedUsage] of cases) {
    const { cli, launches } = await fixture(t, {
      version,
      availableCommandTools: [],
      onPrompt({ emit, frame }) {
        emit(chunk('{"action":"done","message":"ok"}'), grokComplete(frame), {
          id: frame.id,
          result: {
            stopReason: 'end_turn',
            _meta: { usage: rawUsage },
          },
        });
      },
    });
    const status = await grokBackend.checkStatus({ cli });
    assert.deepEqual(status, {
      installed: true,
      loggedIn: true,
      availableModels: ['grok-build'],
      defaultModel: 'grok-build',
    });
    const transport = grokBackend.createTransport({ cli });
    t.after(() => transport.close());
    assert.deepEqual(await transport.request('page text'), {
      text: '{"action":"done","message":"ok"}',
      usage: expectedUsage,
    });
    assert.equal(launches.length, 2);
  }
});

test('Default Grok classifies unsupported CLI flags during startup', { timeout: 5000 }, async (t) => {
  const { cli } = await fixture(t, {
    version: 'grok 1.0.104 (c886b8920efa) [stable]',
    onPrompt() {},
  });
  const originalSpawn = cli.spawn;
  let acpLaunches = 0;
  cli.spawn = (args, options) => {
    if (args[0] === '--version') return originalSpawn(args, options);
    acpLaunches += 1;
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.kill = () => true;
    queueMicrotask(() => {
      proc.stderr.end("error: unexpected argument '--agent-profile' found\n");
      proc.stdout.end();
      proc.emit('close', 2);
    });
    return proc;
  };
  const status = await grokBackend.checkStatus({ cli });
  assert.equal(status.installed, true);
  assert.equal(status.loggedIn, false);
  assert.equal(status.reason, 'unsupported');
  assert.equal(status.errorKey, 'bridge.status.grok.unsupportedFlag');
  assert.match(status.error, /unexpected argument/);
  assert.equal(acpLaunches, 1);
});

test('Default Grok preserves unsupportedFlag when stdin EPIPE arrives before close', { timeout: 5000 }, async (t) => {
  const { cli } = await fixture(t, {
    version: 'grok 1.0.104 (c886b8920efa) [stable]',
    onPrompt() {},
  });
  const originalSpawn = cli.spawn;
  cli.spawn = (args, options) => {
    if (args[0] === '--version') return originalSpawn(args, options);
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.kill = () => true;
    proc.stdin.on('data', () => {
      const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
      proc.stdin.emit('error', epipe);
      proc.stderr.end("error: unexpected argument '--agent-profile' found\n");
      proc.stdout.end();
      setImmediate(() => proc.emit('close', 2));
    });
    return proc;
  };
  const transport = grokBackend.createTransport({ cli });
  t.after(() => transport.close());
  await assert.rejects(transport.start(), (err) => {
    assert.equal(err.code, 'unsupported');
    assert.equal(err.errorKey, 'bridge.status.grok.unsupportedFlag');
    assert.match(err.message, /unexpected argument/);
    return true;
  });
});

test('Grok times out and closes when stdin errors without process exit', { timeout: 5000 }, async (t) => {
  const { cli } = await fixture(t, { onPrompt() {} });
  let killed = false;
  cli.spawn = () => {
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.kill = () => {
      killed = true;
      queueMicrotask(() => proc.emit('close', null, 'SIGKILL'));
      return true;
    };
    proc.stdin.on('data', () => {
      proc.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    });
    return proc;
  };
  const transport = verifiedBackend.createTransport({ cli, closeTimeoutMs: 50 });
  await assert.rejects(transport.start(), {
    code: 'sessionEnded',
    message: 'Grok stdin closed: write EPIPE',
  });
  await transport.close();
  assert.equal(killed, true);
});

test('Default Grok never opens ACP for a failed version command', { timeout: 5000 }, async (t) => {
  const { cli, launches } = await fixture(t, { versionExitCode: 1 });
  const status = await grokBackend.checkStatus({ cli });
  assert.equal(status.reason, 'unsupported');
  assert.match(status.error, /1\.0\.45 \(c33bff361a6f\)/);
  assert.match(status.error, /1\.0\.104 \(c886b8920efa\)/);
  assert.match(status.error, /1\.0\.118 \(679acdc20aa7\)/);
  const transport = grokBackend.createTransport({ cli });
  await assert.rejects(transport.request('page text'), { code: 'unsupported', message: status.error });
  await transport.close();
  assert.deepEqual(launches, []);
});

test('Default grokBackend reports a startup failure before initialize', { timeout: 5000 }, async (t) => {
  const { cli } = await fixture(t, { exitBeforeInitialize: true });

  const status = await grokBackend.checkStatus({ cli });
  assert.equal(status.installed, true);
  assert.equal(status.loggedIn, false);
  assert.equal(status.reason, 'exited');
  assert.match(status.error, /Grok ACP process exited \(1\)/);
});

test('Grok withholds the first prompt unless ACP confirms an empty tool list', async (t) => {
  for (const effectiveTools of [null, ['todo_write']]) {
    const { cli, launches } = await fixture(t, { effectiveTools });
    const transport = verifiedBackend.createTransport({ cli });
    await assert.rejects(transport.request('page text'), { code: 'unsupported' });
    await transport.close();
    assert.deepEqual(launches[0].frames.map(({ method }) => method), ['initialize', 'authenticate', 'session/new']);
    assert.equal(launches[0].killed, true);
  }
});

test('Grok corrects malformed JSON and missing action separately before accepting a locally validated action', async (t) => {
  const prompts = [];
  const replies = ['{broken', '{"reason":"Open details"}', '{"action":"click","ref":12}'];
  const { cli, launches } = await fixture(t, {
    availableCommandTools: [],
    onPrompt({ emit, frame }) {
      const index = prompts.push(frame.params.prompt[0].text) - 1;
      emit(chunk(replies[index]), grokComplete(frame), {
        id: frame.id, result: { stopReason: 'end_turn', _meta: { usage: index === 2 ? { totalTokens: 12 } : {} } },
      });
    },
  });
  const session = new CliSession({ backend: 'grok', goal: 'Open details' }, grokBackend, cli);
  t.after(() => session.close());
  await session.start();
  const turn = await session.ask({ step: 1, snapshotText: 'Details' });
  assert.equal(turn.action.action, 'click');
  assert.equal(turn.action.ref, 12);
  assert.equal(turn.retries, 2);
  assert.equal(turn.usage.totalTokens, undefined);
  assert.equal(turn.usage.minimumTotalTokens, 12);
  assert.equal(turn.usage.incomplete, true);
  assert.match(prompts[0], /top-level "action" string/);
  assert.doesNotMatch(prompts[0], /Example: \{"action"/);
  assert.match(prompts[1], /valid JSON object, without Markdown/);
  assert.doesNotMatch(prompts[1], /action-named key/);
  assert.match(prompts[2], /top-level "action" string/);
  assert.doesNotMatch(prompts[2], /without Markdown/);
  assert.equal(launches.length, 1);
  assert.ok(!launches[0].args.includes('--json-schema'));
});

test('Grok plan retry rejects a browser action and asks for a corrected plan', async (t) => {
  const prompts = [];
  const { cli } = await fixture(t, {
    availableCommandTools: [],
    onPrompt({ emit, frame }) {
      const index = prompts.push(frame.params.prompt[0].text) - 1;
      emit(chunk(index === 0 ? '{"action":"click","ref":12}' : '{"action":"plan","goalSummary":"Read details"}'),
        { id: frame.id, result: { stopReason: 'end_turn' } }, grokComplete(frame));
    },
  });
  const session = new CliSession({ backend: 'grok', goal: 'Read details' }, grokBackend, cli);
  t.after(() => session.close());
  await session.start();
  const turn = await session.ask({ step: 1, planOnly: true });
  assert.deepEqual(turn.action, { action: 'plan', goalSummary: 'Read details', expectedHosts: [] });
  assert.equal(turn.retries, 1);
  assert.equal(turn.usage?.totalTokens, undefined);
  assert.match(prompts[0], /Plan only; do not execute an action/);
  assert.match(prompts[1], /corrected plan with "action":"plan"/);
  assert.doesNotMatch(prompts[1], /"estimatedSteps"/);
});

test('Grok structured action output still goes through local scope validation', async (t) => {
  const { cli } = await fixture(t, {
    availableCommandTools: [],
    onPrompt({ emit, frame }) {
      emit(grokComplete(frame), {
        id: frame.id, result: { stopReason: 'end_turn', _meta: { structuredOutput: { action: 'click', ref: 12 } } },
      });
    },
  });
  const session = new CliSession({ backend: 'grok', goal: 'Read details', scope: 'read-only' }, grokBackend, cli);
  t.after(() => session.close());
  await session.start();
  await assert.rejects(session.ask({ step: 1 }), { attempts: 3, errorType: 'action_not_allowed' });
});

function assertReply(frames, id, reply) {
  assert.deepEqual(frames.find((frame) => frame.id === id), withRpc({ id, ...reply }));
}

test('Grok reuses an isolated, tool-free ACP session and streams long prompts through stdin', { timeout: 5000 }, async (t) => {
  const action = '{"action":"done","message":"안녕하세요"}';
  let prompts = 0;
  const { cli, launches, home } = await fixture(t, {
    onPrompt({ emit, frame }) {
      if (++prompts === 1) {
        emit(
          { id: 'ask-permission', method: 'session/request_permission', params: {
            sessionId: SESSION,
            toolCall: { toolCallId: 'tool-1', title: 'Run command' },
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
          } },
          { id: 'read-file', method: 'fs/read_text_file', params: { sessionId: SESSION, path: '/private' } },
          { id: 'create-terminal', method: 'terminal/create', params: { sessionId: SESSION, command: 'ls' } },
          chunk('unrelated session text', 'agent_message_chunk', 'another-session'),
          chunk('reasoning', 'agent_thought_chunk'),
          chunk(action.slice(0, 12)),
          chunk(action.slice(12)),
          { id: frame.id, result: {
            stopReason: 'end_turn',
            _meta: {
              totalTokens: 999,
              usage: { inputTokens: 90, outputTokens: 8, reasoningTokens: 0, cachedReadTokens: 3, totalTokens: 98 },
            },
          } },
          complete(frame.id),
        );
        return;
      }
      emit(
        { method: 'session/update', params: { sessionId: SESSION, update: { sessionUpdate: 'usage_update', used: 200, size: 1_000 } } },
        chunk('second '),
        { id: frame.id, result: { stopReason: 'end_turn', _meta: { totalTokens: 200 } } },
        complete(frame.id - 1),
      );
      setImmediate(() => emit(chunk('turn'), complete(frame.id)));
    },
  });
  const loginCache = path.join(home, 'login-cache.json');
  cli.env.GROK_AUTH_PATH = loginCache;
  const cachedToken = '{"example":"cached-login"}';
  await writeFile(loginCache, cachedToken);
  await writeFile(path.join(home, 'config.toml'), '[mcp_servers.host]\ncommand = "do-not-load"');
  await writeFile(path.join(home, 'mcp_credentials.json'), '{"example":"never copied"}');
  const transport = verifiedBackend.createTransport({ cli, cwd: home, model: 'grok-build', effort: 'medium' });
  t.after(() => transport.close());
  assert.equal(grokBackend.supportsImages, false);
  await transport.start();
  const [{ args, options, frames }] = launches;
  const { cwd, env } = options;
  const profile = args[5];
  assert.deepEqual(args, ['--no-auto-update', '--disable-web-search', 'agent', '--no-leader', '--agent-profile', profile,
    '--model', 'grok-build', '--effort', 'medium', 'stdio']);
  assert.notEqual(cwd, home);
  assert.notEqual(env.GROK_HOME, home);
  assert.equal(path.dirname(env.HOME), home);
  assert.equal(env.HOME, env.USERPROFILE);
  assert.equal(await readFile(path.join(env.HOME, '.owner-pid'), 'utf8'), String(process.pid));
  assert.equal(env.GROK_AGENT, profile);
  assert.equal(env.GROK_CLAUDE_MCPS_ENABLED, '0');
  assert.equal(env.GROK_CURSOR_HOOKS_ENABLED, '0');
  assert.equal(env.GROK_MANAGED_MCPS_ENABLED, '0');
  assert.equal(env.GROK_SANDBOX, 'strict');
  assert.equal(env.GROK_CONFIG, undefined);
  assert.equal(env.GROK_AUTH_PROVIDER_COMMAND, undefined);
  assert.equal(env.GIT_WORK_TREE, undefined);
  for (const name of ['AGY_BRIDGE_TOKEN', 'CODEX_API_KEY', 'ANTHROPIC_API_KEY']) assert.equal(env[name], undefined);
  assert.equal(env.GROK_FORCE_LOGIN_TEAM_ID, 'example-team');
  assert.equal(env.HTTPS_PROXY, 'http://proxy.example.test:8080');
  assert.deepEqual(await readdir(env.GROK_HOME), ['config.toml']);
  assert.equal(env.GROK_AUTH_PATH, loginCache);
  assert.equal(await readFile(env.GROK_AUTH_PATH, 'utf8'), cachedToken);
  const config = await readFile(path.join(env.GROK_HOME, 'config.toml'), 'utf8');
  assert.deepEqual([...config.matchAll(/action = "deny", tool = "([^"]+)"/g)].map((match) => match[1]),
    ['bash', 'read', 'edit', 'grep', 'mcp', 'webfetch', 'websearch']);
  const profileText = await readFile(profile, 'utf8');
  assert.match(profileText, /injectDefaultTools: false/);
  assert.match(profileText, /disallowedTools: \['GrokBuild:todo_write'\]/);
  assert.match(profileText, /exactly one JSON object with a top-level "action" string, without Markdown or surrounding text/);
  assert.deepEqual(frames.slice(0, 3), [
    withRpc({ id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } }),
    withRpc({ id: 2, method: 'authenticate', params: { methodId: 'cached_token', _meta: { headless: true } } }),
    withRpc({ id: 3, method: 'session/new', params: { cwd, mcpServers: [] } }),
  ]);

  const longPrompt = '/literal ' + '페이지 내용\n"'.repeat(7_000);
  let activity = 0;
  const first = await transport.request(longPrompt, { onActivity: () => { activity++; } });
  assert.deepEqual(first, {
    text: action,
    reasoning: 'reasoning',
    usage: { inputTokens: 90, outputTokens: 8, thinkingTokens: 0, cacheReadTokens: 3, totalTokens: 98 },
  });
  assert.equal(activity, 3);
  assert.deepEqual(await transport.request('continue'), { text: 'second turn' });
  assert.deepEqual(frames.filter((frame) => frame.method === 'session/prompt'), [
    withRpc({ id: 4, method: 'session/prompt', params: {
      sessionId: SESSION, prompt: [{ type: 'text', text: longPrompt }], _meta: { verbatim: true, promptId: 'browser-bridge-4' },
    } }),
    withRpc({ id: 5, method: 'session/prompt', params: {
      sessionId: SESSION, prompt: [{ type: 'text', text: 'continue' }], _meta: { verbatim: true, promptId: 'browser-bridge-5' },
    } }),
  ]);
  assertReply(frames, 'ask-permission', { result: { outcome: { outcome: 'cancelled' } } });
  for (const id of ['read-file', 'create-terminal']) {
    assertReply(frames, id, { error: { code: -32601, message: 'Method not found' } });
  }
  assert.equal(launches.length, 1);
  await transport.close();
  assert.equal(launches[0].killed, true);
  await assert.rejects(readdir(env.GROK_HOME), { code: 'ENOENT' });
  assert.equal(await readFile(loginCache, 'utf8'), cachedToken);
});

test('Grok status reports nullish startup failures and waits for cleanup', { timeout: 5000 }, async (t) => {
  for (const failure of [null, undefined]) {
    await t.test(String(failure), async (t) => {
      const { cli, launches } = await fixture(t);
      const backend = createGrokBackend({
        supportsCli: () => true,
        effectiveTools() { throw failure; },
        isTurnComplete: () => false,
      });
      assert.deepEqual(await backend.checkStatus({ cli }), {
        installed: true, loggedIn: false, reason: 'exited', error: undefined,
      });
      const [launch] = launches;
      assert.equal(launch.killed, true);
      await assert.rejects(readdir(launch.options.env.GROK_HOME), { code: 'ENOENT' });
    });
  }
});

test('Grok status uses the API key only through the process environment without sending a prompt', { timeout: 5000 }, async (t) => {
  const { cli, launches } = await fixture(t, {
    apiKey: 'fake-api-key', authMethods: [{ id: 'xai.api_key' }, { id: 'cached_token' }],
  });
  assert.deepEqual(await verifiedBackend.checkStatus({ cli }), { installed: true, loggedIn: true, availableModels: ['grok-build'], defaultModel: 'grok-build' });
  const [{ args, options, frames, killed }] = launches;
  assert.equal(options.env.XAI_API_KEY, 'fake-api-key');
  assert.equal(args.includes('fake-api-key'), false);
  assert.deepEqual(frames.map(({ method }) => method), ['initialize', 'authenticate', 'session/new']);
  assert.deepEqual(frames[1].params, { methodId: 'xai.api_key', _meta: { headless: true } });
  assert.equal(killed, true);
});

test('Grok uses cached auth with an API key present when key authentication is disabled', async (t) => {
  const { cli, launches, home } = await fixture(t, {
    apiKey: 'fake-api-key', authMethods: [{ id: 'xai.api_key' }, { id: 'cached_token' }],
  });
  cli.env.GROK_DISABLE_API_KEY_AUTH = '1';
  for (const authPath of [undefined, path.join(home, 'custom-auth.json')]) {
    if (authPath) cli.env.GROK_AUTH_PATH = authPath;
    assert.equal((await verifiedBackend.checkStatus({ cli })).loggedIn, true);
    const { options, frames } = launches.at(-1);
    assert.equal(options.env.GROK_AUTH_PATH, authPath ?? path.join(home, 'auth.json'));
    assert.notEqual(options.env.GROK_HOME, home);
    assert.equal(frames[1].params.methodId, 'cached_token');
  }
});

test('Grok rejects oversized ACP records and oversized accumulated reply text', async (t) => {
  for (const [size, count, code] of [
    [STREAM_LINE_LIMIT, 1, 'lineLimitExceeded'],
    [STREAM_LINE_LIMIT / 2, 3, 'outputLimitExceeded'],
  ]) {
    const { cli, launches } = await fixture(t, {
      onPrompt({ emit, frame }) {
        emit(...Array.from({ length: count }, () => chunk('x'.repeat(size))),
          { id: frame.id, result: { stopReason: 'end_turn' } }, complete(frame.id));
      },
    });
    const transport = verifiedBackend.createTransport({ cli });
    t.after(() => transport.close());
    await assert.rejects(transport.request('prompt'), { code });
    assert.equal(launches[0].killed, true);
  }
});

test('Grok caps accumulated reasoning without losing reply text or carrying reasoning to the next turn', async (t) => {
  const thought = 'r'.repeat(REASONING_TURN_LIMIT / 2);
  const { cli } = await fixture(t, {
    onPrompt({ emit, frame }) {
      if (frame.params.prompt[0].text === 'first') {
        emit(chunk(thought, 'agent_thought_chunk'), chunk(thought, 'agent_thought_chunk'),
          chunk('discarded', 'agent_thought_chunk'));
      }
      emit(chunk('reply'), { id: frame.id, result: { stopReason: 'end_turn' } }, complete(frame.id));
    },
  });
  const transport = verifiedBackend.createTransport({ cli });
  t.after(() => transport.close());
  assert.deepEqual(await transport.request('first'), { text: 'reply', reasoning: thought + thought });
  assert.deepEqual(await transport.request('second'), { text: 'reply' });
});

test('Grok reports the bounded UTF-8 stderr tail on process exit', async (t) => {
  const { cli, launches } = await fixture(t, {
    onPrompt({ exit }) {
      const { proc } = launches[0];
      proc.stderr.write('old diagnostic ' + 'x'.repeat(8192));
      proc.emit('exit', 1, null);
      const detail = Buffer.from('마지막 오류');
      proc.stderr.write(detail.subarray(0, 1));
      proc.stderr.write(detail.subarray(1));
      exit(1);
    },
  });
  const transport = verifiedBackend.createTransport({ cli });
  t.after(() => transport.close());
  await assert.rejects(transport.request('prompt'), {
    code: 'sessionEnded',
    message: `Grok ACP process exited (1): ${'x'.repeat(4096 - '마지막 오류'.length)}마지막 오류`,
  });
});

test('Grok reports a rejected cached login and never asks for interactive authentication', { timeout: 5000 }, async (t) => {
  const { cli, launches } = await fixture(t, {
    authMethods: [{ id: 'cached_token' }, { id: 'grok.com' }],
    authError: { code: -32000, message: 'Authentication required', data: 'Cached credential expired' },
  });
  const result = await verifiedBackend.checkStatus({ cli });
  assert.equal(result.installed, true);
  assert.equal(result.loggedIn, false);
  assert.equal(result.reason, 'notLoggedIn');
  assert.match(result.error, /grok login.*XAI_API_KEY/);
  assert.deepEqual(launches[0].frames.map(({ method }) => method), ['initialize', 'authenticate']);
  assert.equal(launches[0].killed, true);
});

test('Grok does not run interactive auth when no headless method is offered', { timeout: 5000 }, async (t) => {
  const { cli, launches } = await fixture(t, { authMethods: [{ id: 'grok.com' }] });
  const result = await verifiedBackend.checkStatus({ cli });
  assert.equal(result.reason, 'notLoggedIn');
  assert.deepEqual(launches[0].frames.map(({ method }) => method), ['initialize']);
  assert.equal(launches[0].killed, true);
});

test('closing Grok waits for its POSIX process group to exit', { skip: process.platform === 'win32', timeout: 5000 }, async (t) => {
  let child;
  const cli = {
    env: {},
    spawn(_args, options) {
      child = spawnCliProcess(process.execPath, ['-e', `
        const { spawn } = require('node:child_process');
        const { createInterface } = require('node:readline');
        const worker = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'ignore' });
        process.on('SIGTERM', () => {
          if (worker.exitCode !== null || worker.signalCode !== null) process.exit(0);
          worker.once('exit', () => process.exit(0));
        });
        const replies = {
          initialize: { protocolVersion: 1, authMethods: [{ id: 'cached_token' }] },
          authenticate: {},
          'session/new': { sessionId: String(worker.pid), testEffectiveTools: [], models: {
            availableModels: [{ modelId: String(worker.pid) }],
          } },
        };
        const input = createInterface({ input: process.stdin });
        input.on('line', (line) => {
          const { id, method } = JSON.parse(line);
          console.log(JSON.stringify({ jsonrpc: '2.0', id, result: replies[method] }));
        });
      `], { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
      return child;
    },
  };
  t.after(async () => { await stopCliGroup(child); });
  const transport = verifiedBackend.createTransport({ cli });
  t.after(() => transport.close());
  const { availableModels: [workerPid] } = await transport.start();
  assert.equal(process.kill(Number(workerPid), 0), true);
  await transport.close();
  assert.throws(() => process.kill(Number(workerPid), 0), { code: 'ESRCH' });
});

test('aborting a Grok prompt notifies ACP, stops the process, and removes the private home', { timeout: 5000 }, async (t) => {
  const prompting = Promise.withResolvers();
  const { cli, launches } = await fixture(t, {
    onPrompt({ emit, frame }) {
      emit(chunk('unconfirmed response'), { id: frame.id, result: { stopReason: 'end_turn' } });
      prompting.resolve();
    },
  });
  const transport = verifiedBackend.createTransport({ cli });
  t.after(() => transport.close());
  const controller = new AbortController();
  const reason = new Error('browser cancelled the run');
  const canceled = assert.rejects(transport.request('pending prompt', { signal: controller.signal }), reason);
  await prompting.promise;
  controller.abort(reason);
  await canceled;
  assert.deepEqual(launches[0].frames.at(-1), withRpc({ method: 'session/cancel', params: { sessionId: SESSION } }));
  assert.equal(launches[0].killed, true);
  await assert.rejects(readdir(launches[0].options.env.GROK_HOME), { code: 'ENOENT' });
});

test('pausing a Grok prompt discards the ACP process before another prompt can read late chunks', { timeout: 5000 }, async (t) => {
  const prompting = Promise.withResolvers();
  let cancelledPromptId;
  const { cli, launches } = await fixture(t, {
    onPrompt({ emit, frame, frames }) {
      if (frame.params.prompt[0].text === 'pending prompt') {
        cancelledPromptId = frame.id;
        prompting.resolve();
        return;
      }
      if (frames.some(({ method }) => method === 'session/cancel')) emit(chunk('late action from paused prompt'));
      emit(chunk('new response'), { id: frame.id, result: { stopReason: 'end_turn' } }, complete(frame.id));
    },
    onCancel({ emit }) {
      emit({ id: cancelledPromptId, result: { stopReason: 'cancelled' } });
    },
  });
  const transport = verifiedBackend.createTransport({ cli });
  t.after(() => transport.close());
  const controller = new AbortController();
  const paused = assert.rejects(transport.request('pending prompt', { signal: controller.signal }), { code: 'sessionEnded' });
  await prompting.promise;
  controller.abort(PAUSE_ABORT_REASON);
  await paused;
  assert.deepEqual(launches[0].frames.at(-1), withRpc({ method: 'session/cancel', params: { sessionId: SESSION } }));
  assert.equal(launches[0].killed, true);
  await assert.rejects(transport.request('Resume'), { code: 'sessionEnded' });

  const fresh = verifiedBackend.createTransport({ cli });
  t.after(() => fresh.close());
  assert.deepEqual(await fresh.request('Resume'), { text: 'new response' });
  assert.ok(!launches[1].args.includes('--effort'));
});

test('Grok accepts the prompt when its stdin write flushes', { timeout: 5000 }, async (t) => {
  let releasePromptWrite;
  const { cli, launches } = await fixture(t, {
    stallPromptWrite: true,
    onPrompt({ emit, frame }) {
      releasePromptWrite();
      emit(chunk('ok'), { id: frame.id, result: { stopReason: 'end_turn' } }, complete(frame.id));
    },
  });
  releasePromptWrite = () => launches[0].releasePromptWrite();
  const transport = verifiedBackend.createTransport({ cli });
  t.after(() => transport.close());
  let accepted = 0;
  const response = await transport.request('prompt', { onPromptAccepted() { accepted += 1; } });
  assert.deepEqual(response, { text: 'ok' });
  assert.equal(accepted, 1);
});

test('Grok abort before the prompt write flushes discards immediately and never accepts the late flush', { timeout: 5000 }, async (t) => {
  const prompting = Promise.withResolvers();
  const { cli, launches } = await fixture(t, {
    stallPromptWrite: true,
    onPrompt() { prompting.resolve(); },
  });
  const transport = verifiedBackend.createTransport({ cli });
  t.after(() => transport.close());
  let accepted = 0;
  const controller = new AbortController();
  const reason = new Error('browser cancelled the run');
  const canceled = assert.rejects(transport.request('pending prompt', {
    signal: controller.signal,
    onPromptAccepted() { accepted += 1; },
  }), reason);
  await prompting.promise;
  controller.abort(reason);
  await canceled;
  assert.equal(accepted, 0);
  assert.deepEqual(launches[0].frames.at(-1), withRpc({ method: 'session/cancel', params: { sessionId: SESSION } }));
  launches[0].releasePromptWrite();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(accepted, 0);
  assert.equal(launches[0].killed, true);
});

test('Default Grok discards the action and ACP session when tool notifications arrive before completion', { timeout: 5000 }, async (t) => {
  for (const sessionUpdate of ['tool_call', 'tool_call_update']) {
    await t.test(sessionUpdate, async (t) => {
      const { cli, launches } = await fixture(t, {
        availableCommandTools: [],
        onPrompt({ emit, frame }) {
          const update = chunk('', sessionUpdate, sessionUpdate === 'tool_call' ? SESSION : 'another-session');
          const result = { id: frame.id, result: { stopReason: 'end_turn' } };
          emit(chunk('{"action":"done"}'), result);
          setImmediate(() => emit(update, grokComplete(frame)));
        },
      });
      const transport = grokBackend.createTransport({ cli });
      t.after(() => transport.close());
      await assert.rejects(transport.request('Prompt'), /emitted a tool event/);
      assert.equal(launches[0].killed, true);
      await assert.rejects(readdir(launches[0].options.env.GROK_HOME), { code: 'ENOENT' });
      await assert.rejects(transport.request('Continue'), /emitted a tool event/);
    });
  }
});

test('Grok reports per-prompt usage on RPC errors without treating the failed turn as an action', { timeout: 5000 }, async (t) => {
  const { cli } = await fixture(t, {
    onPrompt({ emit, frame }) {
      emit(chunk('{"action":"done"}'), { id: frame.id, error: {
        code: -32603,
        message: 'Internal error',
        data: { message: 'Inference interrupted', promptUsage: { inputTokens: 25, outputTokens: 0 } },
      } });
    },
  });
  const transport = verifiedBackend.createTransport({ cli });
  t.after(() => transport.close());
  await assert.rejects(transport.request('prompt'), { message: /Inference interrupted/, usage: { inputTokens: 25, outputTokens: 0 } });
});

test('Grok checkStatus bounds cleanup and releases owned resources when pipes stay open after exit', { timeout: 5000 }, async (t) => {
  const fastCloseBackend = createGrokBackend({
    supportsCli: () => true,
    effectiveTools: (session) => session.testEffectiveTools,
    isTurnComplete: () => false,
    closeTimeoutMs: 80,
  });

  const { cli: stuckOnExitCli, launches: exitLaunches } = await fixture(t, {
    exitBeforeInitialize: true,
    keepPipesOpenOnExit: true,
  });
  await assert.rejects(fastCloseBackend.checkStatus({ cli: stuckOnExitCli }), { code: 'cliCleanupFailed' });
  assert.equal(exitLaunches[0].proc.stdin.destroyed, true);
  assert.equal(exitLaunches[0].proc.stdout.destroyed, true);
  assert.equal(exitLaunches[0].proc.stderr.destroyed, true);
  await assert.rejects(readdir(exitLaunches[0].options.env.GROK_HOME), { code: 'ENOENT' });

  const { cli: stuckOnCloseCli, launches: closeLaunches } = await fixture(t, {
    keepPipesOpenOnExit: true,
  });
  await assert.rejects(fastCloseBackend.checkStatus({ cli: stuckOnCloseCli }), { code: 'cliCleanupFailed' });
  assert.equal(closeLaunches[0].killed, true);
  assert.equal(closeLaunches[0].proc.stdin.destroyed, true);
  assert.equal(closeLaunches[0].proc.stdout.destroyed, true);
  assert.equal(closeLaunches[0].proc.stderr.destroyed, true);
  await assert.rejects(readdir(closeLaunches[0].options.env.GROK_HOME), { code: 'ENOENT' });

  const { cli: healthyCli } = await fixture(t);
  assert.deepEqual(await fastCloseBackend.checkStatus({ cli: healthyCli }), {
    installed: true,
    loggedIn: true,
    availableModels: ['grok-build'],
    defaultModel: 'grok-build',
  });
});

test('Grok checkStatus rethrows cliCleanupFailed from supportsCli', { timeout: 5000 }, async () => {
  const err = Object.assign(new Error('CLI process exit could not be confirmed.'), { code: 'cliCleanupFailed' });
  await assert.rejects(
    grokBackend.checkStatus({
      cli: { path: '', env: {} },
      run: async () => {
        throw err;
      },
    }),
    (caught) => caught === err,
  );
});

test('Grok checkStatus rethrows AbortError from supportsCli', { timeout: 5000 }, async () => {
  const controller = new AbortController();
  const err = new DOMException('Status check cancelled.', 'AbortError');
  await assert.rejects(
    grokBackend.checkStatus({
      cli: { path: '', env: {} },
      signal: controller.signal,
      run: async () => {
        controller.abort(err);
        throw err;
      },
    }),
    (caught) => caught === err,
  );
});

test('Grok fails an in-flight prompt when the process exits with open pipes and lets a new transport run', { timeout: 5000 }, async (t) => {
  const { cli: stuckCli, launches } = await fixture(t, {
    keepPipesOpenOnExit: true,
    onPrompt({ exit }) {
      exit(1);
    },
  });
  const transport = verifiedBackend.createTransport({ cli: stuckCli, closeTimeoutMs: 80 });
  await assert.rejects(transport.request('prompt'), {
    code: 'sessionEnded',
    message: /Grok ACP process exited \(1\)/,
  });
  await assert.rejects(transport.close(), { code: 'cliCleanupFailed' });
  assert.equal(launches[0].proc.stdin.destroyed, true);
  assert.equal(launches[0].proc.stdout.destroyed, true);
  assert.equal(launches[0].proc.stderr.destroyed, true);
  await assert.rejects(readdir(launches[0].options.env.GROK_HOME), { code: 'ENOENT' });

  const { cli: healthyCli } = await fixture(t, {
    onPrompt({ emit, frame }) {
      emit(chunk('recovered'), { id: frame.id, result: { stopReason: 'end_turn' } }, complete(frame.id));
    },
  });
  const next = verifiedBackend.createTransport({ cli: healthyCli });
  t.after(() => next.close());
  assert.deepEqual(await next.request('retry'), { text: 'recovered' });
});

test('Grok turn failures preserve distinct errorKey and errorParams through CliSession and ws-connection', { timeout: 5000 }, async (t) => {
  t.after(() => resetSessionFactory());

  const makeMockSocket = () => {
    const ws = new EventEmitter();
    ws.readyState = WebSocket.OPEN;
    const sent = [];
    const waiters = [];
    ws.send = (raw) => {
      const msg = JSON.parse(raw);
      sent.push(msg);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i].predicate(msg)) {
          const [waiter] = waiters.splice(i, 1);
          waiter.resolve(msg);
        }
      }
    };
    ws.emitMessage = (msg) => ws.emit('message', Buffer.from(JSON.stringify(msg)));
    ws.waitFor = (predicate) => {
      const existing = sent.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve) => waiters.push({ predicate, resolve }));
    };
    return ws;
  };

  const makeUnsupportedFlagCli = async (t) => {
    const { cli } = await fixture(t, { version: 'grok 1.0.104 (c886b8920efa) [stable]', onPrompt() {} });
    const originalSpawn = cli.spawn;
    cli.spawn = (args, options) => {
      if (args[0] === '--version') return originalSpawn(args, options);
      const proc = new EventEmitter();
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.kill = () => true;
      queueMicrotask(() => {
        proc.stderr.end("error: unexpected argument '--agent-profile' found\n");
        proc.stdout.end();
        proc.emit('close', 2);
      });
      return proc;
    };
    return cli;
  };

  const cases = [
    {
      name: 'toolsUnreported',
      makeCli: async (t) => (await fixture(t, { availableCommandTools: undefined, foreignCommandTools: [] })).cli,
      expectedKey: 'bridge.status.grok.toolsUnreported',
      expectedParams: undefined,
    },
    {
      name: 'toolsNotEmpty',
      makeCli: async (t) => (await fixture(t, { availableCommandTools: ['run_terminal_command'], foreignCommandTools: [] })).cli,
      expectedKey: 'bridge.status.grok.toolsNotEmpty',
      expectedParams: { count: 1 },
    },
    {
      name: 'unsupportedFlag',
      makeCli: makeUnsupportedFlagCli,
      expectedKey: 'bridge.status.grok.unsupportedFlag',
      expectedParams: undefined,
    },
  ];

  const handleConnection = createWsConnectionHandler({
    isShuttingDown: () => false,
    reportShutdownFailure: () => {},
    bridgeIdentityFields: () => ({}),
  });
  const ws = makeMockSocket();
  handleConnection(ws);

  const page = { url: 'https://example.test/', snapshotText: 'Page', history: [], step: 1 };

  for (const item of cases) {
    await t.test(item.name, async (t) => {
      const cli = await item.makeCli(t);
      const session = new CliSession({ backend: 'grok', scope: 'full', goal: 'test' }, grokBackend, cli);
      await session.start();
      t.after(() => session.close());

      await assert.rejects(
        session.ask(page),
        (err) => {
          assert.ok(err instanceof AgentSessionError);
          assert.equal(err.code, 'AGENT_UNSUPPORTED');
          assert.equal(err.errorKey, item.expectedKey);
          assert.deepEqual(err.errorParams, item.expectedParams);
          return true;
        },
      );

      for (const locale of ['ko', 'en']) {
        setSessionFactory((options) => new CliSession(options, grokBackend, cli));
        const id = `grok-${item.name}-${locale}`;
        ws.emitMessage({
          type: 'query_action',
          id,
          runId: `run-${id}`,
          backend: 'grok',
          scope: 'full',
          locale,
          goal: 'test',
          ...page,
        });
        const result = await ws.waitFor((m) => m.type === 'action_result' && m.id === id);
        assert.equal(result.success, false);
        assert.equal(result.error, tForLocale(locale, item.expectedKey, item.expectedParams));
        assert.notEqual(result.error, tForLocale(locale, 'bridge.session.unsupported'));
      }
    });
  }

  ws.emit('close');
});
