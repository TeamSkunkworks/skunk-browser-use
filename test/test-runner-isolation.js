import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { withSecretTokenLock } from './test-helpers.js';

const RUNNER = fileURLToPath(new URL('../scripts/run-tests.js', import.meta.url));

test('token lock bounds waits on a live owner and recovers a dead owner without overlap', { timeout: 10000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-lock-'));
  const token = path.join(dir, 'secret.token');
  const moduleUrl = new URL('./test-helpers.js', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { withSecretTokenLock } from ${JSON.stringify(moduleUrl)};
    await withSecretTokenLock(process.argv[1], () => {
      process.send('locked');
      return new Promise(() => setInterval(() => {}, 1000));
    });
  `, token], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const finished = once(child, 'exit');
  try {
    assert.equal((await Promise.race([once(child, 'message'), finished]))[0], 'locked');
    await assert.rejects(withSecretTokenLock(token, () => assert.fail('overlapping lock'), { timeoutMs: 80 }),
      /Timed out after 80ms .*held by pid/);
    child.kill('SIGKILL');
    await finished;
    let active = false;
    const enter = () => withSecretTokenLock(token, async () => {
      assert.equal(active, false);
      active = true;
      await new Promise((resolve) => setImmediate(resolve));
      active = false;
    }, { timeoutMs: 2000 });
    await Promise.all([enter(), enter(), enter()]);
  } finally {
    child.kill('SIGKILL');
    await finished;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unit runner runs subsequent files when an earlier file fails and never runs Chromium files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-isolation-'));
  try {
    const firstFail = path.join(dir, '01-fail.test.mjs');
    const secondPass = path.join(dir, '02-pass.test.mjs');
    const thirdFail = path.join(dir, '03-fail.test.mjs');

    fs.writeFileSync(firstFail, [
      "import assert from 'node:assert/strict';",
      "import { test } from 'node:test';",
      "test('earlier failure case', () => { assert.equal(1, 2); });",
    ].join('\n'));
    fs.writeFileSync(secondPass, [
      "import assert from 'node:assert/strict';",
      "import { test } from 'node:test';",
      "test('subsequent passing case', () => { assert.equal(2, 2); });",
    ].join('\n'));
    fs.writeFileSync(thirdFail, [
      "import assert from 'node:assert/strict';",
      "import { describe, test } from 'node:test';",
      "describe('suite after failure', () => {",
      "  test('subsequent failing case', () => { assert.equal(3, 4); });",
      "  test('case after intra-suite failure', () => { assert.equal(5, 5); });",
      "});",
    ].join('\n'));

    fs.mkdirSync(path.join(dir, 'test'));
    fs.writeFileSync(path.join(dir, 'test', 'manifest.json'), JSON.stringify({
      unit: [firstFail, secondPass, thirdFail],
      chromium: [path.join(dir, 'browser-only.test.mjs')],
    }));
    fs.writeFileSync(path.join(dir, 'browser-only.test.mjs'), "throw new Error('browser-only case');");

    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_TEST_WORKER_ID;
    const result = spawnSync(
      process.execPath,
      [RUNNER, 'unit', '--test-concurrency=1', '--test-reporter=spec'],
      { cwd: dir, encoding: 'utf8', env, timeout: 15000 },
    );
    assert.ifError(result.error);
    assert.notEqual(result.status, 0);
    const output = `${result.stdout}\n${result.stderr}`;
    assert.match(output, /earlier failure case/);
    assert.match(output, /subsequent passing case/);
    assert.match(output, /subsequent failing case/);
    assert.match(output, /case after intra-suite failure/);
    assert.doesNotMatch(output, /browser-only case/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
