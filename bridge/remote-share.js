import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);
const DRIVE_NO_ROOT = 1;
const DRIVE_REMOVABLE = 2;
const DRIVE_FIXED = 3;
const DRIVE_REMOTE = 4;
const DRIVE_CDROM = 5;
const DRIVE_RAMDISK = 6;
const CONFIRMED_LOCAL_DRIVE = new Set([DRIVE_NO_ROOT, DRIVE_REMOVABLE, DRIVE_FIXED, DRIVE_CDROM, DRIVE_RAMDISK]);
const DRIVE_TYPE_TIMEOUT_MS = 8000;
const LINK_DEPTH_LIMIT = 32;
const POSIX_REMOTE_FS_TYPES = new Set([
  '9p',
  'afpfs',
  'afs',
  'autofs',
  'ceph',
  'cifs',
  'davfs',
  'davfs2',
  'fuse.autofs',
  'fuse.curlftpfs',
  'fuse.davfs',
  'fuse.gvfsd-fuse',
  'fuse.nfs',
  'fuse.rclone',
  'fuse.s3fs',
  'fuse.sshfs',
  'gfs2',
  'glusterfs',
  'gpfs',
  'lustre',
  'ncpfs',
  'nfs',
  'nfs4',
  'ocfs2',
  'smb',
  'smb3',
  'smbfs',
  'sshfs',
  'webdav',
]);
const LINUX_LOCAL_FS_TYPES = new Set([
  'apfs',
  'bcachefs',
  'btrfs',
  'devtmpfs',
  'drvfs',
  'erofs',
  'exfat',
  'ext2',
  'ext3',
  'ext4',
  'f2fs',
  'fuseblk',
  'hfs',
  'hfsplus',
  'iso9660',
  'jfs',
  'msdos',
  'nilfs2',
  'ntfs',
  'ntfs3',
  'overlay',
  'overlayfs',
  'ramfs',
  'reiserfs',
  'rootfs',
  'squashfs',
  'tmpfs',
  'udf',
  'vfat',
  'virtiofs',
  'xfs',
  'zfs',
]);

export const REMOTE_SHARE_ERROR = 'path is a remote share; local lookup does not access network files';
export const DRIVE_TYPE_UNCONFIRMED_ERROR = 'drive type could not be confirmed; local lookup does not access the path. Use the full scope to read it.';
export const POSIX_FS_UNCONFIRMED_ERROR = 'filesystem type could not be confirmed; local lookup does not access the path. Use the full scope to read it.';

const DRIVE_TYPE_COMMAND = [
  "$code = '[DllImport(\"kernel32.dll\", CharSet=CharSet.Unicode)] public static extern uint GetDriveType(string lpRootPathName);'",
  'Add-Type -Namespace AgLocalLookup -Name Native -MemberDefinition $code',
  '65..90 | ForEach-Object {',
  '  $letter = [char]$_',
  '  $type = [AgLocalLookup.Native]::GetDriveType("$letter" + ":\\")',
  '  if ($type -ne 1) { Write-Output ("{0}:{1}" -f $letter, $type) }',
  '}',
].join('\n');

let driveQuery = null;

function shareCandidates(target) {
  const raw = String(target ?? '');
  let normalized = raw;
  try {
    normalized = path.win32.normalize(raw);
  } catch {
    normalized = raw;
  }
  return normalized === raw ? [raw] : [raw, normalized];
}

function uncServer(raw) {
  let value = String(raw ?? '').replaceAll('/', '\\');
  const ntUnc = value.match(/^\\{1,2}\?\?\\unc\\(.*)$/i);
  if (ntUnc) value = `\\\\${ntUnc[1]}`;
  else if (/^\\{1,2}\?\?\\/i.test(value)) return null;
  const device = value.match(/^\\\\[?.]\\(.*)$/i);
  if (device) {
    const uncBody = device[1].match(/^unc\\(.*)$/i);
    if (!uncBody) return null;
    value = `\\\\${uncBody[1]}`;
  }
  value = value.replace(/^\\{2,}/, '\\\\');
  if (!value.startsWith('\\\\') || /^\\\\[?.]\\/i.test(value)) return null;
  const server = value.slice(2).split('\\')[0];
  if (!server || server === '?' || server === '.') return null;
  return server;
}

