import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import timersPromises from 'node:timers/promises';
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
  const defaultToken = path.resolve(import.meta.dirname, '..', 'bridge', 'secret.token');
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

  const defaultToken = path.resolve(import.meta.dirname, '..', 'bridge', 'secret.token');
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
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'local-write-hardlink-')));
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

test('read_file preserves malformed UTF-8 and CP949 boundaries across pages', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'read-file-pages-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  for (const { bytes, expected, firstCursor, cp949 = false, maxLength = 4 } of [
    { bytes: Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x61, 0x62]), expected: 'caf\uFFFDab', firstCursor: 4 },
    { bytes: Buffer.from('636166e2826162', 'hex'), expected: 'caf\uFFFDab', firstCursor: 5 },
    { bytes: Buffer.from('636166e9c3a962', 'hex'), expected: 'caf\uFFFDéb', firstCursor: 4 },
    { bytes: Buffer.from('caf\uFFFDab'), expected: 'caf\uFFFDab', firstCursor: 6 },
    { bytes: Buffer.from('efbbbf636166f49081826162', 'hex'), expected: 'caf\uFFFD\uFFFD\uFFFD\uFFFDab', firstCursor: 7 },
    { bytes: Buffer.from('c7d1c7d1c7d1c7206162c7d1c7d1c7d1', 'hex'), expected: '한한한\uFFFD ab한한한', firstCursor: 7, cp949: true },
    { bytes: Buffer.from('c7d1c7d1c7d1c7206162c7d1c7d1c7d1', 'hex'), expected: '한한한\uFFFD ab한한한', firstCursor: 2, cp949: true, maxLength: 1 },
  ]) {
    const file = path.join(dir, `${bytes.toString('hex')}-${maxLength}.txt`);
    fs.writeFileSync(file, bytes);
    let cursor = 0;
    let text = '';
    for (;;) {
      const page = await runLocalAction(
        { action: 'read_file', path: file, cursor, maxLength, structuredRead: true },
        { scope: 'full' },
      );
      assert.equal(page.suffix.includes('[decoded as CP949]'), cp949);
      text += page.body;
      if (!page.truncated) break;
      const next = Number(page.suffix.match(/next cursor (\d+)\]/)?.[1]);
      assert.ok(next > cursor && next < bytes.length, page.suffix);
      if (cursor === 0) assert.equal(next, firstCursor);
      cursor = next;
    }
    assert.equal(text, expected);
  }
});

test('read_file aborts both encoding scan passes and bounds uncancelled scans', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'read-file-scan-'));
  const open = fs.promises.open;
  t.after(() => {
    fs.promises.open = open;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const chunkSize = 256 * 1024;
  const scanLimit = 4 * 1024 * 1024;
  const size = 128 * 1024 * 1024;
  for (const useFallback of [false, true]) {
    const file = path.join(dir, `${useFallback}.txt`);
    fs.writeFileSync(file, '');
    fs.truncateSync(file, size);
    const controller = new AbortController();
    let abortRead = true;
    let closed = 0;
    let bytesRead = 0;
    const offsets = [];
    fs.promises.open = async (...args) => {
      const handle = await open(...args);
      if (args[0] !== file) return handle;
      return {
        async read(buffer, offset, length, position) {
          offsets.push(position);
          bytesRead += length;
          assert.ok(bytesRead <= scanLimit, 'scan exceeded its byte budget for this fixture');
          buffer.fill(0x61, offset, offset + length);
          if (useFallback && position === 0) buffer[offset + 1] = 0xe9;
          await new Promise((resolve) => setImmediate(resolve));
          if (abortRead && position === chunkSize) controller.abort();
          return { bytesRead: length };
        },
        async close() {
          await handle.close();
          closed += 1;
        },
      };
    };

    const action = { action: 'read_file', path: file, maxLength: 4, structuredRead: true };
    await assert.rejects(runLocalAction(action, { scope: 'full', signal: controller.signal }), {
      message: 'Operation aborted by user',
    });
    assert.deepEqual(offsets, [0, chunkSize]);
    assert.equal(closed, 1);

    abortRead = false;
    offsets.length = 0;
    bytesRead = 0;
    const page = await runLocalAction(action, { scope: 'full' });
    assert.equal(page.body, useFallback ? 'a\uFFFDaa' : 'aaaa');
    assert.match(page.suffix, /next cursor 4\]/);
    assert.equal(bytesRead, scanLimit);
    assert.equal(closed, 2);
  }
});

test('system_info stops before probing disk space if cancelled during lookup', async (t) => {
  const controller = new AbortController();
  const statfs = fs.promises.statfs;
  t.after(() => { fs.promises.statfs = statfs; });
  let lookups = 0;
  let probes = 0;
  fs.promises.statfs = async (...args) => {
    probes += 1;
    return statfs(...args);
  };
  const cancelLookup = () => {
    lookups += 1;
    controller.abort();
  };
  await assert.rejects(runLocalAction({ action: 'system_info' }, {
    scope: 'local-read',
    signal: controller.signal,
    driveTypeOf: cancelLookup,
    posixMountsOf: cancelLookup,
  }), { message: 'Operation aborted by user' });
  assert.equal(lookups, 1);
  assert.equal(probes, 0);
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
  const { promise: hold, resolve: release } = Promise.withResolvers();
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
  try {
    const started = Date.now();
    while (!controller.signal.aborted || linkStats < 3) {
      if (Date.now() - started > 2000) throw new Error('timed out waiting for list_dir to stat');
      await timersPromises.setTimeout(10);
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


test('read_file rejects control-only UTF-8 and binary data past the initial read', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'binary-scan-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = path.join(dir, 'controls');
  const second = path.join(dir, 'mixed');
  fs.writeFileSync(first, Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 14, 15, 16, 17, 18, 19, 20, 21]));
  fs.writeFileSync(second, Buffer.concat([Buffer.alloc(256 * 1024, 65), Buffer.alloc(256 * 1024)]));
  for (const [file, cursor] of [[first, 0], [second, 256 * 1024]]) {
    await assert.rejects(runLocalAction({ action: 'read_file', path: file, cursor }, { scope: 'full' }), /looks binary/);
  }
});

test('Windows alias writes to missing token files are rejected before creating anything', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'protected-alias-'));
  const token = path.join(dir, 'secret.token');
  const previous = process.env.AGY_BRIDGE_TOKEN_FILE;
  process.env.AGY_BRIDGE_TOKEN_FILE = token;
  t.after(() => {
    if (previous === undefined) delete process.env.AGY_BRIDGE_TOKEN_FILE;
    else process.env.AGY_BRIDGE_TOKEN_FILE = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (const file of [token, `${token}.lock`]) {
    const aliases = [
      `${file}::$DATA`, `${file}:named:$DATA`, `${file}:named`, `${file}:$DATA`,
      `${file}.`, `${file} `, `\\\\localhost\\${file[0]}$${file.slice(2)}`,
    ];
    for (const alias of aliases) {
      await assert.rejects(runLocalAction({ action: 'write_file', path: alias, content: 'test' }, { scope: 'full' }), /protected bridge file/);
      assert.equal(fs.existsSync(file), false);
    }
  }
});
