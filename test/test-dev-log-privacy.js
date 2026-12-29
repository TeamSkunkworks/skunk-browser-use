import childProcess, { spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import timersPromises from 'node:timers/promises';
import { WebSocket } from 'ws';
import { CliSession } from '../bridge/backends/agent-backends.js';
import { AgySession, logRejected } from '../bridge/backends/agy-session.js';
import { MESSAGE_CONTRACT_ID } from '../bridge/build-identity.js';
import {
  classifySupportError,
  devLog,
  devLogRawFilePath,
  effectiveDevLogFilePath,
  flushDevLog,
  isDevRawMode,
  resetDevLog,
  setDevLogPermissionRestrictorForTests,
  setDevLogWindowsRawWriterForTests,
  setDevLogOwnerSidForTests,
  setDevLogOwnerUidForTests,
  supportErrorType,
} from '../bridge/core/dev-log.js';
import { enqueueSupportWrite, flushSupportWrites } from '../bridge/core/dev-log-support-writer.js';
import { foldPath, sameFile, sameSupportLogFile } from '../bridge/core/dev-log-files.js';
import { rotateRawLogIfNeeded } from '../bridge/core/dev-log-raw-file.js';
import { summarize } from '../scripts/summarize-dev-log.js';
import { acquireWindowsPsLock, wsAuth } from './test-helpers.js';

let releaseWindowsPsLock = () => {};
before(async () => {
  releaseWindowsPsLock = await acquireWindowsPsLock();
});
after(() => {
  releaseWindowsPsLock();
});

const SECRET = 'SECRET_VALUE_9917';

function lines(file) {
  return fs.readFileSync(file, 'utf8').trim().split(/\n/).filter(Boolean).map((line) => JSON.parse(line));
}
function fileText(file) {
  return fs.existsSync(file) && fs.statSync(file).isFile() ? fs.readFileSync(file, 'utf8') : '';
}

test('support logs preserve unknown ordinals and only infer omitted ones', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-ordinals-'));
  const file = path.join(dir, 'support.jsonl');
  t.after(() => {
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_LOG: file };
  const values = [null, '', ' ', false, true, [], 0, '2', undefined];
  for (const value of values) {
    devLog('log step 3 attempt 3', '', { step: value, attempt: value, toConsole: false }, env);
  }
  await flushDevLog();
  const events = lines(file);
  for (const key of ['step', 'attempt']) {
    assert.deepEqual(events.map((event) => event[key]), [null, null, null, null, null, null, 0, 2, 3]);
  }
});

test('a written format correction retries with a correction-only prompt and logs both attempts as corrections', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-correction-'));
  const file = path.join(dir, 'support.jsonl');
  t.mock.method(console, 'log', () => {});
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_LOG: file, AGY_BRIDGE_DEV_RAW: '' };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const session = new AgySession({ agyPath: 'agy' });
  session.proc = {};
  const prompts = [];
  session.sendTurn = async (parts, _signal, onWritten) => {
    prompts.push(parts.map((part) => part.text).join('\n'));
    onWritten();
    return { event: 'result', result: { response: prompts.length === 1 ? 'not JSON' : '{"action":"done","message":"ok"}' } };
  };
  const result = await session.ask({ requestId: 'correction-test', resultSchemaPreviousAnswer: 'previous answer' });
  assert.equal(result.attempt, 2);
  assert.equal(result.action.message, 'ok');
  assert.match(prompts[0], /previous answer/);
  assert.match(prompts[1], /with "goalAchieved":true and the corrected "message"/);
  assert.doesNotMatch(prompts[1], /previous answer/);
  await flushDevLog();
  assert.deepEqual(lines(file).filter((event) => event.kind === 'query.attempt').map((event) => event.data.phase), ['correction', 'correction']);
});

function rawSibling(support) {
  return support.toLowerCase().endsWith('.jsonl')
    ? `${support.slice(0, -'.jsonl'.length)}.raw.jsonl`
    : `${support}.raw.jsonl`;
}

function supportSibling(support) {
  return support.toLowerCase().endsWith('.jsonl')
    ? `${support.slice(0, -'.jsonl'.length)}.support.jsonl`
    : `${support}.support.jsonl`;
}

function trySymlink(target, linkPath, type) {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    if (['EPERM', 'ENOTSUP', 'EACCES', 'EINVAL'].includes(err.code)) return false;
    throw err;
  }
}

function aceRows(file) {
  const listed = spawnSync('icacls', [file], { encoding: 'utf8', windowsHide: true });
  assert.equal(listed.status, 0, listed.stderr || listed.stdout);
  const lines = listed.stdout.split(/\r?\n/);
  const prefix = `${file} `;
  assert.equal(lines[0].startsWith(prefix), true, lines[0]);
  const rows = [lines[0].slice(prefix.length)];
  for (const line of lines.slice(1)) {
    if (/^\s+\S/.test(line)) rows.push(line.trim());
    else break;
  }
  return rows.map((row) => {
    const split = row.lastIndexOf(':(');
    assert.ok(split > 0, row);
    return { principal: row.slice(0, split), flags: row.slice(split + 1) };
  });
}

function daclSddl(file) {
  const aclFile = path.join(os.tmpdir(), `acl-test-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
  const saved = spawnSync('icacls', [file, '/save', aclFile, '/Q'], { encoding: 'utf8', windowsHide: true });
  assert.equal(saved.status, 0, saved.stderr || saved.stdout);
  try {
    const text = fs.readFileSync(aclFile, 'utf16le').replace(/^\uFEFF/, '');
    const sddl = text.split(/\r?\n/).map((line) => line.trim()).find((line) => /^D:[A-Z]*\(/.test(line));
    assert.ok(sddl);
    return sddl;
  } finally {
    fs.rmSync(aclFile, { force: true });
  }
}

function assertOwnerOnly(file) {
  if (process.platform === 'win32') {
    const username = os.userInfo().username.toLowerCase();
    const aces = aceRows(file);
    assert.ok(aces.some((ace) => {
      const key = ace.principal.toLowerCase();
      return key === username || key.endsWith(`\\${username}`);
    }));
    for (const ace of aces) {
      const key = ace.principal.toLowerCase();
      const allowed = key === 'system'
        || key === 'nt authority\\system'
        || key === 's-1-5-18'
        || key === username
        || key.endsWith(`\\${username}`);
      assert.equal(allowed, true, ace.principal);
      assert.equal(ace.flags.includes('(I)'), false, ace.flags);
    }
    return;
  }
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
}

test('support error types do not echo the message', () => {
  assert.equal(classifySupportError(`No JSON object found in response: ${SECRET}`), 'invalid_json');
  assert.equal(classifySupportError(`JSON parsing failed: ${SECRET}`), 'invalid_json');
  assert.equal(classifySupportError('Action "fly" is not allowed. Allowed actions are: click'), 'action_not_allowed');
  assert.equal(classifySupportError('Failed to get valid action from agy after 3 attempts. Last error: password'), 'invalid_action');
  assert.equal(classifySupportError(SECRET), '');
  assert.equal(supportErrorType(Object.assign(new Error(SECRET), { code: 'AGENT_SESSION_TIMEOUT' })), 'agent_session_timeout');
  assert.equal(supportErrorType(Object.assign(new Error(SECRET), { budgetExhausted: true })), 'budget');
  assert.equal(supportErrorType(Object.assign(new Error(SECRET), { code: SECRET })), 'unclassified');
  assert.equal(supportErrorType(Object.assign(new Error(SECRET), { code: 'ENOENT' })), 'unclassified');
  assert.equal(supportErrorType(Object.assign(new Error(SECRET), { code: 'not_a_real_code' })), 'unclassified');
  assert.equal(supportErrorType(new Error(`page said ${SECRET}`)), 'unclassified');
  for (const value of [
    classifySupportError(SECRET),
    supportErrorType(Object.assign(new Error(SECRET), { code: SECRET })),
    supportErrorType(new Error(SECRET)),
  ]) {
    assert.equal(value.toLowerCase().includes(SECRET.toLowerCase()), false);
  }
});

test('default dev log keeps latency, tokens, error type, and version, and drops goals, bodies, private URL parts, and input values', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-support-'));
  const logPath = path.join(dir, 'dev.jsonl');
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_LOG: logPath };
  const logged = [];
  const customerPath = '/customers/customer-fixture-42/documents/report';
  const pageUrl = `https://user:pass@example.com:8443${customerPath}?token=${SECRET}#frag`;
  const original = console.log;
  console.log = (...args) => logged.push(args.join(' '));
  resetDevLog();
  try {
    devLog('agy stdin (goal)', `Goal: "${SECRET}"`, { kind: 'stdin.goal', step: 1, runId: 'run-1', toConsole: false }, env);
    devLog('agy stdin (observation)', `URL: ${pageUrl}\nBODY ${SECRET}`, {
      kind: 'stdin.observation', step: 1, runId: 'run-1', toConsole: false,
    }, env);
    devLog('agy reasoning', `think ${SECRET}`, { kind: 'reasoning', step: 1, runId: 'run-1', tokens: 9, toConsole: false }, env);
    devLog('agy action', JSON.stringify({ action: 'type', text: SECRET }), {
      kind: 'action',
      step: 1,
      attempt: 1,
      runId: 'run-1',
      model: 'resolved-model',
      effort: 'medium',
      scope: 'browser',
      usageUnit: 'per-turn',
      usage: { inputTokens: 4, uncachedInputTokens: 2, outputTokens: 1, thinkingTokens: 9, cacheReadTokens: 1, cacheWriteTokens: 1, totalInputTokens: 4, totalTokens: 14 },
      timings: { sessionMs: 30, modelMs: 12 },
      data: {
        action: 'batch',
        actions: [
          { action: 'type', ref: 4, text: SECRET, reason: `because ${SECRET}` },
          { action: 'shell', command: `echo ${SECRET}`, timeoutMs: 1000 },
          { action: 'navigate', url: pageUrl },
          { action: 'navigate', url: `data:text/plain,${SECRET}` },
          { action: 'navigate', url: `//user:pass@example.com/${SECRET}` },
        ],
      },
    }, env);
    devLog('agy rejected', `No JSON object found in response: ${SECRET}\n{"raw":"${SECRET}"}`, {
      kind: 'rejected',
      step: 1,
      attempt: 1,
      runId: 'run-1',
      data: { reason: `No JSON object found in response: ${SECRET}`, raw: SECRET },
    }, env);
    devLog({ kind: 'error', step: 2, runId: `goal ${SECRET}`, toConsole: false, errorType: SECRET }, `page said ${SECRET}`, {
      usage: { totalTokens: 2 },
      usageUnit: SECRET,
      timings: { modelMs: 5 },
    }, env);
    devLog('visible', SECRET, { kind: 'stdin.goal', step: 3, runId: 'run-1' }, env);

    await flushDevLog();
    const events = lines(logPath);
    const serialized = JSON.stringify(events);
    assert.equal(serialized.includes(SECRET), false);
    assert.equal(serialized.toLowerCase().includes(SECRET.toLowerCase()), false);
    assert.equal(serialized.includes(customerPath), false);
    assert.equal(serialized.includes('customer-fixture-42'), false);
    assert.equal(serialized.includes('user:pass'), false);
    assert.equal(serialized.includes('token='), false);
    assert.equal(serialized.includes('#frag'), false);
    assert.equal(serialized.includes('data:text'), false);
    assert.equal(fs.existsSync(`${logPath.replace(/\.jsonl$/, '.raw.jsonl')}`), false);

    const action = events.find((event) => event.kind === 'action');
    assert.equal(action.data.action, 'batch');
    assert.deepEqual(action.data.actions[0], { action: 'type', ref: 4 });
    assert.deepEqual(action.data.actions[1], { action: 'shell', timeoutMs: 1000 });
    assert.deepEqual(action.data.actions[2], { action: 'navigate', url: 'https://example.com:8443' });
    assert.deepEqual(action.data.actions[3], { action: 'navigate' });
    assert.deepEqual(action.data.actions[4], { action: 'navigate' });
    assert.equal(action.model, 'resolved-model');
    assert.equal(action.usage.uncachedInputTokens, 2);
    assert.equal(action.usage.cacheWriteTokens, 1);
    assert.equal(action.usage.totalInputTokens, 4);
    assert.equal(action.usage.totalTokens, 14);
    assert.equal(action.usageUnit, 'per-turn');
    assert.equal(action.timings.modelMs, 12);
    assert.match(action.versions.bridge, /^[a-f0-9]{12}$/);
    assert.equal(action.versions.contract, MESSAGE_CONTRACT_ID);
    assert.match(action.versions.extensionSource, /^[a-f0-9]{12}$/);
    assert.equal('extension' in action.versions, false);
    assert.equal(action.versions.node, process.version);
    assert.equal('text' in action, false);

    const reasoning = events.find((event) => event.kind === 'reasoning');
    assert.equal(reasoning.tokens, 9);
    assert.equal('text' in reasoning, false);

    const rejected = events.find((event) => event.kind === 'rejected');
    assert.equal(rejected.errorType, 'invalid_json');
    assert.deepEqual(rejected.data, { responseChars: SECRET.length, hasCodeFence: false });

    const error = events.find((event) => event.kind === 'error');
    assert.equal(error.errorType, 'unclassified');
    assert.equal(error.runId, null);
    assert.equal(error.usage.totalTokens, 2);
    assert.equal(error.usageUnit, undefined);
    assert.equal(error.timings.modelMs, 5);

    assert.deepEqual(logged, ['[Bridge][dev] agy action', '[Bridge][dev] agy rejected', '[Bridge][dev] visible']);
  } finally {
    console.log = original;
    fs.rmSync(dir, { recursive: true, force: true });
    resetDevLog();
  }
});

test('non-AGY log entries use their backend name without changing the caller context', (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const env = { AGY_BRIDGE_DEV: '1' };
  const context = Object.freeze({ backend: 'codex' });
  devLog('codex action (step 3, attempt 2)', '', context, env);
  devLog({ ...context, kind: 'rejected', step: 3, attempt: 2 }, '', undefined, env);
  assert.deepEqual(log.mock.calls.map(({ arguments: args }) => args[0]), [
    '[Bridge][dev] codex action (step 3, attempt 2)',
    '[Bridge][dev] codex rejected (step 3, attempt 2)',
  ]);
});