function isLoopbackHost(server) {
  const host = String(server);
  const lower = host.toLowerCase();
  if (lower === 'localhost' || lower === '::1' || lower === '[::1]') return true;
  if (!/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(host)) return false;
  const parts = host.split('.').map(Number);
  return parts.every((part) => part <= 255) && parts[0] === 127;
}

function isGlobalRootRedirector(raw) {
  const value = String(raw ?? '').replaceAll('/', '\\');
  return /^(?:\\\\[?.]\\|\\{1,2}\?\?\\)globalroot\\device\\(?:mup|lanmanredirector)(?:\\|$)/i.test(value);
}

export function isDirectRemoteShare(target) {
  return shareCandidates(target).some((candidate) => {
    if (isGlobalRootRedirector(candidate)) return true;
    const server = uncServer(candidate);
    return server != null && !isLoopbackHost(server);
  });
}

export function driveLetter(target) {
  if (uncServer(target)) return null;
  let value = String(target ?? '').replaceAll('/', '\\');
  value = value.replace(/^\\\\[?.]\\/i, '').replace(/^\\{1,2}\?\?\\/i, '');
  const match = /^([A-Za-z]):/.exec(value);
  return match ? match[1].toUpperCase() : null;
}

function parseDriveTypes(text) {
  const types = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const match = /^([A-Za-z]):(\d+)$/.exec(line.trim());
    if (match) types.set(match[1].toUpperCase(), Number(match[2]));
  }
  return types;
}

async function queryDriveTypes() {
  const { stdout } = await execFileAsync('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    DRIVE_TYPE_COMMAND,
  ], {
    windowsHide: true,
    timeout: DRIVE_TYPE_TIMEOUT_MS,
    maxBuffer: 64 * 1024,
  });
  return parseDriveTypes(stdout);
}

async function loadDriveTypes() {
  if (!driveQuery) {
    driveQuery = queryDriveTypes().finally(() => {
      driveQuery = null;
    });
  }
  return driveQuery;
}

export function createDriveTypeLookup(loadTypes = loadDriveTypes) {
  let pending = null;
  return async (letter) => {
    const key = String(letter || '').toUpperCase();
    if (!/^[A-Z]$/.test(key)) return null;
    if (!pending) {
      pending = Promise.resolve().then(loadTypes).then(
        (value) => (value instanceof Map ? value : null),
        () => null,
      );
    }
    const types = await pending;
    if (types == null) return null;
    return types.get(key) ?? DRIVE_NO_ROOT;
  };
}

export async function readDriveType(letter, loadTypes = loadDriveTypes) {
  return createDriveTypeLookup(loadTypes)(letter);
}

async function driveLetterAccess(letter, driveTypeOf) {
  let type;
  try {
    type = await driveTypeOf(letter);
  } catch {
    return 'unknown';
  }
  if (type === DRIVE_REMOTE) return 'remote';
  if (CONFIRMED_LOCAL_DRIVE.has(type)) return 'local';
  return 'unknown';
}

export async function remoteShareError(target, driveTypeOf = readDriveType) {
  if (isDirectRemoteShare(target)) return REMOTE_SHARE_ERROR;
  const letter = driveLetter(target);
  if (!letter) return null;
  const access = await driveLetterAccess(letter, driveTypeOf);
  if (access === 'remote') return REMOTE_SHARE_ERROR;
  if (access !== 'local') return DRIVE_TYPE_UNCONFIRMED_ERROR;
  return null;
}

export async function remoteDriveLetterSet(driveTypeOf, loadTypes = loadDriveTypes) {
  if (process.platform !== 'win32') return new Set();
  try {
    if (driveTypeOf) {
      const letters = new Set();
      for (let code = 65; code <= 90; code += 1) {
        const letter = String.fromCharCode(code);
        const type = await driveTypeOf(letter);
        if (type == null) return null;
        if (type === DRIVE_REMOTE) letters.add(letter);
      }
      return letters;
    }
    const types = await loadTypes();
    if (types == null) return null;
    const letters = new Set();
    for (const [letter, type] of types) {
      if (type === DRIVE_REMOTE) letters.add(letter);
    }
    return letters;
  } catch {
    return null;
  }
}

