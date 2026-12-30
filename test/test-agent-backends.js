import assert from 'node:assert/strict';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { after, before, test } from 'node:test';
import { WebSocket } from 'ws';
import { CliSession, createAgentSession, getAgentStatus, invalidateAgentStatus, resolveAgentBackend } from '../bridge/backends/agent-backends.js';
import { codexBackend } from '../bridge/backends/codex-backend.js';
import { AgySession, cleanupStaleDirs, REANCHOR_TURN_LIMIT } from '../bridge/backends/agy-session.js';
import { checkAgyStatus, extractAndValidateAction, findAgyPath, parseAvailableModelLine, parseStreamLine, STATUS_CACHE_TTL_MS, STATUS_STALE_MAX_MS } from '../bridge/backends/agy-client.js';
import { flushDevLog, resetDevLog } from '../bridge/core/dev-log.js';
import { findAgentCli, PAUSE_ABORT_REASON, runAgentProcess } from '../bridge/backends/agent-process.js';
import { validateStructuredAnswer } from '../extension/shared/result-schema.js';
import { BridgeClient, buildQueryActionPayload } from '../extension/connection/bridge-client.js';
import { LIMIT_OUTCOME } from '../extension/shared/limit-outcomes.js';
import { acquireWindowsPsLock, isolateTempDir, wsAuth } from './test-helpers.js';

let releaseWindowsPsLock = () => {};
before(async () => {
  releaseWindowsPsLock = await acquireWindowsPsLock();
});
after(() => {
  releaseWindowsPsLock();
});

process.env.AGY_BRIDGE_TOKEN ||= `agy-test-token-${process.pid}`;
const { closeAllSessions, resetSessionFactory, runImagesFor, setSessionFactory, startBridge, wss } = await import('../bridge/server.js');
const { askSession, enqueueMessage, SESSION_IDLE_LIMIT_MS, sessions } = await import('../bridge/core/session-registry.js');

const page = { url: 'https://example.test/', snapshotText: 'A product page', history: [], step: 1 };
const PREVIOUS_CLI_PENDING_MESSAGE = '이전 CLI 프로세스가 아직 종료되지 않아 현재 단계를 보류했습니다. 해당 프로세스가 종료된 뒤 \'계속\'을 누르면 같은 단계부터 다시 시도합니다.';

function reply(ws, message) {
  return new Promise((resolve) => {
    const receive = (data) => {
      const payload = JSON.parse(data);
      if (payload.id !== message.id) return;
      ws.off('message', receive);
      resolve(payload);
    };
    ws.on('message', receive);
    ws.send(JSON.stringify(message));
  });
}

test('AGY discovery validates explicit paths without falling back to an installed CLI', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-path-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.method(os, 'homedir', () => root);
  const executable = path.join(root, process.platform === 'win32' ? 'agy.cmd' : 'agy');
  const missing = path.join(root, 'missing');
  const env = { PATH: root, LOCALAPPDATA: root };
  fs.writeFileSync(executable, '', { mode: 0o755 });
  assert.equal(findAgyPath(env), executable);
  assert.equal(findAgyPath({ ...env, AGY_PATH: executable }), executable);
  assert.equal(findAgyPath({ ...env, AGY_PATH: `  ${executable}  ` }), executable);
  assert.equal(findAgyPath({ ...env, AGY_PATH: '   ' }), executable);
  assert.throws(() => findAgyPath({ ...env, AGY_PATH: missing }), { code: 'ENOENT' });
  assert.throws(() => findAgyPath({ ...env, AGY_PATH: root }), { code: 'EACCES' });
  const previous = process.env.AGY_PATH;
  t.after(() => {
    if (previous === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = previous;
  });
  process.env.AGY_PATH = missing;
  const status = await checkAgyStatus();
  assert.equal(status.cliPath, missing);
  assert.equal(Object.hasOwn(status, 'agyPath'), false);
  assert.equal(status.reason, 'notInstalled');
  assert.equal(status.installed, false);
});

test('AGY status preserves discovery errors without an AGY_PATH override', async (t) => {
  const previous = process.env.AGY_PATH;
  t.after(() => {
    if (previous === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = previous;
  });
  const discoveryError = new Error('home directory unavailable');
  t.mock.method(os, 'homedir', () => { throw discoveryError; });

  for (const override of [undefined, '', '   ']) {
    if (override === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = override;
    const status = await checkAgyStatus();
    assert.equal(status.cliPath, 'agy');
    assert.equal(status.reason, 'notInstalled');
    assert.equal(status.installed, false);
    assert.equal(status.error, discoveryError.message);
  }
});

test('POSIX AGY discovery ignores nonexecutable files and implicit Windows shims', { skip: process.platform === 'win32' }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-posix-path-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.method(os, 'homedir', () => root);
  const userBin = path.join(root, '.agy', 'bin');
  fs.mkdirSync(userBin, { recursive: true });
  fs.writeFileSync(path.join(userBin, 'agy.exe'), '', { mode: 0o755 });
  for (const name of ['agy.cmd', 'agy.bat', 'agy.exe']) {
    fs.writeFileSync(path.join(root, name), '', { mode: 0o755 });
  }
  const notExecutable = path.join(root, 'agy');
  fs.writeFileSync(notExecutable, '', { mode: 0o644 });
  const env = { PATH: root, LOCALAPPDATA: root };
  assert.equal(findAgyPath(env), 'agy');
  assert.throws(() => findAgyPath({ ...env, AGY_PATH: notExecutable }), { code: 'EACCES' });
  const executable = path.join(userBin, 'agy');
  fs.writeFileSync(executable, '', { mode: 0o755 });
  assert.equal(findAgyPath(env), executable);
});

test('a missing AGY executable does not revive the session', { timeout: 5000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-missing-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.method(os, 'tmpdir', () => root);
  const ws = {};
  let launches = 0;
  setSessionFactory((msg) => {
    launches += 1;
    return new AgySession({ ...msg, agyPath: path.join(root, 'missing-agy') });
  });
  try {
    await assert.rejects(askSession(ws, { ...page, backend: 'agy', runId: 'missing-agy', goal: 'Open page' }), { code: 'ENOENT' });
    assert.equal(launches, 1);
    assert.equal(sessions.has(ws), false);
    assert.deepEqual(fs.readdirSync(root), []);
  } finally {
    resetSessionFactory();
    await closeAllSessions();
  }
});

test('stale session cleanup removes abandoned AGY and Grok directories but preserves live owners', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-agent-dirs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.method(os, 'tmpdir', () => root);
  for (const prefix of ['agy-browser-', 'browser-bridge-grok-']) {
    const stale = path.join(root, `${prefix}stale`);
    fs.mkdirSync(stale);
    fs.writeFileSync(path.join(stale, '.owner-pid'), '2147483647');
    for (const [suffix, pidText] of [['empty', ''], ['invalid', '123x'], ['zero', '0']]) {
      const dir = path.join(root, prefix + suffix);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, '.owner-pid'), pidText);
    }
    fs.mkdirSync(path.join(root, `${prefix}new`));
    const live = path.join(root, `${prefix}live`);
    fs.mkdirSync(live);
    fs.writeFileSync(path.join(live, '.owner-pid'), String(process.pid));
  }
  fs.mkdirSync(path.join(root, 'unrelated'));
  cleanupStaleDirs();
  assert.deepEqual(fs.readdirSync(root).sort(), ['agy-browser-empty', 'agy-browser-invalid', 'agy-browser-live', 'agy-browser-new', 'agy-browser-zero', 'browser-bridge-grok-empty', 'browser-bridge-grok-invalid', 'browser-bridge-grok-live', 'browser-bridge-grok-new', 'browser-bridge-grok-zero', 'unrelated']);
});