test('support query attempts keep submission status and allowlisted diagnostics without raw values', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-attempt-support-'));
  const logPath = path.join(dir, 'dev.jsonl');
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_LOG: logPath };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  resetDevLog();
  try {
    const attempt = (data, usage = { totalTokens: 9 }) => devLog('fixture', SECRET, {
      requestId: 'query-1', kind: 'query.attempt', data, step: 2, attempt: 1, runId: 'run-1',
      backend: 'codex', model: 'gpt-5.4', usage, toConsole: false,
    }, env);
    attempt({ revives: 0, success: false, phase: 'plan', errorType: 'plan_invalid', reason: SECRET, raw: SECRET });
    attempt({ revives: 1, success: false, phase: 'bogus', submitted: false, errorType: SECRET });
    attempt({ revives: 2, success: true, phase: 'action', submitted: SECRET, errorType: 'invalid_json' });
    for (const reason of [`No JSON object found in response: ${SECRET}`, `JSON parsing failed: ${SECRET}`]) {
      logRejected({ step: 2, attempt: 1, requestId: 'query-1' }, reason, SECRET, 'run-1');
    }
    await flushDevLog();

    const text = fileText(logPath);
    assert.equal(text.includes(SECRET), false);
    const events = lines(logPath);
    const attempts = events.filter((event) => event.kind === 'query.attempt');
    assert.deepEqual(attempts.map((event) => event.requestId), ['query-1', 'query-1', 'query-1']);
    assert.deepEqual(attempts.map((event) => event.step), [2, 2, 2]);
    assert.deepEqual(attempts[0].data, { phase: 'plan', revives: 0, success: false, errorType: 'plan_invalid' });
    assert.deepEqual(attempts[1].data, { revives: 1, success: false, submitted: false });
    assert.deepEqual(attempts[2].data, { phase: 'action', revives: 2, success: true });
    const rejected = events.filter((event) => event.kind === 'rejected');
    const data = { responseChars: SECRET.length, hasCodeFence: false };
    assert.deepEqual(rejected.map(({ requestId, errorType, data }) => ({ requestId, errorType, data })), [
      { requestId: 'query-1', errorType: 'invalid_json', data },
      { requestId: 'query-1', errorType: 'invalid_json', data },
    ]);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    resetDevLog();
  }
});

test('CLI prompt and reasoning logs preserve request IDs and token presence without exposing support text', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-reasoning-'));
  const logPath = path.join(dir, 'dev.jsonl');
  const env = {
    AGY_BRIDGE_DEV: '1',
    AGY_BRIDGE_DEV_LOG: logPath,
    AGY_BRIDGE_DEV_RAW: '1',
    AGY_BRIDGE_DEV_RAW_LOG: path.join(dir, 'reasoning.raw.jsonl'),
    AGY_BRIDGE_DEV_LOG_MAX_BYTES: '',
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  const replies = [
    { reasoning: SECRET, usage: { inputTokens: 4 } },
    { reasoning: SECRET, usage: { thinkingTokens: 0 } },
    { usage: { thinkingTokens: 9 } },
    { usage: { thinkingTokens: 0 } },
    { usage: { inputTokens: 4 } },
  ];
  const session = new CliSession({ backend: 'claude', runId: 'run' }, {
    createTransport: () => ({
      async request() {
        return { structuredOutput: { action: 'scroll', direction: 'down' }, ...replies.shift() };
      },
      async close() {},
    }),
  }, {});
  t.mock.method(console, 'log', () => {});
  Object.assign(process.env, env);
  resetDevLog();
  if (process.platform === 'win32') {
    setDevLogWindowsRawWriterForTests(async (file, serialized) => {
      if (serialized) fs.appendFileSync(file, serialized);
    });
  }
  try {
    await session.start();
    for (let step = 1; step <= 5; step++) {
      const parts = [{ kind: 'observation', text: `${SECRET}-${step}` }];
      if (step === 1) parts.unshift({ kind: 'preamble', text: SECRET });
      if (step === 2) parts.unshift({ kind: 'goal', text: SECRET });
      if (step === 3) parts.push({ kind: 'retry', text: SECRET });
      await session.exchange(parts, undefined, undefined, { step, attempt: 1, requestId: `request-${step}` });
    }
    await flushDevLog();

    const supportEvents = lines(logPath);
    const prompts = supportEvents.filter((entry) => entry.kind.startsWith('stdin.'));
    assert.deepEqual(prompts.map(({ step, kind, requestId }) => [step, kind, requestId]), [
      [1, 'stdin.preamble', 'request-1'], [1, 'stdin.observation', 'request-1'],
      [2, 'stdin.goal', 'request-2'], [2, 'stdin.observation', 'request-2'],
      [3, 'stdin.observation', 'request-3'], [3, 'stdin.retry', 'request-3'],
      [4, 'stdin.observation', 'request-4'], [5, 'stdin.observation', 'request-5'],
    ]);
    assert.doesNotMatch(JSON.stringify(prompts), new RegExp(SECRET));
    const support = supportEvents.filter((entry) => entry.kind === 'reasoning');
    assert.deepEqual(support.map(({ step }) => step), [1, 2, 3]);
    assert.deepEqual(support.map(({ requestId }) => requestId), ['request-1', 'request-2', 'request-3']);
    assert.equal('tokens' in support[0], false);
    assert.equal(support[1].tokens, 0);
    assert.equal(support[2].tokens, 9);
    assert.equal(support[2].streamed, false);
    assert.doesNotMatch(JSON.stringify(support), new RegExp(SECRET));
    assert.ok(support.every((entry) => !('text' in entry)));

    const rawEvents = lines(env.AGY_BRIDGE_DEV_RAW_LOG);
    const rawPrompts = rawEvents.filter((entry) => entry.kind.startsWith('stdin.'));
    assert.deepEqual(rawPrompts.map(({ requestId }) => requestId), prompts.map(({ requestId }) => requestId));
    const raw = rawEvents.filter((entry) => entry.kind === 'reasoning');
    assert.deepEqual(raw.map(({ text }) => text), [SECRET, SECRET, '']);
    assert.deepEqual(raw.map(({ requestId }) => requestId), ['request-1', 'request-2', 'request-3']);
    assert.equal('tokens' in raw[0], false);
    assert.equal(raw[1].tokens, 0);
    assert.equal(raw[2].tokens, 9);
    assert.equal(raw[2].streamed, false);

    await t.test('a direct turn preserves its request ID without separate attempt metadata', async () => {
      replies.push({ reasoning: SECRET });
      await session.turn({ step: 6, requestId: 'direct-turn', url: 'https://example.com/' });
      await flushDevLog();

      const events = lines(logPath).filter(({ step }) => step === 6);
      assert.deepEqual(events.map(({ kind, requestId, attempt }) => [kind, requestId, attempt]), [
        ['stdin.preamble', 'direct-turn', 1],
        ['stdin.observation', 'direct-turn', 1],
        ['reasoning', 'direct-turn', 1],
      ]);
    });

    await t.test('a direct retry preserves its own request ID without separate attempt metadata', async () => {
      replies.push({ reasoning: SECRET });
      await session.retry({ previousError: 'Invalid action', step: 7, requestId: 'direct-retry' });
      await flushDevLog();

      for (const file of [logPath, env.AGY_BRIDGE_DEV_RAW_LOG]) {
        const events = lines(file).filter(({ step }) => step === 7);
        assert.deepEqual(events.map(({ kind, requestId, attempt }) => [kind, requestId, attempt]), [
          ['stdin.retry', 'direct-retry', 1],
          ['reasoning', 'direct-retry', 1],
        ]);
      }
    });
  } finally {
    await session.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    resetDevLog();
  }
});

test('raw log keeps the full navigation URL while the support log keeps only the origin', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-navigation-'));
  const logPath = path.join(dir, 'dev.jsonl');
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_LOG: logPath, AGY_BRIDGE_DEV_RAW: '1' };
  const data = { action: 'navigate', url: 'https://example.com/customers/customer-fixture-42?view=full#report' };
  resetDevLog();
  if (process.platform === 'win32') {
    setDevLogWindowsRawWriterForTests(async (file, serialized) => {
      if (serialized) fs.appendFileSync(file, serialized);
    });
  }
  try {
    devLog({ kind: 'action', data, toConsole: false }, '', undefined, env);
    await flushDevLog();
    assert.deepEqual(lines(logPath)[0].data, { action: 'navigate', url: 'https://example.com' });
    assert.deepEqual(lines(devLogRawFilePath(env))[0].data, data);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    resetDevLog();
  }
});

test('raw text is opt-in, separated from the support file, and restricted on the file and its rotation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-raw-'));
  const logPath = path.join(dir, 'dev.jsonl');
  const env = {
    AGY_BRIDGE_DEV: '1',
    AGY_BRIDGE_DEV_LOG: logPath,
    AGY_BRIDGE_DEV_RAW: '1',
    AGY_BRIDGE_DEV_RAW_LOG: logPath,
    AGY_BRIDGE_DEV_LOG_MAX_BYTES: '400',
  };
  resetDevLog();
  try {
    assert.equal(isDevRawMode(env), true);
    assert.equal(devLogRawFilePath(env), logPath.replace(/\.jsonl$/, '.raw.jsonl'));
    for (let step = 1; step <= 4; step += 1) {
      devLog({ kind: 'stdin.goal', step, runId: 'run', toConsole: false }, `${SECRET}-${'x'.repeat(180)}`, undefined, env);
    }
    const rawPath = devLogRawFilePath(env);
    await flushDevLog();
    const support = JSON.stringify(lines(logPath));
    const raw = fs.readFileSync(rawPath, 'utf8');
    assert.equal(support.includes(SECRET), false);
    assert.match(raw, new RegExp(SECRET));
    assert.equal(fs.existsSync(`${rawPath}.1`), true);
    assert.match(fs.readFileSync(`${rawPath}.1`, 'utf8'), new RegExp(SECRET));
    assertOwnerOnly(rawPath);
    assertOwnerOnly(`${rawPath}.1`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    resetDevLog();
  }
});

test('raw mode without dev mode does not create a log file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-off-'));
  const logPath = path.join(dir, 'dev.jsonl');
  resetDevLog();
  try {
    devLog({ kind: 'stdin.goal', toConsole: false }, SECRET, undefined, {
      AGY_BRIDGE_DEV_RAW: '1',
      AGY_BRIDGE_DEV_LOG: logPath,
      AGY_BRIDGE_DEV_RAW_LOG: logPath,
    });
    await flushDevLog();
    assert.equal(fs.existsSync(logPath), false);
    assert.equal(fs.existsSync(logPath.replace(/\.jsonl$/, '.raw.jsonl')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    resetDevLog();
  }
});

test('raw log aliases of the support file are separated instead of appended', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-alias-'));
  resetDevLog();
  try {
    if (process.platform === 'win32') {
      const support = path.join(dir, 'case', 'dev.jsonl');
      fs.mkdirSync(path.dirname(support), { recursive: true });
      const alias = `${support.slice(0, 1).toLowerCase()}${support.slice(1).toUpperCase()}`;
      const env = {
        AGY_BRIDGE_DEV: '1',
        AGY_BRIDGE_DEV_LOG: support,
        AGY_BRIDGE_DEV_RAW: '1',
        AGY_BRIDGE_DEV_RAW_LOG: alias,
      };
      assert.equal(devLogRawFilePath(env), rawSibling(support));
      devLog({ kind: 'stdin.goal', step: 1, runId: 'run', toConsole: false }, SECRET, undefined, env);
      await flushDevLog();
      assert.equal(fileText(support).includes(SECRET), false);
      assert.equal(fileText(alias).includes(SECRET), false);
      assert.match(fileText(rawSibling(support)), new RegExp(SECRET));
      assert.notEqual(fs.statSync(support, { bigint: true }).ino, fs.statSync(rawSibling(support), { bigint: true }).ino);
    }

    const hardDir = path.join(dir, 'hard');
    fs.mkdirSync(hardDir);
    const hardSupport = path.join(hardDir, 'dev.jsonl');
    const hardAlias = path.join(hardDir, 'alias.jsonl');
    fs.writeFileSync(hardSupport, '');
    fs.linkSync(hardSupport, hardAlias);
    const hardEnv = {
      AGY_BRIDGE_DEV: '1',
      AGY_BRIDGE_DEV_LOG: hardSupport,
      AGY_BRIDGE_DEV_RAW: '1',
      AGY_BRIDGE_DEV_RAW_LOG: hardAlias,
    };
    assert.equal(devLogRawFilePath(hardEnv), rawSibling(hardSupport));
    devLog({ kind: 'stdin.goal', step: 1, runId: 'run', toConsole: false }, SECRET, undefined, hardEnv);
    await flushDevLog();
    assert.equal(fileText(hardSupport).includes(SECRET), false);
    assert.match(fileText(rawSibling(hardSupport)), new RegExp(SECRET));
    assert.notEqual(fs.statSync(hardSupport, { bigint: true }).ino, fs.statSync(rawSibling(hardSupport), { bigint: true }).ino);

    const linkDir = path.join(dir, 'link');
    fs.mkdirSync(linkDir);
    const linkSupport = path.join(linkDir, 'dev.jsonl');
    const linkAlias = path.join(linkDir, 'alias.jsonl');
    if (trySymlink('dev.jsonl', linkAlias, 'file')) {
      const linkEnv = {
        AGY_BRIDGE_DEV: '1',
        AGY_BRIDGE_DEV_LOG: linkSupport,
        AGY_BRIDGE_DEV_RAW: '1',
        AGY_BRIDGE_DEV_RAW_LOG: linkAlias,
      };
      assert.equal(devLogRawFilePath(linkEnv), rawSibling(linkSupport));
      devLog({ kind: 'stdin.goal', step: 1, runId: 'run', toConsole: false }, SECRET, undefined, linkEnv);
      await flushDevLog();
      assert.equal(fileText(linkSupport).includes(SECRET), false);
      assert.equal(fileText(linkAlias).includes(SECRET), false);
      assert.match(fileText(rawSibling(linkSupport)), new RegExp(SECRET));
    }

    const logs = path.join(dir, 'dirlink', 'logs');
    fs.mkdirSync(logs, { recursive: true });
    const dirSupport = path.join(logs, 'dev.jsonl');
    const aliasDir = path.join(dir, 'dirlink', 'alias');
    if (trySymlink(logs, aliasDir, 'dir')) {
      const via = path.join(aliasDir, 'dev.jsonl');
      const dirEnv = {
        AGY_BRIDGE_DEV: '1',
        AGY_BRIDGE_DEV_LOG: dirSupport,
        AGY_BRIDGE_DEV_RAW: '1',
        AGY_BRIDGE_DEV_RAW_LOG: via,
      };
      assert.equal(devLogRawFilePath(dirEnv), rawSibling(dirSupport));
      if (process.platform === 'win32') {
        const caseEnv = { ...dirEnv, AGY_BRIDGE_DEV_RAW_LOG: path.join(aliasDir, 'DEV.JSONL') };
        assert.equal(devLogRawFilePath(caseEnv), rawSibling(dirSupport));
      }
      devLog({ kind: 'stdin.goal', step: 1, runId: 'run', toConsole: false }, SECRET, undefined, dirEnv);
      await flushDevLog();
      assert.equal(fileText(dirSupport).includes(SECRET), false);
      assert.equal(fileText(via).includes(SECRET), false);
      assert.match(fileText(rawSibling(dirSupport)), new RegExp(SECRET));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    resetDevLog();
  }
});

