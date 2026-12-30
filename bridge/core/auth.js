import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const DEFAULT_TOKEN_FILE = path.resolve(import.meta.dirname, '..', 'secret.token');

function isAbsoluteTokenPath(targetPath) {
  if (process.platform === 'win32') {
    return /^[a-zA-Z]:[\\/]/.test(targetPath) || /^\\\\[^\\/]+[\\/][^\\/]+/.test(targetPath);
  }
  return path.isAbsolute(targetPath);
}

export function getSharedTokenFile() {
  const configured = process.env.AGY_BRIDGE_TOKEN_FILE?.trim();
  if (!configured) return DEFAULT_TOKEN_FILE;
  if (!isAbsoluteTokenPath(configured)) {
    throw new Error(`AGY_BRIDGE_TOKEN_FILE must be an absolute path (got "${configured}").`);
  }
  return path.normalize(configured);
}

function runIcacls(args) {
  const result = spawnSync('icacls', args, { encoding: 'utf8', windowsHide: true });
  if (result.error || result.status !== 0) {
    throw new Error((result.stderr || result.stdout || result.error?.message || 'icacls failed').trim());
  }
  return result.stdout || '';
}

function parseIcaclsEntries(stdout, file) {
  const entries = [];
  const fileKey = file.toLowerCase();
  const quotedKey = `"${file}"`.toLowerCase();
  for (const line of stdout.split(/\r?\n/)) {
    let text = line.trim();
    if (!text) continue;
    const lower = text.toLowerCase();
    if (lower.startsWith(quotedKey)) text = text.slice(quotedKey.length).trim();
    else if (lower.startsWith(fileKey)) text = text.slice(file.length).trim();
    const match = text.match(/^(.*):((?:\([^)]+\))+)$/);
    if (!match) continue;
    entries.push({
      principal: match[1].trim(),
      inherited: match[2].includes('(I)'),
    });
  }
  return entries;
}

function principalTail(principal) {
  const parts = principal.split('\\');
  return parts[parts.length - 1];
}

function principalsMatch(left, right) {
  return left.localeCompare(right, undefined, { sensitivity: 'accent' }) === 0;
}

function isSystemPrincipal(principal) {
  return principalsMatch(principalTail(principal), 'SYSTEM') || principalsMatch(principal, 'S-1-5-18');
}

function isCurrentUserPrincipal(principal, username, whoamiName) {
  if (whoamiName) return principalsMatch(principal, whoamiName);
  return principalsMatch(principalTail(principal), username);
}

function isAllowedTokenPrincipal(principal, username, whoamiName) {
  return isSystemPrincipal(principal) || isCurrentUserPrincipal(principal, username, whoamiName);
}

function currentWindowsUser() {
  const username = os.userInfo().username;
  const result = spawnSync('whoami', [], { encoding: 'utf8', windowsHide: true });
  const whoamiName = result.status === 0 ? (result.stdout || '').trim() : '';
  return { username, whoamiName };
}

function windowsTokenAclIsRestricted(file, username, whoamiName) {
  const entries = parseIcaclsEntries(runIcacls([file]), file);
  if (entries.length === 0) return false;
  if (entries.some((entry) => entry.inherited)) return false;
  if (entries.some((entry) => !isAllowedTokenPrincipal(entry.principal, username, whoamiName))) return false;
  if (!entries.some((entry) => isCurrentUserPrincipal(entry.principal, username, whoamiName))) return false;
  if (!entries.some((entry) => isSystemPrincipal(entry.principal))) return false;
  return true;
}

function restrictWindowsTokenFile(file) {
  const { username, whoamiName } = currentWindowsUser();
  const grantUser = whoamiName || username;
  if (windowsTokenAclIsRestricted(file, username, whoamiName)) {
    return true;
  }
  runIcacls([file, '/inheritance:r', '/grant:r', `${grantUser}:F`, '/grant:r', 'SYSTEM:F']);
  const extras = [...new Set(
    parseIcaclsEntries(runIcacls([file]), file)
      .map((entry) => entry.principal)
      .filter((principal) => !isAllowedTokenPrincipal(principal, username, whoamiName)),
  )];
  if (extras.length > 0) {
    runIcacls([file, ...extras.flatMap((principal) => ['/remove', principal])]);
  }
  if (!windowsTokenAclIsRestricted(file, username, whoamiName)) {
    throw new Error('token file ACL still grants another principal');
  }
  return true;
}

const TOKEN_RETRY_ATTEMPTS = 20;
const TOKEN_RETRY_DELAY_MS = 25;
const TOKEN_MIN_LENGTH = 16;
export const TOKEN_LOCK_WAIT_MS = 5000;
const TOKEN_PUBLISH_WAIT_MS = 5000;
export const TOKEN_READY_WAIT_MS = (TOKEN_RETRY_ATTEMPTS * TOKEN_RETRY_DELAY_MS) + TOKEN_LOCK_WAIT_MS + TOKEN_PUBLISH_WAIT_MS;
const TOKEN_LOCK_POLL_MS = 10;
const TOKEN_TEMP_STALE_MS = 10 * 60 * 1000;
const TEMP_TOKEN_SUFFIX_RE = /^\d+\.[0-9a-f]{8}\.tmp$/;
const RETRYABLE_READ_ERRORS = new Set(['EACCES', 'EBUSY', 'EPERM']);
const LINK_UNSUPPORTED_ERRORS = new Set(['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EMLINK', 'EXDEV', 'EINVAL']);
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function generateToken() {
  return 'agy-' + crypto.randomBytes(24).toString('hex');
}