test('stale session cleanup falls back to modification time and continues after per-entry errors', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-agent-dirs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.method(os, 'tmpdir', () => root);
  const entries = ['agy-browser-a-read-error', 'agy-browser-b-stat-error', 'agy-browser-c-new', 'agy-browser-d-stale'];
  for (const entry of entries) fs.mkdirSync(path.join(root, entry));
  const readFileSync = fs.readFileSync;
  const statSync = fs.statSync;
  const now = Date.now();
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === path.join(root, entries[0], '.owner-pid')) {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    }
    return readFileSync(file, ...args);
  });
  t.mock.method(fs, 'statSync', (file, ...args) => {
    if (file === path.join(root, entries[1])) {
      throw Object.assign(new Error('missing directory'), { code: 'ENOENT' });
    }
    if (file === path.join(root, entries[2])) return { birthtimeMs: 0, mtimeMs: now };
    if (file === path.join(root, entries[3])) return { birthtimeMs: 0, mtimeMs: now - 120_000 };
    return statSync(file, ...args);
  });
  t.mock.method(console, 'warn', () => {});
  cleanupStaleDirs();
  assert.deepEqual(fs.readdirSync(root).sort(), entries.slice(0, 3));
  assert.equal(console.warn.mock.callCount(), 1);
});

test('action extraction only unwraps payloads without an action', () => {
  const done = { action: 'done', message: 'ok', response: 'ok' };
  const wrapped = { ...done, structured_output: { action: 'snapshot' } };
  for (const input of [done, JSON.stringify(done), wrapped, JSON.stringify(wrapped), { structured_output: done }, JSON.stringify({ response: JSON.stringify(done) })]) {
    const action = extractAndValidateAction(input);
    assert.equal(action.action, 'done');
    assert.equal(action.message, 'ok');
    assert.equal(action.response, 'ok');
  }
});

test('nullable form options and normalized history moves work without accepting invalid arguments', () => {
  for (const input of [{ text: '' }, { checked: false }]) {
    const action = extractAndValidateAction({ action: 'form_input', ref: 1, option: null, ...input });
    for (const key of Object.keys(input)) assert.equal(action[key], input[key]);
  }
  for (const option of [null, false, [1]]) {
    assert.throws(() => extractAndValidateAction({ action: 'form_input', ref: 1, option }), /form_input.*needs/);
  }
  for (const go of ['back', 'forward', 'reload']) {
    assert.equal(extractAndValidateAction({ action: 'history', args: { go: ` ${go.toUpperCase()} \t` } }).go, go);
  }
  for (const go of [' ', 'sideways', true]) {
    assert.throws(() => extractAndValidateAction({ action: 'history', go }), /history.*needs/);
  }
});

test('ANSI colors and private-mode controls do not corrupt model IDs or stream JSON', () => {
  assert.deepEqual(
    '\x1b[33mFetching models\x1b[0m\n\x1b[?25l\x1b[32mgemini-pro\x1b[0m description\nanother-model\x1b[?25h'
      .split('\n')
      .map(parseAvailableModelLine)
      .filter(Boolean),
    ['gemini-pro', 'another-model'],
  );
  const event = { event: 'result', result: { response: 'ok' } };
  assert.deepEqual(parseStreamLine(`\x1b[?25l\x1b[32m${JSON.stringify(event)}\x1b[0m\x1b[?25h`), event);
});

test('the unset default keeps agy; explicit settings override the bridge default', () => {
  assert.equal(resolveAgentBackend(undefined, {}), 'agy');
  const defaultSession = createAgentSession(resolveAgentBackend(undefined, {}), {});
  assert.ok(defaultSession instanceof AgySession);
  assert.equal(defaultSession.modelSettings.effort, 'low');
  assert.equal(resolveAgentBackend('', { AGENT_BACKEND: 'grok' }), 'grok');
  assert.equal(resolveAgentBackend('agy', { AGENT_BACKEND: 'grok' }), 'agy');
  assert.throws(() => resolveAgentBackend('constructor'), /Agent backend/);
});

test('invalidating agent status discards the queued refresh from the old entry', async (t) => {
  invalidateAgentStatus('codex');
  t.after(() => invalidateAgentStatus('codex'));
  const initialProbe = Promise.withResolvers();
  const replacementProbe = Promise.withResolvers();
  const probes = [initialProbe.promise, replacementProbe.promise];
  const check = t.mock.method(codexBackend, 'checkStatus', () => probes.shift() ?? { reason: 'unexpected probe' });

  const initial = getAgentStatus('codex');
  const queued = getAgentStatus('codex', { force: true });
  invalidateAgentStatus('codex');
  const replacement = getAgentStatus('codex');

  initialProbe.resolve({ loggedIn: false });
  await initial;
  replacementProbe.resolve({ loggedIn: true });
  await queued;
  assert.equal((await replacement).loggedIn, true);
  assert.equal((await getAgentStatus('codex')).loggedIn, true);
  assert.equal(check.mock.callCount(), 2);
});

