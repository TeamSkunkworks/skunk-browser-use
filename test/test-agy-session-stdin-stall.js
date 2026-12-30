import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { AgySession } from '../bridge/backends/agy-session.js';
import { AgentSession } from '../bridge/backends/agent-session.js';
import { spawnCliProcess } from '../bridge/backends/cli-process-group.js';
import { PAUSE_ABORT_REASON } from '../bridge/backends/agent-process.js';

process.env.AGY_BRIDGE_TOKEN ||= `agy-test-token-${process.pid}`;
const { askSession, closeSession, resetSessionFactory, setSessionFactory } = await import('../bridge/server.js');

const LARGE_PARTS = [{ kind: 'message', text: 'x'.repeat(256 * 1024) }];
const META = { step: 1, attempt: 1 };

function stalledSession({ silenceLimitMs = 60_000 } = {}) {
  const writes = [];
  const flushes = [];
  const session = new AgySession({ goal: '재현', agyPath: 'agy' });
  session.proc = {
    stdin: {
      write(line, cb) {
        writes.push(line);
        flushes.push(cb);
      },
      end() {},
      destroyed: false,
    },
    kill() {},
  };
  session.dead = false;
  session.silenceLimitMs = silenceLimitMs;
  return { session, writes, flushes };
}

async function releaseStdin(flushes) {
  while (flushes.length) flushes.shift()();
  await new Promise((resolve) => setImmediate(resolve));
}

async function collectUnhandled(run) {
  const reasons = [];
  const onUnhandled = (reason) => reasons.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    await run();
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  return reasons;
}

const resultLine = (message, totalTokens) => JSON.stringify({
  event: 'result',
  result: {
    status: 'SUCCESS',
    structured_output: { action: 'done', message },
    usage: totalTokens === undefined ? undefined : { total_tokens: totalTokens },
  },
}) + '\n';

test('abort while stdin is stalled rejects exchange without an unhandled rejection', { timeout: 5000 }, async () => {
  const { session, writes, flushes } = stalledSession();
  const controller = new AbortController();
  let written = false;
  const unhandled = await collectUnhandled(async () => {
    const exchange = session.exchange(LARGE_PARTS, controller.signal, () => { written = true; }, META);
    controller.abort();
    await assert.rejects(exchange, { code: 'ABORTED' });
  });
  assert.deepEqual(unhandled, []);
  assert.equal(writes.length, 1);
  await releaseStdin(flushes);
  assert.equal(written, true);
});

test('silence timeout while stdin is stalled rejects exchange without an unhandled rejection', { timeout: 5000 }, async () => {
  const { session, flushes } = stalledSession({ silenceLimitMs: 20 });
  const unhandled = await collectUnhandled(async () => {
    await assert.rejects(session.exchange(LARGE_PARTS, undefined, undefined, META), { code: 'AGENT_SESSION_TIMEOUT' });
  });
  assert.deepEqual(unhandled, []);
  await releaseStdin(flushes);
});

test('stale result from an aborted stalled turn is discarded and the next turn gets its own result', { timeout: 5000 }, async () => {
  const { session, flushes } = stalledSession();
  const controller = new AbortController();
  const aborted = session.exchange(LARGE_PARTS, controller.signal, undefined, META);
  controller.abort();
  await assert.rejects(aborted, { code: 'ABORTED' });
  await releaseStdin(flushes);

  const next = session.exchange([{ kind: 'message', text: 'next' }], undefined, undefined, META);
  await releaseStdin(flushes);
  session.onData(resultLine('stale'));
  session.onData(resultLine('fresh'));
  const { action } = await next;
  assert.equal(action.message, 'fresh');
});

test('a pause during a stalled write makes the next turn resend the full observation', { timeout: 5000 }, async () => {
  const { session, writes, flushes } = stalledSession();
  const controller = new AbortController();
  const page = { url: 'https://example.com', title: 'Ex', snapshotText: 'body text', interactiveElements: [{ ref: 1, role: 'button', name: '필터' }], step: 1 };
  const paused = session.turn(page, controller.signal, META);
  controller.abort(PAUSE_ABORT_REASON);
  await assert.rejects(paused, { code: 'PAUSED' });
  await releaseStdin(flushes);

  const next = session.turn(page, undefined, META);
  await releaseStdin(flushes);
  session.onData(resultLine('stale'));
  session.onData(resultLine('fresh'));
  const { action } = await next;
  assert.equal(action.message, 'fresh');
  const nextPrompt = JSON.parse(writes[1]).message.content;
  assert.ok(nextPrompt.includes('The previous model query was paused before execution, so that action was not run.'));
  assert.ok(!nextPrompt.includes('Page unchanged since'));
});

