import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import timersPromises from 'node:timers/promises';
import { AgentSession } from '../bridge/backends/agent-session.js';
import { BRIDGE_AGENT_NAME } from '../bridge/backends/agy-client.js';
import { AgySession, activeSessionDirs, cleanupDirAsync, retryPendingCleanupAsync } from '../bridge/backends/agy-session.js';
import { CliSession } from '../bridge/backends/agent-backends.js';
import { codexBackend } from '../bridge/backends/codex-backend.js';
import { devLog, resetDevLog } from '../bridge/core/dev-log.js';

process.env.AGY_BRIDGE_TOKEN ||= `agy-test-token-${process.pid}`;
const {
  armStandbySession,
  claimStandbySession,
  closeAllStandbySessions,
  forgetRunImages,
  rememberRunImages,
  resetSessionFactory,
  setSessionFactory,
} = await import('../bridge/server.js');

const SYNC_FS_METHODS = Object.keys(fs).filter((name) => name.endsWith('Sync') && typeof fs[name] === 'function');

// Patches default/namespace fs.*Sync properties at runtime; named imports such as
// `import { mkdtempSync } from 'node:fs'` bypass this guard and are blocked by eslint.config.js.
async function withNoSyncFs(fn) {
  const originals = new Map();
  const calls = [];
  for (const name of SYNC_FS_METHODS) {
    originals.set(name, fs[name]);
    fs[name] = (...args) => {
      calls.push(`${name}(${String(args[0] ?? '')})`);
      throw new Error(`Unexpected synchronous fs.${name} call during async session lifecycle`);
    };
  }
  try {
    return await fn(calls);
  } finally {
    for (const [name, original] of originals) {
      fs[name] = original;
    }
  }
}

test('AgentSession prepareDirectory, parallel writeAttachments, turn screenshot, and close perform no sync fs calls', async () => {
  const png1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]);
  const png2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x02]);
  const shot = Buffer.from('fake-jpeg-frame');

  class TestSession extends AgentSession {
    constructor(options) {
      super(options);
      this.transport = {};
    }
    get transportIdentity() {
      return this.transport;
    }
    async sendTurn(_parts, _signal, onWritten) {
      onWritten?.();
      return { event: 'result', result: { status: 'SUCCESS', structured_output: { action: 'done', message: 'ok' } } };
    }
    readTurnUsage() {
      return null;
    }
  }

  const session = new TestSession({
    backend: 'agy',
    scope: 'local-read',
    goal: 'Inspect images',
    screenToModel: true,
    attachments: [
      { mimeType: 'image/png', data: png1.toString('base64') },
      { mimeType: 'image/png', data: png2.toString('base64') },
    ],
  });

  let createdDir = '';
  try {
    await withNoSyncFs(async () => {
      await session.prepareDirectory();
      createdDir = session.dir;
      assert.ok(createdDir);
      assert.equal(activeSessionDirs.has(createdDir), true);

      const [pidText, file1, file2] = await Promise.all([
        fs.promises.readFile(path.join(createdDir, '.owner-pid'), 'utf8'),
        fs.promises.readFile(path.join(createdDir, 'user-image-1.png')),
        fs.promises.readFile(path.join(createdDir, 'user-image-2.png')),
      ]);
      assert.equal(pidText, String(process.pid));
      assert.deepEqual(file1, png1);
      assert.deepEqual(file2, png2);

      await session.turn({
        url: 'https://example.test/',
        step: 1,
        history: [],
        screenshot: { mimeType: 'image/jpeg', data: shot.toString('base64') },
      });
      const writtenShot = await fs.promises.readFile(path.join(createdDir, 'screen-1.jpg'));
      assert.deepEqual(writtenShot, shot);

      await session.close();
      assert.equal(session.dir, '');
      assert.equal(activeSessionDirs.has(createdDir), false);
    });
    assert.equal(fs.existsSync(createdDir), false);
  } finally {
    await session.close();
  }
});

