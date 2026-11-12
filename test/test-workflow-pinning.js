import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOW_DIR = path.join(ROOT, '.github', 'workflows');
const USES_LINE = /^\s*(?:-\s+)?uses:\s*["']?([^"'\s]+)/;
const SHA_PINNED_ACTION = /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/;
const REMOTE_DOWNLOAD = /\b(?:curl|wget)\b/;

function workflowFiles() {
  return fs.readdirSync(WORKFLOW_DIR)
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => path.join(WORKFLOW_DIR, name));
}

function linesOf(file) {
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).map((text, index) => ({
    location: `${path.relative(ROOT, file)}:${index + 1}`,
    text,
  }));
}

test('workflow actions are pinned to full commit SHAs', () => {
  const violations = workflowFiles().flatMap((file) => linesOf(file).flatMap(({ location, text }) => {
    const match = text.match(USES_LINE);
    if (!match || match[1].startsWith('./') || SHA_PINNED_ACTION.test(match[1])) return [];
    return [`${location}: ${match[1]}`];
  }));
  assert.deepStrictEqual(violations, [], 'actions must be pinned to a full commit SHA; mutable tags are not allowed');
});

test('workflows do not download remote files with curl or wget', () => {
  const violations = workflowFiles().flatMap((file) => linesOf(file).flatMap(({ location, text }) => (
    REMOTE_DOWNLOAD.test(text) ? [`${location}: ${text.trim()}`] : []
  )));
  assert.deepStrictEqual(violations, [], 'remote downloads are not allowed in workflows; use pinned tooling instead');
});