function requireRestrictedTokenFile(file, restrict) {
  let secured;
  try {
    secured = restrict(file) === true;
  } catch {
    secured = false;
  }
  if (!secured) {
    throw new Error(`Could not secure shared token file ${file}. Remove extra ACEs or delete the file and restart.`);
  }
}

function removeFileQuietly(file) {
  try {
    fs.unlinkSync(file);
  } catch {
  }
}

export function readSharedToken(file, { retry = true, retryMissing = false, maxWaitMs = null } = {}) {
  const useDeadline = retry && typeof maxWaitMs === 'number' && maxWaitMs > 0;
  const maxAttempts = retry ? TOKEN_RETRY_ATTEMPTS : 1;
  const deadline = useDeadline ? Date.now() + maxWaitMs : 0;
  let pendingError = null;
  let wasMissing = false;
  for (let attempt = 0; useDeadline || attempt < maxAttempts; attempt += 1) {
    try {
      const saved = fs.readFileSync(file, 'utf8').trim();
      if (saved.length >= TOKEN_MIN_LENGTH && !/^agy-[0-9a-f]{12,47}$/.test(saved)) {
        return { state: 'valid', token: saved };
      }
      pendingError = null;
      wasMissing = false;
    } catch (err) {
      if (err?.code === 'ENOENT') {
        if (!retryMissing) return { state: 'missing' };
        pendingError = null;
        wasMissing = true;
      } else if (!RETRYABLE_READ_ERRORS.has(err?.code)) {
        console.warn('Could not read saved secret.token file:', err.message);
        return { state: 'error' };
      } else {
        pendingError = err;
        wasMissing = false;
      }
    }
    if (useDeadline) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      sleepSync(Math.min(TOKEN_RETRY_DELAY_MS, remaining));
    } else if (attempt + 1 < maxAttempts) {
      sleepSync(TOKEN_RETRY_DELAY_MS);
    }
  }
  if (wasMissing) return { state: 'missing' };
  if (pendingError) {
    console.warn('Could not read saved secret.token file:', pendingError.message);
    return { state: 'error' };
  }
  return { state: 'short' };
}

function useExistingToken(file, token, restrict) {
  requireRestrictedTokenFile(file, restrict);
  return token;
}

