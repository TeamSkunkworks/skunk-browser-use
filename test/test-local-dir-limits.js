import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { runLocalAction } from '../bridge/local/local-actions.js';

const LIST_ENTRY_LIMIT = 200;
const LIST_CLASSIFY_CONCURRENCY = 8;
const nameCollator = new Intl.Collator();

test('local actions protect the configured token and lock without hiding ordinary files', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'protected-token-'));
  const token = path.join(dir, 'custom.token');
  const lock = `${token}.lock`;
  const alias = path.join(dir, 'alias');
  const previous = process.env.AGY_BRIDGE_TOKEN_FILE;
  t.after(() => {
    if (previous === undefined) delete process.env.AGY_BRIDGE_TOKEN_FILE;
    else process.env.AGY_BRIDGE_TOKEN_FILE = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  process.env.AGY_BRIDGE_TOKEN_FILE = token;
  fs.writeFileSync(token, 'token fixture');
  fs.writeFileSync(lock, 'lock fixture');
  fs.writeFileSync(path.join(dir, 'ordinary.txt'), 'ordinary');
  fs.linkSync(token, alias);

  for (const file of [token, lock, alias]) {
    await assert.rejects(runLocalAction({ action: 'read_file', path: file }, { scope: 'full' }), /protected bridge file/);
    await assert.rejects(runLocalAction({ action: 'write_file', path: file, content: 'changed' }, { scope: 'full' }), /protected bridge file/);
  }
  const defaultToken = fileURLToPath(new URL('../bridge/secret.token', import.meta.url));
  for (const file of [defaultToken, `${defaultToken}.lock`, token, lock]) {
    await assert.rejects(runLocalAction({ action: 'read_file', path: file }, { scope: 'full' }), /protected bridge file/);
    await assert.rejects(runLocalAction({ action: 'list_dir', path: file }, { scope: 'full' }), /protected bridge file/);
  }
  const listing = await runLocalAction({ action: 'list_dir', path: dir }, { scope: 'full' });
  assert.doesNotMatch(listing, /custom\.token/);
  assert.match(listing, /ordinary\.txt/);
  assert.equal(fs.readFileSync(token, 'utf8'), 'token fixture');
  assert.equal(fs.readFileSync(lock, 'utf8'), 'lock fixture');
});

test('write_file rejects missing protected targets reached through directory aliases', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'protected-token-parent-'));
  const real = path.join(dir, 'real');
  const alias = path.join(dir, 'alias');
  const token = path.join(real, 'custom.token');
  const previous = process.env.AGY_BRIDGE_TOKEN_FILE;
  t.after(() => {
    if (previous === undefined) delete process.env.AGY_BRIDGE_TOKEN_FILE;
    else process.env.AGY_BRIDGE_TOKEN_FILE = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  process.env.AGY_BRIDGE_TOKEN_FILE = token;
  fs.mkdirSync(real);
  fs.symlinkSync(real, alias, process.platform === 'win32' ? 'junction' : 'dir');

  for (const name of ['custom.token', 'custom.token.lock']) {
    const file = path.join(alias, name);
    await assert.rejects(runLocalAction({ action: 'write_file', path: file, content: 'changed' }, { scope: 'full' }), /protected bridge file/);
    assert.equal(fs.existsSync(path.join(real, name)), false);
  }
});