test('raw log path does not collide with the support log rotation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-rotation-collision-'));
  const support = path.join(dir, 'dev.jsonl');
  const rotatedSupport = `${support}.1`;
  const raw = rawSibling(support);
  const env = {
    AGY_BRIDGE_DEV: '1',
    AGY_BRIDGE_DEV_LOG: support,
    AGY_BRIDGE_DEV_RAW: '1',
    AGY_BRIDGE_DEV_RAW_LOG: rotatedSupport,
    AGY_BRIDGE_DEV_LOG_MAX_BYTES: '1',
  };
  resetDevLog();
  try {
    fs.writeFileSync(support, `${JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', runId: 'safe-support-marker', step: 0, attempt: 0, kind: 'error' })}\n`);
    devLog({ kind: 'stdin.goal', step: 1, runId: 'run', toConsole: false }, SECRET, undefined, env);
    await flushDevLog();
    assert.match(fileText(rotatedSupport), /safe-support-marker/);
    assert.equal(fileText(rotatedSupport).includes(SECRET), false);
    assert.equal(fileText(support).includes(SECRET), false);
    assert.match(fileText(raw), new RegExp(SECRET));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    resetDevLog();
  }
});

test('raw log rotation path does not overwrite the support log', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-raw-rotation-collision-'));
  const rawBase = path.join(dir, 'dev.log');
  const support = `${rawBase}.1`;
  const separatedRaw = rawSibling(support);
  const env = {
    AGY_BRIDGE_DEV: '1',
    AGY_BRIDGE_DEV_LOG: support,
    AGY_BRIDGE_DEV_RAW: '1',
    AGY_BRIDGE_DEV_RAW_LOG: rawBase,
    AGY_BRIDGE_DEV_LOG_MAX_BYTES: '1',
  };
  resetDevLog();
  try {
    assert.equal(devLogRawFilePath(env), separatedRaw);
    devLog({ kind: 'stdin.goal', step: 1, runId: 'run', toConsole: false }, `${SECRET}-first`, undefined, env);
    devLog({ kind: 'stdin.goal', step: 2, runId: 'run', toConsole: false }, `${SECRET}-second`, undefined, env);
    await flushDevLog();
    assert.equal(fs.existsSync(rawBase), false);
    assert.equal(fileText(support).includes(SECRET), false);
    assert.equal(fileText(`${support}.1`).includes(SECRET), false);
    assert.match(fileText(`${separatedRaw}.1`), new RegExp(`${SECRET}-first`));
    assert.match(fileText(separatedRaw), new RegExp(`${SECRET}-second`));
    assertOwnerOnly(separatedRaw);
    assertOwnerOnly(`${separatedRaw}.1`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    resetDevLog();
  }
});

test('raw log is skipped when its rotation path aliases the support log or support rotation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-raw-rotation-alias-'));
  const support = path.join(dir, 'dev.jsonl');
  const sibling = rawSibling(support);
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  resetDevLog();
  try {
    fs.writeFileSync(support, '');
    fs.linkSync(support, `${sibling}.1`);
    const env = {
      AGY_BRIDGE_DEV: '1',
      AGY_BRIDGE_DEV_LOG: support,
      AGY_BRIDGE_DEV_RAW: '1',
      AGY_BRIDGE_DEV_RAW_LOG: sibling,
    };
    assert.equal(devLogRawFilePath(env), '');
    devLog({ kind: 'stdin.goal', step: 1, runId: 'run', toConsole: false }, SECRET, undefined, env);
    await flushDevLog();
    assert.equal(fileText(support).includes(SECRET), false);
    assert.match(warnings.join('\n'), /Skipping raw log/);
  } finally {
    console.warn = original;
    fs.rmSync(dir, { recursive: true, force: true });
    resetDevLog();
  }
});

test('raw log is skipped when the separated path is still the support file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-same-'));
  const support = path.join(dir, 'dev.jsonl');
  const sibling = rawSibling(support);
  fs.writeFileSync(support, '');
  fs.linkSync(support, sibling);
  const env = {
    AGY_BRIDGE_DEV: '1',
    AGY_BRIDGE_DEV_LOG: support,
    AGY_BRIDGE_DEV_RAW: '1',
    AGY_BRIDGE_DEV_RAW_LOG: sibling,
  };
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  resetDevLog();
  try {
    assert.equal(devLogRawFilePath(env), '');
    devLog({ kind: 'stdin.goal', step: 1, runId: 'run', toConsole: false }, SECRET, undefined, env);
    await flushDevLog();
    assert.equal(fileText(support).includes(SECRET), false);
    assert.match(warnings.join('\n'), /Skipping raw log/);
  } finally {
    console.warn = original;
    fs.rmSync(dir, { recursive: true, force: true });
    resetDevLog();
  }
});

