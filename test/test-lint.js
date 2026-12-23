import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ESLint } from 'eslint';

const root = path.resolve(import.meta.dirname, '..');

test('npm run lint checks unimported files and the config using their runtime environments', () => {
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
    writeFileSync(undefinedFile, 'console.log(window.location, chrome.runtime, Buffer, process);\n');
    writeFileSync(path.join(directory, 'extension', 'bare.js'), "import 'fs';\n");
    writeFileSync(path.join(directory, 'test', 'bare.js'), "import 'fs';\n");
    writeFileSync(path.join(directory, 'bridge', 'window-typos.js'), 'console.log(process.pid, name, status, event, origin, location);\n');
    writeFileSync(path.join(directory, 'scripts', 'window-typo.js'), 'console.log(location);\n');
    writeFileSync(path.join(directory, 'scripts', 'duplicate.js'), 'console.log({ key: 1, key: 2 });\n');
    writeFileSync(path.join(directory, 'eslint.config.js'), '\nexport const regressionProbe = () => missingConfigBinding;\n', { flag: 'a' });
    writeFileSync(syntaxErrorFile, 'const broken = ;\n');
    writeFileSync(unusedBindingFile, 'const unusedRegressionBinding = 1;\n');

    const result = spawnSync('npm run lint', { cwd: directory, encoding: 'utf8', shell: true });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /syntax-error\.js[\s\S]*Parsing error/);
    assert.match(result.stdout, /unused-binding\.js[\s\S]*unusedRegressionBinding.*no-unused-vars/);

    assert.match(result.stdout, /extension[/\\]bare\.js[^\n]*\n[^\n]*no-restricted-imports/);
    assert.match(result.stdout, /test[/\\]bare\.js[^\n]*\n[^\n]*no-restricted-imports/);
    assert.match(result.stdout, /duplicate\.js[^\n]*\n[^\n]*no-dupe-keys/);
    assert.match(result.stdout, /eslint\.config\.js[^\n]*\n[^\n]*missingConfigBinding.*no-undef/);
    assert.match(result.stdout, /window-typo\.js[^\n]*\n[^\n]*'location' is not defined/);
    const extensionErrors = result.stdout.match(/undefined\.js[^\n]*\r?\n((?:[ \t]+[^\r\n]+\r?\n)+)/)?.[1];
    const bridgeErrors = result.stdout.match(/window-typos\.js[^\n]*\r?\n((?:[ \t]+[^\r\n]+\r?\n)+)/)?.[1];
    const undefinedNames = (errors = '') => [...errors.matchAll(/'([^']+)' is not defined/g)].map(([, name]) => name);
    assert.deepEqual(undefinedNames(extensionErrors), ['Buffer', 'process']);
    assert.deepEqual(undefinedNames(bridgeErrors), ['name', 'status', 'event', 'origin', 'location']);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('lint rejects cross-layer and Node imports outside the shared module boundary', async () => {
  const eslint = new ESLint({ cwd: root });
  const cases = [
    ['extension/module.js', "import '../bridge/server.js';", 'no-restricted-imports'],
    ['extension/agent/module.js', "export * from '../../bridge/mcp.js';", 'no-restricted-imports'],
    ['extension/agent/cdp/module.js', "import '../../../bridge/server.js';", 'no-restricted-imports'],
    ['extension/shared/module.js', "import '../../bridge/server.js';", 'no-restricted-imports'],
    ['extension/module.js', "import 'node:fs';", 'no-restricted-imports'],
    ['extension/shared/module.js', "import 'node:fs';", 'no-restricted-imports'],
    ['extension/module.js', "import 'crypto';", 'no-restricted-imports'],
    ['extension/agent/module.js', "export * from 'ws';", 'no-restricted-imports'],
    ['extension/shared/module.js', "await import('/absolute.js');", 'no-restricted-syntax'],
    ['extension/module.js', "await import('.hidden');", 'no-restricted-syntax'],
    ['extension/ui/module.js', 'await import(`ws`);', 'no-restricted-syntax'],
    ['extension/build-identity.js', "await import('fs');", 'no-restricted-syntax'],
    ['extension/agent/module.js', "await import('../../bridge/server.js');", 'no-restricted-syntax'],
    ['extension/module.js', 'await import(`node:fs`);', 'no-restricted-syntax'],
    ['extension/build-identity.js', "import 'node:fs';", 'no-restricted-imports'],
    ['extension/build-identity.js', "await import('node:child_process');", 'no-restricted-syntax'],
    ['extension/build-identity.js', "await import('../bridge/server.js');", 'no-restricted-syntax'],
    ['extension/build-identity.js', "await import('node:fs');"],
    ['extension/ui/module.js', "import '../sidepanel.js';", 'no-restricted-imports'],
    ['extension/settings/module.js', "await import('../background.js');", 'no-restricted-syntax'],
    ['extension/ui/module.js', "import '../shared/i18n.js';"],
    ['extension/ui/module.js', "import './../sidepanel.js';", 'no-restricted-imports'],
    ['extension/ui/module.js', "await import('./../background.js');", 'no-restricted-syntax'],
    ['extension/ui/module.js', "import '.././sidepanel.js';", 'no-restricted-imports'],
    ['extension/ui/module.js', "import './../shared/i18n.js';"],
    ['extension/ui/module.js', "import './markdown.js';"],
    ['extension/locales/module.js', "import '../sidepanel.js';", 'no-restricted-imports'],
    ['extension/locales/module.js', "await import('./../background.js');", 'no-restricted-syntax'],
    ['extension/locales/module.js', "import '../shared/limit-outcomes.js';"],
    ['extension/agent/cdp/module.js', "import '../../ui/markdown.js';", 'no-restricted-imports'],
    ['extension/agent/loop/module.js', "import '../../history/run-history.js';", 'no-restricted-imports'],
    ['extension/agent/module.js', "import '../schedule/scheduler.js';", 'no-restricted-imports'],
    ['extension/agent/module.js', "await import('../connection/bridge-client.js');", 'no-restricted-syntax'],
    ['extension/agent/cdp/module.js', "import '../../sidepanel.js';", 'no-restricted-imports'],
    ['extension/agent/module.js', "import './page-tools.js';"],
    ['extension/agent/cdp/module.js', "import '../../shared/exec-scope.js';"],
    ['extension/agent/cdp/module.js', "import '../../settings/secret-values.js';"],
    ['extension/agent/module.js', "import './../schedule/scheduler.js';", 'no-restricted-imports'],
    ['extension/agent/cdp/module.js', "import './../../ui/markdown.js';", 'no-restricted-imports'],
    ['extension/agent/cdp/module.js', "import './../../shared/exec-scope.js';"],
    ['extension/shared/module.js', "import '../agent/page-tools.js';", 'no-restricted-imports'],
    ['extension/shared/module.js', "import '../ui/markdown.js';", 'no-restricted-imports'],
    ['extension/shared/module.js', "await import('../settings/site-notes.js');", 'no-restricted-syntax'],
    ['extension/shared/module.js', "import '../sidepanel.js';", 'no-restricted-imports'],
    ['extension/shared/module.js', "import '../locales/panel.js';"],
    ['extension/shared/module.js', "import './../agent/page-tools.js';", 'no-restricted-imports'],
    ['extension/shared/module.js', "await import('./../settings/site-notes.js');", 'no-restricted-syntax'],
    ['extension/shared/module.js', "import './../locales/panel.js';"],
    ['extension/shared/module.js', "import './i18n.js';"],
    ['bridge/module.js', "import '../extension/sidepanel.js';", 'no-restricted-imports'],
    ['bridge/module.js', "export * from '../extension/background.js';", 'no-restricted-imports'],
    ['bridge/backends/module.js', "import '../../extension/agent/loop/agent-loop.js';", 'no-restricted-imports'],
    ['bridge/backends/module.js', 'await import(`../../extension/agent/cdp/cdp-controller.js`);', 'no-restricted-syntax'],
    ['bridge/backends/module.js', "import '../../extension/shared/exec-scope.js';"],
    ['bridge/module.js', "await import('../extension/mcp/mcp-shared.js');"],
    ['bridge/module.js', "await import('../extension/shared/exec-scope.js');"],
    ['bridge/module.js', 'await import(`../extension/locales/panel.js`);'],
    ['bridge/module.js', "import 'node:fs';"],
    ['bridge/module.js', "await import('node:fs');"],
    ['bridge/module.js', "import 'ws';"],
    ['bridge/module.js', "import 'fs';", 'no-restricted-imports'],
    ['bridge/module.js', "import 'fs/promises';", 'no-restricted-imports'],
    ['bridge/module.js', "export * from 'path';", 'no-restricted-imports'],
    ['bridge/module.js', "await import('fs');", 'no-restricted-syntax'],
    ['bridge/module.js', 'await import(`child_process`);', 'no-restricted-syntax'],
    ['bridge/backends/agent-session.js', "import 'fs';", 'no-restricted-imports'],
    ['bridge/backends/agent-session.js', "import { readFileSync } from 'fs'; void readFileSync;", 'no-restricted-imports'],
    ['bridge/backends/agent-session.js', "await import('fs');", 'no-restricted-syntax'],
    ['bridge/backends/agent-session.js', "import { readFileSync } from 'node:fs'; void readFileSync;", 'no-restricted-imports'],
    ['bridge/backends/agent-session.js', "import 'node:fs';"],
    ['bridge/backends/agent-session.js', "import 'node:fs/promises';"],
    ['scripts/module.js', "import 'child_process';", 'no-restricted-imports'],
    ['scripts/module.js', "import 'string_decoder';", 'no-restricted-imports'],
    ['scripts/module.js', "await import('fs');", 'no-restricted-syntax'],
    ['scripts/module.js', 'await import(`path`);', 'no-restricted-syntax'],
    ['scripts/module.js', "import 'node:child_process';"],
    ['scripts/module.js', "await import('node:path');"],
    ['eslint.config.js', "import 'fs';", 'no-restricted-imports'],
    ['eslint.config.js', "await import('path');", 'no-restricted-syntax'],
    ['eslint.config.js', "import 'node:module';"],
    ['test/module.js', "import 'fs';", 'no-restricted-imports'],
    ['test/module.js', "import 'fs/promises';", 'no-restricted-imports'],
    ['test/module.js', "export * from 'path';", 'no-restricted-imports'],
    ['test/module.js', "await import('path');", 'no-restricted-syntax'],
    ['test/module.js', 'await import(`fs`);', 'no-restricted-syntax'],
    ['test/module.js', "import 'node:fs';"],
    ['test/module.js', "await import('node:path');"],
    ['test/module.js', "import 'ws';"],
    ['test/module.js', "import 'node:assert';", 'no-restricted-imports'],
    ['test/module.js', "import { strict as assert } from 'node:assert'; void assert;", 'no-restricted-imports'],
    ['test/module.js', "export * from 'node:assert';", 'no-restricted-imports'],
    ['test/module.js', "await import('node:assert');", 'no-restricted-syntax'],
    ['test/module.js', 'await import(`node:assert`);', 'no-restricted-syntax'],
    ['test/module.js', "import 'node:assert/strict';"],
    ['test/module.js', "await import('node:assert/strict');"],
    ['test/nested/module.js', "import 'fs';", 'no-restricted-imports'],
    ['test/nested/module.js', "await import('path');", 'no-restricted-syntax'],
    ['test/nested/module.js', "import 'node:fs';"],
    ['test/nested/module.js', "import 'node:assert';", 'no-restricted-imports'],
    ['test/nested/module.js', "export * from 'node:assert';", 'no-restricted-imports'],
    ['test/nested/module.js', "await import('node:assert');", 'no-restricted-syntax'],
    ['test/nested/module.js', 'await import(`node:assert`);', 'no-restricted-syntax'],
    ['test/nested/module.js', "import 'node:assert/strict';"],
    ['bridge/module.js', "import { fileURLToPath } from 'node:url'; fileURLToPath(import.meta.url);", 'no-restricted-syntax'],
    ['bridge/module.js', "import { fileURLToPath } from 'node:url'; fileURLToPath(new URL('../secret.token', import.meta.url));", 'no-restricted-syntax'],
    ['bridge/module.js', "import { fileURLToPath } from 'node:url'; fileURLToPath(new URL('.', import.meta.url).href);", 'no-restricted-syntax'],
    ['bridge/module.js', "import url from 'node:url'; url.fileURLToPath(import.meta.url);", 'no-restricted-syntax'],
    ['scripts/module.js', "import { fileURLToPath } from 'node:url'; fileURLToPath(import.meta.url);", 'no-restricted-syntax'],
    ['test/module.js', "import { fileURLToPath } from 'node:url'; fileURLToPath(import.meta.url);", 'no-restricted-syntax'],
    ['test/module.js', "import { fileURLToPath } from 'node:url'; fileURLToPath(new URL('../scripts/run-tests.js', import.meta.url));", 'no-restricted-syntax'],
    ['extension/build-identity.js', "await import('node:url');", 'no-restricted-syntax'],
    ['bridge/core/main-module.js', "import { fileURLToPath } from 'node:url'; export const f = (u) => fileURLToPath(u);"],
    ['scripts/merge-pr.js', "import { fileURLToPath } from 'node:url'; export const f = (u) => fileURLToPath(u);"],
    ['test/module.js', "export const u = new URL('./fixture.js', import.meta.url);"],
  ];

  for (const [filePath, source, rule] of cases) {
    const [result] = await eslint.lintText(source, { filePath });
    assert.deepEqual(result.messages.map(({ ruleId }) => ruleId), rule ? [rule] : [], `${filePath}: ${source}`);
  }
});

test('lint prefers Object.hasOwn over hasOwnProperty calls', async () => {
  const eslint = new ESLint({ cwd: root });
  const cases = [
    ['bridge/module.js', "export const hasKey = (obj) => Object.prototype.hasOwnProperty.call(obj, 'key');", 'prefer-object-has-own'],
    ['extension/module.js', "export const hasKey = (obj) => Object.prototype.hasOwnProperty.call(obj, 'key');", 'prefer-object-has-own'],
    ['test/module.js', "export const hasKey = (obj) => Object.prototype.hasOwnProperty.call(obj, 'key');", 'prefer-object-has-own'],
    ['bridge/module.js', "export const hasKey = (obj) => obj.hasOwnProperty('key');", 'no-prototype-builtins'],
    ['extension/module.js', "export const hasKey = (obj) => obj.hasOwnProperty('key');", 'no-prototype-builtins'],
    ['test/module.js', "export const hasKey = (obj) => obj.hasOwnProperty('key');", 'no-prototype-builtins'],
    ['bridge/module.js', "export const hasKey = (obj) => Object.hasOwn(obj, 'key');"],
    ['extension/module.js', "export const hasKey = (obj) => Object.hasOwn(obj, 'key');"],
    ['test/module.js', "export const hasKey = (obj) => Object.hasOwn(obj, 'key');"],
  ];

  for (const [filePath, source, rule] of cases) {
    const [result] = await eslint.lintText(source, { filePath });
    assert.deepEqual(result.messages.map(({ ruleId }) => ruleId), rule ? [rule] : [], `${filePath}: ${source}`);
  }
});
