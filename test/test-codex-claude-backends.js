import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import timersPromises from 'node:timers/promises';
import { createAgentProcessScope, findAgentCli, PAUSE_ABORT_REASON, runAgentProcess } from '../bridge/backends/agent-process.js';
import { claudeBackend } from '../bridge/backends/claude-backend.js';
import { codexBackend } from '../bridge/backends/codex-backend.js';
import { classifyCliStatusError, cliNotInstalledStatus } from '../bridge/backends/cli-status-error.js';
import { cleanupError, CLI_PROCESS_ENV, cliGroupCleanup, isCliProcessEnv, spawnCliProcess } from '../bridge/backends/cli-process-group.js';
import { CliSession, getAgentStatus, invalidateAgentStatus } from '../bridge/backends/agent-backends.js';
import { acquireWindowsPsLock } from './test-helpers.js';
import { agyProcessEnvironment, extractAndValidateAction, strictActionSchemaFor, strictPlanSchema } from '../bridge/backends/agy-client.js';
import { MODEL_SCREEN_MAX_BYTES, MODEL_SCREEN_MAX_FRAMES_PER_RUN } from '../extension/agent/media/screen-capture.js';

const THREAD_ID = '019b3308-6e30-7a75-b489-287a5c045ef5';
const SESSION_ID = '781f9ead-63ab-49af-b493-a5b358e3448a';
const PROMPT = '--no-sandbox\n"browser page" & next action';
const cwd = os.tmpdir();

function fakeCli(replies, env = {}) {
  const calls = [];
  return {
    env,
    calls,
    spawn(args, options) {
      const reply = replies[calls.length];
      assert.ok(reply, 'Unexpected CLI invocation');
      const call = { args, options, input: '', killed: false };
      calls.push(call);
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {
        call.killed = true;
        if (reply.onKill) reply.onKill(() => child.emit('close', null));
        else if (reply.onStarted) queueMicrotask(() => child.emit('close', null));
      };
      child.stdin.setEncoding('utf8').on('data', (chunk) => {
        call.input += chunk;
        reply.onInput?.(chunk, child.stdout);
      });
      child.stdin.on('finish', () => {
        if (reply.error) {
          child.emit('error', reply.error);
          child.emit('close', null);
          return;
        }
        for (const event of reply.events || []) {
          child.stdout.write(`${typeof event === 'string' ? event : JSON.stringify(event)}\n`);
        }
        if (reply.onStarted) {
          reply.onStarted();
          return;
        }
        child.stdout.end(reply.stdout);
        child.stderr.end(reply.stderr);
        child.emit('close', reply.code ?? 0);
      });
      return child;
    },
  };
}

function codexTurn(text, usage, extra = []) {
  return {
    events: [
      { type: 'thread.started', thread_id: THREAD_ID },
      { type: 'turn.started' },
      ...extra,
      { type: 'item.completed', item: { id: 'item_7', type: 'agent_message', text } },
      { type: 'turn.completed', usage },
    ],
  };
}

function claudeTurn(result, other = []) {
  return {
    events: [
      { type: 'system', subtype: 'init', tools: [], mcp_servers: [], session_id: SESSION_ID,
        plugins: [{ name: 'cc-plugin-privacy', path: 'builtin', source: 'cc-plugin-privacy@builtin' }] },
      ...other,
      { type: 'result', subtype: 'success', is_error: false, session_id: SESSION_ID, ...result },
    ],
  };
}

function valueAfter(args, flag) {
  assert.ok(args.includes(flag), `${flag} was not provided`);
  return args[args.indexOf(flag) + 1];
}

test('Codex streams the final message and reasoning, resumes explicitly, and differences cumulative usage', async () => {
  const cli = fakeCli([
    codexTurn('{"action":"snapshot"}', {
      input_tokens: 100, cached_input_tokens: 24, cache_write_input_tokens: 30, output_tokens: 30, reasoning_output_tokens: 4,
    }, [
      'not JSON',
      { type: 'item.completed', item: { id: 'item_0', type: 'reasoning', text: 'Check the page.' } },
      { type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: 'I will inspect the page.' } },
    ]),
    codexTurn('{"action":"done"}', {
      input_tokens: 250, cached_input_tokens: 85, cache_write_input_tokens: 50, output_tokens: 50, reasoning_output_tokens: 9,
    }),
  ], {
    CODEX_HOME: '/stored-login', CODEX_API_KEY: 'fake-process-key', AGY_BRIDGE_TOKEN: 'fake-bridge-token',
    ANTHROPIC_API_KEY: 'other-provider-key', UNRELATED_SECRET: 'private',
  });
  const transport = await codexBackend.createTransport({ cli, cwd, model: 'gpt-5.4', effort: 'high' });
  let activity = 0;
  const first = await transport.request(PROMPT, {
    imagePaths: [path.join(cwd, 'screen.png')],
    onActivity() { activity += 1; },
  });
  assert.equal(codexBackend.supportsImages, true);
  assert.equal(first.text, '{"action":"snapshot"}');
  assert.equal(first.reasoning, 'Check the page.');
  assert.deepEqual(first.usage, { inputTokens: 100, uncachedInputTokens: 46, outputTokens: 30, thinkingTokens: 4, cacheReadTokens: 24, cacheWriteTokens: 30, totalInputTokens: 100, totalTokens: 130 });
  assert.equal(activity, 6);
  const second = await transport.request('Continue', { imagePaths: [path.join(cwd, 'next.png')] });
  assert.equal(second.text, '{"action":"done"}');
  assert.deepEqual(second.usage, { inputTokens: 150, uncachedInputTokens: 69, outputTokens: 20, thinkingTokens: 5, cacheReadTokens: 61, cacheWriteTokens: 20, totalInputTokens: 150, totalTokens: 170 });

  const [initial, resumed] = cli.calls;
  assert.equal(initial.input, PROMPT);
  assert.equal(initial.options.cwd, cwd);
  for (const { args, options } of cli.calls) {
    assert.deepEqual(options.env, { CODEX_HOME: '/stored-login', CODEX_API_KEY: 'fake-process-key' });
    assert.equal(args[0], 'exec');
    assert.equal(valueAfter(args, '--sandbox'), 'read-only');
    for (const arg of [
      '--json', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', '--model=gpt-5.4',
      'approval_policy="never"', 'web_search="disabled"', 'features.shell_tool=false', 'features.unified_exec=false',
      'features.apps=false', 'features.plugins=false', 'features.hooks=false', 'features.browser_use=false',
      'features.computer_use=false', 'model_reasoning_effort="high"',
    ]) assert.ok(args.includes(arg), `${arg} was not provided`);
    assert.ok(!args.includes(PROMPT));
    assert.ok(!args.includes('--dangerously-bypass-approvals-and-sandbox'));
  }
  assert.ok(!initial.args.includes('resume'));
  assert.equal(valueAfter(initial.args, '--image'), 'screen.png');
  assert.equal(valueAfter(resumed.args, 'resume'), THREAD_ID);
  assert.equal(valueAfter(resumed.args, '--image'), 'next.png');
  await transport.close();
  await assert.rejects(transport.request('After close'), { code: 'sessionEnded' });
});

test('Codex sends a strict action schema on new and resumed turns and decodes stringified call_tool args', async (t) => {
  const dir = await mkdtemp(path.join(cwd, 'test-codex-schema-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cli = fakeCli([
    codexTurn(JSON.stringify({
      action: 'call_tool', tool: 'lookup', args: JSON.stringify({ sku: 'B2' }), ref: null, message: null,
    }), { input_tokens: 10, output_tokens: 2 }),
    codexTurn(JSON.stringify({
      action: 'batch',
      actions: [
        { action: 'click', ref: 2, text: null },
        { action: 'wait', timeoutMs: 5, args: JSON.stringify({ x: 1 }) },
      ],
    }), { input_tokens: 20, output_tokens: 4 }),
  ]);
  const transport = await codexBackend.createTransport({ cli, cwd: dir, scope: 'browser' });
  const first = await transport.request('First');
  assert.deepEqual(JSON.parse(first.text), { action: 'call_tool', tool: 'lookup', args: { sku: 'B2' } });
  assert.equal(extractAndValidateAction(first.text, 'browser').args.sku, 'B2');
  const actionSchemaFile = valueAfter(cli.calls[0].args, '--output-schema');
  assert.match(actionSchemaFile, /^codex-action-schema-\d+-\d+\.json$/);
  const schema = JSON.parse(await readFile(path.join(dir, actionSchemaFile), 'utf8'));
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, Object.keys(schema.properties));
  assert.equal(schema.properties.action.type, 'string');
  assert.ok(!schema.properties.action.enum.includes('plan'));
  assert.deepEqual(schema.properties.ref.type, ['integer', 'null']);
  assert.deepEqual(schema.properties.args.type, ['string', 'null']);
  assert.ok(schema.properties.option.anyOf.some((item) => item.type === 'null'));
  assert.equal(schema.properties.goalSummary, undefined);
  const batchItems = schema.properties.actions.items;
  assert.equal(batchItems.additionalProperties, false);
  assert.deepEqual(batchItems.required, Object.keys(batchItems.properties));
  assert.ok(!batchItems.properties.action.enum.includes('plan'));
  assert.ok(!batchItems.properties.action.enum.includes('done'));

  const second = await transport.request('Continue');
  assert.deepEqual(JSON.parse(second.text), {
    action: 'batch',
    actions: [
      { action: 'click', ref: 2 },
      { action: 'wait', timeoutMs: 5, args: { x: 1 } },
    ],
  });
  const resumed = cli.calls[1].args;
  assert.equal(valueAfter(resumed, 'resume'), THREAD_ID);
  assert.ok(resumed.indexOf('--output-schema') > resumed.indexOf(THREAD_ID));
  assert.equal(valueAfter(resumed, '--output-schema'), actionSchemaFile);
  await transport.close();
});

test('strict Codex schemas require every property for all scopes and MCP allowlists', () => {
  const assertStrictObject = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'object' && node.properties) {
      assert.equal(node.additionalProperties, false);
      assert.deepEqual([...node.required].sort(), Object.keys(node.properties).sort());
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(assertStrictObject);
      else assertStrictObject(value);
    }
  };
  for (const scope of ['read-only', 'browser', 'local-read', 'full']) {
    const schema = strictActionSchemaFor(scope);
    assertStrictObject(schema);
    assert.ok(!schema.properties.action.enum.includes('plan'));
    assert.equal(Object.hasOwn(schema.properties, 'question'), false);
    for (const [name, property] of Object.entries(schema.properties)) {
      if (name === 'action') assert.equal(property.type, 'string');
      else if (property.anyOf) assert.ok(property.anyOf.some((item) => item.type === 'null'), `${scope}.${name}`);
      else assert.ok(Array.isArray(property.type) && property.type.includes('null'), `${scope}.${name}`);
    }
  }
  assert.ok(!strictActionSchemaFor('read-only').properties.action.enum.includes('click'));
  assert.equal(strictActionSchemaFor('browser').properties.content, undefined);
  assert.deepEqual(strictActionSchemaFor('full').properties.command.type, ['string', 'null']);
  const mcp = strictActionSchemaFor('browser', ['example.com']);
  assertStrictObject(mcp);
  assert.equal(mcp.properties.args, undefined);
  assert.deepEqual(mcp.properties.url.type, ['string', 'null']);
  assert.equal(mcp.properties.url.pattern, undefined);
  assert.deepEqual(mcp.properties.format.enum, ['tsv', 'json', null]);
  assert.deepEqual(strictPlanSchema().required, ['action', 'goalSummary', 'expectedHosts', 'estimatedSteps', 'reason']);
  assert.deepEqual(strictPlanSchema().properties.action.enum, ['plan']);
});