test('write_file rejects chained dangling links to the configured token and lock', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'protected-token-dangling-'));
  const token = path.join(dir, 'custom.token');
  const previous = process.env.AGY_BRIDGE_TOKEN_FILE;
  t.after(() => {
    if (previous === undefined) delete process.env.AGY_BRIDGE_TOKEN_FILE;
    else process.env.AGY_BRIDGE_TOKEN_FILE = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  process.env.AGY_BRIDGE_TOKEN_FILE = token;

  const defaultToken = fileURLToPath(new URL('../bridge/secret.token', import.meta.url));
  const ordinary = path.join(dir, 'ordinary.txt');
  const targets = [token, `${token}.lock`, ordinary, defaultToken, `${defaultToken}.lock`];
  for (const [index, target] of targets.entries()) {
    const first = path.join(dir, `first-${index}`);
    const second = path.join(dir, `second-${index}`);
    try {
      fs.symlinkSync(path.relative(dir, target), first, 'file');
      fs.symlinkSync(path.basename(first), second, 'file');
    } catch (err) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(err.code)) throw err;
      t.skip('Windows file symlink permission is unavailable');
      return;
    }
    const write = runLocalAction({ action: 'write_file', path: second, content: 'fixture' }, { scope: 'full' });
    if (target === ordinary) {
      if (fs.constants.O_NOFOLLOW) {
        await assert.rejects(write, { code: 'ELOOP' });
        assert.equal(fs.existsSync(target), false);
      } else {
        await write;
        assert.equal(fs.readFileSync(target, 'utf8'), 'fixture');
      }
    } else {
      await assert.rejects(write, /protected bridge file/);
      if (target === token || target === `${token}.lock`) assert.equal(fs.existsSync(target), false);
    }
  }
});

test('write_file creates nested files, overwrites shorter UTF-8 content and clears files', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-write-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'nested', 'file.txt');

  for (const content of ['long original content', '한', '']) {
    assert.equal(
      await runLocalAction({ action: 'write_file', path: file, content }, { scope: 'full' }),
      `wrote ${Buffer.byteLength(content)} bytes to ${file}`,
    );
    assert.equal(fs.readFileSync(file, 'utf8'), content);
  }
});

test('write_file rejects a symlink swapped in at open on POSIX', {
  skip: !fs.constants.O_NOFOLLOW,
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-write-symlink-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'file.txt');
  const destination = path.join(dir, 'destination.txt');
  fs.writeFileSync(file, 'original');
  fs.writeFileSync(destination, 'unchanged');

  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (name, flags) => {
    assert.equal(name, file);
    fs.unlinkSync(file);
    fs.symlinkSync(destination, file);
    return open(name, flags);
  });

  await assert.rejects(runLocalAction({ action: 'write_file', path: file, content: 'changed' }, { scope: 'full' }), { code: 'ELOOP' });
  assert.equal(fs.readFileSync(destination, 'utf8'), 'unchanged');
});

test('write_file checks the opened file identity before truncating a protected hardlink', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'local-write-hardlink-')));
  const file = path.join(dir, 'file.txt');
  const token = path.join(dir, 'custom.token');
  const lock = `${token}.lock`;
  const original = path.join(dir, 'original.txt');
  const previous = process.env.AGY_BRIDGE_TOKEN_FILE;
  t.after(() => {
    if (previous === undefined) delete process.env.AGY_BRIDGE_TOKEN_FILE;
    else process.env.AGY_BRIDGE_TOKEN_FILE = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  process.env.AGY_BRIDGE_TOKEN_FILE = token;
  fs.writeFileSync(file, 'original');
  fs.writeFileSync(token, 'token fixture');
  fs.writeFileSync(lock, 'lock fixture');

  const open = fs.promises.open;
  for (const protectedFile of [token, lock]) {
    const mock = t.mock.method(fs.promises, 'open', async (name, flags) => {
      assert.equal(name, file);
      fs.renameSync(file, original);
      fs.linkSync(protectedFile, file);
      const handle = await open(name, flags);
      fs.unlinkSync(file);
      fs.renameSync(original, file);
      return handle;
    });

    try {
      await assert.rejects(runLocalAction({ action: 'write_file', path: file, content: 'changed' }, { scope: 'full' }), /protected bridge file/);
      assert.equal(fs.readFileSync(file, 'utf8'), 'original');
      assert.equal(fs.readFileSync(token, 'utf8'), 'token fixture');
      assert.equal(fs.readFileSync(lock, 'utf8'), 'lock fixture');
    } finally {
      mock.mock.restore();
    }
  }
});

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
