import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { listWindowsProcesses } from '../bridge/backends/process-tree.js';
import { runLocalAction } from '../bridge/local/local-actions.js';

const PARENT_PID = 4242;
const CHILD_PID = 5252;
const CONHOST_PID = 5353;
const GRANDCHILD_PID = 6262;
const UNRELATED_PID = 9000;
const STALE_CHILD_PID = 5959;
const ROWS = [
  { pid: UNRELATED_PID, parentPid: 0, name: 'node.exe', offsetMs: -60000 },
  { pid: PARENT_PID, parentPid: UNRELATED_PID, name: 'powershell.exe', offsetMs: 0 },
  { pid: CONHOST_PID, parentPid: PARENT_PID, name: 'conhost.exe', offsetMs: 10 },
  { pid: CHILD_PID, parentPid: PARENT_PID, name: 'PING.EXE', offsetMs: 20 },
  { pid: GRANDCHILD_PID, parentPid: CHILD_PID, name: 'PING.EXE', offsetMs: 30 },
  { pid: STALE_CHILD_PID, parentPid: PARENT_PID, name: 'PING.EXE', offsetMs: -60000 },
];
const FAKE_PIDS = new Set(ROWS.map((row) => row.pid));

function fakeProc(pid) {
  const proc = new EventEmitter();
  proc.pid = pid;
  proc.exitCode = null;
  proc.signalCode = null;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdout.destroy = () => {};
  proc.stderr.destroy = () => {};
  proc.kill = () => {};
  return proc;
}

function installWindowsSpawn(t) {
  const calls = [];
  const alive = new Set();
  let markSpawned = () => {};
  let spawned = Promise.resolve();
  let markKill = () => {};
  let killDone = Promise.resolve();
  let killCode = 0;
  let killEffect = () => {};
  let listingFails = false;
  let listingTruncated = false;
  let parentExited = true;
  let lastShell = null;
  let extraRows = [];
  const originalKill = process.kill;
  function deleteSubtree(pid) {
    const queue = [pid];
    const seen = new Set();
    while (queue.length > 0) {
      const current = queue.shift();
      if (seen.has(current)) continue;
      seen.add(current);
      alive.delete(current);
      for (const row of ROWS) {
        if (row.parentPid === current) queue.push(row.pid);
      }
    }
  }
  function reset({ parentAlive = false } = {}) {
    calls.length = 0;
    alive.clear();
    for (const row of ROWS) {
      if (row.pid === PARENT_PID && !parentAlive) continue;
      alive.add(row.pid);
    }
    listingFails = false;
    listingTruncated = false;
    parentExited = !parentAlive;
    lastShell = null;
    extraRows = [];
    killEffect = deleteSubtree;
    killCode = 0;
    killDone = Promise.resolve();
    markKill = () => {};
    spawned = new Promise((resolve) => { markSpawned = resolve; });
  }
  function armKill() {
    let mark;
    let release;
    const started = new Promise((resolve) => { mark = resolve; });
    killDone = new Promise((resolve) => { release = resolve; });
    markKill = mark;
    return {
      started,
      finish(code) {
        killCode = code;
        release();
      },
    };
  }
  const spawn = t.mock.method(childProcess, 'spawn', (file, args) => {
    const argsText = (args ?? []).join(' ');
    if (String(file).toLowerCase().includes('taskkill')) {
      calls.push(args);
      const pid = Number(args[1]);
      const proc = fakeProc(1111);
      const done = killDone;
      markKill();
      done.then(() => {
        killEffect(pid);
        proc.emit('exit', killCode, null);
        proc.emit('close', killCode, null);
      });
      return proc;
    }
    if (argsText.includes('Win32_Process')) {
      const proc = fakeProc(7777);
      queueMicrotask(() => {
        if (listingFails) {
          proc.emit('close', 1, null);
          return;
        }
        const now = Date.now();
        const rows = [...ROWS, ...extraRows];
        const body = rows.filter((row) => alive.has(row.pid))
          .map((row) => `${row.pid}\t${row.parentPid}\t${row.name}\t${new Date(now + row.offsetMs).toISOString()}`)
          .join('\n') + '\n';
        const text = listingTruncated ? body : `${body}__BRIDGE_WIN32_PROCESS_END__\n`;
        proc.stdout.emit('data', Buffer.from(text, 'utf8'));
        proc.emit('close', 0, null);
      });
      return proc;
    }
    const shell = fakeProc(PARENT_PID);
    lastShell = shell;
    shell.exitCode = parentExited ? 0 : null;
    queueMicrotask(() => markSpawned());
    return shell;
  });
  syncBuiltinESMExports();
  process.kill = (pid, signal) => {
    if (typeof pid === 'number' && FAKE_PIDS.has(pid)) {
      if (signal === 0 || signal === undefined) {
        if (alive.has(pid)) return true;
        const err = new Error('no such process');
        err.code = 'ESRCH';
        throw err;
      }
      alive.delete(pid);
      return true;
    }
    return originalKill.call(process, pid, signal);
  };
  t.after(() => {
    process.kill = originalKill;
    spawn.mock.restore();
    syncBuiltinESMExports();
  });
  return {
    calls,
    get spawned() { return spawned; },
    get lastShell() { return lastShell; },
    reset,
    armKill,
    deleteSubtree,
    remove(pid) { alive.delete(pid); },
    setKillEffect(effect) { killEffect = effect; },
    setListingFails(value) { listingFails = value; },
    setListingTruncated(value) { listingTruncated = Boolean(value); },
    addListingRow(row) {
      extraRows.push(row);
      alive.add(row.pid);
    },
  };
}