test('AgentSession.writeAttachments writes multiple attachments concurrently via Promise.all', async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agy-parallel-attach-'));
  const originalWriteFile = fs.promises.writeFile;
  let inFlight = 0;
  let maxInFlight = 0;
  fs.promises.writeFile = async (...args) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await timersPromises.setTimeout(25);
    try {
      return await originalWriteFile(...args);
    } finally {
      inFlight -= 1;
    }
  };
  try {
    const session = new AgentSession({
      backend: 'agy',
      scope: 'local-read',
      attachments: [
        { mimeType: 'image/png', data: Buffer.from('one').toString('base64') },
        { mimeType: 'image/png', data: Buffer.from('two').toString('base64') },
        { mimeType: 'image/png', data: Buffer.from('three').toString('base64') },
      ],
    });
    session.dir = dir;
    await session.writeAttachments();
    assert.equal(maxInFlight, 3, 'all attachments should be written in parallel');
  } finally {
    fs.promises.writeFile = originalWriteFile;
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test('AgentSession.turn aborts cleanly if AbortSignal triggers during async screenshot write', async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agy-abort-screen-'));
  const originalWriteFile = fs.promises.writeFile;
  const controller = new AbortController();
  let exchangeCalled = false;

  fs.promises.writeFile = async (...args) => {
    const result = await originalWriteFile(...args);
    controller.abort();
    return result;
  };
  try {
    const session = new AgySession({ scope: 'local-read', screenToModel: true, agyPath: 'agy' });
    session.dir = dir;
    session.proc = {};
    session.exchange = async () => {
      exchangeCalled = true;
      return {};
    };
    await assert.rejects(
      session.turn(
        {
          url: 'https://example.test/',
          step: 1,
          history: [],
          screenshot: { mimeType: 'image/png', data: Buffer.from('frame').toString('base64') },
        },
        controller.signal,
      ),
      { code: 'ABORTED' },
    );
    assert.equal(exchangeCalled, false);
  } finally {
    fs.promises.writeFile = originalWriteFile;
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test('AgySession.start runs prepareDirectory, writeAgentDefinition, and isolated spawnEnv without sync fs calls', async () => {
  const session = new AgySession({
    goal: 'async start',
    scope: 'local-read',
    isolateHome: true,
    agyPath: process.execPath,
    attachments: [{ mimeType: 'image/png', data: Buffer.from('img').toString('base64') }],
  });
  session.args = () => ['-e', 'setInterval(() => {}, 1000)'];

  let sessionDir = '';
  try {
    await withNoSyncFs(async () => {
      await session.start();
      sessionDir = session.dir;
      assert.ok(sessionDir);
      const agentDef = await fs.promises.readFile(path.join(sessionDir, '.agents', 'agents', BRIDGE_AGENT_NAME, 'agent.md'), 'utf8');
      assert.ok(agentDef.length > 0);
      const homeStat = await fs.promises.stat(path.join(sessionDir, 'home'));
      assert.equal(homeStat.isDirectory(), true);
      await session.close();
    });
    assert.equal(fs.existsSync(sessionDir), false);
  } finally {
    await session.close();
  }
});

test('codexBackend resolveAuthStore, createTransport, and close perform no sync fs calls and clean up on write failure', async () => {
  const codexHome = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'codex-home-async-'));
  const sessionDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'codex-session-async-'));
  await fs.promises.writeFile(path.join(codexHome, 'config.toml'), 'cli_auth_credentials_store = "auto"\n', 'utf8');

  const cli = {
    path: 'codex',
    env: { CODEX_HOME: codexHome },
    spawn() {
      throw new Error('spawn should not be called');
    },
  };

  try {
    await withNoSyncFs(async () => {
      const transport = await codexBackend.createTransport({ cli, cwd: sessionDir, scope: 'browser' });
      const entriesBeforeClose = await fs.promises.readdir(sessionDir);
      assert.equal(entriesBeforeClose.filter((name) => name.endsWith('.json')).length, 2);
      await transport.close();
      const entriesAfterClose = await fs.promises.readdir(sessionDir);
      assert.equal(entriesAfterClose.filter((name) => name.endsWith('.json')).length, 0);

      const cliSession = new CliSession({ backend: 'codex', scope: 'browser', goal: 'test' }, codexBackend, cli);
      await cliSession.start();
      assert.ok(cliSession.transport);
      await cliSession.close();
    });

    const badDir = path.join(sessionDir, 'missing-subdir');
    const fallbackTransport = await codexBackend.createTransport({ cli, cwd: badDir, scope: 'browser' });
    await fallbackTransport.close();
  } finally {
    await fs.promises.rm(codexHome, { recursive: true, force: true });
    await fs.promises.rm(sessionDir, { recursive: true, force: true });
  }
});