test('a stalled write from an aborted turn does not clear the goal of a run started after it', { timeout: 5000 }, async () => {
  const { session, writes, flushes } = stalledSession();
  const controller = new AbortController();
  const page = { url: 'https://example.com', title: 'Ex', snapshotText: 'body text', interactiveElements: [], step: 1 };
  const aborted = session.turn(page, controller.signal, META);
  controller.abort();
  await assert.rejects(aborted, { code: 'ABORTED' });
  session.beginRun({ runId: 'run-2', goal: 'second goal' });
  await releaseStdin(flushes);

  const next = session.turn(page, undefined, META);
  await releaseStdin(flushes);
  session.onData(resultLine('stale'));
  session.onData(resultLine('fresh'));
  await next;
  assert.ok(JSON.parse(writes[1]).message.content.includes('second goal'));
});

test('exchange settles only after its write callback runs, even when the result arrives first', { timeout: 5000 }, async () => {
  const { session, flushes } = stalledSession();
  const events = [];
  const exchange = session.exchange(LARGE_PARTS, undefined, () => events.push('written'), META)
    .then((result) => {
      events.push('settled');
      return result;
    });
  session.onData(resultLine('early'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, []);
  await releaseStdin(flushes);
  await exchange;
  assert.deepEqual(events, ['written', 'settled']);
});

for (const abort of [true, false]) {
  test(`${abort ? 'abort' : 'timeout'} settles a stalled write after the result arrives`, { timeout: 5000 }, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { session, flushes } = stalledSession({ silenceLimitMs: 100 });
    const controller = new AbortController();
    const exchange = session.exchange(LARGE_PARTS, controller.signal, undefined, META);
    const failure = assert.rejects(exchange, {
      code: abort ? 'ABORTED' : 'AGENT_SESSION_TIMEOUT',
      usage: { totalTokens: 40 },
    });
    session.onData(resultLine('abandoned', 40));
    await new Promise((resolve) => setImmediate(resolve));
    if (abort) controller.abort();
    else t.mock.timers.tick(100);
    await failure;

    const next = session.exchange([{ kind: 'message', text: 'next' }], undefined, undefined, META);
    flushes[1]();
    session.onData(resultLine('fresh', 70));
    const { action, usage } = await next;
    assert.equal(action.message, 'fresh');
    assert.deepEqual(usage, { totalTokens: 30 });
  });
}

for (const { confirmed, naturalExit, label } of [
  { confirmed: true, label: 'waits past 3s for child confirmation' },
  { confirmed: false, label: 'rejects when a child is still running' },
  { confirmed: true, naturalExit: true, label: 'reaps children as soon as the CLI closes' },
]) {
  test(`Windows session ${label}`, { timeout: 5000 }, async (t) => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    t.after(() => Object.defineProperty(process, 'platform', platform));
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });

    const rootPid = 4242;
    const childPid = 5252;
    const root = Object.assign(new EventEmitter(), {
      pid: rootPid,
      exitCode: null,
      signalCode: null,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill() {},
    });
    const worker = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill() {},
    });
    t.after(() => worker.emit('close', 0, null));
    let childCreatedAt;
    worker.stdin.on('data', () => {
      worker.stdout.write(`${childPid}\t${rootPid}\tagy-child.exe\t${childCreatedAt}\n__BRIDGE_WIN32_PROCESS_END__\n`);
    });

    let childAlive = true;
    let allowChildExit = confirmed;
    t.mock.method(process, 'kill', (pid, signal) => {
      assert.equal(signal, 0);
      if (pid === childPid && childAlive) return true;
      throw Object.assign(new Error('process not found'), { code: 'ESRCH' });
    });
    const childStopStarted = Promise.withResolvers();
    const spawn = t.mock.method(childProcess, 'spawn', (file, args) => {
      if (String(file).endsWith('taskkill.exe')) {
        const taskkill = new EventEmitter();
        if (Number(args[1]) === childPid) {
          setTimeout(() => {
            childAlive = !allowChildExit;
            taskkill.emit('exit', 0);
          }, 3100);
          childStopStarted.resolve();
        } else {
          assert.equal(Number(args[1]), rootPid);
          queueMicrotask(() => {
            root.exitCode = 0;
            root.emit('exit', 0, null);
            taskkill.emit('exit', 0);
          });
        }
        return taskkill;
      }
      if (args.includes('-NonInteractive')) return worker;
      childCreatedAt = new Date().toISOString();
      t.mock.timers.tick(1500);
      return root;
    });
    syncBuiltinESMExports();
    t.after(() => {
      spawn.mock.restore();
      syncBuiltinESMExports();
    });

    const session = new AgySession({ agyPath: 'agy' });
    await session.start();
    if (naturalExit) {
      root.exitCode = 0;
      root.emit('exit', 0, null);
      root.emit('close', 0, null);
      await childStopStarted.promise;
    }
    const closing = session.close();
    const outcome = closing.then(() => 'closed', (err) => err.code);
    const started = await Promise.race([childStopStarted.promise.then(() => true), outcome]);
    assert.equal(started, true, 'shutdown must verify the child after the root exits');
    assert.equal(root.exitCode, 0);

    t.mock.timers.tick(3001);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(root.stdout.destroyed, false, 'session cleanup must still be waiting for the child');

    t.mock.timers.tick(99);
    if (!confirmed) {
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(1000);
    }
    assert.equal(await outcome, confirmed ? 'closed' : 'cliCleanupFailed');
    if (!naturalExit) assert.equal(root.stdout.destroyed, true);
    assert.equal(spawn.mock.calls.filter(({ arguments: [, args] }) => Number(args[1]) === childPid).length, 1);
    if (!confirmed) {
      allowChildExit = true;
      const retry = session.close();
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(3100);
      await retry;
      assert.equal(spawn.mock.calls.filter(({ arguments: [, args] }) => Number(args[1]) === childPid).length, 2);
    }
  });
}

