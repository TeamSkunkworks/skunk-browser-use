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

export const REMOTE_SHARE_ERROR = 'path is a remote share; local lookup does not access network files';
export const DRIVE_TYPE_UNCONFIRMED_ERROR = 'drive type could not be confirmed; local lookup does not access the path. Use the full scope to read it.';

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
  if (process.platform !== 'win32') return;
  const driveTypeOf = lookup.driveTypeOf || readDriveType;
  const reason = await remoteShareError(target, driveTypeOf);
  if (reason) throw new Error(reason);
  if (await pathHasRemoteLink(target, driveTypeOf)) throw new Error(REMOTE_SHARE_ERROR);
}

function isWindowsPath(value) {
  const text = String(value ?? '');
  return /^[A-Za-z]:/.test(text) || text.startsWith('\\\\');
}

function posixLinkIsRemote(link, parent) {
  if (typeof link !== 'string' || link.length === 0) return true;
  if (link.startsWith('\\\\') || /^\/\/[^/]/.test(link)) {
    return isDirectRemoteShare(link);
  }
  if (!path.posix.isAbsolute(parent)) return true;
  const resolved = path.posix.resolve(parent, link);
  if (!resolved.startsWith('/')) return true;
  if (/^\/\/[^/]/.test(resolved) && isDirectRemoteShare(resolved)) return true;
  return false;
}

export async function linkPointsToRemoteShare(fullPath, driveTypeOf = readDriveType) {
  const link = await fs.promises.readlink(fullPath);
  if (process.platform !== 'win32' && !isWindowsPath(fullPath)) {
    return posixLinkIsRemote(link, path.posix.dirname(fullPath));
  }
  return targetIsRemote(link, path.win32.dirname(fullPath), driveTypeOf, 0, new Set());
}
