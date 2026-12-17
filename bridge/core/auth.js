import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const TOKEN_FILE = path.resolve(__dirname, '..', 'secret.token');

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
  if (whoamiName && principalsMatch(principal, whoamiName)) return true;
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
const TOKEN_LOCK_WAIT_MS = 5000;
const TOKEN_LOCK_STALE_MS = 5000;
const TOKEN_LOCK_POLL_MS = 10;
const TOKEN_TEMP_STALE_MS = 10 * 60 * 1000;
const RETRYABLE_READ_ERRORS = new Set(['EACCES', 'EBUSY', 'EPERM']);
const LINK_UNSUPPORTED_ERRORS = new Set(['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EMLINK', 'EXDEV', 'EINVAL']);
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function generateToken() {
  return 'agy-' + crypto.randomBytes(24).toString('hex');
}

function secureTokenFile(file, restrict) {
  try {
    return restrict(file) === true;
  } catch {
    return false;
  }
}

function warnUnsecuredToken() {
  console.warn('Could not secure bridge/secret.token. Recovery: remove extra ACEs or delete the file and restart.');
}

function warnUnpersistedToken() {
  console.warn('Could not write bridge/secret.token. The bridge keeps an in-memory token; MCP clients that read the file will not authenticate until the file can be written and the bridge restarts.');
}

function warnUnreadableToken() {
  console.warn('Could not read bridge/secret.token. The bridge keeps an in-memory token; MCP clients that read the file will not authenticate until the file can be read and the bridge restarts.');
}

function warnUnrepairedToken() {
  console.warn('bridge/secret.token held no usable token and another process kept it busy. Recovery: delete the file and restart the bridge.');
}

function removeFileQuietly(file) {
  try {
    fs.unlinkSync(file);
  } catch {
  }
}

export function readSharedToken(file, { retry = true, retryMissing = false } = {}) {
  const maxAttempts = retry ? TOKEN_RETRY_ATTEMPTS : 1;
  let pendingError = null;
  let wasMissing = false;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const saved = fs.readFileSync(file, 'utf8').trim();
      if (saved.length >= TOKEN_MIN_LENGTH) return { state: 'valid', token: saved };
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
    if (attempt + 1 < maxAttempts) sleepSync(TOKEN_RETRY_DELAY_MS);
  }
  if (wasMissing) return { state: 'missing' };
  if (pendingError) {
    console.warn('Could not read saved secret.token file:', pendingError.message);
    return { state: 'error' };
  }
  return { state: 'short' };
}

function useExistingToken(file, token, restrict) {
  if (!secureTokenFile(file, restrict)) {
    warnUnsecuredToken();
    return generateToken();
  }
  return token;
}

function finalizeNewToken(file, token, restrict) {
  if (!secureTokenFile(file, restrict)) {
    try {
      if (tokensMatch(fs.readFileSync(file, 'utf8').trim(), token)) fs.unlinkSync(file);
    } catch {
    }
    warnUnsecuredToken();
    return generateToken();
  }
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
    if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue;
    const target = path.join(dir, name);
    try {
      if (Date.now() - fs.statSync(target).mtimeMs < TOKEN_TEMP_STALE_MS) continue;
      fs.unlinkSync(target);
    } catch {
    }
  }
}

