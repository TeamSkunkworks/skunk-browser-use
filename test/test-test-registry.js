import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkTestRegistry } from '../scripts/check-test-registry.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = path.join(ROOT, 'scripts', 'check-test-registry.js');

function fixture(t, groups, files, workflow = `        run: |
          npm test
          npm run test:chromium
          node scripts/run-tests.js special`) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'test-registry-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, 'test'));
  fs.writeFileSync(path.join(cwd, 'test', 'manifest.json'), JSON.stringify({
    unit: [], chromium: [], separate: {}, aliases: {}, helpers: [], ...groups,
  }));
  for (const file of files) fs.writeFileSync(path.join(cwd, file), '');
  fs.mkdirSync(path.join(cwd, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.github', 'workflows', 'ci.yml'), `jobs:
  checks:
    runs-on: ubuntu-latest
    steps:
      - name: Run checks
${workflow}
`);
  return cwd;
}

test('repository test files are registered in the manifest', () => {
  assert.deepEqual(checkTestRegistry(ROOT), []);
});

test('CI checks may include files from another suite or their own files', (t) => {
  const unit = 'test/test-unit.js';
  const browser = 'test/test-browser.js';
  const special = 'test/test-special.js';
  const helper = 'test/helper.js';
  const cwd = fixture(t, {
    unit: [unit], chromium: [browser], separate: { special: [unit, special] },
    aliases: { local: [unit] }, helpers: [helper],
  }, [unit, browser, special, helper]);
  assert.deepEqual(checkTestRegistry(cwd), []);
});

for (const { name, workflow, missing } of [
  {
    name: 'unit is missing despite similar commands and a step name',
    workflow: `        run: |
          # npm test
          npm run test:coverage-extra
          npm run test:chromium
      - name: npm test
        run: echo 'npm run test:coverage'`,
    missing: 'unit',
  },
  {
    name: 'chromium is missing despite a similarly named group',
    workflow: `        run: |
          npm run test:coverage 2>&1 | tee coverage.log
          node scripts/run-tests.js chromium-extra`,
    missing: 'chromium',
  },
  {
    name: 'coverage and the direct chromium runner are present',
    workflow: `        run: npm run test:coverage
      - run: node ./scripts/run-tests.js chromium --test-concurrency=1`,
  },
  {
    name: 'the direct unit runner and npm chromium script are present',
    workflow: `        run: node scripts/run-tests.js unit
      - run: npm run test:chromium`,
  },
]) {
  test(`registry CLI checks primary CI run commands when ${name}`, (t) => {
    const unit = 'test/test-unit.js';
    const chromium = 'test/test-chromium.js';
    const cwd = fixture(t, { unit: [unit], chromium: [chromium] }, [unit, chromium], workflow);
    const result = spawnSync(process.execPath, [SCRIPT], { cwd, encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.status, missing ? 1 : 0);
    assert.equal(result.stderr.trim(), missing ? `${missing} test group not invoked in CI` : '');
  });
}

test('registry CLI rejects separate groups without a CI run command', (t) => {
  const file = 'test/test-special.js';
  const cwd = fixture(t, {
    separate: { missing: [file], 'missing-extra': [file], 'via-npm': [file] },
  }, [file], `        run: |
          # node scripts/run-tests.js missing
          echo 'npm run test:missing'
          node scripts/run-tests.js missing-extra --test-concurrency=1
      - name: node scripts/run-tests.js missing
        run: npm run test:via-npm`);

  const result = spawnSync(process.execPath, [SCRIPT], { cwd, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stderr.trim(), 'separate test group not invoked in CI: missing');
});

test('registry CLI reports unregistered files even if a local alias runs them', (t) => {
  const file = 'test/test-unregistered.js';
  const cwd = fixture(t, { aliases: { local: [file] } }, [file]);
  const result = spawnSync(process.execPath, [SCRIPT], { cwd, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /unregistered test file: test\/test-unregistered\.js/);
});

test('registry rejects stale entries, duplicate suites, and scheduled helpers', (t) => {
  const dup = 'test/test-twice.js';
  const helper = 'test/helper.js';
  const cwd = fixture(t, {
    unit: [dup], chromium: [dup], separate: { special: ['test/test-missing.js', helper] }, helpers: [helper],
  }, [dup, helper]);
  assert.deepEqual(checkTestRegistry(cwd), [
    `duplicate test file in chromium: ${dup}`,
    'missing test file in special: test/test-missing.js',
    `helper scheduled in special: ${helper}`,
  ]);
});
