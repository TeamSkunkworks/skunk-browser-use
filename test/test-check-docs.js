import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { checkRepo, fenceProblems, linkProblems } from '../scripts/check-docs.js';

const ROOT = path.resolve(import.meta.dirname, '..');

function links(text, exists) {
  return linkProblems(text, path.join(ROOT, 'README.md'), ROOT, exists);
}

test('closed fences and external links are ignored', () => {
  const text = ['```bash', 'npm test', '```', '', '[spec](https://example.com/a)', '[mail](mailto:a@b.c)'].join('\n');
  assert.deepStrictEqual(fenceProblems(text, 'README.md'), []);
  assert.deepStrictEqual(links(text, () => false), []);
});

test('the docs CLI reports invalid Markdown when launched through a linked directory', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'check-docs-main-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const linked = path.join(cwd, 'linked-scripts');
  fs.symlinkSync(path.join(ROOT, 'scripts'), linked, process.platform === 'win32' ? 'junction' : 'dir');
  fs.writeFileSync(path.join(cwd, 'README.md'), '```js\n');
  const result = spawnSync(process.execPath, [path.join(linked, 'check-docs.js')], { cwd, encoding: 'utf8' });
  assert.equal(result.status, 1, result.error?.message || result.stderr);
  assert.match(result.stderr, /README\.md:1: unclosed code fence/);
});

test('unclosed fence is reported at the opening line', () => {
  const text = ['ok', '```js', 'const x = 1;'].join('\n');
  assert.deepStrictEqual(fenceProblems(text, 'README.md'), ['README.md:2: unclosed code fence']);
});

test('leading backtick span is inline code, not an opening fence', () => {
  const text = ['```inline```', '```code``` [gone](missing.md)', '~~~not-inline~~~'].join('\n');
  assert.deepStrictEqual(fenceProblems(text, 'README.md'), ['README.md:3: unclosed code fence']);
  assert.deepStrictEqual(links(text, () => false), ['README.md: broken link missing.md']);
});

test('backtick span inside an open fence stays hidden', () => {
  const text = ['```', '```inline``` [gone](missing.md)', '```'].join('\n');
  assert.deepStrictEqual(fenceProblems(text, 'README.md'), []);
  assert.deepStrictEqual(links(text, () => false), []);
});

test('missing relative links fail and fenced or inline links do not', () => {
  const text = [
    '[ok](CONTRIBUTING.md)',
    '[gone](missing.md)',
    '[out](../outside.md)',
    '`[gone](missing.md)`',
    '```',
    '[gone](missing.md)',
    '```',
    '[spaced](<missing file.md>)',
    '[title](missing.md "title")',
    '[frag](#section)',
    '## Section',
  ].join('\n');
  const found = new Set([path.join(ROOT, 'CONTRIBUTING.md')]);
  assert.deepStrictEqual(links(text, (target) => found.has(target)), [
    'README.md: broken link missing.md',
    'README.md: broken link ../outside.md',
    'README.md: broken link missing file.md',
    'README.md: broken link missing.md',
  ]);
});

test('inline code closes only on an equally long backtick run within the paragraph', () => {
  const text = [
    'Text ``[visible](short.md)`',
    '',
    'Text `[visible](long.md)``',
    '',
    'Text ``inline ` with',
    '[hidden](multiline.md)`` [visible](after.md)',
    '',
    'Text \\`[visible](escaped.md)`',
  ].join('\n');
  assert.deepEqual(links(text, () => false), ['short.md', 'long.md', 'after.md', 'escaped.md']
    .map((dest) => `README.md: broken link ${dest}`));
});

test('same-document fragments resolve to headings, including duplicate and percent-encoded slugs', () => {
  const text = [
    '[valid](#grok-지원-조건) [valid](#grok-%EC%A7%80%EC%9B%90-%EC%A1%B0%EA%B1%B4-1)',
    '[valid](#setext-title) [valid](#)',
    '[missing](#grok-지원-조건-2) [missing](#fenced) [invalid](#%ZZ)',
    '## `Grok` 지원 조건 ##',
    '## Grok 지원 조건',
    '',
    'Setext title',
    '------------',
    '',
    '```md',
    '## Fenced',
    '```',
  ].join('\n');
  assert.deepEqual(links(text, () => false), ['#grok-지원-조건-2', '#fenced', '#%ZZ']
    .map((dest) => `README.md: broken link ${dest}`));
});