test('Codex sessions send the plan schema for planning turns and the action schema afterwards and still reject a plan in an execution turn', async (t) => {
  const planText = JSON.stringify({
    action: 'plan', goalSummary: 'Open example.com', expectedHosts: ['example.com'], estimatedSteps: 2, reason: 'Need the page',
  });
  const cli = fakeCli([
    codexTurn(planText),
    codexTurn(planText),
    codexTurn(JSON.stringify({ action: 'done', message: 'Finished', reason: null })),
  ]);
  const session = new CliSession({
    backend: 'codex', scope: 'read-only', goal: 'Open example.com',
  }, codexBackend, cli);
  t.after(() => session.close());
  await session.start();
  const page = { url: 'https://example.com/', title: 'Example', history: [], step: 0 };
  const planned = await session.ask({ ...page, planOnly: true }, undefined);
  assert.equal(planned.action.action, 'plan');
  assert.equal(planned.action.goalSummary, 'Open example.com');
  const planSchemaFile = valueAfter(cli.calls[0].args, '--output-schema');
  assert.match(planSchemaFile, /^codex-plan-schema-\d+-\d+\.json$/);
  const planSchema = JSON.parse(await readFile(path.join(cli.calls[0].options.cwd, planSchemaFile), 'utf8'));
  assert.deepEqual(planSchema.properties.action.enum, ['plan']);
  assert.deepEqual(planSchema.required, ['action', 'goalSummary', 'expectedHosts', 'estimatedSteps', 'reason']);

  const executed = await session.ask({ ...page, step: 1 }, undefined);
  assert.equal(executed.attempt, 2);
  assert.equal(executed.action.action, 'done');
  const actionSchemaFile = valueAfter(cli.calls[1].args, '--output-schema');
  assert.match(actionSchemaFile, /^codex-action-schema-\d+-\d+\.json$/);
  assert.notEqual(actionSchemaFile, planSchemaFile);
  assert.equal(valueAfter(cli.calls[1].args, 'resume'), THREAD_ID);
  assert.equal(valueAfter(cli.calls[2].args, '--output-schema'), actionSchemaFile);
  const actionSchema = JSON.parse(await readFile(path.join(cli.calls[1].options.cwd, actionSchemaFile), 'utf8'));
  assert.ok(actionSchema.properties.action.enum.includes('done'));
  assert.ok(!actionSchema.properties.action.enum.includes('plan'));
  assert.ok(!actionSchema.properties.action.enum.includes('click'));
});

test('Codex status requires --output-schema on both new and resumed exec help', async () => {
  const withoutSchema = { stdout: 'Options:\n      --ignore-user-config\n      --ignore-rules\n' };
  const resumeMissing = fakeCli([
    { stderr: 'Logged in using ChatGPT\n' },
    codexExecHelp,
    withoutSchema,
  ]);
  assert.deepEqual(await codexBackend.checkStatus({ cli: resumeMissing }), {
    installed: true, loggedIn: false, reason: 'incompatible',
    error: 'Update Codex CLI to a version with --ignore-user-config, --ignore-rules, and --output-schema.',
    errorKey: 'bridge.status.codex.incompatible',
  });
  assert.deepEqual(resumeMissing.calls.map(({ args }) => args), [
    ['-c', 'cli_auth_credentials_store="file"', 'login', 'status'],
    ['exec', '--help'],
    ['exec', 'resume', '--help'],
  ]);
  const execMissing = fakeCli([
    { stderr: 'Logged in using ChatGPT\n' },
    withoutSchema,
  ]);
  const status = await codexBackend.checkStatus({ cli: execMissing });
  assert.equal(status.reason, 'incompatible');
  assert.match(status.error, /--output-schema/);
  assert.deepEqual(execMissing.calls.map(({ args }) => args.slice(-2)), [
    ['login', 'status'],
    ['exec', '--help'],
  ]);
});

test('Codex and Claude preserve input usage and report confirmed uncached input separately', async () => {
  const codex = await codexBackend.createTransport({
    cli: fakeCli([codexTurn('Codex', {
      input_tokens: 100, cached_input_tokens: 24, cache_write_input_tokens: 30, output_tokens: 30,
    })]),
    cwd,
  });
  const claude = claudeBackend.createTransport({
    cli: fakeCli([claudeTurn({ result: 'Claude', usage: {
      input_tokens: 46, cache_read_input_tokens: 24, cache_creation_input_tokens: 30, output_tokens: 30,
    } })]),
    cwd,
  });
  const codexUsage = (await codex.request('Same request')).usage;
  const claudeUsage = (await claude.request('Same request')).usage;
  const expected = {
    cacheReadTokens: 24, cacheWriteTokens: 30, totalInputTokens: 100,
    outputTokens: 30, totalTokens: 130,
  };
  assert.deepEqual(codexUsage, { ...expected, inputTokens: 100, uncachedInputTokens: 46 });
  assert.deepEqual(claudeUsage, { ...expected, inputTokens: 46, uncachedInputTokens: 46 });
  await codex.close();
  await claude.close();
});

test('backend usage omits unavailable cache details instead of reporting zero', async () => {
  const codex = await codexBackend.createTransport({ cli: fakeCli([codexTurn('Codex', { input_tokens: 10, output_tokens: 2 })]), cwd });
  const claude = claudeBackend.createTransport({
    cli: fakeCli([
      claudeTurn({ result: 'Claude missing cache', usage: { input_tokens: 10, output_tokens: 2 } }),
      claudeTurn({
        result: 'Claude null cache',
        usage: { input_tokens: 10, cache_read_input_tokens: null, cache_creation_input_tokens: null, output_tokens: 2 },
      }),
      claudeTurn({
        result: 'Claude partial null cache',
        usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: null, output_tokens: 2 },
      }),
      claudeTurn({
        result: 'Claude missing output',
        usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      }),
      claudeTurn({
        result: 'Claude explicit zero cache',
        usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 2 },
      }),
    ]),
    cwd,
  });
  assert.deepEqual((await codex.request('Request')).usage, { inputTokens: 10, totalInputTokens: 10, outputTokens: 2, totalTokens: 12 });
  assert.deepEqual((await claude.request('Missing cache')).usage, {
    inputTokens: 10, uncachedInputTokens: 10, outputTokens: 2, incomplete: true,
  });
  assert.deepEqual((await claude.request('Null cache')).usage, {
    inputTokens: 10, uncachedInputTokens: 10, outputTokens: 2, incomplete: true,
  });
  assert.deepEqual((await claude.request('Partial null cache')).usage, {
    inputTokens: 10, uncachedInputTokens: 10, cacheReadTokens: 0, outputTokens: 2, incomplete: true,
  });
  assert.deepEqual((await claude.request('Missing output')).usage, {
    inputTokens: 10, uncachedInputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, totalInputTokens: 10, incomplete: true,
  });
  assert.deepEqual((await claude.request('Explicit zero cache')).usage, {
    inputTokens: 10, uncachedInputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, totalInputTokens: 10, outputTokens: 2, totalTokens: 12,
  });
  await codex.close();
  await claude.close();
});

test('Codex status and isolated execution use the selected auth store and keyring environment', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codex-auth-store-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [store, account, config, busAddress, runtimeDir] of [
    ['file', 'file-account', 'cli_auth_credentials_store = "file"\n', 'unix:path=/run/user/1000/bus', '/run/user/1000'],
    ['keyring', 'keyring-account', 'cli_auth_credentials_store = "keyring"\n', 'unix:path=/run/user/1001/bus', '/run/user/1001'],
    ['file', 'default-account', 'model = "gpt-default"\n', 'unix:path=/run/user/1002/bus', '/run/user/1002'],
    ['file', 'multiline-default-account', 'notify = ["""\ncli_auth_credentials_store = "keyring"\n"""]\n', 'unix:path=/run/user/1003/bus', '/run/user/1003'],
    ['file', 'multiline-file-account', 'notify = ["""\ncli_auth_credentials_store = "keyring"\n"""]\ncli_auth_credentials_store = "file"\n', 'unix:path=/run/user/1004/bus', '/run/user/1004'],
    ['keyring', 'quoted-keyring-account', '"cli_auth_credentials_store" = "keyring"\n', 'unix:path=/run/user/1005/bus', '/run/user/1005'],
    ['keyring', 'nested-array-keyring-account', 'notify = [\n  [\n    "entry",\n  ],\n]\ncli_auth_credentials_store = "keyring"\n', 'unix:path=/run/user/1006/bus', '/run/user/1006'],
    ['keyring', 'quoted-multiline-keyring-account', 'text = """value"""""\ncli_auth_credentials_store = "keyring"\n', 'unix:path=/run/user/1007/bus', '/run/user/1007'],
  ]) {
    const codexHome = path.join(root, account);
    await mkdir(codexHome);
    await writeFile(path.join(codexHome, 'config.toml'), config);
    const cli = fakeCli([
      { stderr: `Logged in using ${account}` },
      codexExecHelp,
      codexResumeHelp,
      codexCatalogProbe(),
      codexTurn(account, { input_tokens: 1, output_tokens: 1 }),
    ], {
      CODEX_HOME: codexHome,
      DBUS_SESSION_BUS_ADDRESS: busAddress,
      XDG_RUNTIME_DIR: runtimeDir,
      AGY_BRIDGE_TOKEN: 'private-bridge-token',
      ANTHROPIC_API_KEY: 'other-backend-key',
      UNRELATED_SECRET: 'private',
    });
    assert.equal((await codexBackend.checkStatus({ cli })).loggedIn, true);
    const transport = await codexBackend.createTransport({ cli, cwd });
    assert.equal((await transport.request('Use the configured login')).text, account);
    await transport.close();
    const authStore = `cli_auth_credentials_store="${store}"`;
    const expectedEnv = {
      CODEX_HOME: codexHome,
      DBUS_SESSION_BUS_ADDRESS: busAddress,
      XDG_RUNTIME_DIR: runtimeDir,
    };
    assert.deepEqual(cli.calls[0].args, ['-c', authStore, 'login', 'status']);
    assert.ok(cli.calls[3].args.includes(authStore));
    assert.ok(cli.calls[4].args.includes(authStore));
    assert.deepEqual(cli.calls[0].options.env, expectedEnv);
    assert.deepEqual(cli.calls[3].options.env, {
      ...expectedEnv, CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED: '1',
    });
    assert.deepEqual(cli.calls[4].options.env, expectedEnv);
  }
});