test('external status serves a stale login while one refresh runs, and force waits for a new probe', async (t) => {
  invalidateAgentStatus('codex');
  const background = Promise.withResolvers();
  const forcedProbe = Promise.withResolvers();
  t.after(() => {
    background.resolve({ loggedIn: true });
    forcedProbe.resolve({ loggedIn: true });
    invalidateAgentStatus('codex');
  });
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  const probes = [{ loggedIn: true, availableModels: ['old-model'] }, background.promise, forcedProbe.promise];
  const check = t.mock.method(codexBackend, 'checkStatus', () => probes.shift() ?? assert.fail('Unexpected probe'));
  const nextTick = () => new Promise((resolve) => setImmediate(resolve, null));

  const original = await getAgentStatus('codex');
  now += STATUS_CACHE_TTL_MS - 1;
  assert.equal(await getAgentStatus('codex'), original);
  assert.equal(check.mock.callCount(), 1);

  now += 1;
  for (let i = 0; i < 2; i += 1) {
    assert.equal(await Promise.race([getAgentStatus('codex'), nextTick()]), original);
  }
  assert.equal(check.mock.callCount(), 2);

  const forced = getAgentStatus('codex', { force: true });
  const duplicate = getAgentStatus('codex', { force: true });
  assert.equal(await Promise.race([forced, nextTick()]), null);
  assert.equal(check.mock.callCount(), 2);
  background.resolve({ loggedIn: true, availableModels: ['background-model'] });
  assert.equal(await Promise.race([forced, nextTick()]), null);
  assert.equal(check.mock.callCount(), 3);
  assert.equal(check.mock.calls[2].arguments[0].force, true);
  assert.equal(await Promise.race([getAgentStatus('codex'), nextTick()]), original);

  forcedProbe.resolve({ loggedIn: true, availableModels: ['new-model'] });
  const updated = await forced;
  assert.deepEqual(updated.availableModels, ['new-model']);
  assert.equal(await duplicate, updated);
  assert.equal(await getAgentStatus('codex'), updated);
});

for (const { loggedIn, elapsed } of [
  { loggedIn: false, elapsed: STATUS_CACHE_TTL_MS },
  { loggedIn: true, elapsed: STATUS_STALE_MAX_MS },
]) {
  test(`external status waits for a new probe when the cached ${loggedIn ? 'login is too old' : 'failed login expires'}`, async (t) => {
    invalidateAgentStatus('codex');
    const refresh = Promise.withResolvers();
    t.after(() => {
      refresh.resolve({ loggedIn: true });
      invalidateAgentStatus('codex');
    });
    let now = 100;
    t.mock.method(Date, 'now', () => now);
    const probes = [{ loggedIn }, refresh.promise];
    t.mock.method(codexBackend, 'checkStatus', () => probes.shift() ?? assert.fail('Unexpected probe'));

    assert.equal((await getAgentStatus('codex')).loggedIn, loggedIn);
    now += elapsed;
    const status = getAgentStatus('codex');
    assert.equal(await Promise.race([status, new Promise((resolve) => setImmediate(resolve, null))]), null);
    refresh.resolve({ loggedIn: true, availableModels: ['fresh-model'] });
    assert.deepEqual((await status).availableModels, ['fresh-model']);
  });
}

test('a status caller between probe completion and queued refresh gets the refreshed result', async (t) => {
  invalidateAgentStatus('codex');
  t.after(() => invalidateAgentStatus('codex'));
  const initialProbe = Promise.withResolvers();
  t.mock.method(codexBackend, 'checkStatus', ({ force }) => force ? { loggedIn: true } : initialProbe.promise);

  const initial = getAgentStatus('codex');
  const queued = getAgentStatus('codex', { force: true });
  initialProbe.resolve({ loggedIn: false });
  await Promise.resolve();
  await Promise.resolve();
  const overlapping = getAgentStatus('codex');

  assert.equal((await initial).loggedIn, false);
  assert.equal((await queued).loggedIn, true);
  assert.equal((await overlapping).loggedIn, true);
});

test('an explicit executable receives multiline UTF-8 prompts over stdin and returns stream lines', { timeout: 5000 }, async () => {
  const cli = findAgentCli('claude', { ...process.env, CLAUDE_PATH: process.execPath });
  const echo = 'process.stdin.setEncoding("utf8"); let text = ""; process.stdin.on("data", c => text += c); process.stdin.on("end", () => process.stdout.write(JSON.stringify({ text }) + "\\n"));';
  const prompt = '첫 줄: "quote" & dash\n둘째 줄: 😀';
  const lines = [];
  const { code } = await runAgentProcess(cli, ['-e', echo], { input: prompt, onLine: (line) => lines.push(JSON.parse(line)) });
  assert.equal(code, 0);
  assert.deepEqual(lines, [{ text: prompt }]);
});

test('an alternative CLI uses common scope validation, retry and per-turn usage', async (t) => {
  isolateTempDir();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const prompts = [];
  const responses = [
    { text: '{"action":"shell","command":"echo test"}', usage: { inputTokens: 5, totalTokens: 7 } },
    { text: '{"action":"right_click","ref":2}', usage: { inputTokens: 8, totalTokens: 10 } },
    { text: '{"action":"snapshot"}' },
    { text: '{"action":"done","message":"next turn"}', usage: { outputTokens: 3, totalTokens: 3 } },
  ];
  const session = new CliSession({ backend: 'codex', goal: 'Select the product' }, {
    createTransport: () => ({
      async request(prompt, { onReady }) {
        now += [20, 45, 15, 35][prompts.length];
        onReady();
        now += 30;
        prompts.push(prompt);
        return responses.shift();
      },
      async close() {},
    }),
  }, {});
  try {
    await session.start();
    const first = await session.ask(page);
    assert.equal(first.action.action, 'right_click');
    assert.equal(first.action.ref, 2);
    assert.equal(first.attempt, 2);
    assert.deepEqual(first.usage, { inputTokens: 13, totalTokens: 17 });
    assert.deepEqual(first.timings, { sessionMs: 65, modelMs: 60 });
    assert.match(prompts[1], /shell/i);
    const longPage = 'A'.repeat(800) + ' text beyond the compact observation';
    const reused = await session.ask({
      ...page, step: 2, snapshotText: longPage, history: [{ step: 1, action: 'right_click', ok: true }],
    });
    assert.deepEqual(reused.timings, { sessionMs: 15, modelMs: 30 });
    assert.match(prompts[2], /A{800}/);
    assert.doesNotMatch(prompts[2], /text beyond the compact observation/);
    session.beginRun({ runId: 'followup', goal: 'Give the result' });
    const second = await session.ask({ ...page, step: 3 });
    assert.equal(second.action.message, 'next turn');
    assert.deepEqual(second.usage, { outputTokens: 3, totalTokens: 3 });
    assert.deepEqual(second.timings, { sessionMs: 35, modelMs: 30 });
    assert.match(prompts[3], /Give the result/);
    assert.doesNotMatch(prompts[3], /You are a browser automation agent/);
  } finally {
    await session.close();
  }
});