function createRestrictedTokenTemp(file, token, restrict) {
  const tmp = tempTokenPath(file);
  try {
    fs.writeFileSync(tmp, '', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  } catch (err) {
    console.warn('Could not persist secret.token file:', err.message);
    return { status: 'failed' };
  }
  if (!secureTokenFile(tmp, restrict)) {
    removeFileQuietly(tmp);
    return { status: 'unsecured' };
  }
  try {
    fs.writeFileSync(tmp, token, { encoding: 'utf8', mode: 0o600 });
  } catch (err) {
    removeFileQuietly(tmp);
    console.warn('Could not persist secret.token file:', err.message);
    return { status: 'failed' };
  }
  return { status: 'ready', path: tmp };
}

function createTokenFileExclusively(file, token, restrict) {
  try {
    fs.writeFileSync(file, '', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  } catch (err) {
    if (err?.code === 'EEXIST') return 'exists';
    console.warn('Could not persist secret.token file:', err.message);
    return 'failed';
  }
  if (!secureTokenFile(file, restrict)) {
    removeFileQuietly(file);
    return 'unsecured';
  }
  try {
    fs.writeFileSync(file, token, { encoding: 'utf8', mode: 0o600 });
    return 'created';
  } catch (err) {
    removeFileQuietly(file);
    console.warn('Could not persist secret.token file:', err.message);
    return 'failed';
  }
}

function createTokenFileExclusivelyLocked(file, token, restrict) {
  const lock = acquireTokenLock(file);
  if (!lock.release) return lock.busy ? 'exists' : 'failed';
  try {
    return createTokenFileExclusively(file, token, restrict);
  } finally {
    lock.release();
  }
}

function publishTokenFile(file, token, restrict) {
  removeStaleTokenTemps(file);
  const temp = createRestrictedTokenTemp(file, token, restrict);
  if (temp.status !== 'ready') return temp.status;
  let linked;
  try {
    fs.linkSync(temp.path, file);
    linked = 'created';
  } catch (err) {
    if (err?.code === 'EEXIST') linked = 'exists';
    else if (!LINK_UNSUPPORTED_ERRORS.has(err?.code)) {
      console.warn('Could not persist secret.token file:', err.message);
      linked = 'failed';
    }
  } finally {
    removeFileQuietly(temp.path);
  }
  return linked ?? createTokenFileExclusivelyLocked(file, token, restrict);
}

function replaceTokenFile(file, token, restrict) {
  const temp = createRestrictedTokenTemp(file, token, restrict);
  if (temp.status !== 'ready') return temp.status;
  try {
    try {
      fs.linkSync(temp.path, file);
      return 'created';
    } catch (err) {
      if (err?.code === 'EEXIST') {
        if (readSharedToken(file, { retry: false }).state === 'valid') return 'exists';
      } else if (!LINK_UNSUPPORTED_ERRORS.has(err?.code)) {
        console.warn('Could not persist secret.token file:', err.message);
        return 'failed';
      }
    }

    try {
      fs.renameSync(temp.path, file);
      return 'created';
    } catch {
      if (readSharedToken(file, { retry: false }).state === 'valid') return 'exists';
      removeFileQuietly(file);
      try {
        fs.linkSync(temp.path, file);
        return 'created';
      } catch (err) {
        if (err?.code === 'EEXIST') return 'exists';
        console.warn('Could not persist secret.token file:', err.message);
        return 'failed';
      }
    }
  } finally {
    removeFileQuietly(temp.path);
  }
}

function isStaleTokenLock(lockPath) {
  try {
    return Date.now() - fs.statSync(lockPath).mtimeMs > TOKEN_LOCK_STALE_MS;
  } catch {
    return true;
  }
}

function createTokenLock(lockPath) {
  try {
    fs.writeFileSync(lockPath, JSON.stringify({ host: os.hostname(), pid: process.pid }), { encoding: 'utf8', flag: 'wx' });
    return 'created';
  } catch (err) {
    if (err?.code === 'EEXIST') return 'exists';
    console.warn('Could not lock secret.token for repair:', err.message);
    return 'failed';
  }
}

function readTokenLockOwner(lockPath) {
  try {
    const owner = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    return { host: String(owner?.host ?? ''), pid: Number(owner?.pid) };
  } catch {
    return null;
  }
}

function tokenLockIsAbandoned(lockPath) {
  const owner = readTokenLockOwner(lockPath);
  if (!owner || owner.host !== os.hostname() || !Number.isInteger(owner.pid) || owner.pid <= 0) {
    return isStaleTokenLock(lockPath);
  }
  if (owner.pid === process.pid) return true;
  try {
    process.kill(owner.pid, 0);
    return false;
  } catch (err) {
    return err?.code !== 'EPERM';
  }
}

function acquireTokenLock(file) {
  const lockPath = `${file}.lock`;
  const deadline = Date.now() + TOKEN_LOCK_WAIT_MS;
  for (;;) {
    const created = createTokenLock(lockPath);
    if (created === 'created') return { release: () => removeFileQuietly(lockPath) };
    if (created === 'failed') return { failed: true };
    if (tokenLockIsAbandoned(lockPath)) {
      removeFileQuietly(lockPath);
      const retried = createTokenLock(lockPath);
      if (retried === 'created') return { release: () => removeFileQuietly(lockPath) };
      if (retried === 'failed') return { failed: true };
    }
    if (Date.now() >= deadline) return { busy: true };
    sleepSync(TOKEN_LOCK_POLL_MS);
  }
}

function adoptOrRepairTokenFile(file, token, restrict) {
  const raced = readSharedToken(file, { retry: false });
  if (raced.state === 'valid') return useExistingToken(file, raced.token, restrict);

  const lock = acquireTokenLock(file);
  if (!lock.release) {
    const settled = readSharedToken(file);
    if (settled.state === 'valid') return useExistingToken(file, settled.token, restrict);
    if (lock.busy) warnUnrepairedToken();
    else warnUnpersistedToken();
    return token;
  }
  try {
    const current = readSharedToken(file, { retry: false });
    if (current.state === 'valid') return useExistingToken(file, current.token, restrict);
    if (current.state === 'error') {
      warnUnreadableToken();
      return token;
    }
    const replaced = replaceTokenFile(file, token, restrict);
    if (replaced === 'created') return finalizeNewToken(file, token, restrict);
    if (replaced === 'unsecured') {
      warnUnsecuredToken();
      return token;
    }
    const after = readSharedToken(file);
    if (after.state === 'valid') return useExistingToken(file, after.token, restrict);
    warnUnpersistedToken();
    return token;
  } finally {
    lock.release();
  }
}

export function loadSharedToken(file, options = {}) {
  const restrict = options.restrict || restrictTokenFile;
  const existing = readSharedToken(file);

  if (existing.state === 'valid') return useExistingToken(file, existing.token, restrict);
  if (existing.state === 'error') {
    warnUnreadableToken();
    return generateToken();
  }

  const token = generateToken();
  const published = publishTokenFile(file, token, restrict);
  if (published === 'created') return finalizeNewToken(file, token, restrict);
  if (published === 'unsecured') {
    warnUnsecuredToken();
    return token;
  }
  if (published === 'failed') {
    warnUnpersistedToken();
    return token;
  }
  return adoptOrRepairTokenFile(file, token, restrict);
}

export function getOrCreateSharedToken() {
  if (process.env.AGY_BRIDGE_TOKEN) {
    return process.env.AGY_BRIDGE_TOKEN.trim();
  }
  return loadSharedToken(TOKEN_FILE);
}

export function restrictTokenFile(file) {
  try {
    if (process.platform !== 'win32') {
      if ((fs.statSync(file).mode & 0o077) !== 0) fs.chmodSync(file, 0o600);
      return (fs.statSync(file).mode & 0o077) === 0;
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
  return ['127.0.0.1', 'localhost', '[::1]'].some((name) => host === `${name}:${port}`);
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
