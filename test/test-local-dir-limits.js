import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runLocalAction } from '../bridge/local/local-actions.js';

const LIST_ENTRY_LIMIT = 200;
const LIST_CLASSIFY_CONCURRENCY = 8;
const nameCollator = new Intl.Collator();

function pathKey(file) {
  const resolved = path.resolve(String(file));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

test('list_dir keeps the count and directories-first order of the first 200 entries', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'list-dir-limit-'));
  const dirCount = 120;
  const fileCount = 130;
  const dirs = Array.from({ length: dirCount }, (_, index) => `z-dir-${String(index).padStart(3, '0')}`);
  const files = Array.from({ length: fileCount }, (_, index) => `a-file-${String(index).padStart(3, '0')}`);
  try {
    for (const name of dirs) fs.mkdirSync(path.join(dir, name));
    for (const name of files) fs.writeFileSync(path.join(dir, name), 'x');
    const ranked = [
      ...dirs.map((name) => ({ name, isDirectory: true })),
      ...files.map((name) => ({ name, isDirectory: false })),
    ].sort((left, right) => Number(right.isDirectory) - Number(left.isDirectory) || nameCollator.compare(left.name, right.name));
    const shown = ranked.slice(0, LIST_ENTRY_LIMIT).map((entry) => `${entry.name}${entry.isDirectory ? '/' : ''}`);
    const listing = await runLocalAction({ action: 'list_dir', path: dir }, { scope: 'full' });
    const lines = listing.split('\n');
    assert.equal(lines[0], `${dirCount + fileCount} entries in ${dir}`);
    assert.deepEqual(lines.slice(1, 1 + LIST_ENTRY_LIMIT), shown);
    assert.equal(lines.at(-1), `... ${dirCount + fileCount - LIST_ENTRY_LIMIT} more`);
    assert.equal(lines.length, LIST_ENTRY_LIMIT + 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('already-aborted list_dir throws before stat', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'list-dir-aborted-'));
  const target = path.join(dir, 'target');
  fs.mkdirSync(target);
  fs.symlinkSync(target, path.join(dir, 'link'), process.platform === 'win32' ? 'junction' : undefined);
  const controller = new AbortController();
  controller.abort();
  const original = fs.promises.stat;
  let stats = 0;
  fs.promises.stat = async (file, options) => {
    stats += 1;
    return original(file, options);
  };
  try {
    await assert.rejects(
      runLocalAction({ action: 'list_dir', path: dir }, { scope: 'full', signal: controller.signal }),
      { message: 'Operation aborted by user' },
    );
    assert.equal(stats, 0);
  } finally {
    fs.promises.stat = original;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('list_dir abort does not start stats beyond the in-flight window', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'list-dir-abort-'));
  const dir = path.join(root, 'links');
  fs.mkdirSync(dir);
  const target = path.join(root, 'target');
  fs.mkdirSync(target);
  const linkCount = 40;
  const links = new Set();
  for (let index = 0; index < linkCount; index += 1) {
    const link = path.join(dir, `link-${String(index).padStart(2, '0')}`);
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : undefined);
    links.add(pathKey(link));
  }
  const controller = new AbortController();
  const original = fs.promises.stat;
  let linkStats = 0;
  let afterAbort = 0;
  let releaseHold = () => {};
  const hold = new Promise((resolve) => { releaseHold = resolve; });
  fs.promises.stat = async (file, options) => {
    if (links.has(pathKey(file))) {
      if (controller.signal.aborted) afterAbort += 1;
      linkStats += 1;
      if (!controller.signal.aborted && linkStats >= 3) controller.abort();
      await hold;
    }
    return original(file, options);
  };
  const pending = runLocalAction({ action: 'list_dir', path: dir }, { scope: 'full', signal: controller.signal });
  const release = () => {
    releaseHold();
    releaseHold = () => {};
  };
  try {
    const started = Date.now();
    while (!controller.signal.aborted || linkStats < 3) {
      if (Date.now() - started > 2000) throw new Error('timed out waiting for list_dir to stat');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await new Promise((resolve) => setImmediate(resolve));
    release();
    await assert.rejects(pending, { message: 'Operation aborted by user' });
    assert.ok(afterAbort <= LIST_CLASSIFY_CONCURRENCY, `started ${afterAbort} stats after abort`);
    assert.ok(linkStats <= LIST_CLASSIFY_CONCURRENCY, `started ${linkStats} symlink stats`);
    assert.ok(linkStats < linkCount);
  } finally {
    release();
    fs.promises.stat = original;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
