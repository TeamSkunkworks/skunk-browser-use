import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import {
  assertLocalLookupPath,
  DRIVE_TYPE_UNCONFIRMED_ERROR,
  createDriveTypeLookup,
  linkPointsToRemoteShare,
  POSIX_FS_UNCONFIRMED_ERROR,
  posixPathAccess,
  posixPathError,
  REMOTE_SHARE_ERROR,
  remoteShareError,
} from '../bridge/local/remote-share.js';

const localMounts = async () => [{ mountPoint: '/', fsType: 'apfs', local: true }];
const fixedDrive = async () => 3;

function mockFilesystem(t, entries) {
  const paths = new Map(entries);
  t.mock.method(fs.promises, 'lstat', async (target) => {
    assert.ok(paths.has(target), `unexpected filesystem probe: ${target}`);
    return { isSymbolicLink: () => paths.get(target) !== null };
  });
  t.mock.method(fs.promises, 'readlink', async (target) => {
    const link = paths.get(target);
    assert.equal(typeof link, 'string', `unexpected readlink: ${target}`);
    return link;
  });
}

test('Windows drive detection invokes PowerShell from SystemRoot', async (t) => {
  const previousRoot = process.env.SystemRoot;
  process.env.SystemRoot = 'R:\\System Windows';
  const calls = [];
  const execFile = childProcess.execFile;
  childProcess.execFile = (file, args, options, callback) => {
    calls.push(file);
    callback(null, { stdout: 'C:3\n' });
  };
  syncBuiltinESMExports();
  t.after(() => {
    if (previousRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = previousRoot;
    childProcess.execFile = execFile;
    syncBuiltinESMExports();
  });
  const { readDriveType } = await import('../bridge/local/remote-share.js?test-systemroot');
  assert.equal(await readDriveType('C'), 3);
  assert.deepEqual(calls, ['R:\\System Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe']);
});

test('POSIX accepts local directory link chains through a macOS-style /tmp alias', async (t) => {
  mockFilesystem(t, [
    ['/tmp', '/private/tmp'],
    ['/private', null],
    ['/private/tmp', null],
    ['/private/tmp/outer', '/tmp/inner'],
    ['/private/tmp/inner', 'real'],
    ['/private/tmp/real', null],
    ['/private/tmp/real/file.txt', null],
  ]);
  assert.equal(await posixPathError('/tmp/outer/file.txt', localMounts), null);
  assert.equal(await posixPathError('/private/tmp/outer/file.txt', localMounts), null);
});

test('POSIX still rejects a two-link cycle', async (t) => {
  mockFilesystem(t, [['/first', 'second'], ['/second', './first']]);
  assert.equal(await posixPathError('/first/file.txt', localMounts), POSIX_FS_UNCONFIRMED_ERROR);
});

test('Windows accepts local directory link chains with a remaining path', async (t) => {
  mockFilesystem(t, [
    ['C:\\entry', 'outer\\file.txt'],
    ['C:\\outer', 'middle'],
    ['C:\\middle', 'real'],
    ['C:\\real', null],
    ['C:\\real\\file.txt', null],
  ]);
  assert.equal(await linkPointsToRemoteShare('C:\\entry', fixedDrive), false);
  if (process.platform === 'win32') {
    await assertLocalLookupPath('C:\\outer\\file.txt', { driveTypeOf: fixedDrive });
  }
});

test('Windows still rejects a two-link cycle', async (t) => {
  mockFilesystem(t, [['C:\\first', 'second'], ['C:\\second', '.\\first']]);
  assert.equal(await linkPointsToRemoteShare('C:\\first', fixedDrive), true);
  if (process.platform === 'win32') {
    await assert.rejects(assertLocalLookupPath('C:\\first\\file.txt', { driveTypeOf: fixedDrive }), {
      message: REMOTE_SHARE_ERROR,
    });
  }
});

test('Windows refuses non-drive device paths and symlink targets before probing them', async (t) => {
  const targets = [
    String.raw`\\?\GLOBALROOT\Device\WebDavRedirector\share`,
    String.raw`\\?\GLOBALROOT\Device\DfsClient\share`,
    String.raw`\\?\GLOBALROOT\Device\RdpDr\share`,
    String.raw`\\?\GLOBALROOT\Device\HarddiskVolume1\file.txt`,
    String.raw`\\?\Global\GLOBALROOT\Device\Mup\share`,
    String.raw`\\?\Volume{12345678-1234-1234-1234-123456789abc}\file.txt`,
    String.raw`\??\GLOBALROOT\Device\RdpDr\share`,
    String.raw`\\.\PhysicalDrive0`,
    '//?/globalroot/device/webdavredirector/share',
  ];
  const links = targets.map((target, index) => [`C:\\link-${index}`, target]);
  mockFilesystem(t, links);
  const driveTypeOf = async () => assert.fail('a non-drive path must not query drive type');
  for (const [link, target] of links) {
    assert.equal(await remoteShareError(target, driveTypeOf), DRIVE_TYPE_UNCONFIRMED_ERROR, target);
    assert.equal(await linkPointsToRemoteShare(link, driveTypeOf), true, target);
    if (process.platform === 'win32') {
      await assert.rejects(assertLocalLookupPath(target, { driveTypeOf }), {
        message: DRIVE_TYPE_UNCONFIRMED_ERROR,
      });
    }
  }
});

test('loadDriveTypes coalesces concurrent queries and reloads after fulfillment or rejection', async (t) => {
  const callbacks = [];
  const execFile = childProcess.execFile;
  childProcess.execFile = (file, args, options, callback) => {
    callbacks.push(callback);
  };
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.execFile = execFile;
    syncBuiltinESMExports();
  });
  const { readDriveType } = await import('../bridge/local/remote-share.js?test-drive-single-flight');
  const firstC = readDriveType('C');
  const firstD = readDriveType('D');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(callbacks.length, 1);
  callbacks[0](null, { stdout: 'C:3\nD:4\n' });
  assert.deepEqual(await Promise.all([firstC, firstD]), [3, 4]);

  const second = readDriveType('C');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(callbacks.length, 2);
  callbacks[1](new Error('powershell failed'));
  assert.equal(await second, null);

  const third = readDriveType('C');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(callbacks.length, 3);
  callbacks[2](null, { stdout: 'C:3\n' });
  assert.equal(await third, 3);
});