function splitRoot(value) {
  const extendedDrive = value.match(/^(\\\\[?.]\\[A-Za-z]:\\)/i);
  if (extendedDrive) {
    return {
      root: extendedDrive[1],
      parts: value.slice(extendedDrive[1].length).split('\\').filter(Boolean),
    };
  }
  const ntDrive = value.match(/^(\\{1,2}\?\?\\[A-Za-z]:\\)/i);
  if (ntDrive) {
    return {
      root: ntDrive[1],
      parts: value.slice(ntDrive[1].length).split('\\').filter(Boolean),
    };
  }
  const extendedUnc = value.match(/^(\\\\[?.]\\unc\\[^\\]+\\[^\\]+\\?)/i);
  if (extendedUnc) {
    const root = extendedUnc[1].endsWith('\\') ? extendedUnc[1] : `${extendedUnc[1]}\\`;
    return { root, parts: value.slice(extendedUnc[1].length).split('\\').filter(Boolean) };
  }
  const ntUnc = value.match(/^(\\{1,2}\?\?\\unc\\[^\\]+\\[^\\]+\\?)/i);
  if (ntUnc) {
    const root = ntUnc[1].endsWith('\\') ? ntUnc[1] : `${ntUnc[1]}\\`;
    return { root, parts: value.slice(ntUnc[1].length).split('\\').filter(Boolean) };
  }
  if (value.startsWith('\\\\')) {
    const match = value.match(/^(\\\\[^\\]+\\[^\\]+\\?)/);
    if (!match) return { root: value, parts: [] };
    const root = match[1].endsWith('\\') ? match[1] : `${match[1]}\\`;
    return { root, parts: value.slice(match[1].length).split('\\').filter(Boolean) };
  }
  const drive = value.match(/^([A-Za-z]:\\)/);
  if (!drive) return { root: '', parts: [] };
  return { root: drive[1], parts: value.slice(drive[1].length).split('\\').filter(Boolean) };
}

function normalizedWin32(value) {
  return String(value ?? '').replaceAll('/', '\\');
}

function isRootedWithoutDrive(value) {
  const normalized = normalizedWin32(value);
  if (/^(?:\\\\[?.]\\|\\{1,2}\?\?\\)/i.test(normalized)) return false;
  return /^\\(?![\\])/.test(normalized);
}

function hasFixedRoot(value) {
  const normalized = normalizedWin32(value);
  if (uncServer(normalized) || isGlobalRootRedirector(normalized)) return true;
  if (/^(?:\\\\[?.]\\|\\{1,2}\?\?\\)/i.test(normalized)) return true;
  return driveLetter(normalized) != null && path.win32.isAbsolute(normalized);
}

function rootedOnParentDrive(link, parent) {
  const letter = driveLetter(parent);
  if (!letter) return null;
  const extended = normalizedWin32(parent).match(/^(?:\\\\[?.]\\|\\{1,2}\?\?\\)/i);
  const prefix = extended ? extended[0] : '';
  return path.win32.normalize(`${prefix}${letter}:${normalizedWin32(link)}`);
}

function resolveLinkTarget(link, parent) {
  if (hasFixedRoot(link)) return normalizedWin32(link);
  if (isRootedWithoutDrive(link)) return rootedOnParentDrive(link, parent);
  return path.win32.resolve(parent, link);
}

async function targetIsRemote(link, parent, driveTypeOf, depth, seen) {
  if (depth > LINK_DEPTH_LIMIT) return true;
  if (isDirectRemoteShare(link)) return true;
  const resolved = resolveLinkTarget(link, parent);
  if (resolved == null || isDirectRemoteShare(resolved) || isRootedWithoutDrive(resolved)) return true;
  const key = resolved.toLowerCase();
  if (seen.has(key)) return true;
  seen.add(key);
  const letter = driveLetter(resolved);
  if (letter && await driveLetterAccess(letter, driveTypeOf) !== 'local') return true;
  return pathHasRemoteLink(resolved, driveTypeOf, depth, seen);
}

async function pathHasRemoteLink(target, driveTypeOf, depth = 0, seen = new Set()) {
  const original = normalizedWin32(target);
  const value = path.win32.normalize(original);
  if (isDirectRemoteShare(original) || isDirectRemoteShare(value)) return true;
  if (isRootedWithoutDrive(original) || isRootedWithoutDrive(value)) return true;
  if (original === value) return pathComponentsHaveRemoteLink(value, driveTypeOf, depth, seen);
  const normalizedSeen = new Set(seen);
  if (await pathComponentsHaveRemoteLink(original, driveTypeOf, depth, seen)) return true;
  return pathComponentsHaveRemoteLink(value, driveTypeOf, depth, normalizedSeen);
}

