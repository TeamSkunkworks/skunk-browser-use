import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import { runLocalAction } from '../bridge/local-actions.js';

const PARENT_PID = 4242;
const CHILD_PID = 5252;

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
  let markSpawned;
  let markKill = () => {};
  let releaseKill = () => {};
  let killDone = Promise.resolve();
  let killCode = 1;
  const spawned = new Promise((resolve) => { markSpawned = resolve; });
  const spawn = t.mock.method(childProcess, 'spawn', (file, args) => {
    if (String(file).toLowerCase().includes('taskkill')) {
      calls.push(args);
      const proc = fakeProc(1);
      const done = killDone;
      markKill();
      done.then(() => {
        proc.emit('exit', killCode, null);
        proc.emit('close', killCode, null);
      });
      return proc;
    }
    const command = String(args.at(-1) ?? '');
    const script = command.match(/& '([^']+)'/)?.[1];
    const body = fs.readFileSync(script, 'utf8');
    const pidFile = body.match(/\$skunkShellPidFile = '([^']+)'/)?.[1];
    fs.writeFileSync(pidFile, `${CHILD_PID}\n`);
    const shell = fakeProc(PARENT_PID);
    shell.exitCode = 0;
    queueMicrotask(() => markSpawned());
    return shell;
  });
  syncBuiltinESMExports();
  t.after(() => {
    releaseKill();
    spawn.mock.restore();
    syncBuiltinESMExports();
  });
  return {
    calls,
    spawned,
    armKill() {
      calls.length = 0;
      killCode = 1;
      let mark;
      let release;
      const started = new Promise((resolve) => { mark = resolve; });
      const finished = new Promise((resolve) => { release = resolve; });
      markKill = mark;
      killDone = finished;
      releaseKill = release;
      return {
        started,
        finish(code) {
          killCode = code;
          release();
        },
      };
    },
  };
}
async function assertUnconfirmed(pending) {
  await assert.rejects(pending, (err) => {
    assert.equal(err.message, 'shell cleanup was not confirmed');
    assert.notEqual(err.message, 'Operation aborted by user');
    assert.doesNotMatch(err.message, /timed out after|exit code /);
    return true;
  });
}

test('Windows stop and timeout still await tree kill after the parent shell exits', async (t) => {
  if (process.platform !== 'win32') {
    t.skip();
    return;
  }
  const stop = installWindowsSpawn(t);
  const stopKill = stop.armKill();
  const controller = new AbortController();
  let stopSettled = false;
  const stopped = runLocalAction(
    { action: 'shell', command: 'ping', timeoutMs: 30000 },
    { scope: 'full', signal: controller.signal },
  );
  stopped.then(() => { stopSettled = true; }, () => { stopSettled = true; });
  await stop.spawned;
  controller.abort();
  await stopKill.started;
  assert.equal(stopSettled, false);
  assert.deepEqual(stop.calls, [['/pid', String(CHILD_PID), '/T', '/F']]);
  stopKill.finish(1);
  await assertUnconfirmed(stopped);

  const timeoutKill = stop.armKill();
  let timeoutSettled = false;
  const timedOut = runLocalAction(
    { action: 'shell', command: 'ping', timeoutMs: 1000 },
    { scope: 'full' },
  );
  timedOut.then(() => { timeoutSettled = true; }, () => { timeoutSettled = true; });
  await timeoutKill.started;
  assert.equal(timeoutSettled, false);
  assert.deepEqual(stop.calls, [['/pid', String(CHILD_PID), '/T', '/F']]);
  timeoutKill.finish(1);
  await assertUnconfirmed(timedOut);
});

test('non-Windows stop and timeout still signal the process group', async (t) => {
  if (process.platform === 'win32') {
    t.skip();
    return;
  }
  const kills = [];
  const originalKill = process.kill;
  process.kill = (pid, signal) => {
    if (typeof pid === 'number' && pid < 0) {
      kills.push([pid, signal]);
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
  assert.deepEqual(kills, [[-PARENT_PID, 'SIGKILL']]);

  const timedOut = await runLocalAction(
    { action: 'shell', command: 'sleep 30', timeoutMs: 1000 },
    { scope: 'full' },
  );
  assert.match(timedOut, /^timed out after 1000 ms/);
  assert.doesNotMatch(timedOut, /shell cleanup was not confirmed/);
  assert.deepEqual(kills.at(-1), [-PARENT_PID, 'SIGKILL']);
});