test('Codex on Windows uses case-insensitive CODEX_HOME and prefers USERPROFILE over the shell home', async (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  t.after(() => Object.defineProperty(process, 'platform', platform));

  const root = await mkdtemp(path.join(cwd, 'codex-windows-home-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const home = path.join(root, 'shell-home');
  const override = path.join(root, 'explicit-home');
  for (const [dir, store] of [
    [path.join(profile, '.codex'), 'keyring'],
    [path.join(home, '.codex'), 'file'],
    [override, 'ephemeral'],
  ]) {
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'config.toml'), `cli_auth_credentials_store = "${store}"\n`);
  }

  for (const [env, store] of [
    [{ hOmE: home, UserProfile: profile }, 'keyring'],
    [{ hOmE: home, UserProfile: profile, codex_home: override }, 'ephemeral'],
  ]) {
    const cli = fakeCli([
      { stderr: 'Logged in' }, codexExecHelp, codexResumeHelp, codexCatalogProbe(), codexTurn('Configured'),
    ], env);
    assert.equal((await codexBackend.checkStatus({ cli })).loggedIn, true);
    const transport = await codexBackend.createTransport({ cli, cwd });
    try {
      await transport.request('Use the configured login');
      assert.ok(cli.calls[0].args.includes(`cli_auth_credentials_store="${store}"`));
      assert.ok(cli.calls[4].args.includes(`cli_auth_credentials_store="${store}"`));
    } finally {
      await transport.close();
    }
  }
});

test('Codex rejects images outside its session directory before launching the CLI', async () => {
  const cli = fakeCli([codexTurn('Attached')]);
  const sessionDir = path.join(cwd, 'codex-session');
  const transport = await codexBackend.createTransport({ cli, cwd: sessionDir });
  await assert.rejects(transport.request('Outside', { imagePaths: [path.join(cwd, 'outside.png')] }), /inside the session directory/);
  assert.equal(cli.calls.length, 0);
  assert.equal((await transport.request('Inside', { imagePaths: [path.join(sessionDir, '..inside.png')] })).text, 'Attached');
});

test('Codex maps stream auth errors and counts the full snapshot when there is no cumulative baseline', async () => {
  const cli = fakeCli([
    codexTurn('First', { input_tokens: 50, output_tokens: 10 }),
    { code: 1, events: [
      { type: 'error', message: 'Retrying request' },
      { type: 'turn.failed', error: { message: '401 Unauthorized: Incorrect API key provided' } },
    ] },
    codexTurn('Third', { input_tokens: 150, output_tokens: 30 }),
    codexTurn('Fourth', { input_tokens: 80, output_tokens: 40 }),
  ]);
  const transport = await codexBackend.createTransport({ cli, cwd });
  assert.deepEqual((await transport.request('First')).usage, { inputTokens: 50, totalInputTokens: 50, outputTokens: 10, totalTokens: 60 });
  await assert.rejects(transport.request('Second'), { code: 'notLoggedIn' });
  assert.deepEqual((await transport.request('Third')).usage, { inputTokens: 150, totalInputTokens: 150, outputTokens: 30, totalTokens: 180 });
  assert.equal((await transport.request('Fourth')).usage, undefined);
});

test('Codex keeps the cumulative baseline across an unreported turn and marks the recovered increase as a minimum', async () => {
  const cli = fakeCli([
    codexTurn('First', {
      input_tokens: 100, cached_input_tokens: 24, cache_write_input_tokens: 30, output_tokens: 30, reasoning_output_tokens: 4,
    }),
    codexTurn('Second'),
    codexTurn('Third', {
      input_tokens: 250, cached_input_tokens: 85, cache_write_input_tokens: 50, output_tokens: 50, reasoning_output_tokens: 9,
    }),
    codexTurn('Fourth', {
      input_tokens: 300, cached_input_tokens: 100, cache_write_input_tokens: 60, output_tokens: 65, reasoning_output_tokens: 12,
    }),
  ]);
  const transport = await codexBackend.createTransport({ cli, cwd });
  assert.deepEqual((await transport.request('First')).usage, {
    inputTokens: 100, uncachedInputTokens: 46, outputTokens: 30, thinkingTokens: 4,
    cacheReadTokens: 24, cacheWriteTokens: 30, totalInputTokens: 100, totalTokens: 130,
  });
  assert.equal((await transport.request('Second')).usage, undefined);
  assert.deepEqual((await transport.request('Third')).usage, {
    inputTokens: 150, uncachedInputTokens: 69, outputTokens: 20, thinkingTokens: 5,
    cacheReadTokens: 61, cacheWriteTokens: 20, totalInputTokens: 150, totalTokens: 170,
    minimumTotalTokens: 170, incomplete: true,
  });
  assert.deepEqual((await transport.request('Fourth')).usage, {
    inputTokens: 50, uncachedInputTokens: 25, outputTokens: 15, thinkingTokens: 3,
    cacheReadTokens: 15, cacheWriteTokens: 10, totalInputTokens: 50, totalTokens: 65,
  });
  assert.equal(valueAfter(cli.calls[2].args, 'resume'), THREAD_ID);
  await transport.close();
});

test('Codex displays completed warning items and resumes the successful thread', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const message = 'model rerouted: gpt-5.4 -> gpt-5.3 (Capacity)';
  const cli = fakeCli([
    codexTurn('{"action":"snapshot"}', undefined, [
      { type: 'item.completed', item: { id: 'item_0', type: 'error', message } },
    ]),
    codexTurn('{"action":"done"}'),
  ]);
  const transport = await codexBackend.createTransport({ cli, cwd });
  const first = await transport.request('First');
  assert.equal(first.text, '{"action":"snapshot"}');
  assert.equal(first.reasoning, undefined);
  assert.deepEqual(warn.mock.calls.map(({ arguments: args }) => args), [['[Bridge][Codex] Warning:', message]]);
  assert.equal(cli.calls[0].killed, false);
  assert.equal((await transport.request('Continue')).text, '{"action":"done"}');
  assert.equal(valueAfter(cli.calls[1].args, 'resume'), THREAD_ID);
});

test('Codex rejects unknown completed items and errors without a warning message', async () => {
  for (const item of [{ type: 'unknown_tool', message: 'Not a warning' }, { type: 'error' }]) {
    const cli = fakeCli([
      codexTurn('Must not be returned', undefined, [{ type: 'item.completed', item }]),
    ]);
    const transport = await codexBackend.createTransport({ cli, cwd });
    await assert.rejects(transport.request('First'), /unexpected item/);
    assert.equal(cli.calls[0].killed, true);
  }
});

test('Codex rejects unexpected stream items without returning an action or resuming that thread', async () => {
  const newThreadId = '019b3308-6e30-7a75-b489-287a5c045ef6';
  const clean = codexTurn('Clean thread', { input_tokens: 2, output_tokens: 1 });
  clean.events[0].thread_id = newThreadId;
  const cli = fakeCli([
    codexTurn('First', { input_tokens: 50, output_tokens: 10 }),
    codexTurn('Must not be returned', { input_tokens: 60, output_tokens: 11 }, [
      { type: 'item.started', item: { type: 'mcp_tool_call' } },
    ]),
    clean,
  ]);
  const transport = await codexBackend.createTransport({ cli, cwd });
  await transport.request('First');
  await assert.rejects(transport.request('Second'), /unexpected item/);
  assert.equal(cli.calls[1].killed, true);
  assert.deepEqual(await transport.request('Fresh request'), {
    text: 'Clean thread', usage: { totalInputTokens: 2, inputTokens: 2, outputTokens: 1, totalTokens: 3 }, reasoning: undefined,
  });
  assert.ok(!cli.calls[2].args.includes('resume'));
});

test('Codex and Claude wait for a paused process to exit and resume the last confirmed session', { timeout: 5000 }, async () => {
  const cases = [
    [codexBackend, codexTurn('First', { input_tokens: 50, output_tokens: 10 }),
      codexTurn('Continued', { input_tokens: 100, output_tokens: 18 }), 'resume', THREAD_ID, 'model_reasoning_effort='],
    [claudeBackend, claudeTurn({ result: 'First' }), claudeTurn({ result: 'Continued' }), '--resume', SESSION_ID, '--effort'],
  ];
  for (const [backend, first, continued, flag, id, effortFlag] of cases) {
    const started = Promise.withResolvers();
    const cli = fakeCli([first, { onStarted: started.resolve }, continued]);
    const transport = await backend.createTransport({ cli, cwd });
    assert.equal((await transport.request('First')).text, 'First');
    const controller = new AbortController();
    const paused = assert.rejects(transport.request('Pause me', { signal: controller.signal }), PAUSE_ABORT_REASON);
    await started.promise;
    controller.abort(PAUSE_ABORT_REASON);
    await paused;
    assert.equal(cli.calls[1].killed, true);
    assert.equal((await transport.request('Continue')).text, 'Continued');
    assert.equal(valueAfter(cli.calls[2].args, flag), id);
    assert.ok(cli.calls.every(({ args }) => args.every((arg) => !arg.startsWith(effortFlag))));
    await transport.close();
  }
});

test('Codex accepts the prompt at turn.started and keeps the thread from thread.started after a pause', { timeout: 5000 }, async () => {
  const beforeStart = Promise.withResolvers();
  const beforeCli = fakeCli([
    { events: [{ type: 'thread.started', thread_id: THREAD_ID }], onStarted: beforeStart.resolve },
    codexTurn('Continued', { input_tokens: 100, output_tokens: 18 }),
  ]);
  const beforeTransport = await codexBackend.createTransport({ cli: beforeCli, cwd });
  let acceptedBeforeTurn = 0;
  const beforeController = new AbortController();
  const beforePaused = assert.rejects(beforeTransport.request('First', {
    signal: beforeController.signal,
    onPromptAccepted() { acceptedBeforeTurn += 1; },
  }), PAUSE_ABORT_REASON);
  await beforeStart.promise;
  await new Promise((resolve) => setImmediate(resolve));
  beforeController.abort(PAUSE_ABORT_REASON);
  await beforePaused;
  assert.equal(acceptedBeforeTurn, 0);
  assert.equal((await beforeTransport.request('Continue')).text, 'Continued');
  assert.equal(valueAfter(beforeCli.calls[1].args, 'resume'), THREAD_ID);
  await beforeTransport.close();

  const started = Promise.withResolvers();
  const cli = fakeCli([
    { events: [{ type: 'thread.started', thread_id: THREAD_ID }, { type: 'turn.started' }], onStarted: started.resolve },
    codexTurn('Continued', { input_tokens: 100, output_tokens: 18 }),
  ]);
  const transport = await codexBackend.createTransport({ cli, cwd });
  let acceptedAfterTurn = 0;
  const controller = new AbortController();
  const paused = assert.rejects(transport.request('First', {
    signal: controller.signal,
    onPromptAccepted() { acceptedAfterTurn += 1; },
  }), PAUSE_ABORT_REASON);
  await started.promise;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(acceptedAfterTurn, 1);
  controller.abort(PAUSE_ABORT_REASON);
  await paused;
  assert.equal((await transport.request('Continue')).text, 'Continued');
  assert.equal(valueAfter(cli.calls[1].args, 'resume'), THREAD_ID);
  await transport.close();
});

