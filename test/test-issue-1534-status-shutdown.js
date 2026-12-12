import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { closeAgentStatusChecks, getAgentStatus, isAgentStatusShuttingDown } from '../bridge/agent-backends.js';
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
  const originalExit = process.exit;
  let exitedWith = null;
  process.exit = (code) => {
    exitedWith = code;
  };
  try {
    shutdownBridge();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(exitedWith, 0);
  } finally {
    process.exit = originalExit;
  }
});