test('Windows shell uses SystemRoot PowerShell and never overwrites an existing temp script', async (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const previousRoot = process.env.SystemRoot;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-script-test-'));
  const script = path.join(dir, 'local-shell-script-id.ps1');
  const invocation = Promise.withResolvers();
  t.mock.method(os, 'tmpdir', () => dir);
  t.mock.method(crypto, 'randomUUID', () => 'script-id');
  const spawn = t.mock.method(childProcess, 'spawn', (executable) => {
    const child = fakeProc(PARENT_PID);
    invocation.resolve({ executable, child });
    return child;
  });
  syncBuiltinESMExports();
  process.env.SystemRoot = 'R:\\System Windows';
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  t.after(() => {
    Object.defineProperty(process, 'platform', platform);
    if (previousRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = previousRoot;
    spawn.mock.restore();
    syncBuiltinESMExports();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const action = { action: 'shell', command: 'echo test' };
  fs.writeFileSync(script, 'existing script');
  await assert.rejects(runLocalAction(action, { scope: 'full' }), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(script, 'utf8'), 'existing script');
  assert.equal(spawn.mock.callCount(), 0);

  fs.unlinkSync(script);
  const pending = runLocalAction(action, { scope: 'full' });
  const { executable, child } = await invocation.promise;
  try {
    assert.equal(executable, 'R:\\System Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    if (platform.value !== 'win32') assert.equal(fs.statSync(script).mode & 0o777, 0o600);
    assert.match(fs.readFileSync(script, 'utf8'), /^\ufeffecho test/);
  } finally {
    child.emit('close', 0, null);
    await pending;
  }
  assert.equal(fs.existsSync(script), false);
});

test('cancelling a shell whose spawn failed closes its pipes without signalling a missing PID', async (t) => {
  const controller = new AbortController();
  const child = fakeProc(undefined);
  const destroyed = new Set();
  child.stdout.destroy = () => destroyed.add('stdout');
  child.stderr.destroy = () => destroyed.add('stderr');
  const spawn = t.mock.method(childProcess, 'spawn', () => {
    process.nextTick(() => child.emit('error', Object.assign(new Error('spawn failed'), { code: 'ENOENT' })));
    controller.abort();
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });
  await assert.rejects(runLocalAction({ action: 'shell', command: 'echo test' }, { scope: 'full', signal: controller.signal }), {
    message: 'Operation aborted by user',
  });
  assert.deepEqual([...destroyed].sort(), ['stderr', 'stdout']);
});

test('cancelling a shell with an invalid PID closes its pipes but reports unconfirmed cleanup', async (t) => {
  let child;
  const spawn = t.mock.method(childProcess, 'spawn', () => child);
  const signalProcess = t.mock.method(process, 'kill', () => { throw new Error('unexpected signal'); });
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });

  for (const pid of [0, -1, 1.5, '4242']) {
    const controller = new AbortController();
    const destroyed = new Set();
    child = fakeProc(pid);
    child.stdout.destroy = () => destroyed.add('stdout');
    child.stderr.destroy = () => destroyed.add('stderr');
    spawn.mock.mockImplementation(() => {
      controller.abort();
      return child;
    });

    await assert.rejects(runLocalAction({ action: 'shell', command: 'echo test' }, { scope: 'full', signal: controller.signal }), {
      code: 'localCleanupFailed',
      message: 'shell cleanup was not confirmed',
    });
    assert.deepEqual([...destroyed].sort(), ['stderr', 'stdout']);
  }
  assert.equal(spawn.mock.callCount(), 4);
  assert.equal(signalProcess.mock.callCount(), 0);
});

async function assertUnconfirmed(pending) {
  await assert.rejects(pending, (err) => {
    assert.equal(err.message, 'shell cleanup was not confirmed');
    assert.notEqual(err.message, 'Operation aborted by user');
    assert.doesNotMatch(err.message, /timed out after|exit code /);
    return true;
  });
}

test('Windows stop and timeout clean up after the parent shell exits and confirm by pid disappearance', async (t) => {
  if (process.platform !== 'win32') {
    t.skip();
    return;
  }
  const fake = installWindowsSpawn(t);

  fake.reset({ parentAlive: false });
  const stopKill = fake.armKill();
  const controller = new AbortController();
  let stopSettled = false;
  const stopped = runLocalAction(
    { action: 'shell', command: 'ping', timeoutMs: 30000 },
    { scope: 'full', signal: controller.signal },
  );
  stopped.then(() => { stopSettled = true; }, () => { stopSettled = true; });
  await fake.spawned;
  controller.abort();
  await stopKill.started;
  assert.equal(stopSettled, false);
  assert.deepEqual(fake.calls.map((args) => args[1]), [String(CHILD_PID), String(GRANDCHILD_PID)]);
  fake.setKillEffect(() => {});
  stopKill.finish(1);
  await assertUnconfirmed(stopped);

  fake.reset({ parentAlive: false });
  const timeoutKill = fake.armKill();
  let timeoutSettled = false;
  const timedOut = runLocalAction(
    { action: 'shell', command: 'ping', timeoutMs: 1000 },
    { scope: 'full' },
  );
  timedOut.then(() => { timeoutSettled = true; }, () => { timeoutSettled = true; });
  await timeoutKill.started;
  assert.equal(timeoutSettled, false);
  assert.deepEqual(fake.calls.map((args) => args[1]), [String(CHILD_PID), String(GRANDCHILD_PID)]);
  timeoutKill.finish(255);
  const timeoutResult = await timedOut;
  assert.match(timeoutResult, /^timed out after 1000 ms/);
  assert.doesNotMatch(timeoutResult, /shell cleanup was not confirmed/);

  fake.reset({ parentAlive: false });
  fake.setListingFails(true);
  const listingController = new AbortController();
  const listingStopped = runLocalAction(
    { action: 'shell', command: 'ping', timeoutMs: 30000 },
    { scope: 'full', signal: listingController.signal },
  );
  await fake.spawned;
  listingController.abort();
  await assertUnconfirmed(listingStopped);
  assert.deepEqual(fake.calls, []);

  fake.reset({ parentAlive: true });
  fake.setKillEffect((pid) => {
    if (pid === PARENT_PID) fake.remove(pid);
    else fake.deleteSubtree(pid);
  });
  const survivorKill = fake.armKill();
  const survivorController = new AbortController();
  let survivorSettled = false;
  const survivorStopped = runLocalAction(
    { action: 'shell', command: 'ping', timeoutMs: 30000 },
    { scope: 'full', signal: survivorController.signal },
  );
  survivorStopped.then(() => { survivorSettled = true; }, () => { survivorSettled = true; });
  await fake.spawned;
  survivorController.abort();
  await survivorKill.started;
  assert.equal(survivorSettled, false);
  assert.deepEqual(fake.calls.map((args) => args[1]), [String(PARENT_PID)]);
  survivorKill.finish(255);
  await assert.rejects(survivorStopped, { message: 'Operation aborted by user' });
  assert.deepEqual(fake.calls.map((args) => args[1]), [String(PARENT_PID), String(CHILD_PID), String(GRANDCHILD_PID)]);

  fake.reset({ parentAlive: true });
  fake.setKillEffect((pid) => {
    if (pid === PARENT_PID) fake.remove(pid);
  });
  const failedSurvivorKill = fake.armKill();
  const failedSurvivorController = new AbortController();
  const failedSurvivorStopped = runLocalAction(
    { action: 'shell', command: 'ping', timeoutMs: 30000 },
    { scope: 'full', signal: failedSurvivorController.signal },
  );
  await fake.spawned;
  failedSurvivorController.abort();
  await failedSurvivorKill.started;
  assert.deepEqual(fake.calls.map((args) => args[1]), [String(PARENT_PID)]);
  failedSurvivorKill.finish(1);
  await assertUnconfirmed(failedSurvivorStopped);
  assert.deepEqual(fake.calls.map((args) => args[1]), [String(PARENT_PID), String(CHILD_PID), String(GRANDCHILD_PID)]);
});

test('Windows stop and timeout succeed on taskkill success codes, a live parent, and no descendants', async (t) => {
  if (process.platform !== 'win32') {
    t.skip();
    return;
  }
  const fake = installWindowsSpawn(t);

  fake.reset({ parentAlive: false });
  const stopKill = fake.armKill();
  const stopController = new AbortController();
  const stopped = runLocalAction(
    { action: 'shell', command: 'ping', timeoutMs: 30000 },
    { scope: 'full', signal: stopController.signal },
  );
  await fake.spawned;
  stopController.abort();
  await stopKill.started;
  assert.deepEqual(fake.calls.map((args) => args[1]), [String(CHILD_PID), String(GRANDCHILD_PID)]);
  stopKill.finish(0);
  await assert.rejects(stopped, { message: 'Operation aborted by user' });

  fake.reset({ parentAlive: false });
  fake.setKillEffect(() => {});
  const timeoutKill = fake.armKill();
  const timedOut = runLocalAction(
    { action: 'shell', command: 'ping', timeoutMs: 1000 },
    { scope: 'full' },
  );
  await timeoutKill.started;
  assert.deepEqual(fake.calls.map((args) => args[1]), [String(CHILD_PID), String(GRANDCHILD_PID)]);
  timeoutKill.finish(128);
  const timeoutResult = await timedOut;
  assert.match(timeoutResult, /^timed out after 1000 ms/);
  assert.doesNotMatch(timeoutResult, /shell cleanup was not confirmed/);

  fake.reset({ parentAlive: true });
  fake.setKillEffect((pid) => {
    if (pid === PARENT_PID) fake.remove(pid);
    else fake.deleteSubtree(pid);
  });
  const liveParentKill = fake.armKill();
  const liveParentTimedOut = runLocalAction(
    { action: 'shell', command: 'ping', timeoutMs: 1000 },
    { scope: 'full' },
  );
  await liveParentKill.started;
  assert.deepEqual(fake.calls.map((args) => args[1]), [String(PARENT_PID)]);
  liveParentKill.finish(255);
  const liveParentResult = await liveParentTimedOut;
  assert.match(liveParentResult, /^timed out after 1000 ms/);
  assert.deepEqual(fake.calls.map((args) => args[1]), [String(PARENT_PID), String(CHILD_PID), String(GRANDCHILD_PID)]);

  fake.reset({ parentAlive: false });
  fake.remove(CHILD_PID);
  fake.remove(GRANDCHILD_PID);
  fake.remove(CONHOST_PID);
  const emptyController = new AbortController();
  const emptyStopped = runLocalAction(
    { action: 'shell', command: 'ping', timeoutMs: 30000 },
    { scope: 'full', signal: emptyController.signal },
  );
  await fake.spawned;
  emptyController.abort();
  await assert.rejects(emptyStopped, { message: 'Operation aborted by user' });
  assert.deepEqual(fake.calls, []);
});

test('Windows process listing failures include the failure reason in diagnostic output', async (t) => {
  if (process.platform !== 'win32') {
    t.skip();
    return;
  }
  const fake = installWindowsSpawn(t);
  const warnings = [];
  t.mock.method(console, 'warn', (message) => { warnings.push(String(message)); });
  fake.reset({ parentAlive: false });
  fake.setListingFails(true);
  const controller = new AbortController();
  const stopped = runLocalAction(
    { action: 'shell', command: 'ping', timeoutMs: 30000 },
    { scope: 'full', signal: controller.signal },
  );
  await fake.spawned;
  controller.abort();
  await assertUnconfirmed(stopped);
  assert.ok(warnings.some((message) => (
    message.includes('Windows process listing failed') && message.includes('PowerShell exited with code 1')
  )));
});

test('Windows process listing fails closed when PowerShell exits 0 without completion marker', async (t) => {
  if (process.platform !== 'win32') {
    t.skip();
    return;
  }
  const fake = installWindowsSpawn(t);
  const warnings = [];
  t.mock.method(console, 'warn', (message) => { warnings.push(String(message)); });
  fake.reset({ parentAlive: false });
  fake.setListingTruncated(true);
  const controller = new AbortController();
  const stopped = runLocalAction(
    { action: 'shell', command: 'ping', timeoutMs: 30000 },
    { scope: 'full', signal: controller.signal },
  );
  await fake.spawned;
  controller.abort();
  await assertUnconfirmed(stopped);
  assert.ok(warnings.some((message) => (
    message.includes('Windows process listing failed') && message.includes('before completing process listing')
  )));
});

test('Windows process listing bounds queued requests by total deadline without dispatching expired ones', async (t) => {
  if (process.platform !== 'win32') {
    t.skip();
    return;
  }
  let spawnCount = 0;
  const warnings = [];
  t.mock.method(console, 'warn', (message) => { warnings.push(String(message)); });
  const spawn = t.mock.method(childProcess, 'spawn', (_file, args) => {
    const argsText = (args ?? []).join(' ');
    assert.ok(argsText.includes('Win32_Process'));
    spawnCount += 1;
    const proc = fakeProc(7778);
    const timer = setTimeout(() => {
      const text = `${PARENT_PID}\t${UNRELATED_PID}\tpowershell.exe\t${new Date().toISOString()}\n__BRIDGE_WIN32_PROCESS_END__\n`;
      proc.stdout.emit('data', Buffer.from(text, 'utf8'));
      proc.emit('close', 0, null);
    }, 150);
    proc.kill = () => clearTimeout(timer);
    return proc;
  });
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });
  const started = Date.now();
  const first = listWindowsProcesses(1000);
  const second = listWindowsProcesses(40);
  assert.equal(await second, null);
  assert.ok(Date.now() - started < 130, `expired queued request took ${Date.now() - started}ms`);
  assert.ok(warnings.some((message) => message.includes('Windows process listing failed')));
  const firstResult = await first;
  assert.ok(Array.isArray(firstResult) && firstResult.length === 1);
  assert.equal(spawnCount, 1);
});

