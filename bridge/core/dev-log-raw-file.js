import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';
import { Readable } from 'node:stream';
import { fileIdentity, fileIdentityFromStats, sameFile, warnRestrictionFailure } from './dev-log-files.js';

const WINDOWS_RAW_STDERR_LIMIT = 8192;
const WINDOWS_RAW_TIMEOUT_MS = 10_000;

const verifiedRawInodes = new Set();
export let restrictOverride = null;
let ownerSidOverride = null;
let ownerUidOverride = null;
let windowsRawWriterOverride = null;
let windowsRawCommand;

export function resetRawFile() {
  verifiedRawInodes.clear();
  restrictOverride = null;
  ownerSidOverride = null;
  ownerUidOverride = null;
  windowsRawWriterOverride = null;
}

export function isWindowsRawWriter() {
  return Boolean(process.platform === 'win32' || windowsRawWriterOverride);
}

export function setDevLogPermissionRestrictorForTests(restrict) {
  restrictOverride = typeof restrict === 'function' ? restrict : null;
}

export function setDevLogOwnerSidForTests(resolve) {
  ownerSidOverride = typeof resolve === 'function' ? resolve : null;
}

export function setDevLogOwnerUidForTests(resolve) {
  ownerUidOverride = typeof resolve === 'function' ? resolve : null;
}

export function setDevLogWindowsRawWriterForTests(writer) {
  windowsRawWriterOverride = typeof writer === 'function' ? writer : null;
}

export function rotateRawLogIfNeeded(resolvedPath, incomingBytes, maxBytes, supportPaths, bumpPreambleGeneration, ensure = ensureOwnerOnly) {
  let stats;
  let identity;
  try {
    stats = fs.lstatSync(resolvedPath);
    identity = fileIdentityFromStats(fs.lstatSync(resolvedPath, { bigint: true }));
  } catch {
    return true;
  }
  if (!stats.isFile()) return false;
  if (stats.size + incomingBytes <= maxBytes) return true;
  if (process.platform !== 'win32' && ((stats.mode & 0o077) !== 0 || !identity || !verifiedRawInodes.has(identity))) {
    warnRestrictionFailure(resolvedPath, new Error('dev log cannot be verified as owner-only'));
    return false;
  }
  const rotated = `${resolvedPath}.1`;
  if (supportPaths.some((support) => sameFile(rotated, support) || sameFile(rotated, `${support}.1`))) {
    warnRestrictionFailure(rotated, new Error('raw dev log rotation collides with support log'));
    return false;
  }
  const rotate = (owned) => {
    if (!owned || !identity) {
      if (!identity) warnRestrictionFailure(resolvedPath, new Error('raw dev log identity unavailable during rotation'));
      return false;
    }
    const current = fs.lstatSync(resolvedPath, { bigint: true, throwIfNoEntry: false });
    if (!current?.isFile() || fileIdentityFromStats(current) !== identity) {
      warnRestrictionFailure(resolvedPath, new Error('raw dev log changed during rotation'));
      return false;
    }
    if (supportPaths.some((support) => sameFile(rotated, support) || sameFile(rotated, `${support}.1`))) {
      warnRestrictionFailure(rotated, new Error('raw dev log rotation collides with support log'));
      return false;
    }
    fs.renameSync(resolvedPath, rotated);
    bumpPreambleGeneration(resolvedPath);
    return true;
  };
  const owned = ensure(resolvedPath);
  return owned && typeof owned.then === 'function' ? owned.then(rotate) : rotate(owned);
}

function sameSupportLogHandle(fd, file, supportPath) {
  if (!supportPath) return false;
  const identity = fileIdentityFromStats(fs.fstatSync(fd, { bigint: true }));
  if (!identity) return true;
  const supportIdentity = fileIdentity(supportPath);
  if (supportIdentity ? identity === supportIdentity : sameFile(file, supportPath)) return true;
  const rotatedPath = `${supportPath}.1`;
  const rotatedIdentity = fileIdentity(rotatedPath);
  return rotatedIdentity ? identity === rotatedIdentity : sameFile(file, rotatedPath);
}