test('loadPosixMounts coalesces concurrent queries and reloads after fulfillment or rejection', async (t) => {
  const pending = [];
  if (process.platform === 'linux') {
    t.mock.method(fs.promises, 'readFile', (filePath) => {
      assert.equal(filePath, '/proc/mounts');
      return new Promise((resolve, reject) => {
        pending.push({ resolve, reject });
      });
    });
  } else {
    const execFile = childProcess.execFile;
    childProcess.execFile = (file, args, options, callback) => {
      assert.equal(file, 'mount');
      pending.push({
        resolve: (stdout) => callback(null, { stdout }),
        reject: (err) => callback(err),
      });
    };
    syncBuiltinESMExports();
    t.after(() => {
      childProcess.execFile = execFile;
      syncBuiltinESMExports();
    });
  }
  const mod = process.platform === 'linux'
    ? { posixPathAccess }
    : await import('../bridge/local/remote-share.js?test-posix-single-flight');
  const mountText = process.platform === 'linux'
    ? '/dev/sda1 / ext4 rw,relatime 0 0\n'
    : '/dev/disk1 on / (apfs, local, journaled)\n';

  const first = mod.posixPathAccess('/tmp/a');
  const second = mod.posixPathAccess('/tmp/b');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pending.length, 1);
  pending[0].resolve(mountText);
  assert.deepEqual(await Promise.all([first, second]), ['local', 'local']);

  const failed = mod.posixPathAccess('/tmp/c');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pending.length, 2);
  pending[1].reject(new Error('mount lookup failed'));
  assert.equal(await failed, 'unknown');

  const recovered = mod.posixPathAccess('/tmp/d');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pending.length, 3);
  pending[2].resolve(mountText);
  assert.equal(await recovered, 'local');
});

test('POSIX and Windows lstat handlers ignore missing-path codes and rethrow other errors', async (t) => {
  let lstatError = null;
  t.mock.method(fs.promises, 'lstat', async () => {
    throw lstatError;
  });
  t.mock.method(fs.promises, 'readlink', async (target) => {
    assert.equal(target, 'C:\\entry');
    return 'C:\\missing\\file.txt';
  });

  for (const code of ['ENOENT', 'ENOTDIR', 'ENOTFOUND', 'EINVAL']) {
    lstatError = Object.assign(new Error(`lstat ${code}`), { code });
    assert.equal(await posixPathError('/missing/file.txt', localMounts), null, `posix ${code}`);
    assert.equal(await linkPointsToRemoteShare('C:\\entry', fixedDrive), false, `win32 ${code}`);
  }

  lstatError = Object.assign(new Error('permission denied'), { code: 'EACCES' });
  await assert.rejects(posixPathError('/denied/file.txt', localMounts), {
    code: 'EACCES',
    message: 'permission denied',
  });
  await assert.rejects(linkPointsToRemoteShare('C:\\entry', fixedDrive), {
    code: 'EACCES',
    message: 'permission denied',
  });
});