test('Windows listing counts decoded UTF-8 bytes across chunks and resets the budget per request', async (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  t.after(() => Object.defineProperty(process, 'platform', platform));

  const limit = 1024 * 1024;
  const creationDate = '2026-01-01T00:00:00.000Z';
  const row = `4242\t1\t한.exe\t${creationDate}\n`;
  const sentinel = '__BRIDGE_WIN32_PROCESS_END__\n';
  const used = Buffer.byteLength(row) + Buffer.byteLength(sentinel) + 1;
  const filler = `${'😀'.repeat(Math.floor((limit - used) / 4))}${' '.repeat((limit - used) % 4)}\n`;
  const chunkSize = 16_381;
  const workers = [];
  const warnings = [];
  let responseIndex = 0;
  t.mock.method(console, 'warn', (message) => warnings.push(message));
  const spawn = t.mock.method(childProcess, 'spawn', (_file, args) => {
    assert.ok(args.some((arg) => arg.includes('Win32_Process')));
    const proc = fakeProc(7778);
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.kill = () => proc.emit('close', null, 'SIGTERM');
    workers.push(proc);
    proc.stdin.on('data', () => {
      const index = responseIndex++;
      const body = Buffer.from(`${index === 2 ? ' ' : ''}${index < 3 ? filler : ''}${row}`);
      for (let i = 0; i < body.length; i += chunkSize) {
        proc.stdout.write(body.subarray(i, i + chunkSize));
      }
      proc.stdout.write(sentinel.slice(0, 1));
      proc.stdout.write(sentinel.slice(1, 8));
      proc.stdout.write(sentinel.slice(8));
    });
    return proc;
  });
  syncBuiltinESMExports();
  t.after(() => {
    for (const worker of workers) worker.emit('close', 0, null);
    spawn.mock.restore();
    syncBuiltinESMExports();
  });

  const byteLength = Buffer.byteLength;
  let measuredBytes = 0;
  const lengths = t.mock.method(Buffer, 'byteLength', (value, encoding) => {
    const bytes = byteLength(value, encoding);
    measuredBytes += bytes;
    return bytes;
  });
  const expected = [{ pid: 4242, parentPid: 1, name: '한.exe', creationDate }];
  try {
    assert.deepEqual(await listWindowsProcesses(), expected);
    assert.deepEqual(await listWindowsProcesses(), expected);
    assert.equal(workers.length, 1);
    assert.equal(await listWindowsProcesses(), null);
    assert.match(warnings[0], /output exceeded 1048576/);
    assert.deepEqual(await listWindowsProcesses(), expected);
    assert.equal(workers.length, 2);
  } finally {
    lengths.mock.restore();
  }
  assert.ok(measuredBytes < 4 * limit, `measured ${measuredBytes} UTF-8 bytes for three 1 MiB replies`);
});

