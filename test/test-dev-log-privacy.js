import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  classifySupportError,
  devLog,
  devLogRawFilePath,
  isDevRawMode,
  resetDevLog,
  setDevLogPermissionRestrictorForTests,
  supportErrorType,
} from '../bridge/dev-log.js';

const SECRET = 'SECRET_VALUE_9917';

function lines(file) {
  return fs.readFileSync(file, 'utf8').trim().split(/\n/).filter(Boolean).map((line) => JSON.parse(line));
}
function fileText(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

function rawSibling(support) {
  return support.toLowerCase().endsWith('.jsonl')
    ? `${support.slice(0, -'.jsonl'.length)}.raw.jsonl`
    : `${support}.raw.jsonl`;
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

function assertOwnerOnly(file) {
  if (process.platform === 'win32') {
    const acl = spawnSync('icacls', [file], { encoding: 'utf8', windowsHide: true }).stdout;
    assert.doesNotMatch(acl, /\(I\)/);
    assert.match(acl, new RegExp(os.userInfo().username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
    return;
  }
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
}

test('support error types do not echo the message', () => {
  assert.equal(classifySupportError(`No JSON object found in response: ${SECRET}`), 'invalid_json');
  assert.equal(classifySupportError('Action "fly" is not allowed. Allowed actions are: click'), 'action_not_allowed');
  assert.equal(classifySupportError('Failed to get valid action from agy after 3 attempts. Last error: password'), 'invalid_action');
  assert.equal(supportErrorType(Object.assign(new Error(SECRET), { code: 'AGY_SESSION_TIMEOUT' })), 'agy_session_timeout');
  assert.equal(supportErrorType(Object.assign(new Error(SECRET), { budgetExhausted: true })), 'budget');
  assert.equal(supportErrorType(new Error(`page said ${SECRET}`)), 'unclassified');
  for (const value of [classifySupportError(`No JSON object found in response: ${SECRET}`), supportErrorType(new Error(SECRET))]) {
    assert.equal(value.includes(SECRET), false);
  }
});

test('default dev log keeps latency, tokens, error type, and version, and drops goals, bodies, private URL parts, and input values', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-support-'));
  const logPath = path.join(dir, 'dev.jsonl');
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_LOG: logPath };
  const logged = [];
  const original = console.log;
  console.log = (...args) => logged.push(args.join(' '));
  resetDevLog();
  try {
    devLog('agy stdin (goal)', `Goal: "${SECRET}"`, { kind: 'stdin.goal', step: 1, runId: 'run-1', toConsole: false }, env);
    devLog('agy stdin (observation)', `URL: https://user:pass@example.com/reset?token=${SECRET}#frag\nBODY ${SECRET}`, {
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
      usage: { inputTokens: 4, outputTokens: 1, thinkingTokens: 9, totalTokens: 14 },
      timings: { sessionMs: 30, modelMs: 12 },
      data: {
        action: 'batch',
        actions: [
          { action: 'type', ref: 4, text: SECRET, reason: `because ${SECRET}` },
          { action: 'shell', command: `echo ${SECRET}`, timeoutMs: 1000 },
          { action: 'navigate', url: `https://user:pass@example.com/reset?token=${SECRET}#frag` },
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
    devLog({ kind: 'error', step: 2, runId: `goal ${SECRET}`, toConsole: false }, `page said ${SECRET}`, {
      usage: { totalTokens: 2 },
      timings: { modelMs: 5 },
    }, env);
    devLog('visible', SECRET, { kind: 'stdin.goal', step: 3, runId: 'run-1' }, env);

    const events = lines(logPath);
    const serialized = JSON.stringify(events);
    assert.equal(serialized.includes(SECRET), false);
    assert.equal(serialized.includes('user:pass'), false);
    assert.equal(serialized.includes('token='), false);
    assert.equal(serialized.includes('#frag'), false);
    assert.equal(fs.existsSync(`${logPath.replace(/\.jsonl$/, '.raw.jsonl')}`), false);

    const action = events.find((event) => event.kind === 'action');
    assert.equal(action.data.action, 'batch');
    assert.deepEqual(action.data.actions[0], { action: 'type', ref: 4 });
    assert.deepEqual(action.data.actions[1], { action: 'shell', timeoutMs: 1000 });
    assert.deepEqual(action.data.actions[2], { action: 'navigate', url: 'https://example.com/reset' });
    assert.equal(action.model, 'resolved-model');
    assert.equal(action.usage.totalTokens, 14);
    assert.equal(action.timings.modelMs, 12);
    assert.equal(action.versions.bridge, JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
    assert.equal(action.versions.extension, JSON.parse(fs.readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8')).version);
    assert.equal(action.versions.node, process.version);
    assert.equal('text' in action, false);

    const reasoning = events.find((event) => event.kind === 'reasoning');
    assert.equal(reasoning.tokens, 9);
    assert.equal('text' in reasoning, false);

    const rejected = events.find((event) => event.kind === 'rejected');
    assert.equal(rejected.errorType, 'invalid_json');
    assert.equal(rejected.data, undefined);

    const error = events.find((event) => event.kind === 'error');
    assert.equal(error.errorType, 'unclassified');
    assert.equal(error.runId, null);
    assert.equal(error.usage.totalTokens, 2);
    assert.equal(error.timings.modelMs, 5);

    assert.deepEqual(logged, ['[Bridge][dev] agy action', '[Bridge][dev] agy rejected', '[Bridge][dev] visible']);
  } finally {
    console.log = original;
    fs.rmSync(dir, { recursive: true, force: true });
    resetDevLog();
  }
});

test('raw text is opt-in, separated from the support file, and restricted on the file and its rotation', () => {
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
    const support = JSON.stringify(lines(logPath));
    const raw = fs.readFileSync(rawPath, 'utf8');
    assert.equal(support.includes(SECRET), false);
    assert.match(raw, new RegExp(SECRET));
    assert.equal(fs.existsSync(`${rawPath}.1`), true);
    assert.match(fs.readFileSync(`${rawPath}.1`, 'utf8'), new RegExp(SECRET));
    assertOwnerOnly(rawPath);
    assertOwnerOnly(`${rawPath}.1`);
    if (process.platform !== 'win32') {
      fs.chmodSync(rawPath, 0o644);
      devLog({ kind: 'stdin.goal', step: 5, runId: 'run', toConsole: false }, SECRET, undefined, env);
      assertOwnerOnly(rawPath);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    resetDevLog();
  }
});

test('raw mode without dev mode does not create a log file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-off-'));
  const logPath = path.join(dir, 'dev.jsonl');
  resetDevLog();
  try {
    devLog({ kind: 'stdin.goal', toConsole: false }, SECRET, undefined, {
      AGY_BRIDGE_DEV_RAW: '1',
      AGY_BRIDGE_DEV_LOG: logPath,
      AGY_BRIDGE_DEV_RAW_LOG: logPath,
    });
    assert.equal(fs.existsSync(logPath), false);
    assert.equal(fs.existsSync(logPath.replace(/\.jsonl$/, '.raw.jsonl')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    resetDevLog();
  }
});

test('raw log aliases of the support file are separated instead of appended', () => {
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
      assert.equal(fileText(dirSupport).includes(SECRET), false);
      assert.equal(fileText(via).includes(SECRET), false);
      assert.match(fileText(rawSibling(dirSupport)), new RegExp(SECRET));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    resetDevLog();
  }
});

test('raw log is skipped when the separated path is still the support file', () => {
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
    assert.equal(fileText(support).includes(SECRET), false);
    assert.match(warnings.join('\n'), /Skipping raw log/);
  } finally {
    console.warn = original;
    fs.rmSync(dir, { recursive: true, force: true });
    resetDevLog();
  }
});

test('raw bytes are skipped when owner restriction fails and a later success still restricts', () => {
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
    assert.equal(fileText(rawPath).includes(SECRET), false);
    assert.equal(fileText(logPath).includes(SECRET), false);
    assert.equal(seen.length, 2);
    assert.match(warnings.join('\n'), /Failed to restrict dev log permissions/);

    devLog({ kind: 'stdin.goal', step: 3, runId: 'run', toConsole: false }, SECRET, undefined, env);
    assert.equal(seen.length, 3);
    assert.match(fileText(rawPath), new RegExp(SECRET));
    assertOwnerOnly(rawPath);

    devLog({ kind: 'stdin.goal', step: 4, runId: 'run', toConsole: false }, `${SECRET}-again`, undefined, env);
    if (process.platform === 'win32') assert.equal(seen.length, 3);
    else assert.equal(seen.length, 4);
    assert.match(fileText(rawPath), new RegExp(`${SECRET}-again`));
    assertOwnerOnly(rawPath);
  } finally {
    console.warn = original;
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