test('a retried attempt logs the query id, phase and allowlisted failure code', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-attempt-'));
  const logPath = path.join(dir, 'dev.jsonl');
  const previous = Object.fromEntries(['AGY_BRIDGE_DEV', 'AGY_BRIDGE_DEV_LOG', 'AGY_BRIDGE_DEV_RAW'].map((key) => [key, process.env[key]]));
  process.env.AGY_BRIDGE_DEV = '1';
  process.env.AGY_BRIDGE_DEV_LOG = logPath;
  delete process.env.AGY_BRIDGE_DEV_RAW;
  resetDevLog();
  const consoleLog = t.mock.method(console, 'log', () => {});
  const responses = [
    { text: 'not json SECRET_VALUE_9917', usage: { inputTokens: 11, totalTokens: 11 } },
    { text: '{"action":"click","ref":1}', usage: { inputTokens: 22, totalTokens: 22 } },
  ];
  const session = new CliSession({ backend: 'codex', runId: 'run-1' }, {
    createTransport: () => ({
      async request() {
        return responses.shift();
      },
      async close() {},
    }),
  }, {});
  try {
    await session.start();
    const result = await session.ask({ ...page, requestId: 'req-attempt-1', resultSchemaError: 'bad schema' });
    assert.equal(result.attempt, 2);
    await session.close();
    await flushDevLog();

    const text = fs.readFileSync(logPath, 'utf8');
    assert.equal(text.includes('SECRET_VALUE_9917'), false);
    const events = text.trim().split(/\n/).filter(Boolean).map((line) => JSON.parse(line));
    const attempts = events.filter((event) => event.kind === 'query.attempt');
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts.map((event) => event.requestId), ['req-attempt-1', 'req-attempt-1']);
    assert.deepEqual(attempts[0].data, { phase: 'correction', revives: 0, success: false, submitted: true, errorType: 'invalid_json' });
    assert.deepEqual(attempts[1].data, { phase: 'correction', revives: 0, success: true, submitted: true });
    assert.ok(attempts.every((event) => Number.isFinite(event.timings.modelMs)));
    const rejected = events.find((event) => event.kind === 'rejected');
    assert.equal(rejected.requestId, 'req-attempt-1');
    assert.equal(rejected.errorType, 'invalid_json');
    assert.equal(rejected.backend, 'codex');
    assert.ok(consoleLog.mock.calls.some(({ arguments: [line] }) => line === '[Bridge][dev] codex rejected (step 1, attempt 1)'));
  } finally {
    await session.close().catch(() => {});
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('result schema is sent in full only when the model needs it', async () => {
  isolateTempDir();
  const fields = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [
    `result_field_${i}`, { type: 'string', required: true },
  ]));
  const schema = { fields };
  const shape = JSON.stringify(schema);
  const value = Object.fromEntries(Object.keys(fields).map((name) => [name, '완료']));
  const message = JSON.stringify(value);
  const invalid = validateStructuredAnswer('{}', schema);
  assert.equal(invalid.ok, false);
  const prompts = [];
  const adapter = {
    createTransport: () => ({
      async request(prompt) {
        prompts.push(prompt);
        return { text: JSON.stringify({ action: 'done', message }) };
      },
      async close() {},
    }),
  };
  const session = new CliSession({ backend: 'codex', goal: 'First goal' }, adapter, {});
  const recovered = new CliSession({ backend: 'codex', goal: 'Next goal', revived: true }, adapter, {});
  const query = { ...page, resultSchema: schema };
  const correction = { ...query, resultSchemaError: invalid.reason, resultSchemaPreviousAnswer: '{}' };
  try {
    await session.start();
    await session.ask(query);
    await session.ask({ ...query, step: 2, history: [{ step: 1, action: 'click', ok: true }], resultSchema: structuredClone(schema) });
    await session.ask({ ...query, step: 3, history: [{ step: 2, action: 'scroll', ok: true }] });
    const observationPrompts = prompts.slice();
    const reminder = 'When you finish with done and goalAchieved is true, use the same JSON result schema already given for this goal.';
    const fullInstruction = prompts[0].split('\n').find((line) => line.includes(shape));
    assert.ok(fullInstruction);
    assert.equal(observationPrompts.join('\n').split(shape).length - 1, 1);
    assert.ok(observationPrompts.slice(1).every((prompt) => prompt.includes(reminder)));
    const compactBytes = Buffer.byteLength(observationPrompts.join('\n'));
    const fullPrompts = observationPrompts.map((prompt) => prompt.replace(reminder, fullInstruction));
    assert.equal(fullPrompts.join('\n').split(shape).length - 1, 3);
    assert.ok(Buffer.byteLength(fullPrompts.join('\n')) - compactBytes >= 2 * Buffer.byteLength(shape));

    const corrected = await session.ask(correction);
    assert.ok(prompts.at(-1).includes(shape));
    assert.match(prompts.at(-1), /failed schema validation/);
    session.beginRun({ runId: 'next', goal: 'Next goal' });
    await session.ask(query);
    assert.match(prompts.at(-1), /Next goal/);
    assert.ok(prompts.at(-1).includes(shape));

    await recovered.start();
    const retried = await recovered.ask(correction);
    assert.ok(prompts.at(-1).includes(shape));
    assert.match(prompts.at(-1), /failed schema validation/);
    const expected = { ok: true, value };
    assert.deepEqual(validateStructuredAnswer(corrected.action.message, schema), expected);
    assert.deepEqual(validateStructuredAnswer(retried.action.message, schema), expected);

    const changed = { fields: { total: { type: 'number', required: true } } };
    await session.ask({ ...query, resultSchema: changed });
    assert.ok(prompts.at(-1).includes(JSON.stringify(changed)));
    assert.match(prompts.at(-1), /replaces any earlier result schema/);
    assert.ok(!prompts.at(-1).includes(shape));
    session.beginRun({ runId: 'plain', goal: 'Plain answer' });
    await session.ask(page);
    assert.match(prompts.at(-1), /No result schema applies now/);
    assert.ok(!prompts.at(-1).includes(JSON.stringify(changed)));
    await session.ask(query);
    assert.ok(prompts.at(-1).includes(shape));
  } finally {
    await session.close();
    await recovered.close();
  }
});

for (const [backend, failure, expected] of [
  ['codex', 'exited', { code: 'AGENT_REQUEST_FAILED', startupMs: 40, modelMs: 0 }],
  ['claude', 'timeout', { code: 'AGENT_SESSION_TIMEOUT', startupMs: 40, modelMs: 0 }],
  ['codex', 'afterReady', { code: 'AGENT_REQUEST_FAILED', startupMs: 15, modelMs: 25 }],
]) {
  test(`${backend} separates startup from model time on ${failure}`, async (t) => {
    isolateTempDir();
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const session = new CliSession({ backend, goal: 'Select the product' }, {
      createTransport: () => ({
        async request(_prompt, { onReady }) {
          now += 15;
          if (failure === 'afterReady') onReady();
          now += 25;
          throw Object.assign(new Error('CLI failed'), { code: failure });
        },
        async close() {},
      }),
    }, {});
    try {
      await session.start();
      await assert.rejects(session.ask(page), expected);
    } finally {
      await session.close();
    }
  });
}