test('Windows cleanup refuses to kill children when the root pid has been reused', async (t) => {
  if (process.platform !== 'win32') {
    t.skip();
    return;
  }
  const fake = installWindowsSpawn(t);
  fake.reset({ parentAlive: false });
  fake.addListingRow({
    pid: PARENT_PID,
    parentPid: UNRELATED_PID,
    name: 'unrelated.exe',
    offsetMs: 100,
  });
  const controller = new AbortController();
  const stopped = runLocalAction(
    { action: 'shell', command: 'ping', timeoutMs: 30000 },
    { scope: 'full', signal: controller.signal },
  );
  await fake.spawned;
  controller.abort();
  await assertUnconfirmed(stopped);
  assert.deepEqual(fake.calls, []);
});

test('Windows cleanup failure includes captured output on stop and timeout', async (t) => {
  if (process.platform !== 'win32') {
    t.skip();
    return;
  }
  const fake = installWindowsSpawn(t);

  fake.reset({ parentAlive: false });
  fake.setKillEffect(() => {});
  const stopKill = fake.armKill();
  const stopController = new AbortController();
  const stopped = runLocalAction(
    { action: 'shell', command: 'ping', timeoutMs: 30000 },
    { scope: 'full', signal: stopController.signal },
  );
  await fake.spawned;
  fake.lastShell.stdout.emit('data', Buffer.from('partial out\n', 'utf8'));
  fake.lastShell.stderr.emit('data', Buffer.from('partial err\n', 'utf8'));
  stopController.abort();
  await stopKill.started;
  assert.deepEqual(fake.calls.map((args) => args[1]), [String(CHILD_PID), String(GRANDCHILD_PID)]);
  stopKill.finish(1);
  await assert.rejects(stopped, (err) => {
    assert.ok(err.message.startsWith('shell cleanup was not confirmed\n'));
    assert.match(err.message, /stdout:\npartial out/);
    assert.match(err.message, /stderr:\npartial err/);
    return true;
  });

  fake.reset({ parentAlive: false });
  fake.setKillEffect(() => {});
  const timeoutKill = fake.armKill();
  const timedOut = runLocalAction(
    { action: 'shell', command: 'ping', timeoutMs: 1000 },
    { scope: 'full' },
  );
  await fake.spawned;
  fake.lastShell.stdout.emit('data', Buffer.from('timeout out\n', 'utf8'));
  fake.lastShell.stderr.emit('data', Buffer.from('timeout err\n', 'utf8'));
  await timeoutKill.started;
  assert.deepEqual(fake.calls.map((args) => args[1]), [String(CHILD_PID), String(GRANDCHILD_PID)]);
  timeoutKill.finish(1);
  await assert.rejects(timedOut, (err) => {
    assert.ok(err.message.startsWith('shell cleanup was not confirmed\n'));
    assert.match(err.message, /stdout:\ntimeout out/);
    assert.match(err.message, /stderr:\ntimeout err/);
    return true;
  });
});