test('Claude captures the session at init, accepts at the first model output, and drives pause resume preamble', { timeout: 5000 }, async () => {
  const goal = 'Claude pause goal';
  const page = { url: 'https://example.test/', history: [], step: 1 };
  const { events: [init] } = claudeTurn({ result: 'First' });

  const earlyStarted = Promise.withResolvers();
  const earlyCli = fakeCli([
    { events: [init], onStarted: earlyStarted.resolve },
    claudeTurn({ result: '{"action":"snapshot"}' }),
  ]);
  const earlySession = new CliSession({ backend: 'claude', scope: 'local-read', goal }, claudeBackend, earlyCli);
  await earlySession.start();
  const earlyController = new AbortController();
  const earlyPaused = assert.rejects(earlySession.ask(page, earlyController.signal));
  await earlyStarted.promise;
  await new Promise((resolve) => setImmediate(resolve));
  earlyController.abort(PAUSE_ABORT_REASON);
  await earlyPaused;
  assert.equal(earlySession.introduced, false);
  assert.equal(earlySession.dead, false);
  assert.equal((await earlySession.ask({ ...page, step: 2 })).action.action, 'snapshot');
  assert.equal(valueAfter(earlyCli.calls[1].args, '--resume'), SESSION_ID);
  assert.ok(JSON.parse(earlyCli.calls[1].input).message.content[0].text.includes(`Goal: "${goal}"`));
  await earlySession.close();

  const started = Promise.withResolvers();
  const cli = fakeCli([
    {
      events: [init, { type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_1', content: [{ type: 'text', text: 'working' }] } }],
      onStarted: started.resolve,
    },
    claudeTurn({ result: '{"action":"snapshot"}' }),
  ]);
  const session = new CliSession({ backend: 'claude', scope: 'local-read', goal }, claudeBackend, cli);
  await session.start();
  const controller = new AbortController();
  const paused = assert.rejects(session.ask(page, controller.signal));
  await started.promise;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.introduced, true);
  controller.abort(PAUSE_ABORT_REASON);
  await paused;
  assert.equal(session.dead, false);
  assert.equal((await session.ask({ ...page, step: 2 })).action.action, 'snapshot');
  assert.equal(valueAfter(cli.calls[1].args, '--resume'), SESSION_ID);
  assert.ok(!JSON.parse(cli.calls[1].input).message.content[0].text.includes(`Goal: "${goal}"`));
  await session.close();

  const streamStarted = Promise.withResolvers();
  const streamCli = fakeCli([
    {
      events: [init, { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'w' } } }],
      onStarted: streamStarted.resolve,
    },
    claudeTurn({ result: '{"action":"snapshot"}' }),
  ]);
  const streamSession = new CliSession({ backend: 'claude', scope: 'local-read', goal }, claudeBackend, streamCli);
  await streamSession.start();
  const streamController = new AbortController();
  const streamPaused = assert.rejects(streamSession.ask(page, streamController.signal));
  await streamStarted.promise;
  await new Promise((resolve) => setImmediate(resolve));
  const introducedAfterStream = streamSession.introduced;
  streamController.abort(PAUSE_ABORT_REASON);
  await streamPaused;
  assert.equal(introducedAfterStream, true);
  assert.equal(streamSession.dead, false);
  assert.equal((await streamSession.ask({ ...page, step: 2 })).action.action, 'snapshot');
  assert.equal(valueAfter(streamCli.calls[1].args, '--resume'), SESSION_ID);
  assert.ok(!JSON.parse(streamCli.calls[1].input).message.content[0].text.includes(`Goal: "${goal}"`));
  await streamSession.close();
});

test('Codex validates resumed actions independently of usage after a pause', async (t) => {
  const reported = { input_tokens: 100, output_tokens: 20 };
  const action = '{"action":"snapshot"}';
  const wrongThread = codexTurn(action);
  wrongThread.events[0].thread_id = SESSION_ID;
  const cases = [
    ['reported', codexTurn(action, reported), 120],
    ['partial', codexTurn(action, { input_tokens: 100 }), null],
    ['unreported', codexTurn(action), null],
    ['wrong thread', wrongThread, /expected thread ID/],
    ['invalid action', codexTurn('{"action":"unknown"}'), /Failed to get valid action/],
  ];
  for (const [name, reply, expected] of cases) {
    await t.test(name, { timeout: 5000 }, async (t) => {
      const started = Promise.withResolvers();
      const cli = fakeCli([
        { events: [{ type: 'thread.started', thread_id: THREAD_ID }], onStarted: started.resolve },
        reply, reply, reply,
      ]);
      const session = new CliSession({ backend: 'codex', scope: 'local-read', goal: 'Inspect the page' }, codexBackend, cli);
      t.after(() => session.close());
      await session.start();
      const page = { url: 'https://example.test/', history: [], step: 1 };
      const controller = new AbortController();
      const paused = assert.rejects(session.ask(page, controller.signal), { code: 'PAUSED' });
      await started.promise;
      controller.abort(PAUSE_ABORT_REASON);
      await paused;
      const resumed = session.ask({ ...page, step: 2, remainingTokenBudget: 200 });
      if (expected instanceof RegExp) {
        await assert.rejects(resumed, expected);
      } else {
        const result = await resumed;
        assert.equal(result.action.action, 'snapshot');
        assert.equal(result.usage?.totalTokens ?? null, expected);
      }
      assert.equal(valueAfter(cli.calls[1].args, 'resume'), THREAD_ID);
    });
  }
});

test('Codex does not charge cumulative usage spanning a cancelled turn to a resumed action', { timeout: 5000 }, async (t) => {
  const started = Promise.withResolvers();
  const cli = fakeCli([
    codexTurn('First', { input_tokens: 50, output_tokens: 10 }),
    { events: codexTurn('Cancelled').events.slice(0, 2), onStarted: started.resolve },
    codexTurn('Resumed'),
    codexTurn('New baseline', { input_tokens: 150, output_tokens: 30 }),
    codexTurn('Metered again', { input_tokens: 170, output_tokens: 35 }),
  ]);
  const transport = await codexBackend.createTransport({ cli, cwd });
  t.after(() => transport.close());
  assert.equal((await transport.request('First')).usage.totalTokens, 60);
  const controller = new AbortController();
  const paused = assert.rejects(transport.request('Pause', { signal: controller.signal }), PAUSE_ABORT_REASON);
  await started.promise;
  controller.abort(PAUSE_ABORT_REASON);
  await paused;
  for (const text of ['Resumed', 'New baseline']) {
    const result = await transport.request(text);
    assert.equal(result.text, text);
    assert.equal(result.usage, undefined);
  }
  assert.equal((await transport.request('Metered again')).usage.totalTokens, 25);
});

test('closing Codex and Claude waits for the cancelled process to close', { timeout: 5000 }, async () => {
  for (const backend of [codexBackend, claudeBackend]) {
    const started = Promise.withResolvers();
    const killed = Promise.withResolvers();
    const cli = fakeCli([{ onStarted: started.resolve, onKill: killed.resolve }]);
    const transport = await backend.createTransport({ cli, cwd });
    const rejected = assert.rejects(transport.request('In flight'), { code: 'sessionEnded' });
    await started.promise;
    let closed = false;
    const closing = transport.close().then(() => { closed = true; });
    const finishProcess = await killed.promise;
    await rejected;
    assert.equal(closed, false);
    finishProcess();
    await closing;
  }
});

test('closing a stuck CLI reports an unconfirmed exit at the deadline', { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = Promise.withResolvers();
  const killed = Promise.withResolvers();
  const cli = fakeCli([{ onStarted: started.resolve, onKill: killed.resolve }]);
  const transport = await codexBackend.createTransport({ cli, cwd });
  const rejected = assert.rejects(transport.request('In flight'), { code: 'sessionEnded' });
  await started.promise;
  const closing = assert.rejects(transport.close(), { code: 'cliCleanupFailed' });
  const finishProcess = await killed.promise;
  try {
    t.mock.timers.tick(5_000);
    await closing;
    await rejected;
  } finally {
    finishProcess();
  }
});

for (const stop of ['abort', 'timeout']) {
  test(`CLI ${stop} cleans up its process group or reports an unconfirmed exit`, {
    skip: process.platform !== 'linux',
    timeout: 7000,
  }, async (t) => {
    const cli = findAgentCli('codex', { CODEX_PATH: process.execPath });
    const controller = new AbortController();
    const ready = Promise.withResolvers();
    const script = `
      const { spawn } = require('node:child_process');
      process.on('SIGTERM', () => {});
      const child = spawn(process.execPath, ['-e', \`
        process.on('SIGTERM', () => {});
        console.log('ready');
        setInterval(() => {}, 1000);
      \`], { stdio: ['ignore', 'pipe', 'inherit'] });
      child.stdout.once('data', () => console.log(process.pid + ' ' + child.pid));
    `;
    const run = runAgentProcess(cli, ['-e', script], {
      signal: controller.signal,
      timeoutMs: stop === 'timeout' ? 1500 : undefined,
      onLine: (line) => ready.resolve(line.split(' ').map(Number)),
    });
    const error = run.then(() => assert.fail('The cancelled CLI returned a result'), (err) => err);
    const [pid, childPid] = await Promise.race([ready.promise, error.then((err) => { throw err; })]);
    t.after(() => {
      for (const target of [childPid, pid]) {
        try { process.kill(target, 'SIGKILL'); } catch (err) {
          if (err.code !== 'ESRCH') throw err;
        }
      }
    });
    const aborted = Object.assign(new Error('Stopped by user'), { code: 'stopped' });
    if (stop === 'abort') controller.abort(aborted);
    const abortCode = stop === 'abort' ? 'stopped' : 'timeout';
    const result = await error;
    const state = await readFile(`/proc/${childPid}/stat`, 'utf8').catch((err) => {
      if (err.code !== 'ENOENT') throw err;
      return '';
    });
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.ok(!state || state.slice(state.lastIndexOf(')') + 2).startsWith('Z '), 'CLI child is still running');
    if (result.code === abortCode) {
      assert.throws(() => process.kill(-pid, 0), { code: 'ESRCH' });
    } else {
      assert.equal(result.code, 'cliCleanupFailed');
    }
  });
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err.code === 'ESRCH') return false;
    throw err;
  }
}

test('successful close reaps the CLI group and still returns the result', async (t) => {
  const calls = [];
  const original = cliGroupCleanup.stop;
  t.after(() => { cliGroupCleanup.stop = original; });
  const { promise: cleanup, resolve: release } = Promise.withResolvers();
  cliGroupCleanup.stop = (proc) => {
    calls.push(proc);
    return cleanup;
  };
  const outsider = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => outsider.kill());
  const pendingExits = new Set();
  const result = await runAgentProcess(fakeCli([{ stdout: 'kept' }]), ['exec'], { pendingExits });
  assert.deepEqual(result, { code: 0, stdout: 'kept', stderr: '' });
  assert.equal(calls.length, 1);
  assert.equal(pendingExits.size, 1);
  assert.equal(outsider.exitCode, null);
  release();
  await Promise.all(pendingExits);
  assert.equal(pendingExits.size, 0);
  assert.equal(outsider.exitCode, null);
});

