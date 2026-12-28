import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { describe, test } from 'node:test';
import { processTree } from '../scripts/measure-agy-session.js';
import { AgySession } from '../bridge/backends/agy-session.js';

const script = path.resolve(import.meta.dirname, '..', 'scripts', 'measure-agy-session.js');

function runNode(args, options = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, args, { encoding: 'utf8', ...options }, (err, stdout, stderr) => {
      const timedOut = Boolean(err?.killed);
      const status = err ? (typeof err.code === 'number' ? err.code : null) : 0;
      const signal = err?.signal ?? null;
      const error = err && (timedOut || (typeof err.code !== 'number' && !signal)) ? err : undefined;
      resolve({ error, status, signal, stdout, stderr });
    });
  });
}

test('agy success and error both exclude the init wait from model time', async (t) => {
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  for (const success of [true, false]) {
    now = 100;
    const session = new AgySession({ agyPath: 'agy' });
    session.sendTurn = async (_parts, _signal, onWritten) => {
      onWritten();
      session.initAt = 140;
      now = 165;
      return { result: success ? { structured_output: { action: 'done', message: 'ok' } } : { status: 'ERROR' }, event: 'result' };
    };
    if (success) {
      assert.equal((await session.exchange([], null, null)).modelMs, 25);
    } else {
      await assert.rejects(session.exchange([], null, null), { code: 'MODEL_ERROR', modelMs: 25 });
    }
  }
});

describe('measure-agy-session CLI options', { concurrency: 3 }, () => {
  for (const option of ['--timeout-ms', '--settle-ms']) {
    for (const value of ['abc', 'NaN', 'Infinity', '-Infinity', '-1', '1e309', '', ' ', '2147483648', '3000000000', '1e308']) {
      test(`${option} rejects ${value} before starting a session`, async () => {
        const result = await runNode([script, option, value], { timeout: 5000 });
        assert.ifError(result.error);
        assert.equal(result.signal, null);
        assert.equal(result.status, 1);
        assert.equal(result.stdout, '');
        assert.match(result.stderr, /invalid option:/);
        assert.ok(result.stderr.includes(option));
      });
    }
    for (const value of ['0', '0.5', '2147483647']) {
      test(`${option} accepts ${value} and continues parsing`, async () => {
        const result = await runNode([script, option, value, '--invalid', 'value'], { timeout: 5000 });
        assert.ifError(result.error);
        assert.equal(result.status, 1);
        assert.equal(result.stdout, '');
        assert.match(result.stderr, /unknown option: --invalid/);
      });
    }
  }
});

test('processTree returns null when powershell fails, stdout is not JSON, or the process tree is empty', () => {
  const options = { platform: 'win32' };
  assert.equal(processTree(1, { ...options, run: () => ({ error: new Error('spawn failed'), stdout: '', status: null }) }), null);
  assert.equal(processTree(1, { ...options, run: () => ({ status: 1, stdout: '' }) }), null);
  assert.equal(processTree(1, { ...options, run: () => ({ status: 0, stdout: '' }) }), null);
  assert.equal(processTree(1, { ...options, run: () => ({ status: 0, stdout: 'not-json' }) }), null);
  assert.equal(processTree(1, { ...options, run: () => ({ status: 0, stdout: '{"count":0,"privateBytes":0,"byName":[]}' }) }), null);
  assert.equal(processTree(1, { ...options, run() { throw new Error('boom'); } }), null);
  let called = false;
  for (const invalidPid of [0, -1, 1.5, NaN, '1; evil', null, undefined]) {
    assert.equal(processTree(invalidPid, {
      platform: 'win32',
      run() {
        called = true;
        return { status: 0, stdout: '{}' };
      },
    }), null);
  }
  assert.equal(called, false);
  assert.equal(processTree(1, { platform: 'linux', run: () => ({ error: new Error('no ps'), stdout: '', status: null }) }), null);
  assert.equal(processTree(1, { platform: 'linux', run: () => ({ status: 1, stdout: '' }) }), null);
  assert.equal(processTree(1, { platform: 'linux', run: () => ({ status: 0, stdout: '' }) }), null);
  assert.equal(processTree(99, { platform: 'linux', run: () => ({ status: 0, stdout: '  1 0 1024 init\n' }) }), null);
});