for (const survivingMember of [false, true]) {
  test(`non-Windows shell abort ${survivingMember ? 'fails with a surviving group member' : 'succeeds with only a zombie leader'}`, async (t) => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
    const shell = fakeProc(PARENT_PID);
    let markSpawned;
    const spawned = new Promise((resolve) => { markSpawned = resolve; });
    t.mock.method(childProcess, 'spawn', () => {
      markSpawned();
      return shell;
    });
    t.mock.method(childProcess, 'execFile', (_file, _args, _options, callback) => {
      const member = survivingMember ? `${PARENT_PID} S\n` : '';
      queueMicrotask(() => callback(null, `${PARENT_PID} Z\n${UNRELATED_PID} S\n${member}`));
    });
    const originalKill = process.kill;
    t.mock.method(process, 'kill', (pid, signal) => {
      if (pid === -PARENT_PID) return true;
      return originalKill.call(process, pid, signal);
    });
    syncBuiltinESMExports();
    t.after(() => {
      Object.defineProperty(process, 'platform', platform);
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });

    const controller = new AbortController();
    const pending = runLocalAction({ action: 'shell', command: 'sleep 30' }, {
      scope: 'full', signal: controller.signal,
    });
    await spawned;
    controller.abort();
    await assert.rejects(pending, survivingMember
      ? { code: 'localCleanupFailed' }
      : { message: 'Operation aborted by user' });
  });
}