test('unconfirmed group cleanup does not report the previous CLI as exited', { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const original = cliGroupCleanup.stop;
  t.after(() => { cliGroupCleanup.stop = original; });
  cliGroupCleanup.stop = () => new Promise(() => {});
  const scope = createAgentProcessScope(fakeCli([{ stdout: 'kept' }, { stdout: 'next' }]), cwd, 'codex');
  const result = await scope.run(['exec']);
  assert.equal(result.code, 0);
  assert.equal(result.stdout, 'kept');
  const blocked = assert.rejects(scope.run(['exec']), { code: 'previousProcessPending' });
  await Promise.resolve();
  t.mock.timers.tick(5_000);
  await blocked;
  const closing = assert.rejects(scope.close(), { code: 'cliCleanupFailed' });
  await Promise.resolve();
  t.mock.timers.tick(5_000);
  await closing;
});

test('rejected group cleanup keeps the previous CLI pending', async (t) => {
  const original = cliGroupCleanup.stop;
  t.after(() => { cliGroupCleanup.stop = original; });
  cliGroupCleanup.stop = () => Promise.reject(cleanupError());
  const scope = createAgentProcessScope(fakeCli([{ stdout: 'kept' }, { stdout: 'next' }]), cwd, 'codex');
  const result = await scope.run(['exec']);
  assert.deepEqual(result, { code: 0, stdout: 'kept', stderr: '' });
  await assert.rejects(scope.run(['exec']), { code: 'cliCleanupFailed' });
});

test('abort still stops the CLI group once', async (t) => {
  const calls = [];
  const original = cliGroupCleanup.stop;
  t.after(() => { cliGroupCleanup.stop = original; });
  const { promise: cleanup, resolve: release } = Promise.withResolvers();
  cliGroupCleanup.stop = (proc) => {
    calls.push(proc);
    return cleanup;
  };
  const started = Promise.withResolvers();
  const controller = new AbortController();
  const run = runAgentProcess(fakeCli([{ onStarted: started.resolve }]), ['exec'], { signal: controller.signal });
  await started.promise;
  const reason = Object.assign(new Error('Stopped by user'), { code: 'stopped' });
  controller.abort(reason);
  await Promise.resolve();
  assert.equal(calls.length, 1);
  release();
  await assert.rejects(run, reason);
  assert.equal(calls.length, 1);
});

test('a same-group CLI child is reaped after success and an outsider is left running', {
  skip: process.platform === 'win32',
  timeout: 7000,
}, async (t) => {
  const script = `
    const { spawn } = require('node:child_process');
    const outsider = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    outsider.unref();
    const insider = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], { stdio: 'ignore' });
    process.stdout.write(outsider.pid + ' ' + insider.pid + '\\n', () => process.exit(0));
  `;
  const cli = {
    env: {},
    spawn(_args, options) {
      return spawnCliProcess(process.execPath, ['-e', script], {
        ...options,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    },
  };
  const pendingExits = new Set();
  const result = await runAgentProcess(cli, ['exec'], { pendingExits, timeoutMs: 5000 });
  const [outsider, insider] = result.stdout.trim().split(' ').map(Number);
  t.after(() => {
    for (const pid of [outsider, insider]) {
      try { process.kill(pid, 'SIGKILL'); } catch (err) {
        if (err.code !== 'ESRCH') throw err;
      }
    }
  });
  assert.equal(result.code, 0);
  assert.equal(processAlive(outsider), true);
  const deadline = Date.now() + 3000;
  while (processAlive(insider) && Date.now() < deadline) {
    await timersPromises.setTimeout(25);
  }
  assert.equal(processAlive(insider), false);
  assert.equal(processAlive(outsider), true);
  await Promise.all(pendingExits);
  assert.equal(pendingExits.size, 0);
});

test('Codex and Claude resume the same session after a delayed process exit', { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cases = [
    [codexBackend, codexTurn('First', { input_tokens: 50, output_tokens: 10 }),
      codexTurn('Continued', { input_tokens: 100, output_tokens: 18 }), 'resume', THREAD_ID],
    [claudeBackend, claudeTurn({ result: 'First' }), claudeTurn({ result: 'Continued' }), '--resume', SESSION_ID],
  ];
  for (const [backend, first, continued, flag, id] of cases) {
    const started = Promise.withResolvers();
    const killed = Promise.withResolvers();
    const cli = fakeCli([first, { onStarted: started.resolve, onKill: killed.resolve }, continued]);
    const transport = await backend.createTransport({ cli, cwd });
    await transport.request('First');
    const controller = new AbortController();
    const paused = assert.rejects(
      transport.request('In flight', { signal: controller.signal }), (err) => err === PAUSE_ABORT_REASON,
    );
    await started.promise;
    controller.abort(PAUSE_ABORT_REASON);
    const finishProcess = await killed.promise;
    t.mock.timers.tick(5_000);
    await paused;

    const blocked = assert.rejects(transport.request('Resume too soon'), { code: 'previousProcessPending' });
    await Promise.resolve();
    t.mock.timers.tick(5_000);
    await blocked;

    const resuming = transport.request('Continue');
    await Promise.resolve();
    assert.equal(cli.calls.length, 2);
    finishProcess();
    const result = await resuming;
    assert.equal(result.text, 'Continued');
    assert.equal(valueAfter(cli.calls[2].args, flag), id);
    if (backend === codexBackend) {
      assert.deepEqual(result.usage, { totalInputTokens: 50, inputTokens: 50, outputTokens: 8, totalTokens: 58 });
    }
    await transport.close();
  }
});

test('Claude can resume its confirmed session after pausing an image request', { timeout: 5_000 }, async (t) => {
  const dir = await mkdtemp(path.join(cwd, 'test-claude-pause-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { promise: started, resolve: markStarted } = Promise.withResolvers();
  const cli = fakeCli([
    claudeTurn({ result: 'First' }), { onStarted: markStarted }, claudeTurn({ result: 'Continued' }),
  ]);
  const transport = claudeBackend.createTransport({ cli, cwd: dir });
  await transport.request('First');
  const controller = new AbortController();
  const paused = assert.rejects(transport.request('Pause the image request', {
    signal: controller.signal, images: [{ mimeType: 'image/png', data: 'AA==' }],
  }), (err) => err === PAUSE_ABORT_REASON);
  await started;
  controller.abort(PAUSE_ABORT_REASON);
  await paused;
  assert.equal((await transport.request('Continue')).text, 'Continued');
  assert.equal(valueAfter(cli.calls[2].args, '--resume'), SESSION_ID);
  await transport.close();
});

test('Claude sends stream-json with a native image and resumes with isolated flags and turn-scoped usage', async (t) => {
  const dir = await mkdtemp(path.join(cwd, 'test-claude-backend-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a16cAAAAASUVORK5CYII=';
  const action = { action: 'done', message: 'Looked up the result', reason: 'Finished' };
  const plan = { action: 'plan', goalSummary: 'Read the page', expectedHosts: ['example.com'], estimatedSteps: 2, reason: 'Read only' };
  const toolCall = { type: 'tool_use', name: 'StructuredOutput', id: 'toolu_output', input: action };
  const resumedTurn = claudeTurn({
    result: '', structured_output: action,
    usage: { input_tokens: 4, cache_creation_input_tokens: 0, cache_read_input_tokens: 60, output_tokens: 2 },
    modelUsage: { 'claude-sonnet': { inputTokens: 11, outputTokens: 14 } },
  }, [
    { type: 'stream_event', event: { type: 'content_block_start', content_block: { ...toolCall, input: {} } } },
    { type: 'assistant', message: { content: [toolCall] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: toolCall.id, content: 'Structured output provided successfully' }] } },
  ]);
  resumedTurn.events[0].tools = ['StructuredOutput'];
  const cli = fakeCli([
    claudeTurn({ result: '{"action":"snapshot"}', usage: {
      input_tokens: 7, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 12,
    } }, [
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '{' } } },
      { type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_1', content: [
        { type: 'thinking', thinking: 'Find a browser action.', signature: 'opaque' },
      ], usage: { input_tokens: 7, output_tokens: 1 } } },
    ]),
    resumedTurn,
    claudeTurn({ result: '', structured_output: plan }),
  ], {
    CLAUDE_CONFIG_DIR: '/stored-login', ANTHROPIC_API_KEY: 'fake-process-key', agy_bridge_token: 'fake-bridge-token',
    CODEX_API_KEY: 'other-provider-key', UNRELATED_SECRET: 'private',
  });
  const transport = claudeBackend.createTransport({
    cli, cwd: dir, model: 'sonnet', effort: 'high', scope: 'browser', mcpAllowedHosts: ['example.com'],
  });
  t.after(() => transport.close());
  let activity = 0;
  const first = await transport.request(PROMPT, { images: [{ mimeType: 'image/png', data: image }], onActivity() { activity += 1; } });
  assert.equal(claudeBackend.supportsImages, true);
  assert.equal(first.text, '{"action":"snapshot"}');
  assert.equal(first.reasoning, 'Find a browser action.');
  assert.deepEqual(first.usage, { inputTokens: 7, uncachedInputTokens: 7, cacheReadTokens: 30, outputTokens: 12, cacheWriteTokens: 20, totalInputTokens: 57, totalTokens: 69 });
  assert.equal(activity, 4);
  const second = await transport.request('Continue');
  assert.deepEqual(second.structuredOutput, action);
  assert.deepEqual(second.usage, { inputTokens: 4, uncachedInputTokens: 4, cacheReadTokens: 60, outputTokens: 2, cacheWriteTokens: 0, totalInputTokens: 64, totalTokens: 66 });
  const preview = await transport.request('Plan', { planOnly: true });
  assert.deepEqual(preview.structuredOutput, plan);
  const [initial, resumed, previewCall] = cli.calls;
  const actionSchema = valueAfter(initial.args, '--json-schema');
  const { properties } = JSON.parse(actionSchema);
  assert.ok(properties.action.enum.includes('snapshot'));
  assert.ok(!properties.action.enum.includes('call_tool'));
  assert.equal(valueAfter(resumed.args, '--json-schema'), actionSchema);
  assert.deepEqual(JSON.parse(valueAfter(previewCall.args, '--json-schema')), strictPlanSchema());
  const input = JSON.parse(initial.input);
  assert.equal(input.type, 'user');
  assert.equal(input.message.role, 'user');
  assert.equal(input.parent_tool_use_id, null);
  assert.deepEqual(input.message.content, [
    { type: 'text', text: PROMPT },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: image } },
  ]);
  assert.equal(JSON.parse(resumed.input).session_id, SESSION_ID);
  assert.equal(initial.options.cwd, dir);
  assert.ok(!initial.args.includes('--resume'));
  assert.equal(valueAfter(resumed.args, '--resume'), SESSION_ID);
  for (const { args, options } of cli.calls) {
    assert.deepEqual(options.env, { CLAUDE_CONFIG_DIR: '/stored-login', ANTHROPIC_API_KEY: 'fake-process-key' });
    assert.equal(valueAfter(args, '--input-format'), 'stream-json');
    assert.equal(valueAfter(args, '--output-format'), 'stream-json');
    assert.deepEqual(JSON.parse(valueAfter(args, '--mcp-config')), { mcpServers: {} });
    assert.equal(valueAfter(args, '--tools'), '');
    assert.equal(valueAfter(args, '--disallowedTools'), '*');
    for (const arg of ['--safe-mode', '--strict-mcp-config', '--no-chrome', '--disable-slash-commands', '--model=sonnet', '--effort=high']) {
      assert.ok(args.includes(arg), `${arg} was not provided`);
    }
    assert.ok(!args.includes('--dangerously-skip-permissions'));
    assert.ok(!args.includes(PROMPT));
  }
});

