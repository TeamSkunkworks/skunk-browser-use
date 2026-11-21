import { test } from 'node:test';
import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCANNED_DIRS = ['bridge', 'extension'];
const COMMENT_LINE = /^\s*(\/\/|\/\*|\*)/;

function listJsFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) return listJsFiles(fullPath);
    return entry.name.endsWith('.js') ? [fullPath] : [];
  });
}

function findExplanatoryComments(file) {
  return fs.readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((text, index) => ({ line: index + 1, text }))
    .filter(({ text }) => COMMENT_LINE.test(text) && !text.includes('TODO'))
    .map(({ line, text }) => `${path.relative(ROOT, file)}:${line}: ${text.trim()}`);
}

function testNoExplanatoryComments() {
  console.log('\n[TEST] production code has no explanatory comments...');
  const violations = SCANNED_DIRS
    .flatMap((dir) => listJsFiles(path.join(ROOT, dir)))
    .flatMap(findExplanatoryComments);
  assert.deepStrictEqual(violations, [], `AGENTS.md forbids explanatory comments (TODO only):\n${violations.join('\n')}`);
  console.log('  OK no comment-only lines in bridge/ or extension/ except TODO');
}

test('production code has no explanatory comments', () => {
  testNoExplanatoryComments();
});
