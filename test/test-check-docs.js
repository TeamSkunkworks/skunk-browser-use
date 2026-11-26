import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkRepo, fenceProblems, linkProblems } from '../scripts/check-docs.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function links(text, exists) {
  return linkProblems(text, path.join(ROOT, 'README.md'), ROOT, exists);
}

test('closed fences and external links are ignored', () => {
  const text = ['```bash', 'npm test', '```', '', '[spec](https://example.com/a)', '[mail](mailto:a@b.c)'].join('\n');
  assert.deepStrictEqual(fenceProblems(text, 'README.md'), []);
  assert.deepStrictEqual(links(text, () => false), []);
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
  ].join('\n');
  const found = new Set([path.join(ROOT, 'CONTRIBUTING.md')]);
  assert.deepStrictEqual(links(text, (target) => found.has(target)), [
    'README.md: broken link missing.md',
    'README.md: broken link ../outside.md',
    'README.md: broken link missing file.md',
    'README.md: broken link missing.md',
  ]);
});

test('repo markdown has closed fences and resolvable relative links', () => {
  assert.deepStrictEqual(checkRepo(ROOT), []);
});

function quotedPathList(text, key) {
  const re = new RegExp(`^ {4}${key}:\\r?\\n((?: {6}- '[^']+'\\r?\\n)+)`, 'gm');
  const prefix = "      - '";
  return [...text.matchAll(re)].map((match) => match[1].trimEnd().split(/\r?\n/).map((line) => line.slice(prefix.length, -1)));
}

test('docs workflow ignores exactly the ci path filters', () => {
  const ci = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const docs = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'docs.yml'), 'utf8');
  const ciLists = quotedPathList(ci, 'paths');
  const docsLists = quotedPathList(docs, 'paths-ignore');
  assert.equal(ciLists.length, 2);
  assert.equal(docsLists.length, 2);
  assert.deepStrictEqual(ciLists[1], ciLists[0]);
  assert.ok(ciLists[0].includes('bridge/**'));
  assert.ok(ciLists[0].includes('.github/workflows/ci.yml'));
  assert.deepStrictEqual(docsLists[0], ciLists[0]);
  assert.deepStrictEqual(docsLists[1], ciLists[0]);
  assert.deepStrictEqual(quotedPathList(docs, 'paths'), []);
  assert.match(docs, /^ {2}docs:\r?$/m);
});