test('Claude sessions attach images and model frames without writing image files', async (t) => {
  const attachment = { mimeType: 'image/png', data: 'AA==' };
  const screenshot = { mimeType: 'image/jpeg', data: 'AQ==' };
  const page = { url: 'https://example.test/', history: [], step: 1 };
  const response = claudeTurn({ result: '{"action":"snapshot"}' });
  const cli = fakeCli(Array(MODEL_SCREEN_MAX_FRAMES_PER_RUN + 1).fill(response));
  const session = new CliSession({
    backend: 'claude', scope: 'local-read', goal: 'Inspect the images', attachments: [attachment], screenToModel: true,
  }, claudeBackend, cli);
  t.after(() => session.close());
  await session.start();
  const canceled = AbortSignal.abort();
  await assert.rejects(session.ask({ ...page, screenshot }, canceled), { code: 'ABORTED' });
  await assert.rejects(session.ask({
    ...page, screenshot: { ...screenshot, data: 'AAAA'.repeat(Math.floor(MODEL_SCREEN_MAX_BYTES / 3) + 1) },
  }), { code: 'AGENT_SCREEN_TOO_LARGE' });
  await session.ask({ ...page, screenshot });
  await session.ask({ ...page, screenshot });
  for (let frame = 1; frame < MODEL_SCREEN_MAX_FRAMES_PER_RUN; frame += 1) {
    await session.ask({ ...page, screenshot: { ...screenshot } });
  }
  await assert.rejects(session.ask({ ...page, screenshot }), { code: 'AGENT_SCREEN_LIMIT' });
  const [first, second] = cli.calls.slice(0, 2).map(({ input }) => JSON.parse(input).message.content);
  const imageBlock = ({ mimeType, data }) => ({ type: 'image', source: { type: 'base64', media_type: mimeType, data } });
  assert.match(first[0].text, /The user attached images to this message/);
  assert.match(first[0].text, /A screenshot of the current page is attached to this message/);
  assert.deepEqual(first.slice(1), [imageBlock(attachment), imageBlock(screenshot)]);
  assert.deepEqual(second.slice(1), [imageBlock(screenshot)]);
  assert.deepEqual(await readdir(session.dir), ['.owner-pid']);
});

test('Codex sessions still supply attachment and model frame files', async (t) => {
  const attachment = { mimeType: 'image/png', data: 'AA==' };
  const screenshot = { mimeType: 'image/jpeg', data: 'AQ==' };
  const cli = fakeCli([codexTurn('{"action":"snapshot"}')]);
  const session = new CliSession({
    backend: 'codex', scope: 'local-read', attachments: [attachment], screenToModel: true,
  }, codexBackend, cli);
  t.after(() => session.close());
  await session.start();
  await session.ask({ url: 'https://example.test/', history: [], step: 1, screenshot });
  const [{ args, options }] = cli.calls;
  const files = args.flatMap((arg, index) => arg === '--image' ? [args[index + 1]] : []);
  assert.deepEqual(files, ['user-image-1.png', 'screen-1.jpg']);
  assert.deepEqual(await Promise.all(files.map((file) => readFile(path.join(options.cwd, file), 'base64'))), [
    attachment.data, screenshot.data,
  ]);
});

test('Claude rejects unverified sessions and tool events without resuming the affected session', async (t) => {
  const freshId = '781f9ead-63ab-49af-b493-a5b358e3448b';
  const { events: [init, result] } = claudeTurn({ result: '{"action":"done"}' });
  const cases = [
    ['missing init', [result, init], /before confirming an isolated session/],
    ['missing tools', [{ ...init, tools: undefined }, result], /did not report/],
    ['malformed MCP list', [{ ...init, mcp_servers: '' }, result], /did not report/],
    ['native tools', [{ ...init, tools: ['Bash'] }, result], /loaded native tools/],
    ['MCP server', [{ ...init, mcp_servers: [{ name: 'unexpected', status: 'connected' }] }, result], /MCP servers/],
    ['external plugin', [{ ...init, plugins: [{ path: path.join(cwd, 'external'), source: 'external@marketplace' }] }, result], /external plugins/],
    ['assistant tool use', [init, { type: 'assistant', message: { content: [{ type: 'tool_use' }] } }, result], /emitted a tool event/],
    ['user tool result', [init, { type: 'user', message: { content: [{ type: 'tool_result' }] } }, result], /emitted a tool event/],
    ['unknown structured output result', [
      { ...init, tools: ['StructuredOutput'] },
      { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'StructuredOutput', id: 'toolu_output' }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_unknown' }] } },
      result,
    ], /emitted a tool event/],
    ['streaming tool use', [init, { type: 'stream_event', event: {
      type: 'content_block_start', content_block: { type: 'tool_use' },
    } }, result], /emitted a tool event/],
    ['resumed session reports a different session ID', [
      { ...init, session_id: freshId }, { ...result, session_id: freshId },
    ], /different session ID after resume/],
  ];
  for (const [name, events, expectedError] of cases) {
    await t.test(name, async () => {
      const cli = fakeCli([
        claudeTurn({ result: 'First' }),
        { events },
        { events: [{ ...init, session_id: freshId }, { ...result, session_id: freshId, result: 'Fresh session' }] },
      ]);
      const transport = claudeBackend.createTransport({ cli, cwd });
      await transport.request('First');
      await assert.rejects(transport.request('Must not return an action'), expectedError);
      assert.equal(valueAfter(cli.calls[1].args, '--resume'), SESSION_ID);
      assert.equal(cli.calls[1].killed, true);
      assert.equal((await transport.request('Start over')).text, 'Fresh session');
      assert.ok(!cli.calls[2].args.includes('--resume'));
    });
  }
});

test('Claude maps auth failures reported on stdout even without session metadata', async () => {
  const cli = fakeCli([{ code: 1, events: [
    { type: 'assistant', error: 'authentication_failed', message: { content: [] }, parent_tool_use_id: null },
    { type: 'result', subtype: 'error_during_execution', is_error: true, session_id: SESSION_ID,
      errors: ['Credential is invalid'], usage: { input_tokens: 5, output_tokens: 2 } },
  ] }]);
  const transport = claudeBackend.createTransport({ cli, cwd });
  await assert.rejects(transport.request('Prompt'), {
    code: 'notLoggedIn', usage: { inputTokens: 5, uncachedInputTokens: 5, outputTokens: 2, incomplete: true },
  });
});

function codexModel(model, efforts, options = {}) {
  return {
    id: `picker-${model}`, model, hidden: false, isDefault: false,
    supportedReasoningEfforts: efforts.map((reasoningEffort) => ({ reasoningEffort, description: 'Reasoning option' })),
    ...options,
  };
}

function codexCatalogProbe({
  layers = [{ name: { type: 'user' }, config: { model: 'not-used-by-isolated-exec' } }],
  pages = [{ data: [codexModel('gpt-default', ['high'], { isDefault: true })], nextCursor: null }],
  error,
  code,
} = {}) {
  let page = 0;
  return {
    code,
    onInput(chunk, stdout) {
      const { id, method } = JSON.parse(chunk);
      if (method === 'initialize') stdout.write(`${JSON.stringify({ id, result: {} })}\n`);
      else if (method === 'config/read') stdout.write(`${JSON.stringify({ id, result: { layers } })}\n`);
      else if (method === 'model/list') stdout.write(`${JSON.stringify({ id, result: error ? undefined : pages[page++], error })}\n`);
    },
  };
}

const codexExecHelp = { stdout: 'Options:\n      --ignore-user-config\n      --ignore-rules\n      --output-schema <FILE>\n' };
const codexResumeHelp = { stdout: 'Options:\n      --ignore-user-config\n      --ignore-rules\n      --output-schema <FILE>\n' };

test('authenticated old CLI builds require an upgrade before model discovery or execution', async () => {
  const codex = fakeCli([
    { stderr: 'Logged in using ChatGPT' },
    { stdout: 'Options:\n      --ignore-user-config\n' },
  ]);
  const claude = fakeCli([
    { stdout: '{"loggedIn":true}' },
    { stdout: '2.1.168 (Claude Code)' },
  ]);
  for (const [backend, cli, flag] of [
    [codexBackend, codex, /--ignore-rules/],
    [claudeBackend, claude, /2\.1\.169.*--safe-mode/],
  ]) {
    const status = await backend.checkStatus({ cli });
    assert.equal(status.installed, true);
    assert.equal(status.loggedIn, false);
    assert.equal(status.reason, 'incompatible');
    assert.match(status.error, flag);
  }
  assert.deepEqual(codex.calls[1].args, ['exec', '--help']);
  assert.deepEqual(claude.calls[1].args, ['--version']);
});

test('Codex discovers visible model slugs, their efforts, and the single catalog default across pages', async () => {
  const cli = fakeCli([
    { stderr: 'Logged in using ChatGPT' },
    codexExecHelp,
    codexResumeHelp,
    codexCatalogProbe({ pages: [
      {
        data: [codexModel('other', ['minimal', 'medium']), codexModel('hidden-model', ['high'], { hidden: true })],
        nextCursor: 'next-page',
      },
      {
        data: [
          codexModel('gpt-default', ['none', 'high', 'xhigh', 'max', 'ultra', 'persistent', 'model-specific', 'high', 'default'], { isDefault: true }),
          codexModel('no-effort', []),
        ],
        nextCursor: null,
      },
    ] }),
    codexTurn('Default', { input_tokens: 5, output_tokens: 2 }),
    codexTurn('Explicit', { input_tokens: 5, output_tokens: 2 }),
  ], { CODEX_HOME: '/stored-login', AGY_BRIDGE_TOKEN: 'private', CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED: '0' });
  const status = await codexBackend.checkStatus({ cli });
  assert.deepEqual(status, {
    installed: true,
    loggedIn: true,
    availableModels: ['other', 'gpt-default', 'no-effort'],
    defaultModel: 'gpt-default',
    modelEfforts: {
      other: ['minimal', 'medium'],
      'gpt-default': ['none', 'high', 'xhigh', 'max', 'ultra', 'persistent', 'model-specific'],
      'no-effort': [],
    },
  });
  const probe = cli.calls[3];
  const messages = probe.input.trim().split('\n').map(JSON.parse);
  assert.deepEqual(messages.map(({ method }) => method), ['initialize', 'initialized', 'config/read', 'model/list', 'model/list']);
  assert.deepEqual(messages.slice(2).map(({ id, params }) => [id, params]), [
    [1, { includeLayers: true }], [2, { includeHidden: false }], [3, { cursor: 'next-page', includeHidden: false }],
  ]);
  assert.deepEqual(probe.options.env, { CODEX_HOME: '/stored-login', CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED: '1' });
  assert.equal(probe.options.cwd, cwd);
  assert.deepEqual(probe.args.slice(0, 4), ['app-server', '--listen', 'stdio://', '--strict-config']);
  const transport = await codexBackend.createTransport({ cli, cwd });
  await transport.request('First turn');
  await transport.close();
  const defaultArgs = cli.calls[4].args;
  const withoutOutputSchema = (args) => args.filter((arg, index) => arg !== '--output-schema' && args[index - 1] !== '--output-schema');
  assert.ok(defaultArgs.every((arg) => !arg.startsWith('--model') && !arg.startsWith('model_reasoning_effort=')));
  const execOverrides = withoutOutputSchema(defaultArgs).slice(7);
  assert.deepEqual(probe.args.slice(4, 4 + execOverrides.length), execOverrides);
  const probeOverrides = probe.args.slice(4).filter((arg) => arg !== '-c');
  for (const arg of [
    'sandbox_mode="read-only"', 'features.remote_control=false', 'analytics.enabled=false', 'notify=[]',
    'allow_login_shell=false', 'features.login_shell_package_path=false', 'features.mcp_lazy_stdio_startup=true',
    'features.code_mode=false', 'features.code_mode_host=false', 'model_provider="openai"',
  ]) assert.ok(probeOverrides.includes(arg), `${arg} was not provided`);
  const explicit = await codexBackend.createTransport({
    cli, cwd, model: status.defaultModel, effort: status.modelEfforts[status.defaultModel][2],
  });
  await explicit.request('Selected turn');
  await explicit.close();
  assert.deepEqual(withoutOutputSchema(cli.calls[5].args), [...withoutOutputSchema(defaultArgs), '--model=gpt-default', '-c', 'model_reasoning_effort="xhigh"']);
  assert.match(valueAfter(cli.calls[5].args, '--output-schema'), /^codex-action-schema-\d+-\d+\.json$/);
});