async function pathComponentsHaveRemoteLink(value, driveTypeOf, depth, seen) {
  const { root, parts } = splitRoot(value);
  if (!root) return false;
  let current = root;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (part === '.') continue;
    if (part === '..') {
      if (current.length > root.length) current = path.win32.dirname(current);
      continue;
    }
    const next = current.endsWith('\\') ? `${current}${part}` : `${current}\\${part}`;
    if (isDirectRemoteShare(next)) return true;
    let stats;
    try {
      stats = await fs.promises.lstat(next);
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'ENOTFOUND' || err.code === 'EINVAL') return false;
      throw err;
    }
    if (stats.isSymbolicLink()) {
      const link = await fs.promises.readlink(next);
      const parent = path.win32.dirname(next);
      if (await targetIsRemote(link, parent, driveTypeOf, depth + 1, seen)) return true;
      const rest = parts.slice(index + 1);
      if (rest.length === 0) return false;
      const resolved = resolveLinkTarget(link, parent);
      if (resolved == null) return true;
      return targetIsRemote(path.win32.join(resolved, ...rest), parent, driveTypeOf, depth + 1, seen);
    }
    current = next;
  }
  return false;
}

export async function assertLocalLookupPath(target, lookup = {}) {
  if (process.platform !== 'win32') {
    const posixMountsOf = lookup.posixMountsOf || readPosixMounts;
    const reason = await posixPathError(target, posixMountsOf);
    if (reason) throw new Error(reason);
    return;
  }
  const driveTypeOf = lookup.driveTypeOf || readDriveType;
  const reason = await remoteShareError(target, driveTypeOf);
  if (reason) throw new Error(reason);
  if (await pathHasRemoteLink(target, driveTypeOf)) throw new Error(REMOTE_SHARE_ERROR);
}

function isWindowsPath(value) {
  const text = String(value ?? '');
  return /^[A-Za-z]:/.test(text) || text.startsWith('\\\\');
}

function normalizePosixMountPoint(mountPoint) {
  const normalized = path.posix.normalize(String(mountPoint || ''));
  if (normalized.length > 1) return normalized.replace(/\/+$/, '');
  return normalized;
}

function unescapeProcMountPath(raw) {
  return String(raw ?? '').replace(/\\([0-7]{3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)));
}

export function parseProcMounts(text) {
  const mounts = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const fields = trimmed.split(/\s+/);
    if (fields.length < 4) continue;
    const mountPoint = normalizePosixMountPoint(unescapeProcMountPath(fields[1]));
    if (!mountPoint.startsWith('/')) continue;
    const fsType = fields[2].toLowerCase();
    const options = new Set(fields[3].split(',').map((opt) => opt.trim().toLowerCase()).filter(Boolean));
    const local = !POSIX_REMOTE_FS_TYPES.has(fsType) && LINUX_LOCAL_FS_TYPES.has(fsType);
    mounts.push({ mountPoint, fsType, options, local });
  }
  return mounts;
}

export function parsePosixMountOutput(text) {
  const mounts = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = /^.+? on (\/.*?) \(([^()]+)\)$/.exec(line.trim());
    if (!match) continue;
    const mountPoint = normalizePosixMountPoint(match[1]);
    const parts = match[2].split(',').map((part) => part.trim().toLowerCase()).filter(Boolean);
    const fsType = parts[0] || '';
    const options = new Set(parts.slice(1));
    const local = options.has('local') && !POSIX_REMOTE_FS_TYPES.has(fsType);
    mounts.push({ mountPoint, fsType, options, local });
  }
  return mounts;
}

let posixMountQuery = null;

async function queryPosixMounts() {
  if (process.platform === 'linux') {
    const text = await fs.promises.readFile('/proc/mounts', 'utf8');
    const mounts = parseProcMounts(text);
    return mounts.length > 0 ? mounts : null;
  }
  const { stdout } = await execFileAsync('mount', [], {
    timeout: DRIVE_TYPE_TIMEOUT_MS,
    maxBuffer: 256 * 1024,
  });
  const mounts = parsePosixMountOutput(stdout);
  return mounts.length > 0 ? mounts : null;
}

async function loadPosixMounts() {
  if (!posixMountQuery) {
    posixMountQuery = queryPosixMounts().finally(() => {
      posixMountQuery = null;
    });
  }
  return posixMountQuery;
}

export function createPosixMountLookup(loadMounts = loadPosixMounts) {
  let pending = null;
  return async () => {
    if (!pending) {
      pending = Promise.resolve().then(loadMounts).then(
        (value) => (Array.isArray(value) ? value : null),
        () => null,
      );
    }
    return pending;
  };
}

