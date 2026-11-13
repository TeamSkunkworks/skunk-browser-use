import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('lint rejects unimported files with syntax errors or unused bindings', () => {
  const directory = mkdtempSync(path.join(root, 'scripts', 'lint-regression-'));
  const file = path.join(directory, 'unimported.js');
  try {
    for (const [source, message] of [
      ['const broken = ;\n', /Parsing error/],
      ['const unusedRegressionBinding = 1;\n', /unusedRegressionBinding.*no-unused-vars/],
    ]) {
      writeFileSync(file, source);
      const result = spawnSync('npm run lint', { cwd: root, encoding: 'utf8', shell: true });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stdout, message);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