function drainingProcess(t, pid) {
  const proc = Object.assign(new EventEmitter(), {
    pid,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new EventEmitter(),
    exitCode: null,
    signalCode: null,
    kill() {},
  });
  const writes = [];
  const { promise: written, resolve: notifyWrite } = Promise.withResolvers();
  proc.stdin.write = (line, callback) => {
    writes.push(line);
    notifyWrite(callback);
  };
  proc.stdin.end = () => {};
  const spawn = t.mock.method(childProcess, 'spawn', () => proc);
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });
  return {
    proc,
    writes,
    written,
    exit(code = 1) {
      proc.exitCode = code;
      proc.emit('exit', code, null);
    },
    close() {
      proc.stdout.end();
      proc.stderr.end();
      proc.emit('close', proc.exitCode, null);
    },
  };
}

test('Agy signals its surviving process group immediately when the CLI closes', { skip: process.platform === 'win32' }, async (t) => {
  const pid = 4242;
  const child = drainingProcess(t, pid);
  const signals = [];
  let groupAlive = true;
  t.mock.method(process, 'kill', (target, signal) => {
    assert.equal(target, -pid);
    if (!groupAlive) throw Object.assign(new Error('process not found'), { code: 'ESRCH' });
    if (signal !== 0) {
      signals.push(signal);
      groupAlive = false;
    }
    return true;
  });

  const session = new AgySession({ agyPath: 'agy' });
  await session.start();
  try {
    child.exit(0);
    child.close();
    assert.deepEqual(signals, ['SIGTERM']);
  } finally {
    await session.close();
  }
  assert.deepEqual(signals, ['SIGTERM']);
});

