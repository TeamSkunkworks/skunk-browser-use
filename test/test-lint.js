import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_ESLINT_SUPPRESSIONS = 16;

test('eslint-suppressions.json has no no-unused-vars entries and stays within cap', () => {
  const suppressions = JSON.parse(readFileSync(path.join(root, 'eslint-suppressions.json'), 'utf8'));
  let total = 0;
  for (const [file, rules] of Object.entries(suppressions)) {
    assert.equal(rules['no-unused-vars'], undefined, `${file} must not suppress no-unused-vars`);
    for (const entry of Object.values(rules)) {
      total += entry.count || 0;
    }
  }
  assert.ok(total <= MAX_ESLINT_SUPPRESSIONS, `eslint-suppressions.json total (${total}) exceeds cap (${MAX_ESLINT_SUPPRESSIONS})`);
});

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
    copyFileSync(path.join(root, 'extension', 'build-constants.js'), path.join(directory, 'extension', 'build-constants.js'));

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

test('lint rejects cross-layer and Node imports outside the shared module boundary', async () => {
  const eslint = new ESLint({ cwd: root });
  const cases = [
    ['extension/module.js', "import '../bridge/server.js';", 'no-restricted-imports'],
    ['extension/agent/module.js', "export * from '../../bridge/mcp.js';", 'no-restricted-imports'],
    ['extension/module.js', "import 'node:fs';", 'no-restricted-imports'],
    ['extension/agent/module.js', "await import('../../bridge/server.js');", 'no-restricted-syntax'],
    ['extension/module.js', 'await import(`node:fs`);', 'no-restricted-syntax'],
    ['extension/build-identity.js', "import 'node:fs';", 'no-restricted-imports'],
    ['extension/build-identity.js', "await import('node:child_process');", 'no-restricted-syntax'],
    ['extension/build-identity.js', "await import('../bridge/server.js');", 'no-restricted-syntax'],
    ['extension/build-identity.js', "await import('node:fs');"],
    ['extension/agent/module.js', "import './page-tools.js';"],
    ['bridge/module.js', "import '../extension/sidepanel.js';", 'no-restricted-imports'],
    ['bridge/module.js', "export * from '../extension/background.js';", 'no-restricted-imports'],
    ['bridge/subdir/module.js', "import '../../extension/agent/agent-loop.js';", 'no-restricted-imports'],
    ['bridge/subdir/module.js', 'await import(`../../extension/agent/cdp-controller.js`);', 'no-restricted-syntax'],
    ['bridge/subdir/module.js', "import '../../extension/agent/exec-scope.js';"],
    ['bridge/module.js', "await import('../extension/mcp-shared.js');"],
    ['bridge/module.js', "await import('../extension/agent/exec-scope.js');"],
    ['bridge/module.js', 'await import(`../extension/locales/panel.js`);'],
    ['bridge/module.js', "import 'node:fs';"],
  ];

  for (const [filePath, source, rule] of cases) {
    const [result] = await eslint.lintText(source, { filePath });
    assert.deepEqual(result.messages.map(({ ruleId }) => ruleId), rule ? [rule] : [], `${filePath}: ${source}`);
  }
});