test('claimStandbySession awaits async writeAttachments and closes standby on write failure', async () => {
  const ws = {};
  const runId = 'standby-async-attach';
  const image = { mimeType: 'image/png', data: Buffer.from('standby-img').toString('base64') };
  let writeFinished = false;

  setSessionFactory((options) => ({
    ...options,
    proc: { exitCode: null, killed: false },
    dead: false,
    viewsImages: true,
    async start() {},
    async writeAttachments() {
      await timersPromises.setTimeout(20);
      writeFinished = true;
    },
    async close() {
      this.dead = true;
    },
  }));

  try {
    rememberRunImages(ws, runId, [image]);
    const armed = armStandbySession(ws, { scope: 'local-read', runId });
    const claimed = await claimStandbySession(ws, { scope: 'local-read', runId });
    assert.equal(claimed, armed);
    assert.equal(writeFinished, true, 'claimStandbySession must await writeAttachments before returning');

    const failWs = {};
    const failRunId = 'standby-async-attach-fail';
    rememberRunImages(failWs, failRunId, [image]);
    setSessionFactory((options) => ({
      ...options,
      proc: { exitCode: null, killed: false },
      dead: false,
      viewsImages: true,
      async start() {},
      async writeAttachments() {
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      },
      async close() {
        this.dead = true;
      },
    }));
    const failingStandby = armStandbySession(failWs, { scope: 'local-read', runId: failRunId });
    await assert.rejects(
      claimStandbySession(failWs, { scope: 'local-read', runId: failRunId }),
      { code: 'ENOSPC' },
    );
    assert.equal(failingStandby.dead, true, 'standby must be closed if writeAttachments fails');
    forgetRunImages(failWs, failRunId);
  } finally {
    forgetRunImages(ws, runId);
    await closeAllStandbySessions();
    resetSessionFactory();
  }
});

test('cleanupDirAsync and retryPendingCleanupAsync track failed removals and retry asynchronously', async () => {
  assert.equal(await cleanupDirAsync(''), false);

  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agy-async-cleanup-'));
  const originalRm = fs.promises.rm;
  let attempts = 0;
  let shouldFail = true;
  fs.promises.rm = async (target, options) => {
    if (target === dir) {
      attempts += 1;
      if (shouldFail) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    }
    return originalRm(target, options);
  };
  try {
    assert.equal(await cleanupDirAsync(dir), false);
    assert.equal(attempts, 1);
    assert.equal(fs.existsSync(dir), true);

    await retryPendingCleanupAsync();
    assert.equal(attempts, 2);

    shouldFail = false;
    await retryPendingCleanupAsync();
    assert.equal(attempts, 3);
    assert.equal(fs.existsSync(dir), false);

    await retryPendingCleanupAsync();
    assert.equal(attempts, 3);
  } finally {
    fs.promises.rm = originalRm;
    if (fs.existsSync(dir)) await originalRm(dir, { recursive: true, force: true });
  }
});

