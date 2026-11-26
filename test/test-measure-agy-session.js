import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { processTree } from '../scripts/measure-agy-session.js';

const script = fileURLToPath(new URL('../scripts/measure-agy-session.js', import.meta.url));

for (const option of ['--timeout-ms', '--settle-ms']) {
  for (const value of ['abc', 'NaN', 'Infinity', '-Infinity', '-1', '1e309', '', ' ', '2147483648', '3000000000', '1e308']) {
    test(`${option} rejects ${value} before starting a session`, () => {
      const result = spawnSync(process.execPath, [script, option, value], {
        encoding: 'utf8',
        timeout: 3000,
      });
      assert.ifError(result.error);
      assert.equal(result.signal, null);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /invalid option:/);
      assert.ok(result.stderr.includes(option));
    });
  }
  for (const value of ['0', '0.5', '2147483647']) {
    test(`${option} accepts ${value} and continues parsing`, () => {
      const result = spawnSync(process.execPath, [script, option, value, '--invalid', 'value'], {
        encoding: 'utf8',
        timeout: 3000,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /unknown option: --invalid/);
    });
  }
}

test('processTree returns null when powershell fails or stdout is not JSON', () => {
  const options = { platform: 'win32' };
  assert.equal(processTree(1, { ...options, run: () => ({ error: new Error('spawn failed'), stdout: '', status: null }) }), null);
  assert.equal(processTree(1, { ...options, run: () => ({ status: 1, stdout: '' }) }), null);
  assert.equal(processTree(1, { ...options, run: () => ({ status: 0, stdout: '' }) }), null);
  assert.equal(processTree(1, { ...options, run: () => ({ status: 0, stdout: 'not-json' }) }), null);
  assert.equal(processTree(1, { ...options, run() { throw new Error('boom'); } }), null);
  let called = false;
  assert.equal(processTree(1, {
    platform: 'linux',
    run() {
      called = true;
      return { status: 0, stdout: '{}' };
    },
  }), null);
  assert.equal(called, false);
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

function writeMockAgy(dir) {
  const scriptPath = path.join(dir, 'mock-agy.cjs');
  fs.writeFileSync(scriptPath, `const line = JSON.stringify({ event: 'init', init: { tools: [{ name: 'finish' }, { name: 'list_resources' }] } }) + '\\n';
process.stdout.write(line, () => {
  const exitMs = Number(process.env.MOCK_AGY_EXIT_MS);
  if (Number.isFinite(exitMs) && exitMs >= 0) setTimeout(() => process.exit(0), exitMs);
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

function runMeasure(agyPath, { settleMs, exitMs, timeoutMs = 5000 }) {
  const env = { ...process.env, AGY_PATH: agyPath };
  if (exitMs == null) delete env.MOCK_AGY_EXIT_MS;
  else env.MOCK_AGY_EXIT_MS = String(exitMs);
  return spawnSync(process.execPath, [script, '--settle-ms', String(settleMs), '--timeout-ms', String(timeoutMs)], {
    encoding: 'utf8',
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

test('prints measured values when agy exits during settle', { timeout: 20000 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'measure-agy-'));
  try {
    const report = reportOf(runMeasure(writeMockAgy(dir), { settleMs: 1000, exitMs: 200 }));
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

test('prints a process tree without an exit note when agy stays up', { timeout: 20000 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'measure-agy-'));
  try {
    const report = reportOf(runMeasure(writeMockAgy(dir), { settleMs: 0 }));
    assert.equal(report.tools, 2);
    assert.equal(report.note, undefined);
    if (process.platform === 'win32') {
      assert.equal(typeof report.processes?.count, 'number');
      assert.ok(report.processes.count >= 1);
    } else {
      assert.equal(report.processes, null);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