test('non-Windows stop and timeout still signal the process group', async (t) => {
  if (process.platform === 'win32') {
    t.skip();
    return;
  }
  const kills = [];
  let killFails = false;
  const originalKill = process.kill;
  process.kill = (pid, signal) => {
    if (typeof pid === 'number' && pid < 0) {
      kills.push([pid, signal]);
      if (signal === 0) throw Object.assign(new Error('process group exited'), { code: 'ESRCH' });
      if (killFails) {
        const err = new Error('operation not permitted');
        err.code = 'EPERM';
        throw err;
      }
      return true;
    }
    return originalKill.call(process, pid, signal);
  };
  t.after(() => { process.kill = originalKill; });
  let markSpawned;
  const spawned = new Promise((resolve) => { markSpawned = resolve; });
  const spawn = t.mock.method(childProcess, 'spawn', () => {
    const shell = fakeProc(PARENT_PID);
    shell.exitCode = 0;
    queueMicrotask(() => markSpawned());
    return shell;
  });
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });

  const controller = new AbortController();
  const aborted = runLocalAction(
    { action: 'shell', command: 'sleep 30', timeoutMs: 30000 },
    { scope: 'full', signal: controller.signal },
  );
  await spawned;
  controller.abort();
  await assert.rejects(aborted, { message: 'Operation aborted by user' });
  assert.deepEqual(kills, [[-PARENT_PID, 'SIGKILL'], [-PARENT_PID, 0]]);

  const timedOut = await runLocalAction(
    { action: 'shell', command: 'sleep 30', timeoutMs: 1000 },
    { scope: 'full' },
  );
  assert.match(timedOut, /^timed out after 1000 ms/);
  assert.doesNotMatch(timedOut, /shell cleanup was not confirmed/);
  assert.deepEqual(kills.slice(-2), [[-PARENT_PID, 'SIGKILL'], [-PARENT_PID, 0]]);

  killFails = true;
  const failedController = new AbortController();
  const failedAbort = runLocalAction(
    { action: 'shell', command: 'sleep 30', timeoutMs: 30000 },
    { scope: 'full', signal: failedController.signal },
  );
  await spawned;
  failedController.abort();
  await assertUnconfirmed(failedAbort);
});
