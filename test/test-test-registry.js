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

function fixture(t, groups, files) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'test-registry-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, 'test'));
  fs.writeFileSync(path.join(cwd, 'test', 'manifest.json'), JSON.stringify({
    unit: [], chromium: [], separate: {}, aliases: {}, helpers: [], ...groups,
  }));
  for (const file of files) fs.writeFileSync(path.join(cwd, file), '');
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