test('Codex leaves execution on CLI defaults when the catalog is unavailable, ambiguous, or not comparable', async () => {
  const one = codexModel('one', ['none'], { isDefault: true });
  const two = codexModel('two', ['low'], { isDefault: true });
  for (const [reason, probe] of [
    ['unavailable', codexCatalogProbe({ layers: null })],
    ['unavailable', codexCatalogProbe({ pages: [{ data: [codexModel('no-default', ['high'])], nextCursor: null }] })],
    ['unavailable', codexCatalogProbe({ pages: [{ data: [one, two], nextCursor: null }] })],
    ['unavailable', codexCatalogProbe({ pages: [{ data: [one, one], nextCursor: null }] })],
    ['unavailable', codexCatalogProbe({ pages: [{ data: [{ ...one, supportedReasoningEfforts: [{ effort: 'high' }] }], nextCursor: null }] })],
    ['unavailable', codexCatalogProbe({ pages: [{ data: [one], nextCursor: 'loop' }, { data: [two], nextCursor: 'loop' }] })],
    ['unavailable', codexCatalogProbe({ error: { code: -32601, message: 'Method not found' } })],
    ['unavailable', codexCatalogProbe({ code: 1 })],
    ['configuration', codexCatalogProbe({ layers: [{ name: { type: 'user' }, config: { model_provider: 'custom' } }] })],
    ['configuration', codexCatalogProbe({ layers: [{ name: { type: 'user' }, config: { model_catalog_json: 'custom.json' } }] })],
    ['configuration', codexCatalogProbe({ layers: [{ name: { type: 'user', profile: 'work' }, config: {} }] })],
    ['configuration', codexCatalogProbe({ layers: [{ name: { type: 'project' }, config: { model: 'project-model' } }] })],
  ]) {
    const cli = fakeCli([{ stderr: 'Logged in using ChatGPT' }, codexExecHelp, codexResumeHelp, probe]);
    assert.deepEqual(await codexBackend.checkStatus({ cli }), {
      installed: true, loggedIn: true, availableModels: [], modelCatalogReason: reason,
    });
    if (reason === 'configuration') assert.ok(!cli.calls[3].input.includes('model/list'));
  }
  const cli = fakeCli([
    { stderr: 'Logged in using ChatGPT' }, codexExecHelp, codexResumeHelp, codexCatalogProbe({ error: { code: -32601 } }),
    codexTurn('Default', { input_tokens: 5, output_tokens: 2 }),
  ]);
  assert.equal((await codexBackend.checkStatus({ cli })).modelCatalogReason, 'unavailable');
  const transport = await codexBackend.createTransport({ cli, cwd });
  await transport.request('First turn');
  await transport.close();
  assert.ok(cli.calls[4].args.every((arg) => !arg.startsWith('--model') && !arg.startsWith('model_reasoning_effort=')));
});

