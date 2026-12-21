import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import {
  assertLocalLookupPath,
  DRIVE_TYPE_UNCONFIRMED_ERROR,
  linkPointsToRemoteShare,
  POSIX_FS_UNCONFIRMED_ERROR,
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
