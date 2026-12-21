import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/test-coverage.js', import.meta.url));

for (const passes of [true, false]) {
  test(`coverage reports source metrics when the suite ${passes ? 'passes' : 'fails'}`, (t) => {
    const cwd = mkdtempSync(join(tmpdir(), 'coverage report-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    mkdirSync(join(cwd, 'bridge'));
    mkdirSync(join(cwd, 'test'));
    mkdirSync(join(cwd, 'bridge', 'node_modules'));
    writeFileSync(join(cwd, 'package.json'), '{"type":"module"}');
    writeFileSync(join(cwd, 'bridge', 'sample.js'), `
export function choose(flag) {
  if (flag) return 1;
  return 0;
}
export function unused() {
  return 2;
}
`);
    writeFileSync(join(cwd, 'bridge', 'node_modules', 'dependency.js'), 'module.exports = 1;\n');
    writeFileSync(join(cwd, 'test', 'fixture.mjs'), `
import assert from 'node:assert/strict';
import { test } from 'node:test';
import dependency from '../bridge/node_modules/dependency.js';
import { choose } from '../bridge/sample.js';
test('choose', () => assert.equal(choose(true), dependency + ${passes ? 0 : 1}));
`);
    writeFileSync(join(cwd, 'test', 'manifest.json'), JSON.stringify({
      unit: ['test/fixture.mjs'],
      chromium: ['test/browser-only.mjs'],
    }));
    writeFileSync(join(cwd, 'test', 'browser-only.mjs'), "throw new Error('coverage must not run Chromium tests');");
    const summary = join(cwd, 'summary.md');
    const output = join(cwd, 'outputs');
    writeFileSync(output, '');
    const env = { ...process.env, GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, [script], { cwd, encoding: 'utf8', env });
    assert.doesNotMatch(result.stdout + result.stderr, /coverage must not run Chromium tests/);
    assert.equal(result.status, passes ? 0 : 1, result.stdout + result.stderr);
    const totals = result.stdout.match(/all files\s*\|\s*(\d+\.\d{2})\s*\|\s*(\d+\.\d{2})\s*\|\s*(\d+\.\d{2})/);
    assert.ok(totals, result.stdout);
    const [, line, branch, fn] = totals;
    assert.ok([line, branch, fn].every((value) => Number(value) > 0 && Number(value) < 100));
    const markdown = readFileSync(summary, 'utf8');
    const metrics = `| ${line}% | ${branch}% | ${fn}% |`;
    assert.ok(markdown.includes(`| **Overall** ${metrics}`));
    assert.ok(markdown.includes(`| <code>${join('bridge', 'sample.js')}</code> ${metrics}`));
    assert.doesNotMatch(markdown, /fixture\.mjs|dependency\.js/);
    assert.equal(readFileSync(output, 'utf8'), passes ? `line=${line}\nbranch=${branch}\nfunction=${fn}\n` : '');
  });
}