for (const [failure, expected] of [
  ['abort', { code: 'ABORTED', startupMs: 40, modelMs: 0 }],
  ['exited', { code: 'AGENT_REQUEST_FAILED', startupMs: 40, modelMs: 0 }],
  ['timeout', { code: 'AGENT_SESSION_TIMEOUT', startupMs: 40, modelMs: 0 }],
  ['afterStart', { code: 'AGENT_REQUEST_FAILED', startupMs: 0, modelMs: 25 }],
]) {
  test(`grok separates transport.start startup time from model time on ${failure}`, async (t) => {
    isolateTempDir();
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const caller = new AbortController();
    const session = new CliSession({ backend: 'grok', goal: 'Select the product' }, {
      createTransport: () => ({
        async start({ signal }) {
          if (failure === 'afterStart') {
            now += 15;
            return;
          }
          now += 40;
          if (failure === 'abort') {
            caller.abort();
            signal.throwIfAborted();
          }
          throw Object.assign(new Error('Grok startup failed'), { code: failure });
        },
        async request() {
          now += 25;
          throw Object.assign(new Error('Grok request failed'), { code: 'exited' });
        },
        async close() {},
      }),
    }, {});
    try {
      await session.start();
      await assert.rejects(session.ask(page, caller.signal), expected);
      assert.equal(session.initWaitMs, failure === 'afterStart' ? 15 : 0);
      assert.equal(session.isLive(), false);
    } finally {
      await session.close();
    }
  });
}