test('posixPathError and posixTargetError preserve loopback and remote UNC precedence', async (t) => {
  let mountCalls = 0;
  const countingMounts = async () => {
    mountCalls += 1;
    return [{ mountPoint: '/', fsType: 'apfs', local: true }];
  };

  assert.equal(await posixPathError('\\\\server\\share\\file.txt', countingMounts), REMOTE_SHARE_ERROR);
  assert.equal(await posixPathError('//server/share/file.txt', countingMounts), REMOTE_SHARE_ERROR);
  assert.equal(mountCalls, 0);

  assert.equal(await posixPathError('\\\\localhost\\share\\file.txt', countingMounts), POSIX_FS_UNCONFIRMED_ERROR);
  assert.equal(mountCalls, 1);
  assert.equal(await posixPathError('\\\\127.0.0.1\\share\\file.txt', countingMounts), POSIX_FS_UNCONFIRMED_ERROR);
  assert.equal(mountCalls, 2);
  assert.equal(await posixPathError('//localhost/share/file.txt', countingMounts), POSIX_FS_UNCONFIRMED_ERROR);
  assert.equal(mountCalls, 3);
  assert.equal(await posixPathError('//127.0.0.1/share/file.txt', countingMounts), POSIX_FS_UNCONFIRMED_ERROR);
  assert.equal(mountCalls, 4);

  mockFilesystem(t, [
    ['/loopback-unc', '\\\\localhost\\share\\file.txt'],
    ['/loopback-slash-unc', '//localhost/share/file.txt'],
    ['/remote-unc', '\\\\server\\share\\file.txt'],
    ['/remote-slash-unc', '//server/share/file.txt'],
  ]);

  assert.equal(await posixPathError('/loopback-unc', localMounts), POSIX_FS_UNCONFIRMED_ERROR);
  assert.equal(await posixPathError('/loopback-slash-unc', localMounts), POSIX_FS_UNCONFIRMED_ERROR);
  assert.equal(await posixPathError('/remote-unc', localMounts), REMOTE_SHARE_ERROR);
  assert.equal(await posixPathError('/remote-slash-unc', localMounts), REMOTE_SHARE_ERROR);
});

test('an empty Windows drive lookup cannot confirm a local path', async () => {
  assert.equal(await remoteShareError('Z:\\secret.txt', createDriveTypeLookup(async () => new Map())), DRIVE_TYPE_UNCONFIRMED_ERROR);
});

test('Windows relative link targets inspect intermediate links before parent traversal', async (t) => {
  mockFilesystem(t, [
    ['C:\\rel', 'sub\\..\\ok'],
    ['C:\\sub', '\\\\evil.example\\share'],
  ]);
  assert.equal(await linkPointsToRemoteShare('C:\\rel', fixedDrive), true);
});

test('POSIX link targets with parent traversal inspect the remaining path after following links', async (t) => {
  mockFilesystem(t, [
    ['/tmp', null],
    ['/tmp/a', '/tmp/b/sub/..'],
    ['/tmp/b', null],
    ['/tmp/b/sub', '/var/deep/nested'],
    ['/var', null],
    ['/var/deep', null],
    ['/var/deep/nested', null],
    ['/var/deep/secret', '/mnt/nfs/secret'],
  ]);
  const mounts = async () => [{ mountPoint: '/', fsType: 'apfs', local: true }, { mountPoint: '/mnt/nfs', fsType: 'nfs' }];
  assert.equal(await posixPathError('/tmp/a/secret/file.txt', mounts), REMOTE_SHARE_ERROR);
});

test('macOS drive mount comparison treats differently cased remote mount names as remote', async (t) => {
  const platform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  t.after(() => Object.defineProperty(process, 'platform', { value: platform }));
  const mounts = async () => [{ mountPoint: '/', fsType: 'apfs', local: true }, { mountPoint: '/Volumes/Share', fsType: 'smbfs' }];
  assert.equal(await posixPathAccess('/volumes/share/file.txt', mounts), 'remote');
});

test('macOS prefers exact casing for distinct mounts and blocks ambiguous remote aliases', async (t) => {
  const platform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  t.after(() => Object.defineProperty(process, 'platform', { value: platform }));
  const root = { mountPoint: '/', fsType: 'apfs', local: true };
  const local = { mountPoint: '/Volumes/Share', fsType: 'apfs', local: true };
  const remote = { mountPoint: '/Volumes/share', fsType: 'smbfs' };
  for (const entries of [[root, remote, local], [root, local, remote]]) {
    const mounts = async () => entries;
    assert.equal(await posixPathAccess('/Volumes/share/file.txt', mounts), 'remote');
    assert.equal(await posixPathAccess('/Volumes/Share/file.txt', mounts), 'local');
    assert.equal(await posixPathAccess('/volumes/SHARE/file.txt', mounts), 'remote');
  }
});