test('POSIX raw dev log writes still flush synchronously before devLog returns', { skip: process.platform === 'win32' }, async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agy-raw-sync-'));
  const rawFile = path.join(dir, 'raw.jsonl');
  const prev = {
    AGY_BRIDGE_DEV: process.env.AGY_BRIDGE_DEV,
    AGY_BRIDGE_DEV_RAW: process.env.AGY_BRIDGE_DEV_RAW,
    AGY_BRIDGE_DEV_RAW_LOG: process.env.AGY_BRIDGE_DEV_RAW_LOG,
    AGY_BRIDGE_DEV_LOG: process.env.AGY_BRIDGE_DEV_LOG,
  };
  try {
    process.env.AGY_BRIDGE_DEV = '1';
    process.env.AGY_BRIDGE_DEV_RAW = '1';
    process.env.AGY_BRIDGE_DEV_RAW_LOG = rawFile;
    process.env.AGY_BRIDGE_DEV_LOG = '';
    resetDevLog();

    devLog('sync-crash-check', 'payload-before-crash', { kind: 'stdin.observation', toConsole: false });
    const content = fs.readFileSync(rawFile, 'utf8');
    assert.ok(content.includes('payload-before-crash'), 'POSIX raw log line must be flushed synchronously before devLog returns');
  } finally {
    resetDevLog();
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test('AgentSession.prepareDirectory cleans up newly created temp dir if close() completes during mkdtemp', async () => {
  const originalMkdtemp = fs.promises.mkdtemp;
  let createdDir = '';
  const { promise: startedPromise, resolve: mkdtempStarted } = Promise.withResolvers();
  const { promise: gate, resolve: releaseMkdtemp } = Promise.withResolvers();

  fs.promises.mkdtemp = async (...args) => {
    const dir = await originalMkdtemp(...args);
    createdDir = dir;
    mkdtempStarted();
    await gate;
    return dir;
  };
  try {
    const session = new AgentSession({ backend: 'agy', scope: 'browser' });
    const preparing = session.prepareDirectory();
    await startedPromise;
    await session.close();
    releaseMkdtemp();
    await assert.rejects(preparing, { name: 'AgentSessionError', message: /session ended/ });
    assert.ok(createdDir);
    assert.equal(session.dead, true);
    assert.equal(session.dir, '');
    assert.equal(activeSessionDirs.has(createdDir), false);
    assert.equal(fs.existsSync(createdDir), false);
  } finally {
    fs.promises.mkdtemp = originalMkdtemp;
    if (createdDir && fs.existsSync(createdDir)) {
      await fs.promises.rm(createdDir, { recursive: true, force: true });
    }
  }
});

test('AgySession.start aborts and cleans up without spawning if close() runs during startup awaits', async () => {
  for (const stage of ['prepareDirectory', 'writeAgentDefinition', 'spawnEnv']) {
    const session = new AgySession({
      goal: `close during ${stage}`,
      scope: 'browser',
      isolateHome: true,
      agyPath: process.execPath,
    });
    session.args = () => ['-e', 'setInterval(() => {}, 1000)'];
    let observedDir = '';
    const original = session[stage].bind(session);
    session[stage] = async (...args) => {
      if (stage === 'prepareDirectory') {
        await original(...args);
        observedDir = session.dir;
        await session.close();
        return;
      }
      observedDir = session.dir;
      const pending = original(...args);
      await pending.catch(() => {});
      await session.close();
      return pending;
    };
    try {
      await assert.rejects(session.start(), { name: 'AgentSessionError', message: /agy session ended/ });
      assert.equal(session.dead, true, `${stage}: session must remain dead`);
      assert.equal(session.proc, null, `${stage}: must not spawn orphan process`);
      assert.equal(session.dir, '', `${stage}: dir must be cleared`);
      if (observedDir) {
        assert.equal(activeSessionDirs.has(observedDir), false, `${stage}: dir must not remain in activeSessionDirs`);
        assert.equal(fs.existsSync(observedDir), false, `${stage}: temp dir must not remain on disk`);
      }
    } finally {
      await session.close();
    }
  }
});

test('CliSession.start aborts and closes newly created transport if close() runs during createTransport', async () => {
  let transportClosed = false;
  let createdDir = '';
  const { promise: startedPromise, resolve: transportStarted } = Promise.withResolvers();
  const { promise: gate, resolve: releaseTransport } = Promise.withResolvers();

  const adapter = {
    supportsImages: true,
    async createTransport({ cwd }) {
      createdDir = cwd;
      transportStarted();
      await gate;
      return {
        async request() {
          throw new Error('should not be called');
        },
        async close() {
          transportClosed = true;
        },
      };
    },
  };

  const session = new CliSession({ backend: 'codex', scope: 'browser', goal: 'close race' }, adapter, { path: 'codex', env: {} });
  try {
    const starting = session.start();
    await startedPromise;
    await session.close();
    releaseTransport();
    await assert.rejects(starting, { name: 'AgentSessionError', message: /codex session ended/ });
    assert.equal(session.dead, true);
    assert.equal(session.transport, null);
    assert.equal(transportClosed, true, 'newly created transport must be closed when session closed concurrently');
    assert.equal(session.dir, '');
    assert.ok(createdDir);
    assert.equal(activeSessionDirs.has(createdDir), false);
    assert.equal(fs.existsSync(createdDir), false);
  } finally {
    await session.close();
  }
});

test('codexBackend.checkStatus uses the process.env snapshot for resolveAuthStore', async () => {
  const codexHomeA = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'codex-home-snap-a-'));
  const codexHomeB = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'codex-home-snap-b-'));
  await fs.promises.writeFile(path.join(codexHomeA, 'config.toml'), 'cli_auth_credentials_store = "keyring"\n', 'utf8');
  await fs.promises.writeFile(path.join(codexHomeB, 'config.toml'), 'cli_auth_credentials_store = "ephemeral"\n', 'utf8');
  const prevCodexHome = process.env.CODEX_HOME;
  const seenArgs = [];
  const seenEnvs = [];
  try {
    process.env.CODEX_HOME = codexHomeA;
    const cli = {
      path: 'codex',
      env: process.env,
      spawn() {
        throw new Error('spawn should not be called');
      },
    };
    const statusPromise = codexBackend.checkStatus({
      cli,
      async run(args, opts) {
        seenArgs.push(args);
        seenEnvs.push(opts?.cli?.env?.CODEX_HOME);
        if (args.includes('status')) return { code: 0, stdout: 'Logged in', stderr: '' };
        if (args.includes('resume')) return { code: 0, stdout: '  --output-schema\n', stderr: '' };
        if (args.includes('--help')) return { code: 0, stdout: '  --ignore-user-config\n  --ignore-rules\n  --output-schema\n', stderr: '' };
        return { code: 1, stdout: '', stderr: '' };
      },
    });
    process.env.CODEX_HOME = codexHomeB;
    const status = await statusPromise;
    assert.equal(status.loggedIn, true);
    assert.ok(seenArgs[0].includes('cli_auth_credentials_store="keyring"'));
    assert.equal(seenEnvs[0], codexHomeA);
  } finally {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    await fs.promises.rm(codexHomeA, { recursive: true, force: true });
    await fs.promises.rm(codexHomeB, { recursive: true, force: true });
  }
});

