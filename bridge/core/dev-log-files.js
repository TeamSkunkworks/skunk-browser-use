import fs from 'node:fs';
import path from 'node:path';

function warnOnce(flag, message) {
  if (flag.logged) return;
  flag.logged = true;
  console.warn(message);
}

const writeWarning = { logged: false };
const permissionWarning = { logged: false };

export function warnDevLogWrite(message) {
  warnOnce(writeWarning, message);
}

export function warnRestrictionFailure(file, err) {
  warnOnce(permissionWarning, `[Bridge][dev] Failed to restrict dev log permissions at ${file}: ${err?.message || err}`);
}

export function resetDevLogWarnings() {
  writeWarning.logged = false;
  permissionWarning.logged = false;
}

export function foldPath(file) {
  const resolved = path.resolve(file);
  if (process.platform !== 'win32') return resolved;
  return stripWinExtended(resolved).toLocaleLowerCase('en-US');
}

function stripWinExtended(file) {
  if (/^\\\\[?.]\\unc\\/i.test(file)) return `\\\\${file.slice(8)}`;
  if (file.startsWith('\\\\?\\') || file.startsWith('\\\\.\\')) return file.slice(4);
  return file;
}

function followLinks(file) {
  let current = path.resolve(file);
  const seen = new Set();
  for (let hop = 0; hop < 40; hop += 1) {
    const key = foldPath(current);
    if (seen.has(key)) return current;
    seen.add(key);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch {
      return current;
    }
    if (!stat.isSymbolicLink()) {
      try {
        return fs.realpathSync.native(current);
      } catch {
        return current;
      }
    }
    let target;
    try {
      target = fs.readlinkSync(current);
    } catch {
      return current;
    }
    current = path.resolve(path.dirname(current), target);
  }
  return current;
}

function canonicalPath(file) {
  let cursor = path.resolve(file);
  const segments = [];
  const seen = new Set();
  while (!seen.has(cursor)) {
    seen.add(cursor);
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      segments.push(cursor);
      break;
    }
    segments.push(path.basename(cursor));
    cursor = parent;
  }
  segments.reverse();
  let built = segments[0];
  for (const segment of segments.slice(1)) built = followLinks(path.join(built, segment));
  return foldPath(built);
}

export function fileIdentityFromStats(stats) {
  if (stats.ino === 0n) return null;
  return `${stats.dev}:${stats.ino}`;
}

export function fileIdentity(file) {
  try {
    return fileIdentityFromStats(fs.statSync(file, { bigint: true }));
  } catch {
    return null;
  }
}

export function sameFile(a, b) {
  if (!a || !b) return false;
  if (canonicalPath(a) === canonicalPath(b)) return true;
  const left = fileIdentity(a);
  const right = fileIdentity(b);
  return Boolean(left && right && left === right);
}

export function sameSupportLogFile(file, supportPath) {
  const rotatedRaw = `${file}.1`;
  const rotatedSupport = `${supportPath}.1`;
  return sameFile(file, supportPath)
    || sameFile(file, rotatedSupport)
    || sameFile(rotatedRaw, supportPath)
    || sameFile(rotatedRaw, rotatedSupport);
}