test('the bridge reports grok transport.start abort and failure delays in sessionMs instead of modelMs', { timeout: 5000 }, async (t) => {
  isolateTempDir();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const bridge = await startBridge(0);
  const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/`, wsAuth(bridge.token));
  const startupEntered = Promise.withResolvers();
  setSessionFactory((msg) => new CliSession(msg, {
    createTransport: () => ({
      async start({ signal }) {
        if (msg.runId === 'grok-start-abort') {
          await new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            startupEntered.resolve();
          });
        }
        now += 320;
        throw new Error('Grok ACP init failed');
      },
      async request() {
        assert.fail('transport.request should not run when transport.start fails');
      },
      async close() {},
    }),
  }, {}));
  try {
    await once(ws, 'open');
    const abortedQuery = reply(ws, {
      type: 'query_action', id: 'q-abort', runId: 'grok-start-abort', conversationId: 'c-grok-1', backend: 'grok', goal: 'Open page', ...page,
    });
    await startupEntered.promise;
    now += 4000;
    ws.send(JSON.stringify({ type: 'abort_query', queryId: 'q-abort', runId: 'grok-start-abort' }));
    const aborted = await abortedQuery;
    assert.equal(aborted.success, false);
    assert.equal(aborted.paused, true);
    assert.equal(aborted.timings.sessionMs, 4000);
    assert.equal(aborted.timings.modelMs, 0);

    const failed = await reply(ws, {
      type: 'query_action', id: 'q-fail', runId: 'grok-start-fail', conversationId: 'c-grok-2', backend: 'grok', goal: 'Open page', ...page,
    });
    assert.equal(failed.success, false);
    assert.equal(failed.timings.sessionMs, 320);
    assert.equal(failed.timings.modelMs, 0);
  } finally {
    ws.terminate();
    await closeAllSessions();
    await new Promise((resolve) => bridge.server.close(resolve));
    resetSessionFactory();
  }
});

test('stopping an alternative CLI cancels its request and cleans the session workspace', { timeout: 5000 }, async () => {
  const caller = new AbortController();
  const { promise: requested, resolve: onRequest } = Promise.withResolvers();
  const session = new CliSession({ backend: 'claude' }, {
    createTransport: () => ({
      request(_prompt, { signal }) {
        return new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          onRequest();
        });
      },
      async close() {},
    }),
  }, {});
  await session.start();
  const dir = session.dir;
  const result = session.ask(page, caller.signal);
  const rejected = assert.rejects(result, { code: 'ABORTED' });
  try {
    await requested;
    caller.abort();
    await rejected;
    assert.equal(session.isLive(), false);
  } finally {
    await session.close();
  }
  assert.equal(fs.existsSync(dir), false);
});

test('CliSession logs paused and aborted query.attempt errorType without agy_session_aborted', { timeout: 5000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-cli-abort-'));
  const logPath = path.join(dir, 'dev.jsonl');
  const previous = Object.fromEntries(['AGY_BRIDGE_DEV', 'AGY_BRIDGE_DEV_LOG', 'AGY_BRIDGE_DEV_RAW'].map((key) => [key, process.env[key]]));
  process.env.AGY_BRIDGE_DEV = '1';
  process.env.AGY_BRIDGE_DEV_LOG = logPath;
  delete process.env.AGY_BRIDGE_DEV_RAW;
  resetDevLog();
  t.mock.method(console, 'log', () => {});
  const cases = [
    {
      name: 'grok-pause-discard',
      backend: 'grok',
      requestId: 'req-grok-pause',
      abortReason: PAUSE_ABORT_REASON,
      transportError: Object.assign(new Error('Grok ACP session discarded after a pause'), { code: 'sessionEnded' }),
      expectedCode: 'PAUSED',
      expectedErrorType: 'paused',
      expectedLive: false,
    },
    {
      name: 'claude-pause-keep',
      backend: 'claude',
      requestId: 'req-claude-pause',
      abortReason: PAUSE_ABORT_REASON,
      transportError: PAUSE_ABORT_REASON,
      expectedCode: 'PAUSED',
      expectedErrorType: 'paused',
      expectedLive: true,
    },
    {
      name: 'grok-abort',
      backend: 'grok',
      requestId: 'req-grok-abort',
      abortReason: new Error('cancelled by user'),
      transportError: new Error('cancelled by user'),
      expectedCode: 'ABORTED',
      expectedErrorType: 'aborted',
      expectedLive: false,
    },
  ];
  try {
    for (const item of cases) {
      const caller = new AbortController();
      const session = new CliSession({ backend: item.backend, runId: item.name }, {
        createTransport: () => ({
          request(_prompt, { signal }) {
            return new Promise((_, reject) => {
              signal.addEventListener('abort', () => reject(item.transportError), { once: true });
              caller.abort(item.abortReason);
            });
          },
          async close() {},
        }),
      }, {});
      try {
        await session.start();
        await assert.rejects(session.ask({ ...page, requestId: item.requestId }, caller.signal), { code: item.expectedCode });
        assert.equal(session.abortedTurnWritten, true);
        assert.equal(session.isLive(), item.expectedLive);
      } finally {
        await session.close();
      }
    }
    await flushDevLog();
    const events = fs.readFileSync(logPath, 'utf8').trim().split(/\n/).filter(Boolean).map((line) => JSON.parse(line));
    const attempts = events.filter((event) => event.kind === 'query.attempt');
    assert.deepEqual(
      attempts.map((event) => [event.requestId, event.backend, event.data.errorType]),
      cases.map((item) => [item.requestId, item.backend, item.expectedErrorType]),
    );
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the bridge pins the active CLI and keeps a paused session only if it can resume safely', { timeout: 15000 }, async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const env = { ...process.env };
  const scratch = isolateTempDir();
  process.env.AGENT_BACKEND = 'claude';
  process.env.CLAUDE_PATH = path.join(scratch, 'missing-claude');
  process.env.CODEX_PATH = path.join(scratch, 'missing-codex');
  const bridge = await startBridge(0);
  const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/`, wsAuth(bridge.token));
  const launched = [];
  const closed = [];
  const pauseStarted = { claude: Promise.withResolvers(), grok: Promise.withResolvers() };
  let previousProcessPending = true;
  setSessionFactory((msg) => new CliSession(msg, {
    supportsImages: true,
    createTransport({ effort }) {
      launched.push([msg.backend, effort]);
      return {
        async request(prompt, { signal, onReady }) {
          if (prompt.includes('Wait for the previous process') && previousProcessPending) {
            previousProcessPending = false;
            throw Object.assign(new Error('Previous CLI process has not exited.'), { code: 'previousProcessPending' });
          }
          if (prompt.includes('Expired credential')) {
            throw Object.assign(new Error('CLI credentials expired'), { code: 'notLoggedIn' });
          }
          if (prompt.includes('Expired Agy login')) {
            throw Object.assign(new Error('Please sign in first'), { code: 'notLoggedIn' });
          }
          if (prompt.includes('Model unavailable')) throw new Error('Model unavailable');
          if (prompt.includes('Pause this observation')) {
            await new Promise((resolve, reject) => {
              signal.addEventListener('abort', () => {
                reject(msg.backend === 'grok' ? new Error('Interrupted ACP session cannot resume') : signal.reason);
              }, { once: true });
              pauseStarted[msg.backend].resolve();
            });
          }
          if (msg.backend !== 'grok') {
            now += 25;
            onReady();
            now += 40;
          }
          return { text: '{"action":"snapshot"}' };
        },
        async close() { closed.push(msg.backend); },
      };
    },
  }, {}));
  try {
    await once(ws, 'open');
    const status = await reply(ws, { type: 'check_status', id: 's' });
    assert.equal(status.backend, 'claude');
    assert.equal(status.installed, false);
    assert.match(status.error, /CLAUDE_PATH/);
    const explicit = await reply(ws, { type: 'check_status', id: 's2', backend: 'codex' });
    assert.equal(explicit.backend, 'codex');
    assert.match(explicit.error, /CODEX_PATH/);

    const query = { type: 'query_action', runId: 'r', conversationId: 'c', goal: 'show the page', ...page };
    assert.equal((await reply(ws, { ...query, id: 'q1' })).success, true);
    assert.match((await reply(ws, { ...query, id: 'q2', backend: 'codex' })).error, /active run/);
    const paused = reply(ws, { ...query, id: 'pause', step: 2, snapshotText: 'Pause this observation' });
    await pauseStarted.claude.promise;
    ws.send(JSON.stringify({ type: 'abort_query', queryId: 'pause', runId: query.runId, reason: 'paused' }));
    assert.equal((await paused).paused, true);
    const delayed = await reply(ws, { ...query, id: 'resume-too-soon', step: 2, snapshotText: 'Wait for the previous process' });
    assert.equal(delayed.success, false);
    assert.equal(delayed.paused, true);
    assert.equal(delayed.error, PREVIOUS_CLI_PENDING_MESSAGE);
    assert.deepEqual(closed, []);
    const resumed = await reply(ws, { ...query, id: 'resume', step: 2 });
    assert.equal(resumed.success, true);
    assert.equal(resumed.timings.sessionMs, 25);
    assert.equal(resumed.timings.modelMs, 40);
    assert.deepEqual(launched, [['claude', undefined]]);
    assert.equal((await reply(ws, { ...query, id: 'q3', runId: 'r2', backend: 'codex' })).success, true);
    assert.equal((await reply(ws, { ...query, id: 'q4', runId: 'r3', backend: 'codex', effort: 'low' })).success, true);
    assert.deepEqual(launched, [['claude', undefined], ['codex', undefined], ['codex', 'low']]);
    assert.deepEqual(closed, ['claude', 'codex']);

    const grokQuery = { ...query, runId: 'r4', backend: 'grok' };
    assert.equal((await reply(ws, { ...grokQuery, id: 'grok-start' })).success, true);
    const grokPaused = reply(ws, { ...grokQuery, id: 'grok-pause', step: 2, snapshotText: 'Pause this observation' });
    await pauseStarted.grok.promise;
    ws.send(JSON.stringify({ type: 'abort_query', queryId: 'grok-pause', runId: grokQuery.runId }));
    assert.equal((await grokPaused).paused, true);
    assert.equal(closed.at(-1), 'grok');
    assert.equal((await reply(ws, { ...grokQuery, id: 'grok-resume', step: 2 })).success, true);
    assert.deepEqual(launched.slice(-2), [['grok', undefined], ['grok', undefined]]);

    const expired = await reply(ws, { ...query, id: 'expired', runId: 'r5', snapshotText: 'Expired credential' });
    assert.equal(expired.success, false);
    assert.equal(expired.error, 'CLI에 다시 로그인해 주세요.');
    assert.equal(expired.authFailedBackend, 'claude');
    const modelFailure = await reply(ws, { ...query, id: 'model-failed', runId: 'r6', backend: 'codex', snapshotText: 'Model unavailable' });
    assert.equal(modelFailure.success, false);
    assert.equal(modelFailure.error, 'CLI 요청에 실패했습니다.');
    assert.equal(modelFailure.authFailedBackend, undefined);
    const agyExpired = await reply(ws, { ...query, id: 'agy-expired', runId: 'r7', backend: 'agy', snapshotText: 'Expired Agy login' });
    assert.equal(agyExpired.success, false);
    assert.equal(agyExpired.authFailedBackend, 'agy');
  } finally {
    ws.terminate();
    await closeAllSessions();
    await new Promise((resolve) => bridge.server.close(resolve));
    resetSessionFactory();
    for (const key of ['AGENT_BACKEND', 'CLAUDE_PATH', 'CODEX_PATH']) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
  }
});

