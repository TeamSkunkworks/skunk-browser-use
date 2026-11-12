import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST_DIR = path.join(ROOT, 'test');

test('every test file in test/ is registered in package.json test scripts', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const extractTestFiles = (script) => script.match(/\btest\/[^\s&|;]+\.js\b/g) || [];
  const registered = [
    ...extractTestFiles(pkg.scripts.test),
    ...extractTestFiles(pkg.scripts['test:chromium']),
  ];
  assert.equal(new Set(registered).size, registered.length, 'test files must not be duplicated');

  const actualFiles = fs.readdirSync(TEST_DIR)
    .filter((name) => name.endsWith('.js') && name !== 'test-helpers.js')
    .map((name) => `test/${name}`)
    .sort();
  assert.deepStrictEqual([...registered].sort(), actualFiles);
});

test('test runner runs subsequent files when an earlier file fails and exits non-zero', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const flags = pkg.scripts.test.match(/--test-concurrency=\d+/g);
  assert.ok(flags && flags.length > 0, 'package.json test script must specify --test-concurrency');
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

    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_TEST_WORKER_ID;
    const result = spawnSync(
      process.execPath,
      ['--test', ...flags, '--test-reporter=spec', firstFail, secondPass, thirdFail],
      { encoding: 'utf8', env, timeout: 15000 },
    );
    assert.ifError(result.error);
    assert.notEqual(result.status, 0);
    const output = `${result.stdout}\n${result.stderr}`;
    assert.match(output, /earlier failure case/);
    assert.match(output, /subsequent passing case/);
    assert.match(output, /subsequent failing case/);
    assert.match(output, /case after intra-suite failure/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
