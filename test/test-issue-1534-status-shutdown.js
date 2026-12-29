import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test, { after, before, describe } from 'node:test';
import timersPromises from 'node:timers/promises';

import { closeAgentStatusChecks, getAgentStatus, isAgentStatusShuttingDown } from '../bridge/backends/agent-backends.js';
import { createAgentProcessScope } from '../bridge/backends/agent-process.js';
import { cliGroupCleanup } from '../bridge/backends/cli-process-group.js';
import { acquireWindowsPsLock } from './test-helpers.js';

let releaseWindowsPsLock = () => {};
before(async () => {
  releaseWindowsPsLock = await acquireWindowsPsLock();
});
after(() => {
  releaseWindowsPsLock();
});

function runNodeScript(script, options = {}) {
  return new Promise((resolve) => {
    const env = {
      ...process.env,
      AGY_BRIDGE_TOKEN: process.env.AGY_BRIDGE_TOKEN || `agy-test-token-${process.pid}`,
      ...options.env,
    };
    execFile(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', ...options, env }, (err, stdout, stderr) => {
      const timedOut = Boolean(err?.killed);
      const status = err ? (typeof err.code === 'number' ? err.code : null) : 0;
      const signal = err?.signal ?? null;
      const error = err && (timedOut || (typeof err.code !== 'number' && !signal)) ? err : undefined;
      resolve({ error, status, signal, stdout, stderr });
    });
  });
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function waitForFile(filePath, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, 'utf8').trim();
      if (content) return JSON.parse(content);
    }
    await timersPromises.setTimeout(25);
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