test('processTree collects POSIX descendants via ps output', () => {
  let command;
  let args;
  const output = [
    '  10   1 2048 /usr/local/bin/agy',
    '  20  10 1024 /usr/bin/node',
    '  30  20 1024 node',
    '  40   1 4096 unrelated',
  ].join('\n');
  const tree = processTree(10, {
    platform: 'linux',
    run(cmd, cmdArgs) {
      command = cmd;
      args = cmdArgs;
      return { status: 0, stdout: output };
    },
  });
  assert.equal(command, 'ps');
  assert.deepEqual(args, ['-axo', 'pid=,ppid=,rss=,comm=']);
  assert.deepEqual(tree, {
    count: 3,
    privateMB: 4,
    byName: { agy: 1, node: 2 },
  });
});

test('processTree keeps a parsed tree, including a single PowerShell group object', () => {
  const run = (byName) => () => ({
    status: 0,
    stdout: JSON.stringify({ count: 2, privateBytes: 3 * 1024 * 1024, byName }),
  });
  const expected = {
    count: 2,
    privateMB: 3,
    byName: { 'agy.exe': 1, 'node.exe': 1 },
  };
  assert.deepEqual(processTree(4, {
    platform: 'win32',
    run: run([{ name: 'agy.exe', count: 1 }, { name: 'node.exe', count: 1 }]),
  }), expected);
  assert.deepEqual(processTree(4, {
    platform: 'win32',
    run: run({ name: 'agy.exe', count: 1 }),
  }), {
    count: 2,
    privateMB: 3,
    byName: { 'agy.exe': 1 },
  });
});

function writeMockAgy(dir, exitMs) {
  const scriptPath = path.join(dir, 'mock-agy.cjs');
  fs.writeFileSync(scriptPath, `const line = JSON.stringify({ event: 'init', init: { tools: [{ name: 'finish' }, { name: 'list_resources' }] } }) + '\\n';
process.stdout.write(line, () => {
  const exitMs = ${JSON.stringify(exitMs ?? null)};
  if (exitMs !== null) setTimeout(() => process.exit(0), exitMs);
  else setInterval(() => {}, 1000);
});
`);
  const agyPath = path.join(dir, process.platform === 'win32' ? 'agy.cmd' : 'agy');
  if (process.platform === 'win32') {
    fs.writeFileSync(agyPath, `@echo off\r\nif "%~1"=="--version" (\r\n  echo mock-agy 0.0.0\r\n  exit /b 0\r\n)\r\n"${process.execPath}" "${scriptPath}"\r\n`);
  } else {
    fs.writeFileSync(agyPath, `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  printf '%s\\n' 'mock-agy 0.0.0'\n  exit 0\nfi\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}\n`);
    fs.chmodSync(agyPath, 0o755);
  }
  return agyPath;
}

function runMeasure(agyPath, { settleMs, timeoutMs = 5000 }) {
  const env = { ...process.env, AGY_PATH: agyPath };
  return runNode([script, '--settle-ms', String(settleMs), '--timeout-ms', String(timeoutMs)], {
    timeout: 20000,
    env,
  });
}

function reportOf(result) {
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

describe('measure-agy-session mock agy runs', { concurrency: 2 }, () => {
  test('prints measured values when agy exits during settle', { timeout: 20000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'measure-agy-'));
    try {
      const report = reportOf(await runMeasure(writeMockAgy(dir, 200), { settleMs: 1000 }));
      assert.equal(report.label, 'run');
      assert.equal(report.agyVersion, 'mock-agy 0.0.0');
      assert.equal(typeof report.initMs, 'number');
      assert.ok(report.initMs >= 0);
      assert.equal(report.tools, 2);
      assert.equal(report.processes, null);
      assert.equal(report.settleMs, 1000);
      assert.equal(report.note, 'agy가 대기 중 종료됨');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('prints a process tree without an exit note when agy stays up', { timeout: 20000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'measure-agy-'));
    try {
      const report = reportOf(await runMeasure(writeMockAgy(dir), { settleMs: 0 }));
      assert.equal(report.tools, 2);
      assert.equal(report.note, undefined);
      assert.equal(typeof report.processes?.count, 'number');
      assert.ok(report.processes.count >= 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