test('relative links accept balanced parentheses and angle destinations', () => {
  const text = [
    '[nested](docs/a_(b_(c)).md)',
    '[angle](<docs/a_(1).md>)',
    '[angle](<docs/odd).md> "title")',
    '[escaped](docs/a\\(b.md)',
    '[escaped-angle](<docs/a\\(b.md>)',
    '[escaped-angle-close](<docs/a\\>b.md> "title")',
    '[escaped-angle-open](<docs/a\\<b.md>)',
    '[escaped-punctuation](docs/a\\.md)',
    '[escaped-angle-missing](<docs/miss\\>b.md>)',
    '[escaped-missing](docs/miss\\(1.md)',
    '[escaped-backslash](docs/back\\\\)',
    '[missing](docs/missing_(1).md)',
    '[missing with title](docs/missing_(1).md "a (title")',
    "[missing with single-quoted title](docs/missing_(1).md 'a (title')",
    '[heading](#linked-heading)',
    '## [Linked heading](docs/a_(b_(c)).md)',
    '[angle heading](#angle-heading)',
    '## [Angle heading](<docs/a\\>b.md>)',
  ].join('\n');
  const found = new Set(['docs/a_(b_(c)).md', 'docs/a_(1).md', 'docs/odd).md', 'docs/a(b.md', 'docs/a>b.md', 'docs/a<b.md', 'docs/a.md'].map((name) => path.join(ROOT, name)));
  assert.deepEqual(links(text, (target) => found.has(target)), [
    'README.md: broken link docs/miss>b.md',
    'README.md: broken link docs/miss(1.md',
    'README.md: broken link docs/back\\',
    'README.md: broken link docs/missing_(1).md',
    'README.md: broken link docs/missing_(1).md',
    'README.md: broken link docs/missing_(1).md',
  ]);
});

test('unclosed angle or parenthesis destination does not swallow later links', () => {
  const text = [
    '[broken](<a.md) [ok](missing.md)',
    '> quote)',
    '[unclosed angle escape](<docs/a\\>) [also-checked](missing-angle.md)',
    '[unclosed](docs/a.md [still-checked](after.md)',
  ].join('\n');
  assert.deepEqual(links(text, () => false), [
    'README.md: broken link missing.md',
    'README.md: broken link missing-angle.md',
    'README.md: broken link after.md',
  ]);
});

test('dot-prefixed paths inside the repository are distinct from parent paths', () => {
  const seen = [];
  assert.deepEqual(links('[ok](..notes.md) [ok](..folder/a.md) [parent](..) [out](../outside.md)', (target) => {
    seen.push(target);
    return true;
  }), ['README.md: broken link ..', 'README.md: broken link ../outside.md']);
  assert.deepEqual(seen, [path.join(ROOT, '..notes.md'), path.join(ROOT, '..folder', 'a.md')]);
});

test('Windows paths using a backslash cannot escape the repository', { skip: process.platform !== 'win32' }, () => {
  assert.deepEqual(links('[out](..\\outside.md)', () => true), ['README.md: broken link ..\\outside.md']);
});

test('repo markdown has closed fences and resolvable relative links', () => {
  assert.deepStrictEqual(checkRepo(ROOT), []);
});

function quotedPathList(text, key) {
  const re = new RegExp(`^ {4}${key}:\\r?\\n((?: {6}- '[^']+'\\r?\\n)+)`, 'gm');
  const prefix = "      - '";
  return [...text.matchAll(re)].map((match) => match[1].trimEnd().split(/\r?\n/).map((line) => line.slice(prefix.length, -1)));
}

test('ci workflow consolidates docs and security with job-level path filters', () => {
  const workflowDir = path.join(ROOT, '.github', 'workflows');
  const ci = fs.readFileSync(path.join(workflowDir, 'ci.yml'), 'utf8');
  assert.equal(fs.existsSync(path.join(workflowDir, 'docs.yml')), false);
  assert.equal(fs.existsSync(path.join(workflowDir, 'security.yml')), false);
  assert.deepStrictEqual(quotedPathList(ci, 'paths'), []);
  assert.deepStrictEqual(quotedPathList(ci, 'paths-ignore'), []);
  const filterMatch = ci.match(/^\s*case "\$file" in\r?\n\s*([^\r\n]+)\)\r?\n\s*code=true\b/m);
  assert.ok(filterMatch);
  const codePatterns = filterMatch[1].split('|').map((part) => part.trim());
  assert.ok(codePatterns.includes('bridge/*'));
  assert.ok(codePatterns.includes('.github/workflows/ci.yml'));
  assert.match(ci, /git -c core\.quotepath=false diff --name-only -z --no-renames/);
  assert.match(ci, /^ {2}changes:\r?$/m);
  assert.match(ci, /^ {2}docs:\r?$/m);
  assert.match(ci, /^ {2}security:\r?$/m);
  assert.match(ci, /^ {2}lint:\r?$/m);
  assert.match(ci, /^ {2}test:\r?$/m);
  assert.match(ci, /^ {2}test-windows:\r?$/m);
  assert.match(ci, /^ {4}if: needs\.changes\.outputs\.docs == 'true'\r?$/m);
  assert.match(ci, /^ {4}if: needs\.changes\.outputs\.code == 'true'\r?$/m);
});