for (const maxBytes of ['80', '4096']) {
  test(`POSIX skips raw writes to a shared inode with an open reader (limit ${maxBytes})`, { skip: process.platform === 'win32' }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-posix-reader-'));
    const rawPath = path.join(dir, 'raw.jsonl');
    const supportPath = path.join(dir, 'support.jsonl');
    const env = {
      AGY_BRIDGE_DEV: '1',
      AGY_BRIDGE_DEV_LOG: supportPath,
      AGY_BRIDGE_DEV_RAW: '1',
      AGY_BRIDGE_DEV_RAW_LOG: rawPath,
      AGY_BRIDGE_DEV_LOG_MAX_BYTES: maxBytes,
    };
    resetDevLog();
    let reader;
    try {
      fs.writeFileSync(rawPath, 'previous\n');
      fs.chmodSync(rawPath, 0o644);
      fs.writeFileSync(`${rawPath}.1`, 'backup\n', { mode: 0o600 });
      reader = fs.openSync(rawPath, 'r');

      for (let step = 1; step <= 2; step += 1) {
        devLog({ kind: 'stdin.goal', step, toConsole: false }, SECRET, undefined, env);
      }

      await flushDevLog();
      assert.equal(fs.readFileSync(reader, 'utf8'), 'previous\n');
      assert.equal(fileText(rawPath), 'previous\n');
      assert.equal(fs.statSync(rawPath).mode & 0o777, 0o644);
      assert.equal(fileText(`${rawPath}.1`), 'backup\n');
      assert.ok(lines(supportPath).some((entry) => entry.kind === 'stdin.goal'));
      assert.equal(fileText(supportPath).includes(SECRET), false);
    } finally {
      if (reader !== undefined) fs.closeSync(reader);
      resetDevLog();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('POSIX skips raw writes when an existing file was chmodded to 0600 while a reader FD is open', { skip: process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-posix-chmod-reader-'));
  const rawPath = path.join(dir, 'raw.jsonl');
  const supportPath = path.join(dir, 'support.jsonl');
  const env = {
    AGY_BRIDGE_DEV: '1',
    AGY_BRIDGE_DEV_LOG: supportPath,
    AGY_BRIDGE_DEV_RAW: '1',
    AGY_BRIDGE_DEV_RAW_LOG: rawPath,
    AGY_BRIDGE_DEV_LOG_MAX_BYTES: '80',
  };
  resetDevLog();
  let reader;
  try {
    fs.writeFileSync(rawPath, 'previous\n');
    fs.chmodSync(rawPath, 0o644);
    reader = fs.openSync(rawPath, 'r');
    fs.chmodSync(rawPath, 0o600);

    for (let step = 1; step <= 2; step += 1) {
      devLog({ kind: 'stdin.goal', step, toConsole: false }, SECRET, undefined, env);
    }

    await flushDevLog();
    assert.equal(fs.readFileSync(reader, 'utf8'), 'previous\n');
    assert.equal(fileText(rawPath), 'previous\n');
    assert.ok(lines(supportPath).some((entry) => entry.kind === 'stdin.goal'));
    assert.equal(fileText(supportPath).includes(SECRET), false);
  } finally {
    if (reader !== undefined) fs.closeSync(reader);
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('raw bytes are skipped when owner restriction fails and a later success still restricts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-acl-'));
  const logPath = path.join(dir, 'dev.jsonl');
  const rawPath = path.join(dir, 'dev.raw.jsonl');
  const env = {
    AGY_BRIDGE_DEV: '1',
    AGY_BRIDGE_DEV_LOG: logPath,
    AGY_BRIDGE_DEV_RAW: '1',
    AGY_BRIDGE_DEV_RAW_LOG: rawPath,
  };
  const seen = [];
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  resetDevLog();
  setDevLogPermissionRestrictorForTests((file) => {
    const content = fs.readFileSync(file, 'utf8');
    if (seen.length < 3) assert.equal(content.includes(SECRET), false);
    seen.push(content);
    if (seen.length < 3) throw new Error('icacls failed');
  });
  try {
    devLog({ kind: 'stdin.goal', step: 1, runId: 'run', toConsole: false }, SECRET, undefined, env);
    devLog({ kind: 'stdin.goal', step: 2, runId: 'run', toConsole: false }, SECRET, undefined, env);
    await flushDevLog();
    assert.equal(fileText(rawPath).includes(SECRET), false);
    assert.equal(fileText(logPath).includes(SECRET), false);
    assert.equal(seen.length, 2);
    assert.match(warnings.join('\n'), /Failed to restrict dev log permissions/);

    devLog({ kind: 'stdin.goal', step: 3, runId: 'run', toConsole: false }, SECRET, undefined, env);
    await flushDevLog();
    assert.equal(seen.length, 3);
    assert.match(fileText(rawPath), new RegExp(SECRET));
    assertOwnerOnly(rawPath);

    devLog({ kind: 'stdin.goal', step: 4, runId: 'run', toConsole: false }, `${SECRET}-again`, undefined, env);
    await flushDevLog();
    assert.equal(seen.length, 4);
    assert.match(fileText(rawPath), new RegExp(`${SECRET}-again`));
    assertOwnerOnly(rawPath);
  } finally {
    console.warn = original;
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('raw rotation preserves both files when the source restriction fails', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-rotate-acl-'));
  const logPath = path.join(dir, 'dev.jsonl');
  const rawPath = path.join(dir, 'dev.raw.jsonl');
  const env = {
    AGY_BRIDGE_DEV: '1',
    AGY_BRIDGE_DEV_LOG: logPath,
    AGY_BRIDGE_DEV_RAW: '1',
    AGY_BRIDGE_DEV_RAW_LOG: rawPath,
    AGY_BRIDGE_DEV_LOG_MAX_BYTES: '80',
  };
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  resetDevLog();
  try {
    devLog({ kind: 'stdin.goal', step: 1, runId: 'run', toConsole: false }, 'old-marker', undefined, env);
    await flushDevLog();
    assert.match(fileText(rawPath), /old-marker/);
    fs.writeFileSync(`${rawPath}.1`, 'previous-rotation');
    setDevLogPermissionRestrictorForTests((file) => {
      if (file === rawPath) throw new Error('ACL verification failed');
    });
    devLog({ kind: 'stdin.goal', step: 2, runId: 'run', toConsole: false }, `${'n'.repeat(240)}-NEWSECRET`, undefined, env);
    await flushDevLog();
    assert.equal(fileText(rawPath).includes('NEWSECRET'), false);
    assert.match(fileText(rawPath), /old-marker/);
    assert.equal(fileText(`${rawPath}.1`), 'previous-rotation');
    assert.match(warnings.join('\n'), /Failed to restrict dev log permissions/);
    assertOwnerOnly(rawPath);
  } finally {
    console.warn = original;
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Windows creates raw logs with a private DACL even under a shared parent', { skip: process.platform !== 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-shared-parent-'));
  const rawPath = path.join(dir, 'raw.jsonl');
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_RAW: '1', AGY_BRIDGE_DEV_RAW_LOG: rawPath };
  resetDevLog();
  try {
    const granted = spawnSync('icacls', [dir, '/grant', '*S-1-1-0:(OI)(CI)R'], { encoding: 'utf8', windowsHide: true });
    assert.equal(granted.status, 0, granted.stderr || granted.stdout);
    const control = path.join(dir, 'control');
    fs.writeFileSync(control, '');
    assert.match(daclSddl(control), /;;;WD\)/);
    const firstDacls = [];
    setDevLogPermissionRestrictorForTests((file) => firstDacls.push(daclSddl(file)));
    devLog({ kind: 'stdin.goal', toConsole: false }, SECRET, undefined, env);
    await flushDevLog();
    assert.equal(firstDacls.length, 1);
    assert.match(firstDacls[0], /^D:P/);
    assert.doesNotMatch(firstDacls[0], /;;;WD\)/);
    assert.match(fileText(rawPath), new RegExp(SECRET));
    assertOwnerOnly(rawPath);
  } finally {
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function setFileOwnerToCurrentUser(file) {
  const whoami = spawnSync('whoami', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true });
  assert.equal(whoami.status, 0, whoami.stderr || whoami.stdout);
  const sid = whoami.stdout.trim().split(',').pop().replace(/^"|"$/g, '');
  spawnSync('icacls', [file, '/setowner', `*${sid}`], { encoding: 'utf8', windowsHide: true });
}

test('Windows skips a swapped raw destination while an existing reader still holds it open', { skip: process.platform !== 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-held-reader-'));
  const rawPath = path.join(dir, 'raw.jsonl');
  const replacement = path.join(dir, 'replacement.jsonl');
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_RAW: '1', AGY_BRIDGE_DEV_RAW_LOG: rawPath };
  resetDevLog();
  try {
    fs.writeFileSync(replacement, 'previous\n');
    setFileOwnerToCurrentUser(replacement);
    const granted = spawnSync('icacls', [replacement, '/grant', '*S-1-1-0:R'], { encoding: 'utf8', windowsHide: true });
    assert.equal(granted.status, 0, granted.stderr || granted.stdout);
    const reader = fs.openSync(replacement, 'r');
    const swapped = [];
    try {
      setDevLogPermissionRestrictorForTests((file) => {
        fs.renameSync(file, `${file}.saved`);
        fs.renameSync(replacement, file);
        swapped.push(file);
      });
      devLog({ kind: 'stdin.goal', toConsole: false }, SECRET, undefined, env);
    await flushDevLog();
    assert.deepEqual(swapped, [rawPath]);
      assert.equal(fs.readFileSync(reader, 'utf8'), 'previous\n');
      assert.match(daclSddl(rawPath), /;;;WD\)/);
    } finally {
      fs.closeSync(reader);
    }
    setDevLogPermissionRestrictorForTests(null);
    devLog({ kind: 'stdin.goal', toConsole: false }, SECRET, undefined, env);
    await flushDevLog();
    assert.match(fileText(rawPath), new RegExp(SECRET));
    assertOwnerOnly(rawPath);
  } finally {
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Windows does not append to a raw log that granted foreign ACL changes', { skip: process.platform !== 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-foreign-acl-'));
  const rawPath = path.join(dir, 'raw.jsonl');
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_RAW: '1', AGY_BRIDGE_DEV_RAW_LOG: rawPath };
  resetDevLog();
  try {
    fs.writeFileSync(rawPath, 'previous\n');
    const granted = spawnSync('icacls', [rawPath, '/grant', '*S-1-1-0:(WDAC)'], { encoding: 'utf8', windowsHide: true });
    assert.equal(granted.status, 0, granted.stderr || granted.stdout);
    devLog({ kind: 'stdin.goal', toConsole: false }, SECRET, undefined, env);
    await flushDevLog();
    assert.equal(fileText(rawPath), 'previous\n');
  } finally {
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('raw log removes an existing explicit Everyone ACE before writing', { skip: process.platform !== 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-everyone-'));
  const logPath = path.join(dir, 'dev.jsonl');
  const rawPath = path.join(dir, 'dev.raw.jsonl');
  fs.writeFileSync(rawPath, 'previous\n');
  setFileOwnerToCurrentUser(rawPath);
  const granted = spawnSync('icacls', [rawPath, '/grant', '*S-1-1-0:R'], { encoding: 'utf8', windowsHide: true });
  assert.equal(granted.status, 0, granted.stderr || granted.stdout);
  assert.match(daclSddl(rawPath), /;;;WD\)/);
  resetDevLog();
  try {
    devLog({ kind: 'stdin.goal', step: 1, runId: 'run', toConsole: false }, SECRET, undefined, {
      AGY_BRIDGE_DEV: '1',
      AGY_BRIDGE_DEV_LOG: logPath,
      AGY_BRIDGE_DEV_RAW: '1',
      AGY_BRIDGE_DEV_RAW_LOG: rawPath,
    });
    devLog({ kind: 'stdin.goal', step: 2, runId: 'run', toConsole: false }, `${SECRET}-again`, undefined, {
      AGY_BRIDGE_DEV: '1',
      AGY_BRIDGE_DEV_LOG: logPath,
      AGY_BRIDGE_DEV_RAW: '1',
      AGY_BRIDGE_DEV_RAW_LOG: rawPath,
    });
    await flushDevLog();
    assert.match(fileText(rawPath), new RegExp(SECRET));
    assert.match(fileText(rawPath), new RegExp(`${SECRET}-again`));
    assert.equal(fileText(logPath).includes(SECRET), false);
    const sddl = daclSddl(rawPath);
    assert.doesNotMatch(sddl, /;;;WD\)/);
    assert.doesNotMatch(sddl, /;ID;/);
    assert.match(sddl, /;;;SY\)/);
    assert.equal(aceRows(rawPath).some((ace) => /everyone/i.test(ace.principal) || ace.principal.toUpperCase() === 'S-1-1-0'), false);
    assertOwnerOnly(rawPath);
  } finally {
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('raw logging skips an existing file with a foreign owner SID', { skip: process.platform !== 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-foreign-owner-'));
  const logPath = path.join(dir, 'dev.jsonl');
  const rawPath = path.join(dir, 'dev.raw.jsonl');
  fs.writeFileSync(rawPath, 'previous\n');
  const warnings = [];
  const original = console.warn;
  resetDevLog();
  setDevLogOwnerSidForTests((file) => {
    assert.equal(file, rawPath);
    return 'S-1-5-32-545';
  });
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    devLog({ kind: 'stdin.goal', step: 1, runId: 'run', toConsole: false }, SECRET, undefined, {
      AGY_BRIDGE_DEV: '1',
      AGY_BRIDGE_DEV_LOG: logPath,
      AGY_BRIDGE_DEV_RAW: '1',
      AGY_BRIDGE_DEV_RAW_LOG: rawPath,
    });
    await flushDevLog();
    assert.equal(fileText(rawPath), 'previous\n');
    assert.equal(fileText(logPath).includes(SECRET), false);
    assert.match(warnings.join('\n'), /Failed to restrict dev log permissions/);
  } finally {
    console.warn = original;
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('raw logging skips an existing file with a foreign owner UID', { skip: process.platform === 'win32' || typeof process.getuid !== 'function' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-foreign-owner-'));
  const logPath = path.join(dir, 'dev.jsonl');
  const rawPath = path.join(dir, 'dev.raw.jsonl');
  fs.writeFileSync(rawPath, 'previous\n');
  const originalMode = fs.statSync(rawPath).mode & 0o777;
  const warnings = [];
  const original = console.warn;
  resetDevLog();
  setDevLogOwnerUidForTests((file) => {
    assert.equal(file, rawPath);
    return process.getuid() + 1;
  });
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    devLog({ kind: 'stdin.goal', step: 1, runId: 'run', toConsole: false }, SECRET, undefined, {
      AGY_BRIDGE_DEV: '1',
      AGY_BRIDGE_DEV_LOG: logPath,
      AGY_BRIDGE_DEV_RAW: '1',
      AGY_BRIDGE_DEV_RAW_LOG: rawPath,
    });
    await flushDevLog();
    assert.equal(fileText(rawPath), 'previous\n');
    assert.equal(fs.statSync(rawPath).mode & 0o777, originalMode);
    assert.equal(fileText(logPath).includes(SECRET), false);
    assert.match(warnings.join('\n'), /Failed to restrict dev log permissions/);
  } finally {
    console.warn = original;
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('raw logging skips directories and directory symlinks without changing them', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-non-file-'));
  const logPath = path.join(dir, 'dev.jsonl');
  const rawDirectory = path.join(dir, 'raw-directory');
  const linkTarget = path.join(dir, 'directory-target');
  const directoryLink = path.join(dir, 'raw-directory-link');
  fs.mkdirSync(rawDirectory);
  fs.mkdirSync(linkTarget);
  const rawDirectoryMode = fs.statSync(rawDirectory).mode & 0o777;
  const linkTargetMode = fs.statSync(linkTarget).mode & 0o777;
  const env = {
    AGY_BRIDGE_DEV: '1',
    AGY_BRIDGE_DEV_LOG: logPath,
    AGY_BRIDGE_DEV_RAW: '1',
    AGY_BRIDGE_DEV_RAW_LOG: rawDirectory,
  };
  const restrictionAttempts = [];
  resetDevLog();
  setDevLogPermissionRestrictorForTests((file) => restrictionAttempts.push(file));
  try {
    devLog({ kind: 'stdin.goal', step: 1, runId: 'run', toConsole: false }, SECRET, undefined, env);
    await flushDevLog();
    assert.equal(fs.statSync(rawDirectory).isDirectory(), true);
    assert.equal(fs.statSync(rawDirectory).mode & 0o777, rawDirectoryMode);
    assert.deepEqual(fs.readdirSync(rawDirectory), []);

    if (trySymlink(linkTarget, directoryLink, process.platform === 'win32' ? 'junction' : 'dir')) {
      const linkEnv = { ...env, AGY_BRIDGE_DEV_RAW_LOG: directoryLink };
      devLog({ kind: 'stdin.goal', step: 2, runId: 'run', toConsole: false }, SECRET, undefined, linkEnv);
    await flushDevLog();
    assert.equal(fs.lstatSync(directoryLink).isSymbolicLink(), true);
      assert.equal(fs.statSync(linkTarget).isDirectory(), true);
      assert.equal(fs.statSync(linkTarget).mode & 0o777, linkTargetMode);
      assert.deepEqual(fs.readdirSync(linkTarget), []);
    }

    assert.deepEqual(restrictionAttempts, []);
    assert.equal(fileText(logPath).includes(SECRET), false);
  } finally {
    resetDevLog();
    if (process.platform !== 'win32') {
      fs.chmodSync(rawDirectory, rawDirectoryMode);
      fs.chmodSync(linkTarget, linkTargetMode);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('raw logging does not append through a path replaced with the support log', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-path-race-'));
  const supportPath = path.join(dir, 'dev.jsonl');
  const rawPath = path.join(dir, 'dev.raw.jsonl');
  const movedRawPath = path.join(dir, 'moved.raw.jsonl');
  const env = {
    AGY_BRIDGE_DEV: '1',
    AGY_BRIDGE_DEV_LOG: supportPath,
    AGY_BRIDGE_DEV_RAW: '1',
    AGY_BRIDGE_DEV_RAW_LOG: rawPath,
  };
  let replaced = false;
  resetDevLog();
  setDevLogPermissionRestrictorForTests((file) => {
    if (file !== rawPath || replaced) return;
    replaced = true;
    fs.renameSync(rawPath, movedRawPath);
    fs.linkSync(supportPath, rawPath);
  });
  try {
    devLog({ kind: 'stdin.goal', step: 1, runId: 'run', toConsole: false }, SECRET, undefined, env);
    await flushDevLog();
    assert.equal(replaced, true);
    assert.equal(fs.existsSync(movedRawPath), true);
    const supportIdentity = fs.statSync(supportPath, { bigint: true });
    const replacementIdentity = fs.statSync(rawPath, { bigint: true });
    assert.equal(replacementIdentity.dev, supportIdentity.dev);
    assert.equal(replacementIdentity.ino, supportIdentity.ino);
    assert.equal(fileText(supportPath).includes(SECRET), false);
    assert.equal(fileText(rawPath).includes(SECRET), false);
    if (process.platform !== 'win32') {
      assert.match(fileText(movedRawPath), new RegExp(SECRET));
      assert.equal(fs.statSync(movedRawPath).mode & 0o077, 0);
    }
  } finally {
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a stalled raw writer is still pending when devLog returns and flushes in order', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-queue-order-'));
  const rawPath = path.join(dir, 'raw.jsonl');
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_RAW: '1', AGY_BRIDGE_DEV_RAW_LOG: rawPath };
  const { promise: gate, resolve: release } = Promise.withResolvers();
  let entered = 0;
  resetDevLog();
  setDevLogWindowsRawWriterForTests(async (file, serialized) => {
    entered += 1;
    await gate;
    if (serialized) fs.appendFileSync(file, serialized);
  });
  try {
    devLog({ kind: 'stdin.goal', step: 1, toConsole: false }, 'queued-first', undefined, env);
    devLog({ kind: 'stdin.goal', step: 2, toConsole: false }, 'queued-second', undefined, env);
    assert.equal(entered, 1);
    assert.equal(fs.existsSync(rawPath) && fs.readFileSync(rawPath, 'utf8').includes('queued-first'), false);
    release();
    await flushDevLog();
    const text = fs.readFileSync(rawPath, 'utf8');
    const first = text.indexOf('queued-first');
    const second = text.indexOf('queued-second');
    assert.ok(first >= 0);
    assert.ok(second > first);
  } finally {
    release();
    await flushDevLog();
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a stalled raw writer drops queued lines past 32 and warns', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-queue-cap-'));
  const rawPath = path.join(dir, 'raw.jsonl');
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_RAW: '1', AGY_BRIDGE_DEV_RAW_LOG: rawPath };
  const { promise: gate, resolve: release } = Promise.withResolvers();
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  const batches = [];
  resetDevLog();
  setDevLogWindowsRawWriterForTests(async (file, serialized) => {
    await gate;
    if (serialized) {
      fs.appendFileSync(file, serialized);
      batches.push(serialized.trim().split('\n').map((line) => JSON.parse(line).step));
    }
  });
  try {
    for (let step = 1; step <= 40; step += 1) {
      devLog({ kind: 'stdin.goal', step, toConsole: false }, `cap-line-${step}`, undefined, env);
    }
    assert.match(warnings.join('\n'), /Failed to write dev log/);
    release();
    await flushDevLog();
    assert.match(warnings.join('\n'), /Dropped 8 dev log lines while the write queue was full/);
    assert.deepEqual(batches, [[1], Array.from({ length: 31 }, (_, index) => index + 2)]);
    const text = fs.readFileSync(rawPath, 'utf8');
    assert.match(text, /cap-line-1\b/);
    assert.match(text, /cap-line-32\b/);
    assert.equal(text.includes('cap-line-33'), false);
    assert.equal(text.includes('cap-line-40'), false);
    assert.ok(text.indexOf('cap-line-1') < text.indexOf('cap-line-32'));
  } finally {
    release();
    await flushDevLog();
    console.warn = original;
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('raw mode checks a legacy rotation asynchronously before choosing isolated destinations', { timeout: 5000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-async-separation-'));
  const support = path.join(dir, 'dev.jsonl');
  const rotated = `${support}.1`;
  const separated = supportSibling(support);
  const cleanLine = '{"kind":"action"}\r\n';
  const legacy = cleanLine.repeat(4000) + `{"kind":"action","text":"${SECRET}"}`;
  fs.writeFileSync(rotated, legacy);
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_RAW: '1', AGY_BRIDGE_DEV_LOG: support, AGY_BRIDGE_DEV_RAW_LOG: separated };
  const scanStarted = Promise.withResolvers();
  const allowScan = Promise.withResolvers();
  const open = fs.promises.open;
  const readFileSync = fs.readFileSync;
  const wholeFileReads = [];
  t.mock.method(fs.promises, 'open', async (name, flags, ...args) => {
    if (name === rotated && typeof flags === 'number') {
      scanStarted.resolve();
      await allowScan.promise;
    }
    return open(name, flags, ...args);
  });
  t.mock.method(fs, 'readFileSync', (name, ...args) => {
    if (name === rotated) wholeFileReads.push(name);
    return readFileSync(name, ...args);
  });
  resetDevLog();
  setDevLogWindowsRawWriterForTests(async (file, serialized) => {
    if (serialized) fs.appendFileSync(file, serialized);
  });
  try {
    devLog({ kind: 'stdin.goal', step: 1, toConsole: false }, 'do not put this in support logs', undefined, env);
    await scanStarted.promise;
    assert.deepEqual(wholeFileReads, []);
    assert.equal(fs.existsSync(separated), false);
    allowScan.resolve();
    await flushDevLog();

    assert.equal(readFileSync(rotated, 'utf8'), legacy);
    assert.equal(fs.existsSync(support), false);
    assert.deepEqual(lines(separated).map(({ step, text }) => [step, text]), [[1, undefined]]);
    assert.deepEqual(wholeFileReads, []);
  } finally {
    allowScan.resolve();
    await flushDevLog();
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Windows raw batches wait for support writes and split when the support destination changes', { timeout: 5000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-batch-support-'));
  const support = path.join(dir, 'dev.jsonl');
  const sibling = supportSibling(support);
  const env = {
    AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_RAW: '1', AGY_BRIDGE_DEV_LOG: support,
    AGY_BRIDGE_DEV_RAW_LOG: path.join(dir, 'raw.jsonl'),
  };
  const rawStarted = Promise.withResolvers();
  const allowRaw = Promise.withResolvers();
  const supportStarted = Promise.withResolvers();
  const allowSupport = Promise.withResolvers();
  const open = fs.promises.open;
  let supportAppends = 0;
  t.mock.method(fs.promises, 'open', async (file, flags, ...args) => {
    if (file === support && flags === 'a' && ++supportAppends === 2) {
      supportStarted.resolve();
      await allowSupport.promise;
    }
    return open(file, flags, ...args);
  });

  const batches = [];
  resetDevLog();
  setDevLogWindowsRawWriterForTests(async (_file, serialized) => {
    const steps = serialized.trim().split('\n').map((line) => JSON.parse(line).step);
    const writtenSteps = [support, sibling].filter((file) => fs.existsSync(file))
      .flatMap((file) => lines(file).map(({ step }) => step));
    batches.push({ steps, writtenSteps });
    if (steps[0] === 1) {
      rawStarted.resolve();
      await allowRaw.promise;
    }
  });
  try {
    const log = (step) => devLog({ kind: 'stdin.goal', step, toConsole: false }, SECRET, undefined, env);
    log(1);
    await rawStarted.promise;
    for (const step of [2, 3, 4]) log(step);
    await supportStarted.promise;
    fs.writeFileSync(`${support}.1`, `{"kind":"stdin.goal","text":"${SECRET}"}\n`);
    allowRaw.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(batches.map(({ steps }) => steps), [[1]]);
    allowSupport.resolve();
    await flushDevLog();

    assert.deepEqual(batches.map(({ steps }) => steps), [[1], [2], [3, 4]]);
    for (const { steps, writtenSteps } of batches) {
      assert.ok(steps.every((step) => writtenSteps.includes(step)));
    }
    assert.deepEqual(lines(support).map(({ step }) => step), [1, 2]);
    assert.deepEqual(lines(sibling).map(({ step }) => step), [3, 4]);
  } finally {
    allowRaw.resolve();
    allowSupport.resolve();
    await flushDevLog();
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Windows raw batches stop at rotation and destination boundaries', { skip: process.platform !== 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-queue-rotation-'));
  const first = path.join(dir, 'a.jsonl');
  const second = path.join(dir, 'b.jsonl');
  const gate = Promise.withResolvers();
  const batches = [];
  resetDevLog();
  setDevLogWindowsRawWriterForTests(async (file, serialized) => {
    await gate.promise;
    if (!serialized) return;
    batches.push(serialized.trim().split('\n').map((line) => JSON.parse(line).step));
    fs.appendFileSync(file, serialized);
  });
  try {
    for (const [index, file] of [first, first, first, first, second, second, first].entries()) {
      devLog({ kind: 'stdin.goal', step: index + 1, toConsole: false }, 'x'.repeat(220), undefined, {
        AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_RAW: '1', AGY_BRIDGE_DEV_RAW_LOG: file, AGY_BRIDGE_DEV_LOG_MAX_BYTES: '750',
      });
    }
    gate.resolve();
    await flushDevLog();
    assert.deepEqual(batches, [[1], [2], [3, 4], [5, 6], [7]]);
    assert.deepEqual(lines(`${first}.1`).map(({ step }) => step), [3, 4]);
    assert.deepEqual(lines(first).map(({ step }) => step), [7]);
    assert.deepEqual(lines(second).map(({ step }) => step), [5, 6]);
    assert.equal(fs.existsSync(`${second}.1`), false);
  } finally {
    gate.resolve();
    await flushDevLog();
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Windows raw writer uses a system PowerShell fallback and drains after a timeout', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-writer-timeout-'));
  const rawPath = path.join(dir, 'raw.jsonl');
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_RAW: '1', AGY_BRIDGE_DEV_RAW_LOG: rawPath };
  const originalSystemRoot = process.env.SystemRoot;
  const originalWindir = process.env.windir;
  delete process.env.SystemRoot;
  process.env.windir = 'D:\\Windows';
  t.after(() => {
    if (originalSystemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = originalSystemRoot;
    if (originalWindir === undefined) delete process.env.windir;
    else process.env.windir = originalWindir;
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  resetDevLog();
  const warnings = t.mock.method(console, 'warn', () => {});
  const invocations = [];
  let kills = 0;
  t.mock.method(childProcess, 'spawn', (command, _args, options) => {
    const stalls = invocations.length === 0;
    invocations.push([command, options.env.SystemRoot]);
    const child = new EventEmitter();
    child.stderr = new PassThrough();
    child.stdin = new Writable({
      write(chunk, _encoding, done) {
        if (!stalls) fs.appendFileSync(options.env.AGY_RAW_FILE, chunk);
        done();
      },
    });
    child.stdin.once('finish', () => {
      if (!stalls) child.emit('close', 0);
    });
    child.kill = () => {
      kills += 1;
      child.emit('close', null);
      return true;
    };
    return child;
  });

  devLog({ kind: 'stdin.goal', step: 1, toConsole: false }, 'timed-out-entry', undefined, env);
  delete process.env.windir;
  devLog({ kind: 'stdin.goal', step: 2, toConsole: false }, 'entry-after-timeout', undefined, env);
  devLog({ kind: 'stdin.goal', step: 3, toConsole: false }, 'last-in-batch', undefined, env);
  t.mock.timers.tick(60_000);
  await flushDevLog();

  const executable = 'System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  assert.deepEqual(invocations, ['D:\\Windows', 'C:\\Windows'].map((root) => [`${root}\\${executable}`, root]));
  assert.equal(kills, 1);
  assert.match(warnings.mock.calls[0]?.arguments[0] ?? '', /Windows raw log writer timed out/);
  assert.deepEqual(lines(rawPath).map(({ step }) => step), [2, 3]);
});

test('preamble body is written again after the raw log rotates and stays out of the support log', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-preamble-rotate-'));
  const supportPath = path.join(dir, 'dev.jsonl');
  const rawPath = rawSibling(supportPath);
  const env = {
    AGY_BRIDGE_DEV: '1',
    AGY_BRIDGE_DEV_LOG: supportPath,
    AGY_BRIDGE_DEV_RAW: '1',
    AGY_BRIDGE_DEV_RAW_LOG: rawPath,
    AGY_BRIDGE_DEV_LOG_MAX_BYTES: '700',
  };
  const markerText = `PREAMBLE_BODY_${'p'.repeat(150)}`;
  let step = 0;
  const filler = async () => {
    step += 1;
    devLog({ kind: 'stdin.goal', step, runId: 'run', toConsole: false }, 'x'.repeat(200), undefined, env);
    await flushDevLog();
  };
  const fillUntil = async (condition) => {
    for (let count = 0; condition(); count += 1) {
      assert.ok(count < 20);
      await filler();
    }
  };
  const preamble = async () => {
    devLog({ kind: 'stdin.preamble', runId: 'run', toConsole: false }, markerText, undefined, env);
    await flushDevLog();
    return lines(rawPath).filter((entry) => entry.kind === 'stdin.preamble').at(-1);
  };
  resetDevLog();
  if (process.platform === 'win32') {
    setDevLogWindowsRawWriterForTests(async (file, serialized) => {
      if (serialized) fs.appendFileSync(file, serialized);
    });
  }
  try {
    const first = await preamble();
    assert.equal(first.text, markerText);
    assert.equal(first.omitted, undefined);
    const repeated = await preamble();
    assert.equal(repeated.omitted, true);
    assert.equal(repeated.text, undefined);

    await fillUntil(() => fileText(rawPath).includes(markerText));
    assert.equal(fileText(`${rawPath}.1`).includes(markerText), true);
    const afterRotation = await preamble();
    assert.equal(afterRotation.text, markerText);
    assert.equal(afterRotation.omitted, undefined);

    await fillUntil(() => fileText(`${rawPath}.1`).includes(markerText));
    const afterTwoRotations = await preamble();
    assert.equal(afterTwoRotations.text, markerText);
    assert.equal(afterTwoRotations.omitted, undefined);
    assert.equal(fileText(supportPath).includes(markerText), false);
  } finally {
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('preamble body is written again when the queued raw writer rejects the first write', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-preamble-reject-'));
  const supportPath = path.join(dir, 'dev.jsonl');
  const rawPath = path.join(dir, 'raw.jsonl');
  const env = {
    AGY_BRIDGE_DEV: '1',
    AGY_BRIDGE_DEV_LOG: supportPath,
    AGY_BRIDGE_DEV_RAW: '1',
    AGY_BRIDGE_DEV_RAW_LOG: rawPath,
  };
  const markerText = 'REJECTED_PREAMBLE_BODY';
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  let rejected = false;
  resetDevLog();
  setDevLogWindowsRawWriterForTests(async (file, serialized) => {
    if (!rejected) {
      rejected = true;
      throw new Error('raw writer rejected');
    }
    if (serialized) fs.appendFileSync(file, serialized);
  });
  try {
    const preamble = async () => {
      devLog({ kind: 'stdin.preamble', runId: 'run', toConsole: false }, markerText, undefined, env);
      await flushDevLog();
      if (!fs.existsSync(rawPath)) return undefined;
      return lines(rawPath).filter((entry) => entry.kind === 'stdin.preamble').at(-1);
    };
    await preamble();
    assert.equal(fileText(rawPath).includes(markerText), false);
    assert.match(warnings.join('\n'), /raw writer rejected/);

    const retried = await preamble();
    assert.equal(retried.text, markerText);
    assert.equal(retried.omitted, undefined);

    const repeated = await preamble();
    assert.equal(repeated.omitted, true);
    assert.equal(repeated.text, undefined);
    assert.equal(fileText(supportPath).includes(markerText), false);
  } finally {
    console.warn = original;
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('preamble body is written again when its queued raw write is dropped', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-preamble-drop-'));
  const rawPath = path.join(dir, 'raw.jsonl');
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_RAW: '1', AGY_BRIDGE_DEV_RAW_LOG: rawPath };
  const markerText = 'DROPPED_PREAMBLE_BODY';
  const { promise: gate, resolve: release } = Promise.withResolvers();
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  resetDevLog();
  setDevLogWindowsRawWriterForTests(async (file, serialized) => {
    await gate;
    if (serialized) fs.appendFileSync(file, serialized);
  });
  try {
    for (let step = 1; step <= 32; step += 1) {
      devLog({ kind: 'stdin.goal', step, toConsole: false }, `filler-${step}`, undefined, env);
    }
    devLog({ kind: 'stdin.preamble', toConsole: false }, markerText, undefined, env);
    assert.match(warnings.join('\n'), /dev log write queue is full/);
    release();
    await flushDevLog();
    assert.equal(fileText(rawPath).includes(markerText), false);

    devLog({ kind: 'stdin.preamble', toConsole: false }, markerText, undefined, env);
    await flushDevLog();
    const written = lines(rawPath).filter((entry) => entry.kind === 'stdin.preamble').at(-1);
    assert.equal(written.text, markerText);
    assert.equal(written.omitted, undefined);

    devLog({ kind: 'stdin.preamble', toConsole: false }, markerText, undefined, env);
    await flushDevLog();
    const repeated = lines(rawPath).filter((entry) => entry.kind === 'stdin.preamble').at(-1);
    assert.equal(repeated.omitted, true);
    assert.equal(repeated.text, undefined);
  } finally {
    release();
    await flushDevLog();
    console.warn = original;
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a support-only preamble does not count as preserved in the raw log', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-preamble-support-'));
  const supportPath = path.join(dir, 'dev.jsonl');
  const rawPath = rawSibling(supportPath);
  const supportEnv = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_LOG: supportPath };
  const rawEnv = { ...supportEnv, AGY_BRIDGE_DEV_RAW: '1', AGY_BRIDGE_DEV_RAW_LOG: rawPath };
  const markerText = 'SUPPORT_ONLY_PREAMBLE_BODY';
  resetDevLog();
  if (process.platform === 'win32') {
    setDevLogWindowsRawWriterForTests(async (file, serialized) => {
      if (serialized) fs.appendFileSync(file, serialized);
    });
  }
  try {
    devLog({ kind: 'stdin.preamble', runId: 'run', toConsole: false }, markerText, undefined, supportEnv);
    await flushDevLog();
    assert.equal(fileText(supportPath).includes(markerText), false);
    assert.equal(fs.existsSync(rawPath), false);

    devLog({ kind: 'stdin.preamble', runId: 'run', toConsole: false }, markerText, undefined, rawEnv);
    await flushDevLog();
    const written = lines(rawPath).filter((entry) => entry.kind === 'stdin.preamble').at(-1);
    assert.equal(written.text, markerText);
    assert.equal(written.omitted, undefined);

    devLog({ kind: 'stdin.preamble', runId: 'run', toConsole: false }, markerText, undefined, rawEnv);
    await flushDevLog();
    const repeated = lines(rawPath).filter((entry) => entry.kind === 'stdin.preamble').at(-1);
    assert.equal(repeated.omitted, true);
    assert.equal(repeated.text, undefined);
    assert.equal(fileText(supportPath).includes(markerText), false);
  } finally {
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('support log is separated from a legacy raw file and its rotation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-legacy-'));
  const logPath = path.join(dir, 'dev.log.jsonl');
  const separated = supportSibling(logPath);
  const oldSecret = 'OLD_RAW_SECRET_9917';
  const legacyMain = [
    JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', runId: 'old-run', step: 1, attempt: 1, kind: 'stdin.observation', text: `${oldSecret}-observation` }),
    JSON.stringify({ ts: '2026-01-01T00:00:01.000Z', runId: 'old-run', step: 1, attempt: 1, kind: 'action', data: { action: 'type', text: `${oldSecret}-action` } }),
    JSON.stringify({ ts: '2026-01-01T00:00:02.000Z', runId: 'old-run', step: 2, attempt: 1, kind: 'action', data: { action: 'navigate', url: `https://example.com/${oldSecret}-path?view=full` } }),
  ].join('\n') + '\n';
  const legacyRotated = `${JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', runId: 'old-run', step: 1, attempt: 1, kind: 'reasoning', text: `${oldSecret}-rotated` })}\n`;
  fs.writeFileSync(logPath, legacyMain);
  fs.writeFileSync(`${logPath}.1`, legacyRotated);
  const env = {
    AGY_BRIDGE_DEV: '1',
    AGY_BRIDGE_DEV_LOG: logPath,
    AGY_BRIDGE_DEV_LOG_MAX_BYTES: '400',
  };
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  resetDevLog();
  try {
    assert.equal(effectiveDevLogFilePath(env, { warn: false }), separated);
    assert.deepEqual(warnings, []);
    for (let step = 1; step <= 4; step += 1) {
      devLog({ kind: 'stdin.goal', step, runId: 'run', toConsole: false }, `${SECRET}-new-${'x'.repeat(180)}`, undefined, env);
    }
    await flushDevLog();
    assert.equal(fileText(logPath), legacyMain);
    assert.equal(fileText(`${logPath}.1`), legacyRotated);
    assert.equal(fileText(separated).includes(oldSecret), false);
    assert.equal(fileText(separated).includes(SECRET), false);
    assert.equal(fs.existsSync(`${separated}.1`), true);
    assert.equal(fileText(`${separated}.1`).includes(oldSecret), false);
    assert.equal(fileText(`${separated}.1`).includes(SECRET), false);
    assert.ok(lines(separated).length > 0);
    assert.ok(lines(separated).every((entry) => entry.versions && !('text' in entry)));
    assert.equal(warnings.filter((warning) => warning.includes('already contains raw-format entries')).length, 1);
    assert.match(warnings.join('\n'), /leaving the existing file unchanged/);
  } finally {
    console.warn = original;
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('support log is separated from a legacy action body without a text field', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-legacy-action-'));
  const logPath = path.join(dir, 'dev.log.jsonl');
  const separated = supportSibling(logPath);
  const oldSecret = 'OLD_ACTION_SECRET_9917';
  const legacyMain = `${JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', runId: 'old-run', step: 1, attempt: 1, kind: 'action', data: { action: 'navigate', url: `https://example.com/${oldSecret}/report?view=full` } })}\n`;
  fs.writeFileSync(logPath, legacyMain);
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_LOG: logPath };
  resetDevLog();
  try {
    devLog({ kind: 'stdin.goal', step: 1, runId: 'run', toConsole: false }, SECRET, undefined, env);
    await flushDevLog();
    assert.equal(fileText(logPath), legacyMain);
    assert.equal(fileText(separated).includes(oldSecret), false);
    assert.equal(fileText(separated).includes(SECRET), false);
    assert.equal(lines(separated).length, 1);
  } finally {
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('appending to an unterminated support log preserves JSONL and does not branch to .support.jsonl', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-unterminated-'));
  const logPath = path.join(dir, 'dev.jsonl');
  const separated = supportSibling(logPath);
  const existing = JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', kind: 'log' });
  fs.writeFileSync(logPath, existing);
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_LOG: logPath };
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  resetDevLog();
  try {
    devLog({ kind: 'stdin.goal', step: 1, runId: 'run-1', toConsole: false }, SECRET, undefined, env);
    await flushDevLog();
    const afterFirst = fileText(logPath);
    assert.equal(afterFirst.endsWith('\n'), true);
    assert.equal(afterFirst.split('\n').filter(Boolean).length, 2);
    assert.deepEqual(lines(logPath).map((entry) => entry.kind), ['log', 'stdin.goal']);
    assert.equal(fs.existsSync(separated), false);

    devLog({ kind: 'stdin.goal', step: 2, runId: 'run-1', toConsole: false }, SECRET, undefined, env);
    await flushDevLog();
    const afterSecond = fileText(logPath);
    assert.equal(afterSecond.endsWith('\n'), true);
    assert.equal(afterSecond.split('\n').filter(Boolean).length, 3);
    assert.deepEqual(lines(logPath).map((entry) => entry.kind), ['log', 'stdin.goal', 'stdin.goal']);
    assert.equal(fs.existsSync(separated), false);
    assert.deepEqual(warnings.filter((warning) => warning.includes('already contains raw-format entries')), []);
  } finally {
    console.warn = original;
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('support log rotates when the added newline exceeds the byte limit', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-unterminated-rotation-'));
  const logPath = path.join(dir, 'dev.jsonl');
  const existing = JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', kind: 'log' });
  const entry = { ts: '2026-01-01T00:00:01.000Z', kind: 'log' };
  const serialized = JSON.stringify(entry) + '\n';
  const maxBytes = Buffer.byteLength(existing) + Buffer.byteLength(serialized);
  t.after(() => {
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  fs.writeFileSync(logPath, existing);
  enqueueSupportWrite(logPath, entry, maxBytes);
  await flushSupportWrites();

  assert.equal(fileText(logPath + '.1'), existing);
  assert.equal(fileText(logPath), serialized);

  const terminated = path.join(dir, 'terminated.jsonl');
  fs.writeFileSync(terminated, existing + '\n');
  enqueueSupportWrite(terminated, entry, maxBytes + 1);
  await flushSupportWrites();

  assert.equal(fs.existsSync(terminated + '.1'), false);
  assert.equal(fileText(terminated), existing + '\n' + serialized);
});

test('support log is separated from a legacy batch action body', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-legacy-batch-'));
  const logPath = path.join(dir, 'dev.log.jsonl');
  const separated = supportSibling(logPath);
  const oldSecret = 'OLD_BATCH_SECRET_9917';
  const legacyMain = `${JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', runId: 'old-run', step: 1, attempt: 1, kind: 'action', data: { action: 'batch', actions: [{ action: 'type', text: oldSecret }] } })}\n`;
  fs.writeFileSync(logPath, legacyMain);
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_LOG: logPath };
  resetDevLog();
  try {
    devLog({ kind: 'stdin.goal', step: 1, runId: 'run', toConsole: false }, SECRET, undefined, env);
    await flushDevLog();
    assert.equal(fileText(logPath), legacyMain);
    assert.equal(fileText(separated).includes(oldSecret), false);
    assert.equal(lines(separated).length, 1);
  } finally {
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('support log is separated when only the rotated file contains raw entries', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-legacy-rotation-'));
  const logPath = path.join(dir, 'dev.log.jsonl');
  const separated = supportSibling(logPath);
  const oldSecret = 'OLD_ROTATED_SECRET_9917';
  const cleanMain = `${JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', runId: 'run', step: 1, attempt: 1, kind: 'stdin.goal', versions: { bridge: 'abc' } })}\n`;
  const legacyRotated = `${JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', runId: 'old-run', step: 1, attempt: 1, kind: 'stdin.observation', text: oldSecret })}\n`;
  fs.writeFileSync(logPath, cleanMain);
  fs.writeFileSync(`${logPath}.1`, legacyRotated);
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_LOG: logPath };
  resetDevLog();
  try {
    devLog({ kind: 'stdin.goal', step: 2, runId: 'run', toConsole: false }, SECRET, undefined, env);
    await flushDevLog();
    assert.equal(fileText(logPath), cleanMain);
    assert.equal(fileText(`${logPath}.1`), legacyRotated);
    assert.equal(fileText(separated).includes(oldSecret), false);
    assert.equal(lines(separated).length, 1);
  } finally {
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('support log keeps appending to a clean support file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-clean-'));
  const logPath = path.join(dir, 'dev.jsonl');
  const cleanLine = `${JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', runId: 'run', step: 1, attempt: 1, kind: 'action', versions: { bridge: 'abc' }, data: { action: 'click', ref: 3 } })}\n`;
  fs.writeFileSync(logPath, cleanLine);
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_LOG: logPath };
  resetDevLog();
  try {
    assert.equal(effectiveDevLogFilePath(env), logPath);
    devLog({ kind: 'stdin.goal', step: 2, runId: 'run', toConsole: false }, SECRET, undefined, env);
    await flushDevLog();
    const entries = lines(logPath);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].data.ref, 3);
    assert.equal(entries[1].kind, 'stdin.goal');
    assert.equal(fileText(logPath).includes(SECRET), false);
    assert.equal(fs.existsSync(supportSibling(logPath)), false);
  } finally {
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('support log keeps appending to a clean file with query and run-end records', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-clean-records-'));
  const logPath = path.join(dir, 'dev.jsonl');
  const seeded = [
    { ts: '2026-01-01T00:00:00.000Z', runId: 'run', step: 1, attempt: 1, kind: 'query.start', data: { phase: 'plan' } },
    { ts: '2026-01-01T00:00:01.000Z', runId: 'run', step: 1, attempt: 1, kind: 'query.attempt', data: { success: false, errorType: 'plan_invalid', revives: 0, phase: 'plan' } },
    { ts: '2026-01-01T00:00:02.000Z', runId: 'run', step: 1, attempt: 1, kind: 'query.result', data: { done: true, success: true } },
    { ts: '2026-01-01T00:00:03.000Z', runId: 'run', step: 1, attempt: 1, kind: 'run.end', data: { steps: 2, outcome: 'done' } },
    { ts: '2026-01-01T00:00:04.000Z', runId: 'run', step: 1, attempt: 1, kind: 'action', data: { action: 'scroll', direction: 'down', modifiers: ['shift'] } },
    { ts: '2026-01-01T00:00:05.000Z', runId: 'run', step: 1, attempt: 1, kind: 'action', data: { action: 'batch', actions: [{ action: 'type', ref: 4 }] } },
    { ts: '2026-01-01T00:00:06.000Z', runId: 'run', step: 2, attempt: 1, kind: 'rejected', errorType: 'missing_action', data: { responseChars: 28, hasCodeFence: true, jsonKeys: ['note'] } },
  ];
  fs.writeFileSync(logPath, `${seeded.map((entry) => JSON.stringify(entry)).join('\n')}\n`);
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_LOG: logPath };
  resetDevLog();
  try {
    assert.equal(effectiveDevLogFilePath(env), logPath);
    devLog({ kind: 'run.end', runId: 'run', step: 2, data: { outcome: 'stopped', steps: 2 }, toConsole: false }, SECRET, undefined, env);
    await flushDevLog();
    const entries = lines(logPath);
    assert.equal(entries.length, seeded.length + 1);
    assert.deepEqual(entries.at(-1).data, { outcome: 'stopped', steps: 2 });
    assert.equal(fileText(logPath).includes(SECRET), false);
    assert.equal(fs.existsSync(supportSibling(logPath)), false);
  } finally {
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('support log is separated when a secret hides in an allowed field value', async () => {
  const cases = [
    ['action', { action: 'type', ref: SECRET }],
    ['action', { action: SECRET }],
    ['action', { action: 'type', press_enter: SECRET }],
    ['action', { action: 'batch', actions: [{ action: 'type', ref: SECRET }] }],
    ['query.start', { phase: SECRET }],
    ['query.attempt', { phase: SECRET, revives: 0, success: true }],
    ['query.attempt', { phase: 'plan', revives: SECRET, success: false }],
    ['query.attempt', { revives: 0, success: SECRET }],
    ['query.attempt', { revives: 0, success: false, errorType: SECRET }],
    ['query.result', { success: SECRET }],
    ['run.end', { outcome: SECRET, steps: 2 }],
    ['run.end', { outcome: 'done', steps: SECRET }],
    ['run.end', { outcome: 'done', steps: -1 }],
  ];
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    for (const [index, [kind, data]] of cases.entries()) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dev-log-hidden-secret-${index}-`));
      const logPath = path.join(dir, 'dev.jsonl');
      const seeded = `${JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', runId: 'old-run', step: 1, attempt: 1, kind, data })}\n`;
      fs.writeFileSync(logPath, seeded);
      const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_LOG: logPath };
      resetDevLog();
      try {
        assert.equal(effectiveDevLogFilePath(env), supportSibling(logPath), `${kind} ${JSON.stringify(data)}`);
        devLog({ kind: 'stdin.goal', step: 2, runId: 'run', toConsole: false }, SECRET, undefined, env);
        await flushDevLog();
        assert.equal(fileText(logPath), seeded);
        assert.equal(fileText(supportSibling(logPath)).includes(SECRET), false);
        assert.equal(lines(supportSibling(logPath)).length, 1);
      } finally {
        resetDevLog();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  } finally {
    console.warn = original;
  }
});

test('default dev command writes the support log to a path separate from the legacy log', () => {
  const envText = fs.readFileSync(new URL('../bridge/dev.env', import.meta.url), 'utf8');
  assert.match(envText, /^AGY_BRIDGE_DEV_LOG=bridge\/dev\.support\.jsonl$/m);
  assert.doesNotMatch(envText, /^AGY_BRIDGE_DEV_LOG=bridge\/dev\.log\.jsonl$/m);
});

test('support log is separated when a secret hides in top-level or unknown fields', async () => {
  const base = { ts: '2026-01-01T00:00:00.000Z', runId: 'old-run', step: 1, attempt: 1, kind: 'error' };
  const cases = [
    { ts: SECRET, kind: 'error' },
    { ...base, ts: '2026-01-01T00:00:00Z' },
    { ...base, ts: '2026-02-31T00:00:00.000Z' },
    { ...base, ts: 'not-a-timestamp' },
    { ...base, model: `model with ${SECRET}` },
    { ...base, runId: `run with ${SECRET}` },
    { ...base, requestId: `req with ${SECRET}` },
    { ...base, backend: `backend with ${SECRET}` },
    { ...base, errorType: SECRET },
    { ...base, versions: { bridge: `bridge with ${SECRET}` } },
    { ...base, usage: { inputTokens: 1, extra: SECRET } },
    { ...base, extraField: SECRET },
  ];
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    for (const [index, entry] of cases.entries()) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dev-log-top-secret-${index}-`));
      const logPath = path.join(dir, 'dev.jsonl');
      const seeded = `${JSON.stringify(entry)}\n`;
      fs.writeFileSync(logPath, seeded);
      const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_LOG: logPath };
      resetDevLog();
      try {
        assert.equal(effectiveDevLogFilePath(env), supportSibling(logPath), seeded);
        devLog({ kind: 'stdin.goal', step: 2, runId: 'run', toConsole: false }, SECRET, undefined, env);
        await flushDevLog();
        assert.equal(fileText(logPath), seeded);
        assert.equal(fileText(supportSibling(logPath)).includes(SECRET), false);
        assert.equal(lines(supportSibling(logPath)).length, 1);
      } finally {
        resetDevLog();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  } finally {
    console.warn = original;
  }
});

test('support log is separated when existing file has malformed, BOM-prefixed, or string JSON lines', async () => {
  const cases = [
    `{"ts":"2026-01-01T00:00:00.000Z","text":"${SECRET}\n`,
    `\uFEFF{"ts":"2026-01-01T00:00:00.000Z","runId":"old-run","step":1,"attempt":1,"kind":"error"}\n`,
    `${JSON.stringify(SECRET)}\n`,
  ];
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    for (const [index, seeded] of cases.entries()) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dev-log-malformed-${index}-`));
      const logPath = path.join(dir, 'dev.jsonl');
      fs.writeFileSync(logPath, seeded);
      const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_LOG: logPath };
      resetDevLog();
      try {
        assert.equal(effectiveDevLogFilePath(env), supportSibling(logPath), `case ${index}`);
        devLog({ kind: 'stdin.goal', step: 2, runId: 'run', toConsole: false }, SECRET, undefined, env);
        await flushDevLog();
        assert.equal(fileText(logPath), seeded);
        assert.equal(fileText(supportSibling(logPath)).includes(SECRET), false);
        assert.equal(lines(supportSibling(logPath)).length, 1);
      } finally {
        resetDevLog();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  } finally {
    console.warn = original;
  }
});

test('rejected and query.attempt events keep model metadata without logging a query-level error from the session', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-metadata-'));
  const logPath = path.join(dir, 'dev.jsonl');
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_LOG: logPath, AGY_BRIDGE_DEV_RAW: '' };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  const session = new CliSession({
    backend: 'codex',
    model: 'gpt-5.4',
    effort: 'high',
    runId: 'run-meta-1',
  }, {
    createTransport: () => ({
      async request() {
        return { raw: `not json ${SECRET}`, usage: { inputTokens: 2, totalTokens: 2 } };
      },
      async close() {},
    }),
  }, {});
  t.mock.method(console, 'log', () => {});
  Object.assign(process.env, env);
  resetDevLog();
  try {
    logRejected(
      { step: 1, attempt: 1, requestId: 'req-direct' },
      `No JSON object found in response: ${SECRET}`,
      SECRET,
      'run-direct',
      { backend: 'agy', model: 'gemini-2.5-pro', effort: 'low' },
    );
    await session.start();
    await assert.rejects(
      () => session.ask({ step: 2, requestId: 'req-ask', url: 'https://example.com' }),
      /Failed to get valid action from codex after 3 attempts/,
    );
    await flushDevLog();

    const text = fileText(logPath);
    assert.equal(text.includes(SECRET), false);
    const events = lines(logPath);

    const directRejected = events.find((event) => event.kind === 'rejected' && event.requestId === 'req-direct');
    assert.equal(directRejected.backend, 'agy');
    assert.equal(directRejected.model, 'gemini-2.5-pro');
    assert.equal(directRejected.effort, 'low');

    const askRejected = events.filter((event) => event.kind === 'rejected' && event.requestId === 'req-ask');
    assert.equal(askRejected.length, 3);
    for (const event of askRejected) {
      assert.equal(event.backend, 'codex');
      assert.equal(event.model, 'gpt-5.4');
      assert.equal(event.effort, 'high');
    }

    const attempts = events.filter((event) => event.kind === 'query.attempt' && event.requestId === 'req-ask');
    assert.equal(attempts.length, 3);
    for (const event of attempts) {
      assert.equal(event.usage.totalTokens, 2);
      assert.equal(event.usageUnit, 'per-turn');
      assert.equal(event.backend, 'codex');
      assert.equal(event.model, 'gpt-5.4');
      assert.equal(event.effort, 'high');
      assert.match(event.versions.bridge, /^[0-9a-f]{12}$/);
    }

    assert.equal(events.some((event) => event.kind === 'error' && event.requestId === 'req-ask'), false);
  } finally {
    await session.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    resetDevLog();
  }
});

test('server correlates model logs and action execution to issued queries', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-action-execution-'));
  const logPath = path.join(dir, 'dev.jsonl');
  t.mock.method(console, 'log', () => {});
  const env = {
    AGY_BRIDGE_DEV: '1',
    AGY_BRIDGE_DEV_LOG: logPath,
    AGY_BRIDGE_DEV_RAW: '',
    AGY_BRIDGE_TOKEN: `agy-execution-token-${process.pid}`,
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  resetDevLog();
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    resetDevLog();
  });
  const { closeAllSessions, resetSessionFactory, setSessionFactory, startBridge } = await import('../bridge/server.js');
  let requests = 0;
  setSessionFactory((options) => new CliSession(options, {
    createTransport: () => ({
      async request() {
        if (++requests === 3) return { text: 'not json', reasoning: SECRET };
        return { structuredOutput: { action: 'click', ref: 1 }, reasoning: SECRET };
      },
      async close() {},
    }),
  }, {}));
  const bridge = await startBridge(0, '127.0.0.1');
  const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}`, wsAuth(bridge.token));
  const send = (msg) => ws.send(JSON.stringify(msg));
  const ask = (id, step) => {
    const response = new Promise((resolve) => {
      const onMessage = (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'action_result' && msg.id === id) {
          ws.off('message', onMessage);
          resolve(msg);
        }
      };
      ws.on('message', onMessage);
    });
    send({ type: 'query_action', id, step, runId: 'execution-run', backend: 'claude', goal: SECRET });
    return response;
  };
  try {
    await once(ws, 'open');
    const first = await ask('first', 1);
    assert.equal(first.success, true);
    const record = { type: 'action_execution', runId: 'execution-run', requestId: first.requestId };
    send({ ...record, step: 999, data: { status: 'executed', code: 'covered', batchIndex: 0, detail: SECRET, url: SECRET } });
    send({ ...record, data: { status: 'skipped', code: SECRET } });
    send({ ...record, runId: 'other-run', data: { status: 'skipped', code: 'blocked' } });
    send({ ...record, data: { status: 'reobserve', code: 'action_failed', batchIndex: 0 } });
    const second = await ask('second', 1);
    send({ ...record, data: { status: 'skipped', code: 'paused' } });
    send({ ...record, requestId: second.requestId, data: { status: 'executed', code: 'recovered' } });
    const retried = await ask('barrier', 2);
    assert.equal(retried.attempt, 2);
    await flushDevLog();

    const rows = lines(logPath);
    const modelEvents = rows.filter(({ kind }) => kind.startsWith('stdin.') || kind === 'reasoning');
    assert.deepEqual(modelEvents.map(({ kind, requestId, attempt }) => [kind, requestId, attempt]), [
      ['stdin.preamble', first.requestId, 1],
      ['stdin.observation', first.requestId, 1],
      ['reasoning', first.requestId, 1],
      ['stdin.observation', second.requestId, 1],
      ['reasoning', second.requestId, 1],
      ['stdin.observation', retried.requestId, 1],
      ['reasoning', retried.requestId, 1],
      ['stdin.retry', retried.requestId, 2],
      ['reasoning', retried.requestId, 2],
    ]);
    const { measurementGroups } = await summarize(rows.map((row) => JSON.stringify(row)));
    assert.equal(measurementGroups.request.first.steps, 1);
    assert.equal(measurementGroups.request.reuse.steps, 1);
    assert.ok(Object.values(measurementGroups.estimated).every(({ steps }) => steps === 0));
    const execution = rows.filter(({ kind }) => kind === 'action.execution');
    assert.deepEqual(execution.map(({ runId, requestId, step, data }) => [runId, requestId, step, data]), [
      ['execution-run', first.requestId, 1, { status: 'executed', code: 'covered', batchIndex: 0 }],
      ['execution-run', first.requestId, 1, { status: 'reobserve', code: 'action_failed', batchIndex: 0 }],
      ['execution-run', second.requestId, 1, { status: 'executed', code: 'recovered' }],
    ]);
    for (const event of execution) {
      assert.ok(rows.some((row) => row.kind === 'query.start' && row.runId === event.runId &&
        row.requestId === event.requestId && row.step === event.step));
    }
    assert.equal(fileText(logPath).includes(SECRET), false);
  } finally {
    ws.close();
    await once(ws, 'close').catch(() => {});
    await closeAllSessions();
    resetSessionFactory();
    bridge.server.close();
  }
});

test('failed model turns log safe response metadata and exactly one final error per query', async (t) => {
  const missing = `\`\`\`json\n{"note":"${SECRET}_missing","private_key_9917":true,"args":{"action":"${SECRET}"}}\n\`\`\``;
  const cases = [
    ['syntax', { response: `{"note":"${SECRET}_syntax",}` }, 'invalid_json'],
    ['prose', { response: `Page text: ${SECRET}_prose` }, 'invalid_json'],
    ['missing', { response: missing }, 'missing_action'],
    ['signin-syntax', { response: `{"note":"Please sign in: ${SECRET}_signin-syntax",}` }, 'invalid_json'],
    ['signin-prose', { status: 'ERROR', response: `Please sign in to the website: ${SECRET}_signin-prose` }, 'invalid_json'],
    ['signin-missing', { structured_output: { note: `로그인: ${SECRET}_signin-missing` } }, 'missing_action'],
    ['cli', { status: 'ERROR', error: `CLI diagnostic: ${SECRET}_cli` }, 'model_error'],
    ['login', { status: 'ERROR', error: `Please sign in: ${SECRET}_login` }, 'agent_not_logged_in'],
    ['revive', { status: 'ERROR', error: `failed to start conversation: ${SECRET}_revive` }, 'agent_session_ended'],
  ];
  for (const mode of ['normal', 'support', 'raw']) {
    await t.test(mode, async (t) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-failed-turn-'));
      const logPath = path.join(dir, 'support.jsonl');
      const rawPath = path.join(dir, 'raw.jsonl');
      const env = {
        AGY_BRIDGE_DEV: mode === 'normal' ? '' : '1',
        AGY_BRIDGE_DEV_LOG: logPath,
        AGY_BRIDGE_DEV_RAW: mode === 'raw' ? '1' : '',
        AGY_BRIDGE_DEV_RAW_LOG: rawPath,
        AGY_BRIDGE_TOKEN: `agy-privacy-token-${process.pid}`,
      };
      const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
      Object.assign(process.env, env);
      t.after(() => {
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        resetDevLog();
        fs.rmSync(dir, { recursive: true, force: true });
      });
      resetDevLog();
      if (process.platform === 'win32' && mode === 'raw') {
        setDevLogWindowsRawWriterForTests(async (file, serialized) => {
          if (serialized) fs.appendFileSync(file, serialized);
        });
      }

      const stdout = [];
      const stderr = [];
      t.mock.method(console, 'log', (...args) => stdout.push(args.join(' ')));
      t.mock.method(console, 'warn', (...args) => stderr.push(args.join(' ')));
      t.mock.method(console, 'error', (...args) => stderr.push(args.join(' ')));
      const { closeAllSessions, resetSessionFactory, setSessionFactory, startBridge } = await import('../bridge/server.js');
      setSessionFactory((options) => {
        const session = new AgySession({ ...options, agyPath: 'agy' });
        const result = cases.find(([id]) => id === options.runId)[1];
        session.start = async () => { session.proc = { exitCode: null, killed: false }; };
        session.close = async () => { session.proc = null; session.dead = true; };
        session.sendTurn = async (_parts, _signal, onWritten) => {
          onWritten?.();
          return { event: 'result', result };
        };
        session.readTurnUsage = () => ({ inputTokens: 2, totalTokens: 2 });
        return session;
      });
      const bridge = await startBridge(0, '127.0.0.1');
      const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}`, wsAuth(bridge.token));
      try {
        await once(ws, 'open');
        for (const [id, , code] of cases) {
          const start = stdout.length;
          const reply = once(ws, 'message');
          ws.send(JSON.stringify({
            type: 'query_action', id, runId: id, step: 1, backend: 'agy', url: 'https://example.test/',
          }));
          const [message] = await reply;
          const result = JSON.parse(message);
          assert.equal(result.type, 'action_result');
          assert.equal(result.success, false);
          assert.ok(!result.error.includes(SECRET));
          if (id === 'revive') assert.equal(result.error, 'CLI 세션이 종료되었습니다.');
          if (id === 'login') {
            assert.equal(result.error, 'CLI에 다시 로그인해 주세요.');
            assert.equal(result.authFailedBackend, 'agy');
          } else {
            assert.equal(result.authFailedBackend, undefined);
            assert.notEqual(result.error, 'CLI에 다시 로그인해 주세요.');
          }
          assert.ok(stdout.slice(start).some((line) => line.startsWith(`[Bridge] Step 1 failed: ${code} (request `)));
          await flushDevLog();
        }
        assert.ok(!stderr.join('\n').includes(SECRET));
        assert.ok(!fileText(logPath).includes(SECRET));
        if (mode !== 'raw') {
          assert.ok(!stdout.join('\n').includes(SECRET));
          assert.equal(fs.existsSync(rawPath), false);
        } else {
          const raw = fileText(rawPath);
          for (const [id] of cases) assert.ok(raw.includes(`${SECRET}_${id}`), `Missing raw result for ${id}: ${stderr.join('\n')}`);
        }
        if (mode !== 'normal') {
          const events = lines(logPath);
          assert.ok(!fileText(logPath).includes('private_key_9917'));
          for (const [id, modelResult, code] of cases) {
            const attempts = events.filter((event) => event.runId === id && event.kind === 'query.attempt');
            assert.equal(attempts[0].data.errorType, code);
            const requestId = attempts[0].requestId;
            const failures = events.filter((event) => event.requestId === requestId && event.kind === 'error');
            assert.equal(failures.length, 1);
            const [failure] = failures;
            assert.equal(failure.attempt, null);
            assert.equal(failure.errorType, code);
            assert.equal(failure.usage.totalTokens, attempts.length * 2);
            assert.ok(Number.isFinite(failure.timings.queueMs));
            assert.ok(Number.isFinite(failure.timings.sessionMs));
            assert.ok(Number.isFinite(failure.timings.modelMs));
            if (modelResult.response) {
              const rejections = events.filter((event) => event.requestId === requestId && event.kind === 'rejected');
              assert.equal(rejections.length, 3);
              for (const event of rejections) {
                assert.deepEqual(event.data, {
                  responseChars: modelResult.response.length,
                  hasCodeFence: id === 'missing',
                  ...(id === 'missing' ? { jsonKeys: ['args', 'note'] } : {}),
                });
              }
            }
          }
        }
      } finally {
        ws.close();
        await once(ws, 'close');
        await closeAllSessions();
        resetSessionFactory();
        bridge.server.close();
      }
    });
  }
});

test('server error and run.end events keep backend, model, and effort after failure', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-server-meta-'));
  const logPath = path.join(dir, 'dev.jsonl');
  const env = {
    AGY_BRIDGE_DEV: '1',
    AGY_BRIDGE_DEV_LOG: logPath,
    AGY_BRIDGE_DEV_RAW: '',
    AGY_BRIDGE_TOKEN: `agy-meta-token-${process.pid}`,
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  resetDevLog();
  t.mock.method(console, 'log', () => {});
  const { closeAllSessions, resetSessionFactory, setSessionFactory, startBridge } = await import('../bridge/server.js');
  setSessionFactory(({ backend, model, effort, runId }) => ({
    backend,
    runId,
    dead: false,
    get modelSettings() {
      return { model: model || 'resolved-model', effort: effort || 'medium' };
    },
    async start() {},
    async close() {
      this.dead = true;
    },
    async ask() {
      throw new Error(`boom ${SECRET}`);
    },
  }));
  const bridge = await startBridge(0, '127.0.0.1');
  const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}`, wsAuth(bridge.token));
  try {
    await once(ws, 'open');
    const resultPromise = new Promise((resolve) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'action_result') resolve(msg);
      });
    });
    ws.send(JSON.stringify({
      type: 'query_action',
      id: 'q-fail',
      runId: 'run-server-fail',
      step: 1,
      backend: 'claude',
      model: 'claude-sonnet-4',
      effort: 'medium',
      url: 'https://example.com',
      goal: `goal ${SECRET}`,
    }));
    const actionResult = await resultPromise;
    assert.equal(actionResult.success, false);
    assert.match(actionResult.error, /^boom /);
    ws.send(JSON.stringify({
      type: 'end_run',
      runId: 'run-server-fail',
      step: 1,
      steps: 1,
      outcome: 'error',
    }));
    await timersPromises.setTimeout(100);
    await flushDevLog();

    const text = fileText(logPath);
    assert.equal(text.includes(SECRET), false);
    const events = lines(logPath);
    const errorEvent = events.find((event) => event.kind === 'error' && event.runId === 'run-server-fail');
    assert.equal(errorEvent.backend, 'claude');
    assert.equal(errorEvent.model, 'claude-sonnet-4');
    assert.equal(errorEvent.effort, 'medium');

    const runEndEvent = events.find((event) => event.kind === 'run.end' && event.runId === 'run-server-fail');
    assert.equal(runEndEvent.backend, 'claude');
    assert.equal(runEndEvent.model, 'claude-sonnet-4');
    assert.equal(runEndEvent.effort, 'medium');
  } finally {
    ws.close();
    await once(ws, 'close').catch(() => {});
    await closeAllSessions();
    resetSessionFactory();
    bridge.server.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    resetDevLog();
  }
});

test('server error and run.end events keep resolved modelSettings when first step fails, aborts, or start fails', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-resolved-meta-'));
  const logPath = path.join(dir, 'dev.jsonl');
  const env = {
    AGY_BRIDGE_DEV: '1',
    AGY_BRIDGE_DEV_LOG: logPath,
    AGY_BRIDGE_DEV_RAW: '',
    AGY_BRIDGE_TOKEN: `agy-resolved-meta-token-${process.pid}`,
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  resetDevLog();
  t.mock.method(console, 'log', () => {});
  const { closeAllSessions, resetSessionFactory, setSessionFactory, startBridge } = await import('../bridge/server.js');
  const { promise: abortReady, resolve: markAbortReady } = Promise.withResolvers();
  setSessionFactory(({ backend, runId }) => ({
    backend,
    runId,
    dead: false,
    get modelSettings() {
      if (runId === 'run-resolved-abort') return { model: 'gemini-2.5-flash-medium', effort: 'medium' };
      if (runId === 'run-resolved-start-fail') return { model: 'gemini-2.5-pro-low', effort: 'high' };
      return { model: 'gemini-2.5-pro-high', effort: 'high' };
    },
    async start() {
      if (runId === 'run-resolved-start-fail') {
        throw new Error(`start boom ${SECRET}`);
      }
    },
    async close() {
      this.dead = true;
    },
    async ask(_msg, signal) {
      if (runId === 'run-resolved-abort') {
        markAbortReady();
        await new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(Object.assign(new Error('Operation aborted by user'), {
            usage: { incomplete: true },
          })), { once: true });
        });
      }
      throw Object.assign(new Error(`boom ${SECRET}`), { usage: { totalTokens: 20 } });
    },
  }));
  const bridge = await startBridge(0, '127.0.0.1');
  const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}`, wsAuth(bridge.token));
  try {
    await once(ws, 'open');
    const waitActionResult = (id) => new Promise((resolve) => {
      const onMessage = (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'action_result' && msg.id === id) {
          ws.off('message', onMessage);
          resolve(msg);
        }
      };
      ws.on('message', onMessage);
    });

    const failResultPromise = waitActionResult('q-resolved-fail');
    ws.send(JSON.stringify({
      type: 'query_action',
      id: 'q-resolved-fail',
      runId: 'run-resolved-fail',
      step: 1,
      backend: 'agy',
      model: 'default',
      effort: 'low',
      url: 'https://example.com',
      goal: `goal ${SECRET}`,
    }));
    const failResult = await failResultPromise;
    assert.equal(failResult.success, false);
    assert.match(failResult.error, /^boom /);
    ws.send(JSON.stringify({
      type: 'end_run',
      runId: 'run-resolved-fail',
      step: 1,
      steps: 1,
      outcome: 'error',
    }));

    const abortResultPromise = waitActionResult('q-resolved-abort');
    ws.send(JSON.stringify({
      type: 'query_action',
      id: 'q-resolved-abort',
      runId: 'run-resolved-abort',
      step: 1,
      backend: 'agy',
      model: 'default',
      effort: 'low',
      url: 'https://example.com',
      goal: `goal ${SECRET}`,
    }));
    await abortReady;
    ws.send(JSON.stringify({ type: 'stop', id: 'stop-resolved-abort' }));
    const abortResult = await abortResultPromise;
    assert.equal(abortResult.success, false);
    assert.equal(abortResult.aborted, true);
    ws.send(JSON.stringify({
      type: 'end_run',
      runId: 'run-resolved-abort',
      step: 1,
      steps: 1,
      outcome: 'stopped',
    }));

    const startFailResultPromise = waitActionResult('q-resolved-start-fail');
    ws.send(JSON.stringify({
      type: 'query_action',
      id: 'q-resolved-start-fail',
      runId: 'run-resolved-start-fail',
      step: 1,
      backend: 'agy',
      model: 'default',
      effort: 'low',
      url: 'https://example.com',
      goal: `goal ${SECRET}`,
    }));
    const startFailResult = await startFailResultPromise;
    assert.equal(startFailResult.success, false);
    assert.match(startFailResult.error, /^start boom /);
    ws.send(JSON.stringify({
      type: 'end_run',
      runId: 'run-resolved-start-fail',
      step: 1,
      steps: 1,
      outcome: 'error',
    }));

    await timersPromises.setTimeout(100);
    await flushDevLog();

    const text = fileText(logPath);
    assert.equal(text.includes(SECRET), false);
    const events = lines(logPath);

    const failError = events.find((event) => event.kind === 'error' && event.runId === 'run-resolved-fail');
    assert.equal(failError.backend, 'agy');
    assert.equal(failError.model, 'gemini-2.5-pro-high');
    assert.equal(failError.effort, 'high');
    assert.equal(failError.usage.totalTokens, 20);
    assert.equal(failError.usageUnit, 'per-turn');

    const failEnd = events.find((event) => event.kind === 'run.end' && event.runId === 'run-resolved-fail');
    assert.equal(failEnd.backend, 'agy');
    assert.equal(failEnd.model, 'gemini-2.5-pro-high');
    assert.equal(failEnd.effort, 'high');

    const abortError = events.find((event) => event.kind === 'error' && event.runId === 'run-resolved-abort');
    assert.equal(abortError.backend, 'agy');
    assert.equal(abortError.model, 'gemini-2.5-flash-medium');
    assert.equal(abortError.effort, 'medium');
    assert.equal(abortError.aborted, true);
    assert.deepEqual(abortError.usage, { incomplete: true });
    assert.equal(abortError.usageUnit, 'per-turn');

    const abortEnd = events.find((event) => event.kind === 'run.end' && event.runId === 'run-resolved-abort');
    assert.equal(abortEnd.backend, 'agy');
    assert.equal(abortEnd.model, 'gemini-2.5-flash-medium');
    assert.equal(abortEnd.effort, 'medium');

    const startFailError = events.find((event) => event.kind === 'error' && event.runId === 'run-resolved-start-fail');
    assert.equal(startFailError.backend, 'agy');
    assert.equal(startFailError.model, 'gemini-2.5-pro-low');
    assert.equal(startFailError.effort, 'high');
    assert.equal(startFailError.usage, undefined);
    assert.equal(startFailError.usageUnit, undefined);

    const startFailEnd = events.find((event) => event.kind === 'run.end' && event.runId === 'run-resolved-start-fail');
    assert.equal(startFailEnd.backend, 'agy');
    assert.equal(startFailEnd.model, 'gemini-2.5-pro-low');
    assert.equal(startFailEnd.effort, 'high');
  } finally {
    ws.close();
    await once(ws, 'close').catch(() => {});
    await closeAllSessions();
    resetSessionFactory();
    bridge.server.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    resetDevLog();
  }
});

test('Windows extended UNC paths are treated as the same file regardless of UNC casing', { skip: process.platform !== 'win32' }, () => {
  const uncPath = '\\\\server\\share\\missing.jsonl';
  for (const prefix of ['\\\\?\\UNC\\', '\\\\?\\unc\\', '\\\\?\\Unc\\']) {
    const extended = `${prefix}server\\share\\missing.jsonl`;
    assert.equal(foldPath(extended), foldPath(uncPath));
    assert.equal(sameFile(extended, uncPath), true);
    assert.equal(sameSupportLogFile(extended, uncPath), true);
    assert.equal(sameSupportLogFile(`${extended}.1`, uncPath), true);
  }
});


test('canonical raw log paths resolve nested directory symlink targets before file creation', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-chain-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const real = path.join(root, 'real');
  const first = path.join(root, 'first');
  const second = path.join(root, 'second');
  fs.mkdirSync(path.join(real, 'sub'), { recursive: true });
  fs.symlinkSync(real, first, 'junction');
  fs.symlinkSync(path.join(first, 'sub'), second, 'junction');
  const support = path.join(real, 'sub', 'dev.jsonl');
  const raw = path.join(second, 'dev.jsonl');
  assert.equal(fs.existsSync(support), false);
  assert.equal(sameFile(support, raw), true);
  assert.equal(sameSupportLogFile(support, raw), true);
});


test('Windows rotation leaves a replaced source and previous rotation alone', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-rotate-race-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'raw.jsonl');
  const rotated = `${file}.1`;
  const saved = path.join(dir, 'original.jsonl');
  fs.writeFileSync(file, 'first-record');
  fs.writeFileSync(rotated, 'previous-rotation');
  const result = await rotateRawLogIfNeeded(file, 100, 50, [], () => assert.fail('must not rotate'), async () => {
    fs.renameSync(file, saved);
    fs.writeFileSync(file, 'new-record');
    return true;
  });
  assert.equal(result, false);
  assert.equal(fileText(file), 'new-record');
  assert.equal(fileText(saved), 'first-record');
  assert.equal(fileText(rotated), 'previous-rotation');
});