test('AgySession and CliSession generation tokens keep stale start() from interfering with close() followed by restart', async () => {
  const agy = new AgySession({
    goal: 'generation race',
    scope: 'browser',
    agyPath: process.execPath,
  });
  agy.args = () => ['-e', 'setInterval(() => {}, 1000)'];
  const { promise: firstEntered, resolve: firstSpawnEnvEntered } = Promise.withResolvers();
  const { promise: firstGate, resolve: releaseFirstSpawnEnv } = Promise.withResolvers();
  const originalSpawnEnv = agy.spawnEnv.bind(agy);
  let spawnEnvCalls = 0;
  let firstDir = '';
  agy.spawnEnv = async () => {
    spawnEnvCalls += 1;
    if (spawnEnvCalls === 1) {
      firstDir = agy.dir;
      firstSpawnEnvEntered();
      await firstGate;
    }
    return originalSpawnEnv();
  };

  try {
    const firstStart = agy.start();
    await firstEntered;
    await agy.close();
    await agy.start();
    const secondDir = agy.dir;
    const secondProc = agy.proc;
    assert.ok(secondDir && secondDir !== firstDir);
    assert.ok(secondProc);

    releaseFirstSpawnEnv();
    await assert.rejects(firstStart, { name: 'AgentSessionError', message: /agy session ended/ });
    assert.equal(agy.dead, false, 'stale start() rejection must not kill the newer AgySession generation');
    assert.equal(agy.proc, secondProc, 'stale start() must not replace or close the newer AgySession proc');
    assert.equal(agy.dir, secondDir, 'stale start() must not clear the newer AgySession dir');
    assert.equal(fs.existsSync(firstDir), false, 'stale AgySession dir must be cleaned up');
    assert.equal(fs.existsSync(secondDir), true, 'newer AgySession dir must remain intact');
  } finally {
    await agy.close();
  }

  let transportCalls = 0;
  let firstTransportClosed = false;
  let secondTransportClosed = false;
  let firstCliDir = '';
  const { promise: cliFirstEntered, resolve: firstTransportEntered } = Promise.withResolvers();
  const { promise: cliFirstGate, resolve: releaseFirstTransport } = Promise.withResolvers();
  const adapter = {
    supportsImages: true,
    async createTransport({ cwd }) {
      transportCalls += 1;
      const callIndex = transportCalls;
      if (callIndex === 1) {
        firstCliDir = cwd;
        firstTransportEntered();
        await cliFirstGate;
      }
      return {
        callIndex,
        async request() {
          throw new Error('should not be called');
        },
        async close() {
          if (callIndex === 1) firstTransportClosed = true;
          else secondTransportClosed = true;
        },
      };
    },
  };
  const cliSession = new CliSession({ backend: 'codex', scope: 'browser', goal: 'generation race' }, adapter, { path: 'codex', env: {} });
  try {
    const firstStart = cliSession.start();
    await cliFirstEntered;
    await cliSession.close();
    await cliSession.start();
    const secondDir = cliSession.dir;
    const secondTransport = cliSession.transport;
    assert.equal(secondTransport?.callIndex, 2);

    releaseFirstTransport();
    await assert.rejects(firstStart, { name: 'AgentSessionError', message: /codex session ended/ });
    assert.equal(firstTransportClosed, true, 'stale CliSession transport must be closed');
    assert.equal(secondTransportClosed, false, 'newer CliSession transport must remain open');
    assert.equal(cliSession.dead, false, 'stale CliSession start() must not mark newer generation dead');
    assert.equal(cliSession.transport, secondTransport);
    assert.equal(cliSession.dir, secondDir);
    assert.equal(fs.existsSync(firstCliDir), false);
    assert.equal(fs.existsSync(secondDir), true);
  } finally {
    await cliSession.close();
  }
});

