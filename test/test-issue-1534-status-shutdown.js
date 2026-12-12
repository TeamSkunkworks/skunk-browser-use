import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { closeAgentStatusChecks, getAgentStatus, isAgentStatusShuttingDown } from '../bridge/agent-backends.js';
import { createAgentProcessScope } from '../bridge/agent-process.js';
import { cliGroupCleanup } from '../bridge/cli-process-group.js';
import { shutdownBridge } from '../bridge/server.js';

function withTempCli(name, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-1534-'));
  const file = path.join(dir, process.platform === 'win32' ? `${name}.exe` : name);
  fs.writeFileSync(file, '');
  fs.chmodSync(file, 0o755);
  return body(file, () => fs.rmSync(dir, { recursive: true, force: true }));
}

test('closeAgentStatusChecks cancels in-flight status diagnostics and blocks new ones', async () => {
  const prevClaudePath = process.env.CLAUDE_PATH;
  await withTempCli('claude', async (cliPath, cleanup) => {
    process.env.CLAUDE_PATH = cliPath;
    try {
      const pending = getAgentStatus('claude', { force: true });
      await closeAgentStatusChecks();
      assert.equal(isAgentStatusShuttingDown(), true);
      const result = await pending;
      assert.equal(result.loggedIn, false);
      await assert.rejects(
        () => getAgentStatus('claude', { force: true }),
        { code: 'bridgeShuttingDown' },
      );
    } finally {
      if (prevClaudePath === undefined) delete process.env.CLAUDE_PATH;
      else process.env.CLAUDE_PATH = prevClaudePath;
      cleanup();
    }
  });
});

test('shutdownBridge exits with non-zero code when diagnostic cleanup fails', async () => {
  const script = `
    import { EventEmitter } from 'node:events';
    import { PassThrough } from 'node:stream';
    import { getAgentStatus } from ${JSON.stringify(new URL('../bridge/agent-backends.js', import.meta.url).href)};
    import { claudeBackend } from ${JSON.stringify(new URL('../bridge/claude-backend.js', import.meta.url).href)};
    import { cliGroupCleanup } from ${JSON.stringify(new URL('../bridge/cli-process-group.js', import.meta.url).href)};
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
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stderr, /diagnostic cleanup failed/);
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