export async function readPosixMounts(loadMounts = loadPosixMounts) {
  return createPosixMountLookup(loadMounts)();
}

function findPosixMount(targetPath, mounts) {
  if (!Array.isArray(mounts) || mounts.length === 0) return null;
  let best = null;
  for (const entry of mounts) {
    if (!entry || typeof entry.mountPoint !== 'string') continue;
    const mp = normalizePosixMountPoint(entry.mountPoint);
    if (!mp.startsWith('/')) continue;
    if (mp === '/' || targetPath === mp || targetPath.startsWith(`${mp}/`)) {
      if (!best || mp.length >= best.mountPoint.length) {
        best = { ...entry, mountPoint: mp };
      }
    }
  }
  return best;
}

function posixMountEntryAccess(entry) {
  if (!entry) return 'unknown';
  const fsType = String(entry.fsType || '').toLowerCase();
  if (POSIX_REMOTE_FS_TYPES.has(fsType)) return 'remote';
  if (entry.local) return 'local';
  return 'unknown';
}

export async function posixPathAccess(targetPath, posixMountsOf = readPosixMounts) {
  let mounts;
  try {
    mounts = await posixMountsOf();
  } catch {
    return 'unknown';
  }
  return posixMountEntryAccess(findPosixMount(targetPath, mounts));
}

async function posixPathIsLocalMount(targetPath, posixMountsOf) {
  return (await posixPathAccess(targetPath, posixMountsOf)) === 'local';
}

async function posixComponentsError(value, mounts, depth, seen) {
  const rootAccess = posixMountEntryAccess(findPosixMount('/', mounts));
  if (rootAccess === 'remote') return REMOTE_SHARE_ERROR;
  if (rootAccess !== 'local') return POSIX_FS_UNCONFIRMED_ERROR;
  const parts = value.split('/').filter(Boolean);
  let current = '/';
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (part === '.') continue;
    if (part === '..') {
      if (current.length > 1) current = path.posix.dirname(current);
      continue;
    }
    const next = current === '/' ? `/${part}` : `${current}/${part}`;
    const access = posixMountEntryAccess(findPosixMount(next, mounts));
    if (access === 'remote') return REMOTE_SHARE_ERROR;
    if (access !== 'local') return POSIX_FS_UNCONFIRMED_ERROR;
    let stats;
    try {
      stats = await fs.promises.lstat(next);
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'ENOTFOUND' || err.code === 'EINVAL') return null;
      throw err;
    }
    if (stats.isSymbolicLink()) {
      const link = await fs.promises.readlink(next);
      const parent = path.posix.dirname(next);
      const err = await posixTargetError(link, parent, mounts, depth + 1, seen);
      if (err) return err;
      const rest = parts.slice(index + 1);
      if (rest.length === 0) return null;
      if (link.startsWith('\\\\') || /^\/\/[^/]/.test(link)) return REMOTE_SHARE_ERROR;
      const resolved = path.posix.resolve(parent, link);
      if (!resolved.startsWith('/') || /^\/\/[^/]/.test(resolved)) return POSIX_FS_UNCONFIRMED_ERROR;
      return posixTargetError(rest.join('/'), resolved, mounts, depth + 1, seen);
    }
    current = next;
  }
  return null;
}

async function posixTargetError(link, parent, mounts, depth, seen) {
  if (depth > LINK_DEPTH_LIMIT) return REMOTE_SHARE_ERROR;
  if (typeof link !== 'string' || link.length === 0) return POSIX_FS_UNCONFIRMED_ERROR;
  if (link.startsWith('\\\\') || /^\/\/[^/]/.test(link)) {
    return isDirectRemoteShare(link) ? REMOTE_SHARE_ERROR : POSIX_FS_UNCONFIRMED_ERROR;
  }
  if (!path.posix.isAbsolute(parent)) return POSIX_FS_UNCONFIRMED_ERROR;
  const resolved = path.posix.resolve(parent, link);
  if (!resolved.startsWith('/') || /^\/\/[^/]/.test(resolved)) return POSIX_FS_UNCONFIRMED_ERROR;
  const targetAccess = posixMountEntryAccess(findPosixMount(resolved, mounts));
  if (targetAccess === 'remote') return REMOTE_SHARE_ERROR;
  if (targetAccess !== 'local') return POSIX_FS_UNCONFIRMED_ERROR;
  const rawTarget = link.startsWith('/') ? link : (parent === '/' ? `/${link}` : `${parent}/${link}`);
  if (rawTarget !== resolved && !seen.has(rawTarget)) {
    seen.add(rawTarget);
    const rawErr = await posixComponentsError(rawTarget, mounts, depth, seen);
    if (rawErr) return rawErr;
  }
  if (seen.has(resolved)) return null;
  seen.add(resolved);
  return posixComponentsError(resolved, mounts, depth, seen);
}