test('execution timeout aborts the active query and closes conversation sessions', { timeout: 5000 }, async () => {
  isolateTempDir();
  const bridge = await startBridge(0);
  const client = new BridgeClient({ port: bridge.port, token: bridge.token });
  const started = Promise.withResolvers();
  const abortedResult = Promise.withResolvers();
  const closed = [];
  setSessionFactory((msg) => new CliSession(msg, {
    createTransport: () => ({
      async request(prompt, { signal }) {
        if (prompt.includes('Wait until the run times out')) {
          await new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            started.resolve();
          });
        }
        return { text: '{"action":"snapshot"}' };
      },
      async close() { closed.push(msg.runId); },
    }),
  }, {}));
  try {
    await client.connect();
    const query = { ...page, runId: 'active-timeout', conversationId: 'timeout-thread', backend: 'claude', goal: 'Open page' };
    assert.equal((await client.queryAction(query)).success, true);
    const controller = new AbortController();
    const pending = client.queryAction({ ...query, step: 2, snapshotText: 'Wait until the run times out' }, {
      signal: controller.signal,
      onAbortedResult: abortedResult.resolve,
    });
    await started.promise;
    controller.abort(LIMIT_OUTCOME.TIME);
    await assert.rejects(pending, { name: 'AbortError', reason: LIMIT_OUTCOME.TIME });
    const result = await abortedResult.promise;
    assert.equal(result.aborted, true);
    assert.equal(result.paused, false);
    assert.equal(result.error, '최대 실행 시간을 초과했습니다.');
    assert.deepEqual(closed, ['active-timeout']);

    assert.equal((await client.queryAction({ ...query, runId: 'idle-timeout' })).success, true);
    client.endRun('idle-timeout', { outcome: LIMIT_OUTCOME.TIME });
    assert.equal((await client.queryAction({ ...query, runId: 'next-run' })).success, true);
    assert.deepEqual(closed, ['active-timeout', 'idle-timeout']);
  } finally {
    client.ws?.close();
    await closeAllSessions();
    await new Promise((resolve) => bridge.server.close(resolve));
    resetSessionFactory();
  }
});

test('local actions suspend and renew the owning conversation idle timer', { timeout: process.platform === 'win32' ? 20000 : 15000 }, async (t) => {
  const dir = isolateTempDir();
  const bridge = await startBridge(0);
  const client = new BridgeClient({ port: bridge.port, token: bridge.token });
  const closed = [];
  setSessionFactory((msg) => ({
    ...msg,
    async start() {},
    async ask() { return { action: { action: 'snapshot' } }; },
    async close() { closed.push(msg.runId); },
  }));
  try {
    await client.connect();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const query = { ...page, backend: 'agy', scope: 'local-read', runId: 'local-idle', conversationId: 'local-thread' };
    assert.equal((await client.queryAction(query)).success, true);
    const ws = [...wss.clients].find((socket) => sessions.get(socket)?.runId === query.runId);
    assert.ok(ws);
    let readStarted;
    let releaseRead;
    const readdir = fs.promises.readdir;
    t.mock.method(fs.promises, 'readdir', async (...args) => {
      readStarted.resolve();
      await releaseRead.promise;
      return readdir(...args);
    });
    for (const conversationId of [query.conversationId, undefined]) {
      readStarted = Promise.withResolvers();
      releaseRead = Promise.withResolvers();
      t.mock.timers.tick(SESSION_IDLE_LIMIT_MS - 1);
      const action = client.runLocalAction({ action: 'list_dir', path: dir }, query.scope, query.runId, { conversationId });
      try {
        await Promise.race([readStarted.promise, action]);
        t.mock.timers.tick(1);
      } finally {
        releaseRead.resolve();
      }
      assert.equal((await action).success, true);
      await enqueueMessage(ws, () => {});
      assert.deepEqual(closed, []);
    }
    t.mock.timers.tick(SESSION_IDLE_LIMIT_MS - 1);
    await enqueueMessage(ws, () => {});
    assert.deepEqual(closed, []);
    t.mock.timers.tick(1);
    await enqueueMessage(ws, () => {});
    assert.deepEqual(closed, [query.runId]);
  } finally {
    client.ws?.close();
    await closeAllSessions();
    await new Promise((resolve) => bridge.server.close(resolve));
    resetSessionFactory();
  }
});