test('codexBackend.createTransport snapshots process.env before awaiting resolveAuthStore', async () => {
  const codexHomeA = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'codex-transport-snap-a-'));
  const codexHomeB = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'codex-transport-snap-b-'));
  const workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'codex-transport-cwd-'));
  await fs.promises.writeFile(path.join(codexHomeA, 'config.toml'), 'cli_auth_credentials_store = "keyring"\n', 'utf8');
  await fs.promises.writeFile(path.join(codexHomeB, 'config.toml'), 'cli_auth_credentials_store = "ephemeral"\n', 'utf8');
  const prevCodexHome = process.env.CODEX_HOME;
  const prevApiKey = process.env.CODEX_API_KEY;
  let capturedArgs = null;
  let capturedEnv = null;
  let transport;
  try {
    process.env.CODEX_HOME = codexHomeA;
    process.env.CODEX_API_KEY = 'sk-snapshot-a';
    const cli = {
      path: process.execPath,
      env: process.env,
      spawn(args, opts) {
        capturedArgs = args;
        capturedEnv = opts.env;
        const script = [
          'console.log(JSON.stringify({ type: "thread.started", thread_id: "0196f8e0-1111-7222-8333-444444444444" }));',
          'console.log(JSON.stringify({ type: "turn.started" }));',
          'console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify({ action: "done", message: "ok" }) } }));',
          'console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));',
        ].join('');
        return cp.spawn(process.execPath, ['-e', script], { cwd: opts.cwd, env: opts.env, stdio: opts.stdio, windowsHide: true });
      },
    };
    const cp = await import('node:child_process');
    const creating = codexBackend.createTransport({ cli, cwd: workDir, scope: 'browser' });
    process.env.CODEX_HOME = codexHomeB;
    process.env.CODEX_API_KEY = 'sk-snapshot-b';
    transport = await creating;
    await transport.request('hello');
    assert.ok(capturedArgs.includes('cli_auth_credentials_store="keyring"'));
    assert.equal(capturedEnv.CODEX_HOME, codexHomeA);
    assert.equal(capturedEnv.CODEX_API_KEY, 'sk-snapshot-a');
  } finally {
    await transport?.close();
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevApiKey === undefined) delete process.env.CODEX_API_KEY;
    else process.env.CODEX_API_KEY = prevApiKey;
    await fs.promises.rm(codexHomeA, { recursive: true, force: true });
    await fs.promises.rm(codexHomeB, { recursive: true, force: true });
    await fs.promises.rm(workDir, { recursive: true, force: true });
  }
});

