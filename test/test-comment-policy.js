import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'espree';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCANNED_DIRS = ['bridge', 'extension'];

function listJsFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) return listJsFiles(fullPath);
    return entry.name.endsWith('.js') ? [fullPath] : [];
  });
}

function findExplanatoryComments(source) {
  const { comments } = parse(source, { ecmaVersion: 'latest', sourceType: 'module', comment: true, loc: true });
  return comments.filter(({ type, value }) => type !== 'Hashbang' && !/^\s*\*?\s*TODO\b/.test(value));
}

test('comment policy finds inline comments without mistaking JavaScript literals for comments', () => {
  const source = [
    '#!/usr/bin/env node',
    'const url = "https://example.com"; // inline line comment',
    'const pattern = /https?:\\/\\//; /* inline block comment */',
    '// standalone comment',
    'const template = `// literal ${1 /* inside substitution */}`;',
    'const pending = 0; // TODO: replace this',
  ].join('\n');
  assert.deepEqual(
    findExplanatoryComments(source).map(({ loc }) => loc.start.line),
    [2, 3, 4, 5],
  );
});

test('production code has no explanatory comments', () => {
  const violations = SCANNED_DIRS
    .flatMap((dir) => listJsFiles(path.join(ROOT, dir)))
    .flatMap((file) => findExplanatoryComments(fs.readFileSync(file, 'utf8'))
      .map(({ loc, value }) => `${path.relative(ROOT, file)}:${loc.start.line}: ${value.trim()}`));
  assert.deepStrictEqual(violations, [], `AGENTS.md forbids explanatory comments (TODO only):\n${violations.join('\n')}`);
});