export async function posixPathError(target, posixMountsOf = readPosixMounts) {
  const raw = String(target ?? '');
  if (raw.startsWith('\\\\') || /^\/\/[^/]/.test(raw)) {
    if (isDirectRemoteShare(raw)) return REMOTE_SHARE_ERROR;
  }
  let mounts;
  try {
    mounts = await posixMountsOf();
  } catch {
    return POSIX_FS_UNCONFIRMED_ERROR;
  }
  if (!Array.isArray(mounts) || mounts.length === 0) return POSIX_FS_UNCONFIRMED_ERROR;
  const normalized = path.posix.normalize(raw);
  if (!normalized.startsWith('/') || /^\/\/[^/]/.test(normalized)) return POSIX_FS_UNCONFIRMED_ERROR;
  const access = posixMountEntryAccess(findPosixMount(normalized, mounts));
  if (access === 'remote') return REMOTE_SHARE_ERROR;
  if (access !== 'local') return POSIX_FS_UNCONFIRMED_ERROR;
  const seen = new Set();
  const rawErr = await posixComponentsError(raw, mounts, 0, seen);
  if (rawErr) return rawErr;
  if (raw === normalized) return null;
  return posixComponentsError(normalized, mounts, 0, new Set());
}

async function posixPathHasRemoteLink(resolved, posixMountsOf, depth, seen) {
  if (!(await posixPathIsLocalMount('/', posixMountsOf))) return true;
  if (!(await posixPathIsLocalMount(resolved, posixMountsOf))) return true;
  const parts = resolved.split('/').filter(Boolean);
  let current = '/';
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    const next = current === '/' ? `/${part}` : `${current}/${part}`;
    if (!(await posixPathIsLocalMount(next, posixMountsOf))) return true;
    let stats;
    try {
      stats = await fs.promises.lstat(next);
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'ENOTFOUND' || err.code === 'EINVAL') return false;
      return true;
    }
    if (stats.isSymbolicLink()) {
      let subLink;
      try {
        subLink = await fs.promises.readlink(next);
      } catch {
        return true;
      }
      const subParent = path.posix.dirname(next);
      if (await posixTargetIsRemote(subLink, subParent, posixMountsOf, depth + 1, seen)) return true;
      const rest = parts.slice(index + 1);
      if (rest.length === 0) return false;
      const subResolved = path.posix.resolve(subParent, subLink);
      if (!subResolved.startsWith('/') || /^\/\/[^/]/.test(subResolved)) return true;
      return posixTargetIsRemote(path.posix.join(subResolved, ...rest), subParent, posixMountsOf, depth + 1, seen);
    }
    current = next;
  }
  return false;
}

async function posixTargetIsRemote(link, parent, posixMountsOf, depth, seen) {
  if (depth > LINK_DEPTH_LIMIT) return true;
  if (typeof link !== 'string' || link.length === 0) return true;
  if (link.startsWith('\\\\') || /^\/\/[^/]/.test(link)) {
    return isDirectRemoteShare(link);
  }
  if (!path.posix.isAbsolute(parent)) return true;
  const resolved = path.posix.resolve(parent, link);
  if (!resolved.startsWith('/') || /^\/\/[^/]/.test(resolved)) return true;
  if (seen.has(resolved)) return true;
  seen.add(resolved);
  return posixPathHasRemoteLink(resolved, posixMountsOf, depth, seen);
}

export async function linkPointsToRemoteShare(fullPath, driveTypeOf = readDriveType, posixMountsOf = readPosixMounts) {
  const link = await fs.promises.readlink(fullPath);
  if (process.platform !== 'win32' && !isWindowsPath(fullPath)) {
    return posixTargetIsRemote(link, path.posix.dirname(fullPath), posixMountsOf, 0, new Set());
  }
  return targetIsRemote(link, path.win32.dirname(fullPath), driveTypeOf, 0, new Set());
}