function tempTokenPath(file) {
  return `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
}

function removeStaleTokenTemps(file) {
  const dir = path.dirname(file);
  const prefix = `${path.basename(file)}.`;
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    if (!TEMP_TOKEN_SUFFIX_RE.test(name.slice(prefix.length))) continue;
    const target = path.join(dir, name);
    try {
      const stat = fs.lstatSync(target);
      if (!stat.isFile() || Date.now() - stat.mtimeMs < TOKEN_TEMP_STALE_MS) continue;
      fs.unlinkSync(target);
    } catch {
    }
  }
}

function readTokenForUpdate(file, retry) {
  const current = readSharedToken(file, { retry });
  if (current.state === 'error') throw new Error(`Could not read shared token file ${file}.`);
  return current;
}

function publishTokenFile(file, restrict, state) {
  removeStaleTokenTemps(file);
  const temp = tempTokenPath(file);
  const token = generateToken();
  const persistError = (cause) => new Error(`Could not persist shared token file ${file}.`, { cause });
  try {
    fs.writeFileSync(temp, '', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  } catch (err) {
    throw persistError(err);
  }
  try {
    requireRestrictedTokenFile(temp, restrict);
    try {
      fs.writeFileSync(temp, token, 'utf8');
      if (state === 'missing') {
        try {
          fs.linkSync(temp, file);
          return token;
        } catch (err) {
          if (err.code !== 'EEXIST' && !LINK_UNSUPPORTED_ERRORS.has(err.code)) throw err;
        }
      }
    } catch (err) {
      throw persistError(err);
    }

    const latest = readTokenForUpdate(file, false);
    if (latest.state === 'valid') return useExistingToken(file, latest.token, restrict);

    for (let attempt = 0; ; attempt += 1) {
      try {
        fs.renameSync(temp, file);
        break;
      } catch (err) {
        const settled = readTokenForUpdate(file, false);
        if (settled.state === 'valid') return useExistingToken(file, settled.token, restrict);
        const transient = process.platform === 'win32' && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY');
        if (!transient || attempt >= 5) throw persistError(err);
        sleepSync(20 * (attempt + 1));
      }
    }
    return token;
  } finally {
    removeFileQuietly(temp);
  }
}

function formatLockOwner(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    if (!raw) return '';
    const parsed = JSON.parse(raw);
    const parts = [];
    if (parsed?.host) parts.push(`host=${parsed.host}`);
    if (parsed?.pid !== undefined && parsed?.pid !== null) parts.push(`pid=${parsed.pid}`);
    return parts.length > 0 ? ` (owner: ${parts.join(', ')})` : '';
  } catch {
    return '';
  }
}

export function loadSharedToken(file, options = {}) {
  const restrict = options.restrict || restrictTokenFile;
  const existing = readTokenForUpdate(file, true);
  if (existing.state === 'valid') return useExistingToken(file, existing.token, restrict);

  const lockPath = `${file}.lock`;
  const owner = JSON.stringify({ host: os.hostname(), pid: process.pid });
  const deadline = Date.now() + TOKEN_LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.writeFileSync(lockPath, owner, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      break;
    } catch (err) {
      const transientWindowsLock = process.platform === 'win32' && (err.code === 'EPERM' || err.code === 'EACCES');
      if (err.code !== 'EEXIST' && (!transientWindowsLock || Date.now() >= deadline)) {
        const parentDir = path.dirname(file);
        const detail = err.code === 'ENOENT'
          ? ` Parent directory ${parentDir} does not exist. Create it or check AGY_BRIDGE_TOKEN_FILE.`
          : '';
        throw new Error(`Could not lock shared token file ${file}.${detail}`, { cause: err });
      }
    }
    const raced = readTokenForUpdate(file, false);
    if (raced.state === 'valid') return useExistingToken(file, raced.token, restrict);
    if (Date.now() >= deadline) {
      const ownerInfo = formatLockOwner(lockPath);
      throw new Error(`Timed out waiting for shared token lock ${lockPath}${ownerInfo}. Remove it only after ensuring no bridge is starting.`);
    }
    sleepSync(TOKEN_LOCK_POLL_MS);
  }

  try {
    const current = readTokenForUpdate(file, false);
    if (current.state === 'valid') return useExistingToken(file, current.token, restrict);
    return publishTokenFile(file, restrict, current.state);
  } finally {
    removeFileQuietly(lockPath);
  }
}

export function getOrCreateSharedToken() {
  const configured = process.env.AGY_BRIDGE_TOKEN?.trim();
  return configured || loadSharedToken(getSharedTokenFile());
}

export function restrictTokenFile(file) {
  try {
    if (process.platform !== 'win32') {
      const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
      if (O_NOFOLLOW === undefined) return false;
      const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      try {
        const stats = fs.fstatSync(fd);
        if (!stats.isFile() || stats.uid !== process.getuid()) return false;
        if ((stats.mode & 0o077) !== 0) fs.fchmodSync(fd, 0o600);
        return (fs.fstatSync(fd).mode & 0o077) === 0;
      } finally {
        fs.closeSync(fd);
      }
    }
    return restrictWindowsTokenFile(file);
  } catch (err) {
    console.warn('Could not restrict secret.token permissions:', err.message);
    return false;
  }
}

let activeSharedToken = null;

export function ensureSharedToken() {
  if (!activeSharedToken) {
    activeSharedToken = getOrCreateSharedToken();
  }
  return activeSharedToken;
}

export const DEFAULT_EXTENSION_ID = 'nefibgmnajbbgfafiohbgiekcdfocaci';
export const AUTH_SUBPROTOCOL = 'agy-bridge';
export const AUTH_TOKEN_PREFIX = 'agy-auth.';

export function getAllowedExtensionOrigins() {
  const configured = (process.env.AGY_EXTENSION_ID || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  const ids = configured.length ? configured : [DEFAULT_EXTENSION_ID];
  return ids.map((id) => `chrome-extension://${id}`);
}

export function isAllowedExtensionOrigin(origin) {
  if (!origin) return false;
  return getAllowedExtensionOrigins().includes(origin);
}

export function tokensMatch(provided, expected = ensureSharedToken()) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !provided) return false;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

export function maskToken(token) {
  if (!token) return '(none)';
  return `${String(token).slice(0, 4)}${'*'.repeat(8)}`;
}

export function extractWsToken(req) {
  const header = req.headers['x-bridge-token'];
  if (typeof header === 'string' && header) return header;
  const protocols = String(req.headers['sec-websocket-protocol'] || '')
    .split(',')
    .map((p) => p.trim());
  for (const proto of protocols) {
    if (proto.startsWith(AUTH_TOKEN_PREFIX)) {
      return Buffer.from(proto.slice(AUTH_TOKEN_PREFIX.length), 'base64url').toString('utf8');
    }
  }
  return '';
}

export function isAllowedHost(hostHeader, port) {
  if (typeof hostHeader !== 'string' || !hostHeader) return false;
  const host = hostHeader.toLowerCase();
  return ['127.0.0.1', 'localhost', '[::1]'].some((name) => host === `${name}:${port}` || (port === 80 && host === name));
}

export function isLoopbackAddress(remoteAddr) {
  return remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1';
}

export function extractHttpToken(req) {
  const header = req.headers['x-bridge-token'];
  if (typeof header === 'string' && header) return header;
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && /^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '');
  return '';
}