const WINDOWS_RAW_LOG = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$file = $env:AGY_RAW_FILE
$sidType = [System.Security.Principal.SecurityIdentifier]
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$access = [System.Security.AccessControl.AccessControlSections]::Access
$security = New-Object System.Security.AccessControl.FileSecurity
$security.SetSecurityDescriptorSddlForm("D:P(A;;FA;;;$($sid.Value))(A;;FA;;;SY)", $access)
$security.SetOwner($sid)
$expected = $security.GetSecurityDescriptorSddlForm($access) -replace '^D:[^(]*', ''
$rights = [System.Security.AccessControl.FileSystemRights]::FullControl
$share = [System.IO.FileShare]::None
$stream = $null
try {
  try {
    $stream = [System.IO.FileStream]::new($file, 'Open', $rights, $share, 4096, 'None')
  } catch [System.IO.FileNotFoundException] {
    if ($env:AGY_RAW_CREATE -ne '1') { throw }
    $stream = [System.IO.FileStream]::new($file, 'CreateNew', $rights, $share, 4096, 'None', $security)
  }
  if (-not $stream.CanSeek) { throw 'dev log is not a regular file' }
  foreach ($support in (ConvertFrom-Json -InputObject $env:AGY_SUPPORT_FILES)) {
    if (-not $support) { continue }
    try {
      $probe = [System.IO.FileStream]::new($support, 'Open', 'Read', 'ReadWrite, Delete')
      $probe.Dispose()
    } catch [System.IO.FileNotFoundException], [System.IO.DirectoryNotFoundException] {
    }
  }
  $actual = $stream.GetAccessControl()
  $owner = $actual.GetOwner($sidType).Value
  if ($env:AGY_RAW_TEST_OWNER) { $owner = $env:AGY_RAW_TEST_OWNER }
  if ($owner -ne $sid.Value) { throw 'dev log is not owned by the current user' }
  $actualDacl = $actual.GetSecurityDescriptorSddlForm($access) -replace '^D:[^(]*', ''
  if (-not $actual.AreAccessRulesProtected -or $actualDacl -ne $expected) {
    $descriptor = [System.Security.AccessControl.RawSecurityDescriptor]::new($actual.GetSecurityDescriptorBinaryForm(), 0)
    if ($null -eq $descriptor.DiscretionaryAcl) { throw 'dev log has no discretionary ACL' }
    foreach ($ace in $descriptor.DiscretionaryAcl) {
      if ($ace -isnot [System.Security.AccessControl.QualifiedAce]) { throw 'dev log has an unsupported ACE' }
      if ($ace.AceQualifier -ne 'AccessAllowed' -or $ace.AceFlags.HasFlag([System.Security.AccessControl.AceFlags]::InheritOnly)) { continue }
      if ($ace.SecurityIdentifier.Value -in @($sid.Value, 'S-1-5-18', 'S-1-5-32-544')) { continue }
      if ($ace.AccessMask -band 0x100C0000) { throw 'dev log granted ACL or owner changes to another account' }
    }
    $actual.SetSecurityDescriptorSddlForm($security.GetSecurityDescriptorSddlForm($access), $access)
    $stream.SetAccessControl($actual)
    $verified = $stream.GetAccessControl()
    if (-not $verified.AreAccessRulesProtected -or ($verified.GetSecurityDescriptorSddlForm($access) -replace '^D:[^(]*', '') -ne $expected) {
      throw 'dev log ACL is not restricted to the current user and SYSTEM'
    }
  }
  $null = $stream.Seek(0, 'End')
  [Console]::OpenStandardInput().CopyTo($stream)
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
} finally {
  if ($null -ne $stream) { $stream.Dispose() }
}
`;

export async function writeWindowsRawLog(file, lines, supportPaths, create) {
  if (windowsRawWriterOverride) {
    await windowsRawWriterOverride(file, lines.join(''), supportPaths.at(-1), create);
    return;
  }
  if (!/^[a-z]:\\[^:]*$/i.test(file) || (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink())) {
    throw new Error('dev log must be a regular local file');
  }
  const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  windowsRawCommand ??= Buffer.from(WINDOWS_RAW_LOG, 'utf16le').toString('base64');
  await new Promise((resolve, reject) => {
    const child = childProcess.spawn(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', windowsRawCommand], {
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'pipe'],
      env: {
        ...process.env,
        SystemRoot: systemRoot,
        AGY_RAW_FILE: file,
        AGY_RAW_CREATE: create ? '1' : '0',
        AGY_SUPPORT_FILES: JSON.stringify(supportPaths.flatMap((support) => [support, `${support}.1`])),
        AGY_RAW_TEST_OWNER: ownerSidOverride?.(file) || '',
      },
    });
    const stderr = [];
    let stderrBytes = 0;
    let stdinError;
    let timedOut = false;
    const source = Readable.from(lines);
    const timeout = setTimeout(() => {
      timedOut = true;
      source.destroy();
      child.stdin.destroy();
      child.stderr.destroy();
      child.kill();
    }, WINDOWS_RAW_TIMEOUT_MS);
    const timeoutError = () => new Error(`Windows raw log writer timed out after ${WINDOWS_RAW_TIMEOUT_MS} ms`);

    child.stderr.on('data', (chunk) => {
      if (stderrBytes >= WINDOWS_RAW_STDERR_LIMIT) return;
      const kept = chunk.subarray(0, WINDOWS_RAW_STDERR_LIMIT - stderrBytes);
      stderr.push(kept);
      stderrBytes += kept.length;
    });
    child.once('error', (err) => {
      clearTimeout(timeout);
      source.destroy();
      reject(timedOut ? timeoutError() : err);
    });
    child.stdin.on('error', (err) => { stdinError = err; });
    child.once('close', (status) => {
      clearTimeout(timeout);
      source.destroy();
      if (timedOut) reject(timeoutError());
      else if (status !== 0) reject(new Error(Buffer.concat(stderr).toString('utf8').trim() || 'Windows raw log writer failed'));
      else if (stdinError) reject(stdinError);
      else resolve();
    });
    source.pipe(child.stdin);
  });
}

function fileOwnerUid(file, fd) {
  return ownerUidOverride ? ownerUidOverride(file) : fs.fstatSync(fd).uid;
}

function removeUnverifiedCreatedFile(resolvedPath, fd) {
  try {
    const createdIdentity = fileIdentityFromStats(fs.fstatSync(fd, { bigint: true }));
    if (createdIdentity && fileIdentity(resolvedPath) === createdIdentity) {
      fs.unlinkSync(resolvedPath);
    }
  } catch {
  }
}

function restrictToOwner(resolvedPath, fd, created = false) {
  if (restrictOverride) restrictOverride(resolvedPath);
  const stats = assertRegularFile(fd);
  const currentUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (currentUid !== undefined && fileOwnerUid(resolvedPath, fd) !== currentUid) {
    throw new Error('dev log is not owned by the current user');
  }
  if ((stats.mode & 0o077) !== 0) {
    throw new Error('dev log permissions are broader than 0600');
  }
  const identity = fileIdentityFromStats(fs.fstatSync(fd, { bigint: true }));
  if (!identity) {
    throw new Error('dev log identity could not be verified');
  }
  if (created) {
    verifiedRawInodes.add(identity);
    return;
  }
  if (!verifiedRawInodes.has(identity)) {
    throw new Error('dev log already exists without verified owner-only creation (after restart on POSIX, remove or rotate the existing .raw.jsonl file so a new owner-only file can be created)');
  }
}

function assertRegularFile(fd) {
  const stats = fs.fstatSync(fd);
  if (!stats.isFile()) throw new Error('dev log is not a regular file');
  return stats;
}

function openRestrictedLog(resolvedPath) {
  const baseFlags = fs.constants.O_WRONLY
    | fs.constants.O_APPEND
    | (fs.constants.O_NOFOLLOW ?? 0)
    | (fs.constants.O_NONBLOCK ?? 0);
  try {
    const fd = fs.openSync(resolvedPath, baseFlags | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    return { fd, created: true };
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
    const fd = fs.openSync(resolvedPath, baseFlags, 0o600);
    return { fd, created: false };
  }
}

function ensureOwnerOnly(resolvedPath, fd, created = false) {
  let ownedFd = false;
  try {
    if (process.platform === 'win32') {
      throw new Error('Windows raw log writes must be queued');
    }
    if (fd === undefined) {
      ({ fd, created } = openRestrictedLog(resolvedPath));
      ownedFd = true;
    }
    restrictToOwner(resolvedPath, fd, created);
    return true;
  } catch (err) {
    warnRestrictionFailure(resolvedPath, err);
    return false;
  } finally {
    if (ownedFd) fs.closeSync(fd);
  }
}

export function appendRawLine(resolvedPath, serialized, supportPaths) {
  if (process.platform === 'win32' || windowsRawWriterOverride) {
    throw new Error('Windows raw log writes must be queued');
  }
  const { fd, created } = openRestrictedLog(resolvedPath);
  try {
    if (supportPaths.some((support) => sameSupportLogHandle(fd, resolvedPath, support))
      || !ensureOwnerOnly(resolvedPath, fd, created)
      || supportPaths.some((support) => sameSupportLogHandle(fd, resolvedPath, support))) {
      if (created) removeUnverifiedCreatedFile(resolvedPath, fd);
      return false;
    }
    fs.writeSync(fd, serialized);
    return true;
  } finally {
    fs.closeSync(fd);
  }
}