test('CliSession.start rejects while close() is in flight without clobbering state, and withNoSyncFs guards all fs.*Sync methods', async () => {
  const { promise: closeEntered, resolve: closeStarted } = Promise.withResolvers();
  const { promise: closeGate, resolve: releaseClose } = Promise.withResolvers();
  let createCalls = 0;
  let firstClosed = false;
  const adapter = {
    supportsImages: true,
    async createTransport() {
      createCalls += 1;
      const callIndex = createCalls;
      return {
        callIndex,
        async request() {
          throw new Error('should not be called');
        },
        async close() {
          if (callIndex === 1) {
            closeStarted();
            await closeGate;
            firstClosed = true;
          }
        },
      };
    },
  };
  const session = new CliSession({ backend: 'codex', scope: 'browser', goal: 'close race' }, adapter, { path: 'codex', env: {} });
  try {
    await session.start();
    const firstDir = session.dir;
    assert.ok(firstDir && fs.existsSync(firstDir));

    const closing = session.close();
    await closeEntered;

    await assert.rejects(session.start(), { name: 'AgentSessionError', message: /codex session ended/ });
    assert.equal(createCalls, 1, 'start() during in-flight close() must not create a new transport');

    releaseClose();
    await closing;
    assert.equal(firstClosed, true);
    assert.equal(session.transport, null);
    assert.equal(session.dir, '');
    assert.equal(fs.existsSync(firstDir), false);

    await session.start();
    assert.equal(createCalls, 2);
    assert.equal(session.transport?.callIndex, 2);
    assert.ok(session.dir && fs.existsSync(session.dir));
  } finally {
    await session.close();
  }

  for (const method of ['existsSync', 'statSync', 'appendFileSync', 'renameSync']) {
    await assert.rejects(
      withNoSyncFs(async () => {
        fs[method]('/nonexistent-sync-fs-guard-check');
      }),
      (err) => err instanceof Error && err.message.includes(`Unexpected synchronous fs.${method} call`),
    );
  }
});