function withTempCodexCli(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-1534-'));
  const pidFile = path.join(dir, 'pids.json');
  const workerSource = [
    "import { spawn } from 'node:child_process';",
    "import fs from 'node:fs';",
    `const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });`,
    `fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ parentPid: process.pid, childPid: child.pid }));`,
    'setInterval(() => {}, 1000);',
  ].join('\n');
  let cliPath;
  if (process.platform === 'win32') {
    const entryDir = path.join(dir, 'node_modules', '@openai', 'codex', 'bin');
    fs.mkdirSync(entryDir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', '@openai', 'codex', 'package.json'), '{"type":"module"}');
    fs.writeFileSync(path.join(entryDir, 'codex.js'), workerSource);
    cliPath = path.join(dir, 'codex.cmd');
    fs.writeFileSync(cliPath, '@echo off\r\n');
  } else {
    const workerPath = path.join(dir, 'worker.mjs');
    fs.writeFileSync(workerPath, workerSource);
    cliPath = path.join(dir, 'codex');
    fs.writeFileSync(cliPath, `#!/bin/sh\nexec "${process.execPath}" "${workerPath}" "$@"\n`);
    fs.chmodSync(cliPath, 0o755);
  }
  return body({ cliPath, pidFile }, () => fs.rmSync(dir, { recursive: true, force: true }));
}

test('closeAgentStatusChecks cancels in-flight status diagnostics and blocks new ones', async () => {
  const prevCodexPath = process.env.CODEX_PATH;
  await withTempCodexCli(async ({ cliPath, pidFile }, cleanup) => {
    process.env.CODEX_PATH = cliPath;
    let pids = null;
    try {
      const pending = getAgentStatus('codex', { force: true });
      pids = await waitForFile(pidFile);
      assert.equal(isPidAlive(pids.parentPid), true);
      assert.equal(isPidAlive(pids.childPid), true);
      await closeAgentStatusChecks();
      assert.equal(isAgentStatusShuttingDown(), true);
      assert.equal(isPidAlive(pids.parentPid), false);
      assert.equal(isPidAlive(pids.childPid), false);
      const result = await pending;
      assert.equal(result.loggedIn, false);
      await assert.rejects(
        () => getAgentStatus('codex', { force: true }),
        { code: 'bridgeShuttingDown' },
      );
    } finally {
      if (pids) {
        for (const pid of [pids.childPid, pids.parentPid]) {
          try { process.kill(pid, 'SIGKILL'); } catch {}
        }
      }
      if (prevCodexPath === undefined) delete process.env.CODEX_PATH;
      else process.env.CODEX_PATH = prevCodexPath;
      cleanup();
    }
  });
});

test('createAgentProcessScope.waitForExits rejects without looping when cleanup fails', async () => {
  const originalStop = cliGroupCleanup.stop;
  const cleanupFailure = new Error('group cleanup failed');
  cliGroupCleanup.stop = () => Promise.reject(cleanupFailure);
  try {
    const fakeCli = {
      env: {},
      spawn() {
        const proc = new EventEmitter();
        proc.stdin = new PassThrough();
        proc.stdout = new PassThrough();
        proc.stderr = new PassThrough();
        proc.kill = () => true;
        queueMicrotask(() => proc.emit('close', 0, null));
        return proc;
      },
    };
    const scope = createAgentProcessScope(fakeCli, os.tmpdir(), 'claude');
    await scope.run(['--version']);
    await assert.rejects(() => scope.waitForExits(), (err) => err === cleanupFailure);
    await assert.rejects(() => scope.close(new Error('shutdown')), (err) => err === cleanupFailure);
  } finally {
    cliGroupCleanup.stop = originalStop;
  }
});

test('Windows pause reports cleanup failure and closes stdio even without a child close event', async () => {
  const processTreeUrl = new URL('../bridge/backends/process-tree.js', import.meta.url).href;
  const agentProcessUrl = new URL('../bridge/backends/agent-process.js', import.meta.url).href;
  const result = await runNodeScript(`
    import assert from 'node:assert/strict';
    import { EventEmitter, once } from 'node:events';
    import { registerHooks } from 'node:module';
    import { PassThrough } from 'node:stream';
    import { mock } from 'node:test';

    Object.defineProperty(process, 'platform', { value: 'win32' });
    let completeCleanup;
    let scans = 0;
    globalThis.stopTree = (proc) => proc.exitCode != null ? undefined
      : new Promise((resolve) => { completeCleanup = resolve; });
    globalThis.stopDescendants = async () => { scans += 1; return true; };
    registerHooks({
      load(url, context, nextLoad) {
        if (url === ${JSON.stringify(processTreeUrl)}) {
          return {
            format: 'module',
            shortCircuit: true,
            source: 'export const killProcessTree = (...args) => globalThis.stopTree(...args); export const killWindowsProcessDescendants = () => globalThis.stopDescendants();',
          };
        }
        return nextLoad(url, context);
      },
    });

    const { PAUSE_ABORT_REASON, runAgentProcess } = await import(${JSON.stringify(agentProcessUrl)});
    mock.timers.enable({ apis: ['setTimeout'] });
    for (const mode of ['confirmed', 'failed', 'deadline']) {
      const proc = new EventEmitter();
      proc.pid = 4200;
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      const controller = new AbortController();
      const pendingExits = new Set();
      const streamClosed = once(proc.stderr, 'close');
      const result = runAgentProcess({ env: {}, spawn: () => proc }, [], { signal: controller.signal, pendingExits });
      const [exit] = pendingExits;
      const rejected = mode === 'confirmed'
        ? assert.rejects(result, (err) => err === PAUSE_ABORT_REASON)
        : assert.rejects(result, { code: 'cliCleanupFailed' });
      controller.abort(PAUSE_ABORT_REASON);
      if (mode === 'deadline') mock.timers.tick(25000);
      else completeCleanup(mode === 'confirmed');
      await streamClosed;
      assert.equal(proc.stdin.destroyed && proc.stdout.destroyed && proc.stderr.destroyed, true);
      if (mode === 'confirmed') proc.emit('close', 0);
      await rejected;
      if (mode === 'deadline') completeCleanup(false);
      if (mode === 'confirmed') await exit;
      else await assert.rejects(exit, { code: 'cliCleanupFailed' });
    }
    mock.timers.reset();

    const { createGrokBackend } = await import(${JSON.stringify(new URL('../bridge/backends/grok-backend.js', import.meta.url).href)});
    const backend = createGrokBackend({ supportsCli: () => true, isTurnComplete: () => false });
    const child = new EventEmitter();
    child.pid = 4201;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const cli = { env: {}, spawn() {
      setImmediate(() => {
        child.exitCode = 1;
        child.emit('close', 1);
      });
      return child;
    } };
    const before = scans;
    const transport = await backend.createTransport({ cli });
    await assert.rejects(transport.start(), { code: 'sessionEnded' });
    await transport.close();
    assert.equal(scans - before, 1);
  `, { timeout: 5000 });
  assert.equal(result.error, undefined, result.stderr);
  assert.equal(result.status, 0, result.stderr);
});

describe('status shutdown subprocess checks', { concurrency: process.platform === 'win32' ? 1 : 3 }, () => {
test('shutdownBridge exits with non-zero code when diagnostic cleanup fails', async () => {
  const script = `
    import { EventEmitter } from 'node:events';
    import { PassThrough } from 'node:stream';
    import { getAgentStatus } from ${JSON.stringify(new URL('../bridge/backends/agent-backends.js', import.meta.url).href)};
    import { claudeBackend } from ${JSON.stringify(new URL('../bridge/backends/claude-backend.js', import.meta.url).href)};
    import { cliGroupCleanup } from ${JSON.stringify(new URL('../bridge/backends/cli-process-group.js', import.meta.url).href)};
    import { shutdownBridge } from ${JSON.stringify(new URL('../bridge/server.js', import.meta.url).href)};

    cliGroupCleanup.stop = () => Promise.reject(new Error('diagnostic cleanup failed'));
    claudeBackend.checkStatus = async ({ run }) => {
      const cli = {
        env: {},
        spawn() {
          const proc = new EventEmitter();
          proc.stdin = new PassThrough();
          proc.stdout = new PassThrough();
          proc.stderr = new PassThrough();
          proc.kill = () => true;
          queueMicrotask(() => proc.emit('close', 0, null));
          return proc;
        },
      };
      await run(['--version'], { cli });
      return { installed: true, loggedIn: true };
    };
    await getAgentStatus('claude', { force: true });
    shutdownBridge();
  `;
  const child = await runNodeScript(script, { timeout: 5000 });
  assert.ifError(child.error);
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stderr, /diagnostic cleanup failed/);
});

test('shutdownBridge waits for all sessions and exits non-zero when session close fails', async () => {
  const script = `
    import { sessions, shutdownBridge } from ${JSON.stringify(new URL('../bridge/server.js', import.meta.url).href)};

    sessions.set({}, {
      close: () => Promise.reject(new Error('session cleanup failed')),
    });
    sessions.set({}, {
      close: async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        console.log('SECOND_SESSION_CLOSED');
      },
    });
    shutdownBridge();
  `;
  const child = await runNodeScript(script, { timeout: 5000 });
  assert.ifError(child.error);
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stdout, /SECOND_SESSION_CLOSED/);
  assert.match(child.stderr, /session cleanup failed/);
});

test('shutdownBridge drains delayed support log writes before exiting', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'support-log-shutdown-'));
  const file = path.join(dir, 'dev.jsonl');
  try {
    const child = await runNodeScript(`
      import fs from 'node:fs';
      import { shutdownBridge, startBridge } from './bridge/server.js';
      import { devLog } from './bridge/core/dev-log.js';

      const file = ${JSON.stringify(file)};
      const open = fs.promises.open;
      const started = Promise.withResolvers();
      const release = Promise.withResolvers();
      fs.promises.open = async (destination, flags, ...args) => {
        if (destination === file && flags === 'a') {
          started.resolve();
          await release.promise;
        }
        return open(destination, flags, ...args);
      };
      const { server } = await startBridge(0);
      const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_LOG: file };
      for (const step of [1, 2]) devLog({ kind: 'action', step, toConsole: false }, '', undefined, env);
      await started.promise;
      server.once('close', () => setImmediate(release.resolve));
      void shutdownBridge();
    `, { timeout: 5000 });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    const steps = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line).step);
    assert.deepEqual(steps, [1, 2]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('shutdownBridge closes idle HTTP keep-alive connections before the deadline', async () => {
  const child = await runNodeScript(`
    import { once } from 'node:events';
    import { Agent, get } from 'node:http';
    import { Server } from 'node:net';
    import { shutdownBridge, startBridge } from './bridge/server.js';

    const { server, port } = await startBridge(0);
    server.keepAliveTimeout = 60000;
    server.close = Server.prototype.close;
    const agent = new Agent({ keepAlive: true });
    const idle = once(agent, 'free');
    get({ hostname: '127.0.0.1', port, path: '/health', agent }, (res) => res.resume());
    await idle;
    void shutdownBridge();
  `, { timeout: 5000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
});

test('shutdownBridge exits cleanly with an incomplete HTTP request body', async () => {
  const child = await runNodeScript(`
    import { once } from 'node:events';
    import { request } from 'node:http';
    import { shutdownBridge, startBridge } from './bridge/server.js';

    const { server, port, token } = await startBridge(0);
    const parsed = once(server, 'request');
    const pending = request({
      hostname: '127.0.0.1', port, path: '/mcp', method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Length': 40 },
    });
    pending.on('error', (error) => {
      if (error.code !== 'ECONNRESET') throw error;
    });
    pending.write('{');
    await parsed;
    void shutdownBridge();
  `, { timeout: 5000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
});

const connectShutdownClient = `
  import assert from 'node:assert/strict';
  import { once } from 'node:events';
  import { WebSocket } from 'ws';
  import { sessions, setSessionFactory, shutdownBridge, startBridge, wss } from './bridge/server.js';
  import { wsAuth } from './test/test-helpers.js';

  const { server, port, token } = await startBridge(0);
  const connected = once(wss, 'connection');
  const client = new WebSocket('ws://127.0.0.1:' + port, wsAuth(token));
  const closed = once(client, 'close');
  await once(client, 'open');
  const [peer] = await connected;
  const query = (runId) => ({ type: 'query_action', id: runId, runId, backend: 'agy', scope: 'full', step: 1 });
  const send = (message) => client.send(JSON.stringify(message));
  const receive = (message) => peer.emit('message', Buffer.from(JSON.stringify(message)));
`;

test('shutdown blocks model starts while a previous session is closing and rejects a late MCP body', async () => {
  const child = await runNodeScript(`${connectShutdownClient}
    const { request } = await import('node:http');
    let releaseClose;
    const closing = new Promise((resolve) => { releaseClose = resolve; });
    let markClosing;
    const beganClosing = new Promise((resolve) => { markClosing = resolve; });
    sessions.set(peer, {
      runId: 'old',
      close: async () => {
        markClosing();
        await closing;
        console.log('PREVIOUS_SESSION_CLOSED');
      },
    });

    let newSessions = 0;
    setSessionFactory(() => {
      newSessions++;
      throw new Error('Unexpected session start');
    });
    send(query('replacement'));
    await beganClosing;

    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const parsed = once(server, 'request');
    const http = request({
      hostname: '127.0.0.1', port, path: '/mcp', method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Length': Buffer.byteLength(body) },
    });
    const response = once(http, 'response');
    http.write(body.slice(0, 1));
    await parsed;
    process.on('exit', () => assert.equal(newSessions, 0));

    void shutdownBridge();
    receive(query('late'));
    http.end(body.slice(1));
    const [res] = await response;
    res.resume();
    assert.equal(res.statusCode, 503);
    assert.equal((await closed)[0], 1001);
    releaseClose();
  `, { timeout: 5000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /PREVIOUS_SESSION_CLOSED/);
});

test('shutdown exits with code 1 when a running local shell cannot be cleaned up', async () => {
  const child = await runNodeScript(`${connectShutdownClient}
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { PassThrough } from 'node:stream';

    setSessionFactory(() => ({
      start: async () => {},
      ask: async () => ({ action: { action: 'navigate' } }),
      close: async () => {},
    }));
    const reply = once(client, 'message');
    send(query('local'));
    assert.equal(JSON.parse((await reply)[0]).success, true);

    Object.defineProperty(process, 'platform', { value: 'linux' });
    let markSpawned;
    const spawned = new Promise((resolve) => { markSpawned = resolve; });
    const pid = 4242;
    childProcess.spawn = () => {
      const shell = new PassThrough();
      shell.pid = pid;
      shell.stdout = new PassThrough();
      shell.stderr = new PassThrough();
      markSpawned();
      return shell;
    };
    syncBuiltinESMExports();
    const kill = process.kill;
    process.kill = (target, signal) => {
      if (target === -pid) throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
      return kill(target, signal);
    };
    send({
      type: 'local_action', id: 'active', runId: 'local', scope: 'full',
      action: { action: 'shell', command: 'sleep 30' },
    });
    await spawned;
    void shutdownBridge();
  `, { timeout: 5000 });
  assert.ifError(child.error);
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stderr, /Local shell cleanup was not confirmed/);
});

test('shutdown waits for a running local shell and never starts queued or late shells', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-1799-'));
  const running = path.join(dir, 'running');
  const unexpected = path.join(dir, 'unexpected');
  const worker = path.join(dir, 'worker.cjs');
  fs.writeFileSync(worker, `
    require('node:fs').writeFileSync(process.argv[2], String(process.pid));
    if (process.argv[3]) setInterval(() => {}, 1000);
  `);
  try {
    const child = await runNodeScript(`${connectShutdownClient}
      import fs from 'node:fs';
      setSessionFactory(() => ({
        start: async () => {},
        ask: async () => ({ action: { action: 'navigate' } }),
        close: async () => {},
      }));
      const reply = once(client, 'message');
      send(query('local'));
      assert.equal(JSON.parse((await reply)[0]).success, true);

      const shell = (id, marker, keepRunning = false) => ({
        type: 'local_action', id, runId: 'local', scope: 'full',
        action: { action: 'shell', command: process.platform === 'win32'
          ? '& ' + [process.execPath, ${JSON.stringify(worker)}, marker].map((arg) => "'" + arg.replaceAll("'", "''") + "'").join(' ') + (keepRunning ? ' wait' : '')
          : 'exec ' + [process.execPath, ${JSON.stringify(worker)}, marker].map((arg) => "'" + arg.replaceAll("'", "'\\\\''") + "'").join(' ') + (keepRunning ? ' wait' : '') },
      });
      const marker = ${JSON.stringify(running)};
      const blocked = ${JSON.stringify(unexpected)};
      send(shell('active', marker, true));
      while (!fs.existsSync(marker) || !fs.readFileSync(marker, 'utf8')) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const pid = Number(fs.readFileSync(marker, 'utf8'));
      process.on('exit', () => {
        assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
        assert.equal(fs.existsSync(blocked), false);
      });
      receive(shell('queued', blocked));
      void shutdownBridge();
      receive(shell('late', blocked));
      assert.equal((await closed)[0], 1001);
      console.log('LOCAL_CLIENT_CLOSED');
    `, { timeout: 12000 });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    assert.match(child.stdout, /LOCAL_CLIENT_CLOSED/);
  } finally {
    if (fs.existsSync(running)) {
      const pid = Number(fs.readFileSync(running, 'utf8'));
      if (pid > 0) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('closeAgentStatusChecks waits for in-flight grok transport cleanup', { skip: process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-1534-grok-'));
  const pidFile = path.join(dir, 'pids.json');
  const workerPath = path.join(dir, 'worker.mjs');
  fs.writeFileSync(workerPath, [
    "import { spawn } from 'node:child_process';",
    "import fs from 'node:fs';",
    `const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });`,
    `fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ parentPid: process.pid, childPid: child.pid }));`,
    'setInterval(() => {}, 1000);',
  ].join('\n'));
  const cliPath = process.platform === 'win32'
    ? path.join(dir, 'grok.cmd')
    : path.join(dir, 'grok');
  if (process.platform === 'win32') {
    fs.writeFileSync(cliPath, `@echo off\r\n"${process.execPath}" "${workerPath}" %*\r\n`);
  } else {
    fs.writeFileSync(cliPath, `#!/bin/sh\nexec "${process.execPath}" "${workerPath}" "$@"\n`);
    fs.chmodSync(cliPath, 0o755);
  }
  try {
    const script = `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import { closeAgentStatusChecks, getAgentStatus } from ${JSON.stringify(new URL('../bridge/backends/agent-backends.js', import.meta.url).href)};

      function isPidAlive(pid) {
        try {
          process.kill(pid, 0);
          return true;
        } catch (err) {
          return err?.code === 'EPERM';
        }
      }

      const statusPromise = getAgentStatus('grok', { force: true });
      const deadline = Date.now() + 5000;
      let pids;
      while (Date.now() < deadline) {
        if (fs.existsSync(${JSON.stringify(pidFile)})) {
          const content = fs.readFileSync(${JSON.stringify(pidFile)}, 'utf8').trim();
          if (content) {
            pids = JSON.parse(content);
            break;
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.ok(pids, 'grok status CLI did not start');
      await closeAgentStatusChecks();
      const status = await statusPromise;
      assert.equal(status.loggedIn, false);
      assert.equal(isPidAlive(pids.parentPid), false);
      assert.equal(isPidAlive(pids.childPid), false);
    `;
    const child = await runNodeScript(script, {
      timeout: 10000,
      env: { GROK_PATH: cliPath },
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('closeAgentStatusChecks waits for process group cleanup of later sequential status commands', { skip: process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-1534-seq-'));
  const pidFile = path.join(dir, 'child-pid.txt');
  const workerPath = path.join(dir, 'worker.mjs');
  fs.writeFileSync(
    workerPath,
    `
      import { spawn } from 'node:child_process';
      import fs from 'node:fs';

      if (process.argv[2] === 'auth' && process.argv[3] === 'status') {
        console.log(JSON.stringify({ loggedIn: true, email: 'test@example.com' }));
        process.exit(0);
      }

      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
      });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
      console.log('2.1.169 (Claude Code)');
      process.exit(0);
    `,
  );
  const cliPath = process.platform === 'win32'
    ? path.join(dir, 'claude.cmd')
    : path.join(dir, 'claude');
  if (process.platform === 'win32') {
    fs.writeFileSync(cliPath, `@echo off\r\n"${process.execPath}" "${workerPath}" %*\r\n`);
  } else {
    fs.writeFileSync(cliPath, `#!/bin/sh\nexec "${process.execPath}" "${workerPath}" "$@"\n`);
    fs.chmodSync(cliPath, 0o755);
  }
  try {
    const script = `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import { closeAgentStatusChecks, getAgentStatus } from ${JSON.stringify(new URL('../bridge/backends/agent-backends.js', import.meta.url).href)};

      function isPidAlive(pid) {
        try {
          process.kill(pid, 0);
          return true;
        } catch (err) {
          return err?.code === 'EPERM';
        }
      }

      const status = await getAgentStatus('claude', { force: true });
      assert.equal(status.loggedIn, true, JSON.stringify(status));
      const childPid = Number(fs.readFileSync(${JSON.stringify(pidFile)}, 'utf8').trim());
      assert.ok(Number.isInteger(childPid) && childPid > 0);
      await closeAgentStatusChecks();
      assert.equal(isPidAlive(childPid), false);
    `;
    const child = await runNodeScript(script, {
      timeout: 10000,
      env: { CLAUDE_PATH: cliPath, PATH: `${dir}${path.delimiter}${process.env.PATH || ''}` },
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('closeAgentStatusChecks kills orphaned AGY status children on Windows', { skip: process.platform !== 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-1534-agy-orphan-'));
  const pidFile = path.join(dir, 'child-pid.txt');
  const workerPath = path.join(dir, 'worker.mjs');
  const cliPath = path.join(dir, 'agy.cmd');
  fs.writeFileSync(cliPath, `@echo off\r\n"${process.execPath}" "${workerPath}" %*\r\n`);
  fs.writeFileSync(workerPath, [
    "import { spawn } from 'node:child_process';",
    "import fs from 'node:fs';",
    `const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', env: { ...process.env, NODE_OPTIONS: '' } });`,
    `fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
    'process.exit(0);',
  ].join('\n'));

  try {
    const script = `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import { closeAgentStatusChecks, getAgentStatus } from ${JSON.stringify(new URL('../bridge/backends/agent-backends.js', import.meta.url).href)};

      function isPidAlive(pid) {
        try {
          process.kill(pid, 0);
          return true;
        } catch (err) {
          return err?.code === 'EPERM';
        }
      }

      const status = await getAgentStatus('agy', { force: true });
      assert.equal(status.loggedIn, false);
      const deadline = Date.now() + 5000;
      let childPid;
      while (Date.now() < deadline) {
        if (fs.existsSync(${JSON.stringify(pidFile)})) {
          const text = fs.readFileSync(${JSON.stringify(pidFile)}, 'utf8').trim();
          if (text) {
            childPid = Number(text);
            break;
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.ok(Number.isInteger(childPid) && childPid > 0, 'agy child did not start');
      await closeAgentStatusChecks();
      assert.equal(isPidAlive(childPid), false);
    `;
    const child = await runNodeScript(script, {
      timeout: 15000,
      env: { AGY_PATH: cliPath, NODE_OPTIONS: '' },
    });
    assert.equal(child.error, undefined, `${child.stdout}\n${child.stderr}`);
    assert.equal(child.status, 0, child.stderr);
  } finally {
    if (fs.existsSync(pidFile)) {
      const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      if (Number.isInteger(childPid) && childPid > 0) {
        try { process.kill(childPid, 'SIGKILL'); } catch {}
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('closeAgentStatusChecks cancels in-flight agy status diagnostic and waits for cleanup', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-1534-agy-'));
  const pidFile = path.join(dir, 'pids.json');
  const workerPath = path.join(dir, 'worker.mjs');
  fs.writeFileSync(workerPath, [
    "import { spawn } from 'node:child_process';",
    "import fs from 'node:fs';",
    `const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });`,
    `fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ parentPid: process.pid, childPid: child.pid }));`,
    'setInterval(() => {}, 1000);',
  ].join('\n'));
  const cliPath = process.platform === 'win32'
    ? path.join(dir, 'agy.cmd')
    : path.join(dir, 'agy');
  if (process.platform === 'win32') {
    fs.writeFileSync(cliPath, `@echo off\r\n"${process.execPath}" "${workerPath}" %*\r\n`);
  } else {
    fs.writeFileSync(cliPath, `#!/bin/sh\nexec "${process.execPath}" "${workerPath}" "$@"\n`);
    fs.chmodSync(cliPath, 0o755);
  }
  try {
    const script = `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import { closeAgentStatusChecks, getAgentStatus } from ${JSON.stringify(new URL('../bridge/backends/agent-backends.js', import.meta.url).href)};

      function isPidAlive(pid) {
        try {
          process.kill(pid, 0);
          return true;
        } catch (err) {
          return err?.code === 'EPERM';
        }
      }

      const statusPromise = getAgentStatus('agy', { force: true });
      const deadline = Date.now() + 5000;
      let pids;
      while (Date.now() < deadline) {
        if (fs.existsSync(${JSON.stringify(pidFile)})) {
          const content = fs.readFileSync(${JSON.stringify(pidFile)}, 'utf8').trim();
          if (content) {
            pids = JSON.parse(content);
            break;
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.ok(pids, 'agy status CLI did not start');
      await closeAgentStatusChecks();
      const status = await statusPromise;
      assert.equal(status.loggedIn, false);
      assert.equal(isPidAlive(pids.parentPid), false);
      assert.equal(isPidAlive(pids.childPid), false);
    `;
    const child = await runNodeScript(script, {
      timeout: 15000,
      env: { AGY_PATH: cliPath },
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('closeAgentStatusChecks preserves pre-shutdown cleanup failure and enforces shutdown deadline', async () => {
  const preShutdownScript = `
    import assert from 'node:assert/strict';
    import { closeAgentStatusChecks, getAgentStatus } from ${JSON.stringify(new URL('../bridge/backends/agent-backends.js', import.meta.url).href)};
    import { grokBackend } from ${JSON.stringify(new URL('../bridge/backends/grok-backend.js', import.meta.url).href)};
    import { cleanupError } from ${JSON.stringify(new URL('../bridge/backends/cli-process-group.js', import.meta.url).href)};

    grokBackend.checkStatus = async () => {
      throw cleanupError(new Error('grok cleanup failed before shutdown'));
    };
    const status = await getAgentStatus('grok', { force: true });
    assert.equal(status.loggedIn, false);
    await assert.rejects(() => closeAgentStatusChecks(), { code: 'cliCleanupFailed' });
  `;
  const deadlineScript = `
    import assert from 'node:assert/strict';
    import { closeAgentStatusChecks, getAgentStatus } from ${JSON.stringify(new URL('../bridge/backends/agent-backends.js', import.meta.url).href)};
    import { grokBackend } from ${JSON.stringify(new URL('../bridge/backends/grok-backend.js', import.meta.url).href)};

    grokBackend.checkStatus = () => new Promise(() => {});
    void getAgentStatus('grok', { force: true });
    await assert.rejects(() => closeAgentStatusChecks({ timeoutMs: 80 }), { code: 'cliCleanupFailed' });
  `;
  const [preShutdownChild, deadlineChild] = await Promise.all([
    runNodeScript(preShutdownScript, { timeout: 5000 }),
    runNodeScript(deadlineScript, { timeout: 5000 }),
  ]);
  assert.ifError(preShutdownChild.error);
  assert.equal(preShutdownChild.status, 0, preShutdownChild.stderr);
  assert.ifError(deadlineChild.error);
  assert.equal(deadlineChild.status, 0, deadlineChild.stderr);
});

test('closeAgentStatusChecks kills orphaned Claude status children on Windows', { skip: process.platform !== 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-1534-claude-orphan-'));
  const pidFile = path.join(dir, 'child-pid.txt');
  const workerPath = path.join(dir, 'worker.mjs');
  fs.writeFileSync(workerPath, [
    "import { spawn } from 'node:child_process';",
    "import fs from 'node:fs';",
    "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', env: { ...process.env, NODE_OPTIONS: '' } });",
    `fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
    'process.exit(0);',
  ].join('\n'));

  try {
    const script = `
      import assert from 'node:assert/strict';
      import { spawn } from 'node:child_process';
      import fs from 'node:fs';
      import os from 'node:os';
      import { createAgentProcessScope } from ${JSON.stringify(new URL('../bridge/backends/agent-process.js', import.meta.url).href)};

      function isPidAlive(pid) {
        try {
          process.kill(pid, 0);
          return true;
        } catch (err) {
          return err?.code === 'EPERM';
        }
      }

      const scope = createAgentProcessScope({
        spawn: (_args, opts) => spawn(process.execPath, [${JSON.stringify(workerPath)}], opts),
        env: process.env,
      }, os.tmpdir(), 'claude');
      await scope.run(['auth', 'status']);
      await scope.waitForExits();
      const childPid = Number(fs.readFileSync(${JSON.stringify(pidFile)}, 'utf8').trim());
      assert.ok(Number.isInteger(childPid) && childPid > 0, 'claude child did not start');
      await scope.close();
      assert.equal(isPidAlive(childPid), false);
    `;
    const child = await runNodeScript(script, {
      timeout: 15000,
      env: { NODE_OPTIONS: '' },
    });
    assert.equal(child.error, undefined, `${child.stdout}\n${child.stderr}`);
    assert.equal(child.status, 0, child.stderr);
  } finally {
    if (fs.existsSync(pidFile)) {
      const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      if (Number.isInteger(childPid) && childPid > 0) {
        try { process.kill(childPid, 'SIGKILL'); } catch {}
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createAgentProcessScope propagates Windows tree kill failure and cleans up remaining descendants', { skip: process.platform !== 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-1534-win-tree-fail-'));
  const pidFile = path.join(dir, 'child-pid.txt');
  const workerPath = path.join(dir, 'worker.mjs');
  fs.writeFileSync(workerPath, [
    "import { spawn } from 'node:child_process';",
    "import fs from 'node:fs';",
    "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', env: { ...process.env, NODE_OPTIONS: '' } });",
    `fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
    'setInterval(() => {}, 1000);',
  ].join('\n'));

  const processTreeUrl = new URL('../bridge/backends/process-tree.js', import.meta.url).href;
  const agentProcessUrl = new URL('../bridge/backends/agent-process.js', import.meta.url).href;

  try {
    const falseResultScript = `
      import assert from 'node:assert/strict';
      import { EventEmitter } from 'node:events';
      import { registerHooks } from 'node:module';
      import os from 'node:os';
      import { PassThrough } from 'node:stream';

      registerHooks({
        load(url, context, nextLoad) {
          if (url === ${JSON.stringify(processTreeUrl)}) {
            return {
              format: 'module',
              shortCircuit: true,
              source: 'export function killProcessTree(proc) { queueMicrotask(() => proc.emit("close", 1)); return Promise.resolve(false); } export async function killWindowsProcessDescendants() { return true; }',
            };
          }
          return nextLoad(url, context);
        },
      });

      const { createAgentProcessScope } = await import(${JSON.stringify(agentProcessUrl)});
      const scope = createAgentProcessScope({
        spawn() {
          const proc = new EventEmitter();
          proc.pid = 999999;
          proc.stdin = new PassThrough();
          proc.stdout = new PassThrough();
          proc.stderr = new PassThrough();
          proc.kill = () => true;
          return proc;
        },
        env: process.env,
      }, os.tmpdir(), 'claude');

      const runPromise = scope.run(['auth', 'status']);
      const runRejection = assert.rejects(() => runPromise);
      await assert.rejects(() => scope.close(), { code: 'cliCleanupFailed' });
      await runRejection;
    `;
    const falseResultChild = await runNodeScript(falseResultScript, {
      timeout: 10000,
      env: { NODE_OPTIONS: '' },
    });
    assert.equal(falseResultChild.error, undefined, `${falseResultChild.stdout}\n${falseResultChild.stderr}`);
    assert.equal(falseResultChild.status, 0, falseResultChild.stderr);

    const parentOnlyScript = `
      import assert from 'node:assert/strict';
      import { spawn } from 'node:child_process';
      import fs from 'node:fs';
      import { registerHooks } from 'node:module';
      import os from 'node:os';

      registerHooks({
        load(url, context, nextLoad) {
          if (url === ${JSON.stringify(processTreeUrl)}) {
            return {
              format: 'module',
              shortCircuit: true,
              source: \`
                import { killWindowsProcessDescendants, waitForProcessGone } from \${JSON.stringify(${JSON.stringify(processTreeUrl)} + '?real=1')};
                export { killWindowsProcessDescendants };
                export function killProcessTree(proc) {
                  try { proc.kill(); } catch {}
                  return waitForProcessGone(proc.pid);
                }
              \`,
            };
          }
          return nextLoad(url, context);
        },
      });

      function isPidAlive(pid) {
        try {
          process.kill(pid, 0);
          return true;
        } catch (err) {
          return err?.code === 'EPERM';
        }
      }

      const { createAgentProcessScope } = await import(${JSON.stringify(agentProcessUrl)});
      const scope = createAgentProcessScope({
        spawn: (_args, opts) => spawn(process.execPath, [${JSON.stringify(workerPath)}], opts),
        env: process.env,
      }, os.tmpdir(), 'claude');

      const runPromise = scope.run(['auth', 'status']);
      const deadline = Date.now() + 5000;
      let childPid;
      while (Date.now() < deadline) {
        if (fs.existsSync(${JSON.stringify(pidFile)})) {
          const text = fs.readFileSync(${JSON.stringify(pidFile)}, 'utf8').trim();
          if (text) {
            childPid = Number(text);
            break;
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.ok(Number.isInteger(childPid) && childPid > 0, 'child did not start');
      const runRejection = assert.rejects(() => runPromise);
      await scope.close();
      await runRejection;
      assert.equal(isPidAlive(childPid), false);
    `;
    const parentOnlyChild = await runNodeScript(parentOnlyScript, {
      timeout: 15000,
      env: { NODE_OPTIONS: '' },
    });
    assert.equal(parentOnlyChild.error, undefined, `${parentOnlyChild.stdout}\n${parentOnlyChild.stderr}`);
    assert.equal(parentOnlyChild.status, 0, parentOnlyChild.stderr);
  } finally {
    if (fs.existsSync(pidFile)) {
      const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      if (Number.isInteger(childPid) && childPid > 0) {
        try { process.kill(childPid, 'SIGKILL'); } catch {}
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
});

test('GET /status returns HTTP 400 for an invalid backend query parameter', async () => {
  const child = await runNodeScript(`
    import assert from 'node:assert/strict';
    import { get } from 'node:http';
    import { startBridge, shutdownBridge } from './bridge/server.js';

    const { port, token } = await startBridge(0);
    const requestStatus = (path, headers = {}) => new Promise((resolve, reject) => {
      const req = get({ hostname: '127.0.0.1', port, path, headers: { Connection: 'close', ...headers } }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      });
      req.on('error', reject);
    });

    const withToken = await requestStatus('/status?backend=invalid', {
      Authorization: 'Bearer ' + token,
    });
    assert.equal(withToken.status, 400);
    assert.match(withToken.body, /^Bad Request: Agent backend must be /);

    const unauthorized = await requestStatus('/status?backend=invalid');
    assert.equal(unauthorized.status, 403);

    const publicStatus = await requestStatus('/status?backend=codex', {
      Origin: 'chrome-extension://nefibgmnajbbgfafiohbgiekcdfocaci',
    });
    assert.equal(publicStatus.status, 200);
    const agent = JSON.parse(publicStatus.body).agent;
    for (const key of ['cliPath', 'configuredPath', 'pathError', 'statusParams', 'error', 'errorParams']) {
      assert.equal(Object.hasOwn(agent, key), false);
    }

    void shutdownBridge();
  `, { timeout: 5000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
});