test('bridge uses the result after agy exits without resending the prompt', { timeout: 5000 }, async (t) => {
  const child = drainingProcess(t);
  const ws = {};
  const session = new AgySession({ goal: '요약', agyPath: 'agy' });
  setSessionFactory(() => session);
  t.after(async () => {
    resetSessionFactory();
    await closeSession(ws);
  });
  const result = askSession(ws, { goal: '요약', step: 1, url: 'https://example.com/' });
  let settled = false;
  const markSettled = () => { settled = true; };
  result.then(markSettled, markSettled);
  const completeWrite = await child.written;
  const epipe = Object.assign(new Error('broken pipe'), { code: 'EPIPE' });
  completeWrite(epipe);
  await new Promise((resolve) => setImmediate(resolve));
  child.proc.stdin.emit('error', epipe);
  child.proc.stdout.write(resultLine('마지막 응답'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, 'the turn waits for stdio to close');
  child.exit();
  child.close();
  assert.equal((await result).action.message, '마지막 응답');
  assert.equal(child.writes.length, 1);
});

test('agy classifies login diagnostics drained after EPIPE', { timeout: 5000 }, async (t) => {
  const child = drainingProcess(t);
  const session = new AgySession({ agyPath: 'agy' });
  await session.start();
  t.after(() => session.close());
  const exchange = session.exchange(LARGE_PARTS, undefined, undefined, META);
  const failure = assert.rejects(exchange, {
    code: 'AGENT_NOT_LOGGED_IN',
    message: 'broken pipe: Please sign in',
  });
  const epipe = Object.assign(new Error('broken pipe'), { code: 'EPIPE' });
  (await child.written)(epipe);
  child.proc.stdin.emit('error', epipe);
  child.exit();
  child.proc.stderr.write('Please sign in');
  child.close();
  await failure;
});

test('agy accepts a final result without a trailing newline', { timeout: 5000 }, async (t) => {
  const child = drainingProcess(t);
  const session = new AgySession({ agyPath: 'agy' });
  await session.start();
  t.after(() => session.close());
  const exchange = session.exchange(LARGE_PARTS, undefined, undefined, META);
  (await child.written)();
  child.exit();
  child.proc.stdout.write(resultLine('마지막 줄').trimEnd());
  child.close();
  assert.equal((await exchange).action.message, '마지막 줄');
});

for (const { label, exitCode, diagnostic, code } of [
  { label: 'non-auth failure', exitCode: 1, diagnostic: '연결 실패: network error', code: 'AGENT_SESSION_ENDED' },
  { label: 'CLI login failure', exitCode: 1, diagnostic: '로그인 필요: Please sign in', code: 'AGENT_NOT_LOGGED_IN' },
  { label: 'CLI login failure with a negative exit code', exitCode: -1073741510, diagnostic: '로그인 필요: Please sign in', code: 'AGENT_NOT_LOGGED_IN' },
  { label: 'login hint on clean exit', exitCode: 0, diagnostic: '로그인 안내: Please sign in', code: 'AGENT_SESSION_ENDED' },
]) {
  test(`agy classifies stderr delivered between exit and close: ${label}`, { timeout: 5000 }, async (t) => {
    const child = drainingProcess(t);
    const session = new AgySession({ agyPath: 'agy' });
    await session.start();
    t.after(() => session.close());
    const exchange = session.exchange(LARGE_PARTS, undefined, undefined, META);
    const expected = { code, message: `agy session ended: ${diagnostic}` };
    const failure = assert.rejects(exchange, expected);
    (await child.written)();
    const stderr = Buffer.from(diagnostic);
    child.proc.stderr.write(stderr.subarray(0, 1));
    child.exit(exitCode);
    child.proc.stderr.write(stderr.subarray(1));
    child.close();
    await failure;
    await assert.rejects(session.sendTurn(LARGE_PARTS, undefined, undefined, META), expected);
    await assert.rejects(session.turn({ step: 1 }), expected);
    await assert.rejects(session.retry({ step: 1 }), expected);
    await assert.rejects(session.ask({ step: 1 }), expected);
  });
}

for (const abort of [true, false]) {
  test(`${abort ? 'abort' : 'timeout'} stops waiting for agy output after exit`, { timeout: 5000 }, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const child = drainingProcess(t);
    const session = new AgySession({ agyPath: 'agy' });
    session.silenceLimitMs = 100;
    await session.start();
    t.after(() => session.close());
    const controller = new AbortController();
    const exchange = session.exchange(LARGE_PARTS, controller.signal, undefined, META);
    const failure = assert.rejects(exchange, { code: abort ? 'ABORTED' : 'AGENT_SESSION_TIMEOUT' });
    (await child.written)();
    child.exit();
    t.mock.timers.tick(50);
    child.proc.stdout.write(resultLine('늦은 응답'));
    if (abort) controller.abort();
    else t.mock.timers.tick(50);
    await failure;
    await session.close();
    assert.ok(child.proc.stdout.destroyed);
    assert.ok(child.proc.stderr.destroyed);
  });
}

test('AgySession close can be retried after cleanup fails', async (t) => {
  const error = Object.assign(new Error('cleanup failed'), { code: 'cliCleanupFailed' });
  let attempts = 0;
  t.mock.method(AgentSession.prototype, 'close', async () => {
    if (++attempts === 1) throw error;
  });
  const session = new AgySession({ agyPath: 'agy' });

  await assert.rejects(session.close(), error);
  await session.close();
  assert.equal(attempts, 2);
});

for (const action of ['close', 'start']) {
  test(`AgySession ${action} retries a failed process group cleanup`, async (t) => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'linux' });
    t.after(() => Object.defineProperty(process, 'platform', platform));
    const proc = Object.assign(new EventEmitter(), {
      pid: 12345,
      exitCode: 0,
      signalCode: null,
      stdin: { end() {} },
      stdout: { destroy() {} },
      stderr: { destroy() {} },
    });
    const spawn = t.mock.method(childProcess, 'spawn', () => proc);
    syncBuiltinESMExports();
    t.after(() => {
      spawn.mock.restore();
      syncBuiltinESMExports();
    });
    let calls = 0;
    t.mock.method(process, 'kill', () => {
      calls++;
      throw Object.assign(new Error('kill failed'), { code: calls <= (action === 'start' ? 2 : 1) ? 'EACCES' : 'ESRCH' });
    });
    const session = new AgySession({ agyPath: 'agy' });
    session.proc = spawnCliProcess('agy', []);
    await assert.rejects(session.close(), { code: 'cliCleanupFailed' });
    if (action === 'start') {
      const error = new Error('startup reached');
      t.mock.method(session, 'prepareDirectory', async () => { throw error; });
      await assert.rejects(session.start(), { code: 'cliCleanupFailed' });
      assert.equal(calls, 2);
      await assert.rejects(session.start(), error);
      await session.close();
    } else {
      await session.close();
    }
    assert.equal(calls, action === 'start' ? 3 : 2);
  });
}