test('AgySession.start rolls back via close() on pre-generation #pathError and #closing failures', async () => {
  const prevAgyPath = process.env.AGY_PATH;
  const missingPath = path.join(os.tmpdir(), `missing-agy-binary-${process.pid}-${Date.now()}`);
  process.env.AGY_PATH = missingPath;
  let pathSession;
  try {
    pathSession = new AgySession({ goal: 'pre-generation path error', scope: 'browser' });
    assert.equal(pathSession.lifecycleGeneration, 0);
    assert.equal(pathSession.dead, false);
    await assert.rejects(
      pathSession.start(),
      (err) => err instanceof Error && err.message.includes(missingPath),
    );
    assert.equal(pathSession.dead, true, 'pre-generation #pathError failure must roll back via close()');
    assert.equal(pathSession.lifecycleGeneration, 2, 'close() during pre-generation rollback must advance lifecycleGeneration');
    assert.equal(pathSession.dir, '');
  } finally {
    if (prevAgyPath === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = prevAgyPath;
    await pathSession?.close();
  }

  const closingSession = new AgySession({
    goal: 'pre-generation closing race',
    scope: 'browser',
    agyPath: process.execPath,
  });
  closingSession.args = () => ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'];
  let closeFinished = false;
  let startRejectedAfterClose = false;
  try {
    await closingSession.start();
    const createdDir = closingSession.dir;
    assert.ok(createdDir && fs.existsSync(createdDir));

    const closing = closingSession.close().then(() => {
      closeFinished = true;
    });
    await assert.rejects(
      closingSession.start().catch((err) => {
        startRejectedAfterClose = closeFinished;
        throw err;
      }),
      { name: 'AgentSessionError', message: 'agy session ended' },
    );
    await closing;
    assert.equal(startRejectedAfterClose, true, 'pre-generation #closing failure must await in-flight close() before rejecting');
    assert.equal(closingSession.dead, true);
    assert.equal(closingSession.dir, '');
    assert.equal(activeSessionDirs.has(createdDir), false);
    assert.equal(fs.existsSync(createdDir), false);
  } finally {
    await closingSession.close();
  }
});

test('CliSession.start closes stale grok probeScope before removing and cleaning up the stale directory', async () => {
  const cp = await import('node:child_process');
  const { promise: probeSpawned, resolve: markProbeSpawned } = Promise.withResolvers();
  const { promise: firstEntered, resolve: markFirstEntered } = Promise.withResolvers();
  const { promise: firstGate, resolve: releaseFirstTransport } = Promise.withResolvers();

  let firstDir = '';
  let probeClosed = false;
  let dirExistsAtProbeClose = false;
  let dirTrackedAtProbeClose = false;
  let transportCalls = 0;
  let firstTransportClosed = false;
  let secondTransportClosed = false;
  let probeRunPromise = null;

  const cli = {
    path: process.execPath,
    env: process.env,
    spawn(_args, opts) {
      const proc = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        cwd: opts.cwd,
        env: opts.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      proc.once('close', () => {
        probeClosed = true;
        dirExistsAtProbeClose = fs.existsSync(firstDir);
        dirTrackedAtProbeClose = activeSessionDirs.has(firstDir);
      });
      markProbeSpawned();
      return proc;
    },
  };

  const adapter = {
    supportsImages: true,
    async createTransport({ cwd, run }) {
      transportCalls += 1;
      const callIndex = transportCalls;
      if (callIndex === 1) {
        firstDir = cwd;
        probeRunPromise = run(['--version']).catch(() => {});
        await probeSpawned;
        markFirstEntered();
        await firstGate;
      }
      return {
        callIndex,
        async request() {
          throw new Error('should not be called');
        },
        async close() {
          if (callIndex === 1) firstTransportClosed = true;
          else secondTransportClosed = true;
        },
      };
    },
  };

  const session = new CliSession({ backend: 'grok', scope: 'browser', goal: 'stale probeScope rollback' }, adapter, cli);
  try {
    const firstStart = session.start();
    await firstEntered;
    await session.start();
    const secondDir = session.dir;
    const secondTransport = session.transport;
    assert.ok(firstDir && secondDir && firstDir !== secondDir);
    assert.equal(secondTransport?.callIndex, 2);
    assert.equal(probeClosed, false);
    assert.equal(activeSessionDirs.has(firstDir), true);
    assert.equal(fs.existsSync(firstDir), true);

    releaseFirstTransport();
    await assert.rejects(firstStart, { name: 'AgentSessionError', message: 'grok session ended' });
    await probeRunPromise;

    assert.equal(probeClosed, true, 'stale probeScope must be closed during rollback');
    assert.equal(dirExistsAtProbeClose, true, 'stale probeScope must close before cleanupDirAsync removes the stale dir');
    assert.equal(dirTrackedAtProbeClose, true, 'stale probeScope must close before activeSessionDirs.delete(dir)');
    assert.equal(firstTransportClosed, true);
    assert.equal(secondTransportClosed, false);
    assert.equal(session.dead, false);
    assert.equal(session.transport, secondTransport);
    assert.equal(session.dir, secondDir);
    assert.equal(activeSessionDirs.has(firstDir), false);
    assert.equal(fs.existsSync(firstDir), false);
    assert.equal(activeSessionDirs.has(secondDir), true);
    assert.equal(fs.existsSync(secondDir), true);
  } finally {
    await session.close();
  }
});