test('isolated done candidates keep run resources until completion or cancellation', { timeout: 5000 }, async (t) => {
  const logPath = path.join(isolateTempDir(), 'dev.jsonl');
  const previous = Object.fromEntries(['AGY_BRIDGE_DEV', 'AGY_BRIDGE_DEV_LOG', 'AGY_BRIDGE_DEV_RAW'].map((key) => [key, process.env[key]]));
  process.env.AGY_BRIDGE_DEV = '1';
  process.env.AGY_BRIDGE_DEV_LOG = logPath;
  delete process.env.AGY_BRIDGE_DEV_RAW;
  resetDevLog();
  const open = fs.promises.open;
  const writeStarted = Promise.withResolvers();
  const releaseWrite = Promise.withResolvers();
  t.mock.method(fs.promises, 'open', async (file, flags, ...args) => {
    if (file === logPath && flags === 'a') {
      writeStarted.resolve();
      await releaseWrite.promise;
    }
    return open(file, flags, ...args);
  });
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetDevLog();
  });
  const bridge = await startBridge(0);
  const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/`, wsAuth(bridge.token));
  const image = { mimeType: 'image/png', data: 'AAAA' };
  const resultSchema = { fields: { count: { type: 'number', required: true } } };
  const previousAnswer = 'There are 37 items.';
  const correctedAnswer = '{"count":37}';
  const resultSchemaError = validateStructuredAnswer(previousAnswer, resultSchema).reason;
  const requests = [];
  const sessions = [];
  const closes = [];
  const correctionStarted = Promise.withResolvers();
  setSessionFactory((msg, options) => {
    const session = new CliSession({ ...msg, ...options }, {
      supportsImages: true,
      createTransport: () => ({
        async request(prompt, { images, signal }) {
          requests.push({ session, prompt, images });
          if (!prompt.includes('Format correction only')) {
            if (msg.runId === 'reanchor') session.turns = REANCHOR_TURN_LIMIT - 1;
            return { text: JSON.stringify({ action: 'done', message: previousAnswer }) };
          }
          if (msg.runId === 'cancel') {
            await new Promise((_, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), { once: true });
              correctionStarted.resolve();
            });
          }
          if (prompt.includes(previousAnswer)) {
            return { text: JSON.stringify({ action: 'done', message: correctedAnswer }) };
          }
          throw new Error('Missing previous answer');
        },
        async close() { closes.push(session); },
      }),
    }, {});
    sessions.push(session);
    return session;
  });
  const endRun = (runId, outcome) => new Promise((resolve) => {
    const receive = (data) => {
      const msg = JSON.parse(data);
      if (msg.type !== 'end_run_ack' || msg.runId !== runId) return;
      ws.off('message', receive);
      resolve();
    };
    ws.on('message', receive);
    ws.send(JSON.stringify({ type: 'end_run', runId, outcome }));
  });

  try {
    await once(ws, 'open');
    const serverWs = [...wss.clients].at(-1);
    for (const runId of ['reuse', 'reanchor', 'cancel']) {
      const context = { runId, backend: 'claude', scope: 'local-read', resultSchema };
      const query = (id, fields) => reply(ws, { type: 'query_action', id, ...buildQueryActionPayload({ ...context, ...fields }) });
      const first = await query('initial', { ...page, attachments: [image] });
      assert.equal(first.action.message, previousAnswer);
      const original = requests.at(-1);
      assert.deepEqual(original.images, [image]);
      assert.deepEqual(runImagesFor(serverWs, runId), [image]);
      assert.ok(!closes.includes(original.session));

      const correction = query('correction', {
        ...page, lastResults: [{ detail: 'Large previous page result' }],
        resultSchemaError: runId === 'reuse' ? undefined : resultSchemaError,
        resultSchemaPreviousAnswer: previousAnswer,
      });
      if (runId === 'cancel') {
        await correctionStarted.promise;
        const ended = endRun(runId, 'stopped');
        assert.equal((await correction).aborted, true);
        await ended;
      } else {
        assert.equal((await correction).action.message, correctedAnswer);
        assert.deepEqual(runImagesFor(serverWs, runId), [image]);
        await endRun(runId, 'done');
      }
      const corrected = requests.at(-1);
      assert.equal(corrected.session !== original.session, runId === 'reanchor');
      assert.ok(corrected.prompt.includes(previousAnswer));
      if (runId !== 'reuse') assert.ok(corrected.prompt.includes(resultSchemaError));
      assert.ok(corrected.prompt.includes(JSON.stringify(resultSchema)));
      assert.doesNotMatch(corrected.prompt, /A product page|Large previous page result/);
      assert.equal(corrected.images, undefined);
      assert.deepEqual(runImagesFor(serverWs, runId), []);
      assert.ok(closes.includes(corrected.session));
    }
    assert.equal(sessions.length, 4);
    await writeStarted.promise;
    assert.equal(fs.existsSync(logPath), false);
    releaseWrite.resolve();
    await flushDevLog();
    const events = fs.readFileSync(logPath, 'utf8').trim().split(/\n/).map((line) => JSON.parse(line));
    assert.deepEqual(
      events.filter((event) => event.kind === 'query.start' && event.runId === 'reuse').map((event) => event.data.phase),
      ['action', 'correction'],
    );
  } finally {
    releaseWrite.resolve();
    ws.terminate();
    await flushDevLog();
    await closeAllSessions();
    await new Promise((resolve) => bridge.server.close(resolve));
    resetSessionFactory();
  }
});

test('the bridge stops retrying and reviving at the reported token budget', { timeout: 5000 }, async () => {
  isolateTempDir();
  const bridge = await startBridge(0);
  const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/`, wsAuth(bridge.token));
  let launches = 0;
  let responses = [];
  let requests = 0;
  setSessionFactory((msg) => new CliSession(msg, {
    createTransport() {
      launches += 1;
      return {
        async request() {
          requests += 1;
          const response = responses.shift();
          assert.ok(response, 'unexpected model request');
          if (response instanceof Error) throw response;
          return response;
        },
        async close() {},
      };
    },
  }, {}));
  const invalid = { text: 'not JSON', usage: { totalTokens: 10 } };
  const ended = Object.assign(new Error('connection lost'), { code: 'sessionEnded', usage: { totalTokens: 10 } });
  const done = { text: '{"action":"done","message":"complete"}', usage: { totalTokens: 8 } };
  const query = (id, remainingTokenBudget) => reply(ws, {
    ...buildQueryActionPayload({ ...page, runId: id, backend: 'codex', goal: 'Read the page', remainingTokenBudget }),
    type: 'query_action', id,
  });
  try {
    await once(ws, 'open');
    for (const [id, failure] of [['invalid', invalid], ['ended', ended]]) {
      const before = { launches, requests };
      responses = [failure, done];
      const blocked = await query(id, 10);
      assert.equal(blocked.success, false);
      assert.equal(blocked.budgetExhausted, true);
      assert.equal(blocked.usage.totalTokens, 10);
      assert.equal(launches - before.launches, 1);
      assert.equal(requests - before.requests, 1);
    }

    responses = [invalid, done];
    const retried = await query('retry', 11);
    assert.equal(retried.success, true);
    assert.equal(retried.action.message, 'complete');
    assert.equal(retried.usage.totalTokens, 18);

    responses = [ended, { text: 'not JSON' }, invalid, done];
    const before = requests;
    const revived = await query('revive', 20);
    assert.equal(revived.success, false);
    assert.equal(revived.budgetExhausted, true);
    assert.equal(revived.usage.incomplete, true);
    assert.equal(requests - before, 3);
  } finally {
    ws.terminate();
    await closeAllSessions();
    await new Promise((resolve) => bridge.server.close(resolve));
    resetSessionFactory();
  }
});

test('CliSession classifies rate-limit errors narrowly without overriding explicit error codes', async () => {
  const cases = [
    { err: new Error('billing 페이지를 수정했습니다'), expected: 'AGENT_REQUEST_FAILED' },
    { err: new Error('billing limit reached'), expected: 'AGENT_RATE_LIMIT' },
    { err: new Error('HTTP 429: Too Many Requests'), expected: 'AGENT_RATE_LIMIT' },
    { err: Object.assign(new Error('billing limit reached'), { code: 'notLoggedIn' }), expected: 'AGENT_NOT_LOGGED_IN' },
  ];

  for (const { err, expected } of cases) {
    const session = new CliSession({ backend: 'codex' }, {
      supportsImages: true,
      createTransport() {
        return {
          async request() {
            throw err;
          },
          async close() {},
        };
      },
    }, {});
    await session.start();
    try {
      await assert.rejects(
        session.sendTurn([{ text: 'test' }], undefined, undefined, {}, {}, {}),
        (caught) => {
          assert.equal(caught.code, expected);
          return true;
        },
      );
    } finally {
      await session.close();
    }
  }
});


test('CliSession preserves cleanup failures during a pause instead of reporting a normal pause', async () => {
  const controller = new AbortController();
  const session = new CliSession({ backend: 'codex' }, {
    supportsImages: true,
    createTransport() {
      return {
        async request() {
          controller.abort(PAUSE_ABORT_REASON);
          throw Object.assign(new Error('CLI process exit could not be confirmed.'), { code: 'cliCleanupFailed' });
        },
        async close() {},
      };
    },
  }, {});
  await session.start();
  try {
    await assert.rejects(session.sendTurn([{ text: 'test' }], controller.signal, undefined, {}, {}, {}), { code: 'AGENT_CLEANUP_FAILED' });
    assert.equal(session.dead, true);
  } finally {
    await session.close();
  }
});
