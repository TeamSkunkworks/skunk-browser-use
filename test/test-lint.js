import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('lint rejects unimported files with syntax errors or unused bindings and prunes stale suppressions', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'lint-regression-'));
  try {
    copyFileSync(path.join(root, 'package.json'), path.join(directory, 'package.json'));
    copyFileSync(path.join(root, 'eslint.config.js'), path.join(directory, 'eslint.config.js'));
    symlinkSync(path.join(root, 'node_modules'), path.join(directory, 'node_modules'), 'junction');
    for (const subdir of ['bridge', 'extension', 'scripts', 'test']) {
      mkdirSync(path.join(directory, subdir));
      writeFileSync(path.join(directory, subdir, 'ok.js'), 'export {};\n');
    }

    const syntaxErrorFile = path.join(directory, 'scripts', 'syntax-error.js');
    const unusedBindingFile = path.join(directory, 'scripts', 'unused-binding.js');
    const undefinedFile = path.join(directory, 'extension', 'undefined.js');
    writeFileSync(undefinedFile, 'missingFn(window.location, chrome.runtime);\n');
    writeFileSync(syntaxErrorFile, 'const broken = ;\n');
    writeFileSync(unusedBindingFile, 'const unusedRegressionBinding = 1;\n');

    const result = spawnSync('npm run lint', { cwd: directory, encoding: 'utf8', shell: true });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /syntax-error\.js[\s\S]*Parsing error/);
    assert.match(result.stdout, /unused-binding\.js[\s\S]*unusedRegressionBinding.*no-unused-vars/);

    assert.match(result.stdout, /undefined\.js[\s\S]*missingFn.*no-undef/);
    assert.doesNotMatch(result.stdout, /'window' is not defined|'chrome' is not defined/);
    unlinkSync(undefinedFile);
    unlinkSync(syntaxErrorFile);
    const suppressionsPath = path.join(directory, 'eslint-suppressions.json');
    writeFileSync(suppressionsPath, JSON.stringify({
      'scripts/unused-binding.js': {
        'no-unused-vars': { count: 2 },
      },
    }, null, 2));

    const pruneResult = spawnSync('npx eslint --prune-suppressions bridge extension scripts test', {
      cwd: directory,
      encoding: 'utf8',
      shell: true,
    });
    assert.equal(pruneResult.status, 0, pruneResult.stderr);
    const pruned = JSON.parse(readFileSync(suppressionsPath, 'utf8'));
    assert.deepEqual(pruned, {
      'scripts/unused-binding.js': {
        'no-unused-vars': { count: 1 },
      },
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