test('Codex bridge status runs scoped probes and refreshes after an in-flight check', async (t) => {
  const releaseLock = await acquireWindowsPsLock();
  t.after(releaseLock);
  const dir = await mkdtemp(path.join(cwd, 'codex-status-'));
  const windows = process.platform === 'win32';
  const cliPath = path.join(dir, windows ? 'codex.cmd' : 'codex');
  const entryDir = windows ? path.join(dir, 'node_modules', '@openai', 'codex', 'bin') : dir;
  const script = path.join(entryDir, windows ? 'codex.js' : 'codex.cjs');
  await mkdir(entryDir, { recursive: true });
  await writeFile(script, `
    const args = process.argv.slice(2);
    if (args.slice(-2).join(' ') === 'login status') {
      if (process.env.CODEX_API_KEY === 'unavailable') {
        console.error('Unauthorized');
        process.exitCode = 1;
      } else {
        console.log('Logged in');
      }
    } else if (args[0] === 'exec' && args.includes('--help')) {
      console.log(${JSON.stringify(codexExecHelp.stdout)});
    } else if (args[0] === 'exec') {
      console.error('401 Unauthorized');
      process.exitCode = 1;
    } else {
      process.exitCode = 2;
    }
  `);
  await writeFile(cliPath, windows ? '@echo off\r\n' : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  const previous = Object.fromEntries(['CODEX_PATH', 'CODEX_HOME', 'CODEX_API_KEY'].map((key) => [key, process.env[key]]));
  t.after(async () => {
    invalidateAgentStatus('codex');
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });
  process.env.CODEX_PATH = cliPath;
  process.env.CODEX_HOME = dir;
  process.env.CODEX_API_KEY = 'unavailable';
  invalidateAgentStatus('codex');

  const pending = getAgentStatus('codex');
  process.env.CODEX_API_KEY = 'test-key';
  const forced = getAgentStatus('codex', { force: true });
  const alsoForced = getAgentStatus('codex', { force: true });
  const [stale, fresh, shared] = await Promise.all([pending, forced, alsoForced]);
  assert.equal(stale.reason, 'notLoggedIn');
  assert.equal(fresh.loggedIn, true, fresh.error);
  assert.equal(fresh.cliPath, cliPath);
  assert.equal(shared, fresh);
  assert.equal(await getAgentStatus('codex'), fresh);

  const transport = await codexBackend.createTransport({ cli: findAgentCli('codex'), cwd: dir });
  try {
    for (const refresh of [
      () => getAgentStatus('codex', { force: true }),
      () => {
        invalidateAgentStatus('codex');
        return getAgentStatus('codex');
      },
    ]) {
      await assert.rejects(transport.request('Check credentials'), { code: 'notLoggedIn' });
      const blocked = await codexBackend.checkStatus({
        cli: findAgentCli('codex'),
        run: () => assert.fail('A rejected key should skip CLI probes'),
      });
      assert.match(blocked.error, /Codex rejected CODEX_API_KEY/);
      const recovered = await refresh();
      assert.equal(recovered.loggedIn, true, recovered.error);
    }
  } finally {
    await transport.close();
  }
});

test('Claude recognizes plain-text authentication errors on stdout', async () => {
  const cli = fakeCli([{ code: 1, stdout: 'Authentication required. Please run /login.\n' }]);
  assert.equal((await claudeBackend.checkStatus({ cli })).reason, 'notLoggedIn');
});

test('Codex and Claude status distinguish authentication, execution errors, and missing binaries', async () => {
  assert.deepEqual(await codexBackend.checkStatus({ cli: null }), {
    installed: false,
    loggedIn: false,
    reason: 'notInstalled',
    error: 'Install Codex CLI or set CODEX_PATH.',
    errorKey: 'bridge.status.codex.notInstalled',
  });
  assert.deepEqual(await claudeBackend.checkStatus({ cli: null }), {
    installed: false,
    loggedIn: false,
    reason: 'notInstalled',
    error: 'Install Claude Code CLI or set CLAUDE_PATH.',
    errorKey: 'bridge.status.claude.notInstalled',
  });
  const missingClaude = fakeCli([{ error: Object.assign(new Error('spawn failed'), { code: 'ENOENT' }) }]);
  assert.deepEqual(await claudeBackend.checkStatus({ cli: missingClaude }), {
    installed: false,
    loggedIn: false,
    reason: 'notInstalled',
    error: 'Claude Code CLI could not be launched.',
    errorKey: 'bridge.status.claude.launchFailed',
  });
  const missingCodex = fakeCli([{ error: Object.assign(new Error('spawn failed'), { code: 'ENOENT' }) }]);
  assert.deepEqual(await codexBackend.checkStatus({ cli: missingCodex }), {
    installed: false,
    loggedIn: false,
    reason: 'notInstalled',
    error: 'Codex CLI could not be launched.',
    errorKey: 'bridge.status.codex.launchFailed',
  });

  const claudeTimeout = await claudeBackend.checkStatus({
    cli: fakeCli([]),
    run: async () => { throw Object.assign(new Error('CLI response timed out'), { code: 'timeout' }); },
  });
  assert.deepEqual(claudeTimeout, {
    installed: true,
    loggedIn: false,
    reason: 'timeout',
    error: 'CLI response timed out',
  });
  assert.equal(Object.hasOwn(claudeTimeout, 'errorKey'), false);

  const codexTimeout = await codexBackend.checkStatus({
    cli: fakeCli([]),
    run: async () => { throw Object.assign(new Error('CLI response timed out'), { code: 'timeout' }); },
  });
  assert.deepEqual(codexTimeout, {
    installed: true,
    loggedIn: false,
    reason: 'timeout',
    error: 'CLI response timed out',
  });
  assert.equal(Object.hasOwn(codexTimeout, 'errorKey'), false);

  const claudeExited = await claudeBackend.checkStatus({
    cli: fakeCli([]),
    run: async () => { throw new Error('unexpected probe failure'); },
  });
  assert.deepEqual(claudeExited, {
    installed: true,
    loggedIn: false,
    reason: 'exited',
    error: 'unexpected probe failure',
  });
  assert.equal(Object.hasOwn(claudeExited, 'errorKey'), false);

  const codexExited = await codexBackend.checkStatus({
    cli: fakeCli([]),
    run: async () => { throw new Error('unexpected probe failure'); },
  });
  assert.deepEqual(codexExited, {
    installed: true,
    loggedIn: false,
    reason: 'exited',
    error: 'unexpected probe failure',
  });
  assert.equal(Object.hasOwn(codexExited, 'errorKey'), false);

  const notInstalledWithoutKey = cliNotInstalledStatus({ error: 'CLI missing' });
  assert.deepEqual(notInstalledWithoutKey, {
    installed: false,
    loggedIn: false,
    reason: 'notInstalled',
    error: 'CLI missing',
  });
  assert.equal(Object.hasOwn(notInstalledWithoutKey, 'errorKey'), false);

  const nullishErrorStatus = classifyCliStatusError(null, {
    error: 'CLI could not be launched.',
    errorKey: 'bridge.status.claude.launchFailed',
  });
  assert.deepEqual(nullishErrorStatus, {
    installed: true,
    loggedIn: false,
    reason: 'exited',
    error: undefined,
  });
  assert.equal(Object.hasOwn(nullishErrorStatus, 'errorKey'), false);

  const codex = fakeCli([
    { code: 1, stderr: 'Not logged in\n' },
    { stderr: 'Logged in using ChatGPT\n' },
    codexExecHelp,
    codexResumeHelp,
    codexCatalogProbe(),
    { code: 1, stderr: 'Error checking login status: keyring unavailable\n' },
  ], { AGY_BRIDGE_TOKEN: 'fake-bridge-token' });
  assert.equal((await codexBackend.checkStatus({ cli: codex })).reason, 'notLoggedIn');
  assert.equal((await codexBackend.checkStatus({ cli: codex })).loggedIn, true);
  assert.equal((await codexBackend.checkStatus({ cli: codex })).reason, 'exited');
  assert.deepEqual(codex.calls[0].args.slice(-2), ['login', 'status']);
  assert.ok(codex.calls.every(({ options }) => !Object.hasOwn(options.env, 'AGY_BRIDGE_TOKEN')));
  const loggedOut = { code: 1, stderr: 'Not logged in\n' };
  const codexKey = fakeCli([
    loggedOut,
    codexExecHelp,
    codexResumeHelp,
    { code: 1, events: [{ type: 'turn.failed', error: { message: '401 Unauthorized: Incorrect API key provided' } }] },
    loggedOut,
    codexExecHelp,
    codexResumeHelp,
    { stderr: 'Logged in using ChatGPT\n' },
    codexExecHelp,
    codexResumeHelp,
    codexCatalogProbe(),
  ], { CODEX_API_KEY: 'fake-key' });
  assert.deepEqual(await codexBackend.checkStatus({ cli: codexKey }), {
    installed: true, loggedIn: true, availableModels: [], modelCatalogReason: 'configuration',
  });
  assert.equal(codexKey.calls.length, 3);
  const transport = await codexBackend.createTransport({ cli: codexKey, cwd });
  await assert.rejects(transport.request('Check credentials'), { code: 'notLoggedIn' });
  assert.equal((await codexBackend.checkStatus({ cli: codexKey })).reason, 'notLoggedIn');
  assert.equal(codexKey.calls.length, 4);
  codexKey.env.CODEX_API_KEY = 'replacement-key';
  assert.equal((await codexBackend.checkStatus({ cli: codexKey })).loggedIn, true);
  delete codexKey.env.CODEX_API_KEY;
  assert.equal((await codexBackend.checkStatus({ cli: codexKey })).loggedIn, true);
  await transport.close();

  const claude = fakeCli([
    { stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\n' },
    { stdout: '2.1.169 (Claude Code)' },
    { code: 1, stdout: '{"loggedIn":false,"authMethod":"none"}\n' },
    { code: 1, stdout: 'unexpected non-JSON output' },
  ], {
    AGY_BRIDGE_TOKEN: 'fake-bridge-token',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
    XDG_RUNTIME_DIR: '/run/user/1000',
  });
  assert.equal((await claudeBackend.checkStatus({ cli: claude })).loggedIn, true);
  assert.equal((await claudeBackend.checkStatus({ cli: claude })).reason, 'notLoggedIn');
  assert.equal((await claudeBackend.checkStatus({ cli: claude })).reason, 'exited');
  assert.deepEqual(claude.calls[0].args, ['auth', 'status']);
  assert.ok(claude.calls.every(({ options }) => !Object.hasOwn(options.env, 'AGY_BRIDGE_TOKEN')));
  assert.ok(claude.calls.every(({ options }) =>
    !Object.hasOwn(options.env, 'DBUS_SESSION_BUS_ADDRESS') && !Object.hasOwn(options.env, 'XDG_RUNTIME_DIR')));
});

test('Codex status shares its deadline across sequential probes and preserves login if the catalog times out', async (t) => {
  const cli = fakeCli([]);
  let now = 1_000;
  t.mock.method(Date, 'now', () => now);

  const calls = [];
  const timeout = Object.assign(new Error('CLI response timed out'), { code: 'timeout' });
  const probes = [
    [5_000, { code: 0, stdout: '', stderr: 'Logged in using ChatGPT\n' }],
    [3_000, { code: 0, stdout: codexExecHelp.stdout }],
    [2_000, { code: 0, stdout: codexResumeHelp.stdout }],
    [5_000, timeout],
  ];
  const run = async (_args, { timeoutMs }) => {
    calls.push([now, timeoutMs]);
    const [duration, response] = probes.shift();
    await Promise.resolve();
    now += duration;
    if (response instanceof Error) throw response;
    return response;
  };
  assert.deepEqual(await codexBackend.checkStatus({ cli, run }), {
    installed: true,
    loggedIn: true,
    availableModels: [],
    modelCatalogReason: 'unavailable',
  });
  assert.deepEqual(calls, [[1_000, 10_000], [6_000, 5_000], [9_000, 5_000], [11_000, 3_000]]);
  assert.equal(now, 16_000);
});

test('Codex status does not start additional probes after exhausting the deadline', async (t) => {
  const cli = fakeCli([]);
  let now = 1_000;
  t.mock.method(Date, 'now', () => now);
  const run = t.mock.fn(async () => {
    now += 10_000;
    return { code: 0, stdout: 'Logged in using ChatGPT', stderr: '' };
  });
  const status = await codexBackend.checkStatus({ cli, run, timeoutMs: 12_000 });
  assert.equal(status.reason, 'timeout');
  assert.equal(run.mock.callCount(), 1);
});

test('shared CLI_PROCESS_ENV allowlist filters agyProcessEnvironment and runAgentProcess while keeping platform key casing', async () => {
  const expectedAllowlist = [
    'PATH', 'PATHEXT', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
    'HOMEDRIVE', 'HOMEPATH', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR',
    'LANG', 'LC_ALL', 'LC_CTYPE', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  ];
  assert.equal(Object.isFrozen(CLI_PROCESS_ENV), true);
  assert.deepEqual(new Set(CLI_PROCESS_ENV), new Set(expectedAllowlist));
  assert.equal(isCliProcessEnv('PATH'), true);
  assert.equal(isCliProcessEnv('AGY_BRIDGE_TOKEN'), false);

  const windows = process.platform === 'win32';
  const saved = new Map();
  const overrides = {
    LANG: 'en_US.UTF-8',
    SSL_CERT_FILE: '/tmp/test-ca.pem',
    NODE_EXTRA_CA_CERTS: '/tmp/extra-ca.pem',
    HTTPS_PROXY: 'http://proxy.example:8080',
    http_proxy: 'http://lower.example:8080',
    AGY_BRIDGE_TOKEN: 'secret-bridge-token',
    CODEX_API_KEY: 'secret-codex-key',
    ANTHROPIC_API_KEY: 'secret-claude-key',
    XDG_CONFIG_HOME: undefined,
    Xdg_Config_Home: '/tmp/xdg-config',
  };
  for (const key of Object.keys(overrides)) {
    saved.set(key, Object.hasOwn(process.env, key) ? process.env[key] : undefined);
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    const agyEnv = agyProcessEnvironment();
    assert.equal(agyEnv.LANG, 'en_US.UTF-8');
    assert.equal(agyEnv.SSL_CERT_FILE, '/tmp/test-ca.pem');
    assert.equal(agyEnv.NODE_EXTRA_CA_CERTS, '/tmp/extra-ca.pem');
    assert.equal(agyEnv.HTTPS_PROXY, 'http://proxy.example:8080');
    assert.equal(Object.hasOwn(agyEnv, 'AGY_BRIDGE_TOKEN'), false);
    assert.equal(Object.hasOwn(agyEnv, 'CODEX_API_KEY'), false);
    assert.equal(Object.hasOwn(agyEnv, 'ANTHROPIC_API_KEY'), false);
    if (windows) {
      assert.equal(agyEnv.HTTP_PROXY, 'http://lower.example:8080');
      assert.equal(agyEnv.XDG_CONFIG_HOME, '/tmp/xdg-config');
      assert.equal(Object.hasOwn(agyEnv, 'Xdg_Config_Home'), false);
    } else {
      assert.equal(agyEnv.http_proxy, 'http://lower.example:8080');
      assert.equal(Object.hasOwn(agyEnv, 'Xdg_Config_Home'), false);
      assert.equal(Object.hasOwn(agyEnv, 'XDG_CONFIG_HOME'), false);
    }
  } finally {
    for (const [key, value] of [...saved.entries()].reverse()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  const sourceEnv = {
    PATH: '/usr/bin',
    LANG: 'en_US.UTF-8',
    SSL_CERT_FILE: '/tmp/test-ca.pem',
    NODE_EXTRA_CA_CERTS: '/tmp/extra-ca.pem',
    http_proxy: 'http://lower.example:8080',
    HomeDrive: 'C:',
    CODEX_API_KEY: 'codex-key',
    ANTHROPIC_API_KEY: 'claude-key',
    AGY_BRIDGE_TOKEN: 'secret-bridge-token',
  };
  const codexCli = fakeCli([{ stdout: 'ok' }], sourceEnv);
  await runAgentProcess(codexCli, ['status'], { cwd, backend: 'codex', input: '' });
  const codexEnv = codexCli.calls[0].options.env;
  assert.equal(codexEnv.PATH, '/usr/bin');
  assert.equal(codexEnv.LANG, 'en_US.UTF-8');
  assert.equal(codexEnv.SSL_CERT_FILE, '/tmp/test-ca.pem');
  assert.equal(codexEnv.NODE_EXTRA_CA_CERTS, '/tmp/extra-ca.pem');
  assert.equal(codexEnv.http_proxy, 'http://lower.example:8080');
  assert.equal(codexEnv.CODEX_API_KEY, 'codex-key');
  assert.equal(Object.hasOwn(codexEnv, 'ANTHROPIC_API_KEY'), false);
  assert.equal(Object.hasOwn(codexEnv, 'AGY_BRIDGE_TOKEN'), false);
  if (windows) {
    assert.equal(codexEnv.HomeDrive, 'C:');
    assert.equal(Object.hasOwn(codexEnv, 'HOMEDRIVE'), false);
  } else {
    assert.equal(Object.hasOwn(codexEnv, 'HomeDrive'), false);
  }

  const claudeCli = fakeCli([{ stdout: 'ok' }], sourceEnv);
  await runAgentProcess(claudeCli, ['status'], { cwd, backend: 'claude', input: '' });
  const claudeEnv = claudeCli.calls[0].options.env;
  assert.equal(claudeEnv.ANTHROPIC_API_KEY, 'claude-key');
  assert.equal(Object.hasOwn(claudeEnv, 'CODEX_API_KEY'), false);
  assert.equal(Object.hasOwn(claudeEnv, 'AGY_BRIDGE_TOKEN'), false);
});

test('CLI status probes preserve cleanup failures', async () => {
  const failure = Object.assign(new Error('cleanup failed'), { code: 'cliCleanupFailed' });
  for (const backend of [codexBackend, claudeBackend]) {
    await assert.rejects(backend.checkStatus({
      cli: fakeCli([]),
      run: async () => { throw failure; },
    }), (error) => error === failure);
  }
});
