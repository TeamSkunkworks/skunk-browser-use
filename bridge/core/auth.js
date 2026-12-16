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
  runIcacls([file, '/inheritance:r']);
  const extras = [...new Set(
    parseIcaclsEntries(runIcacls([file]), file)
      .map((entry) => entry.principal)
      .filter((principal) => !isAllowedTokenPrincipal(principal, username, whoamiName)),
  )];
  if (extras.length > 0) {
    runIcacls([file, ...extras.flatMap((principal) => ['/remove', principal])]);
  }
  runIcacls([file, '/grant:r', `${grantUser}:F`, '/grant:r', 'SYSTEM:F']);
  if (!windowsTokenAclIsRestricted(file, username, whoamiName)) {
    throw new Error('token file ACL still grants another principal');
  }
  return true;
}

export function loadSharedToken(file, options = {}) {
  const restrict = options.restrict || restrictTokenFile;
  try {
    if (fs.existsSync(file)) {
      const saved = fs.readFileSync(file, 'utf8').trim();
      if (saved.length >= 16) {
        let secured = false;
        try {
          secured = restrict(file) === true;
        } catch {
          secured = false;
        }
        if (!secured) {
          console.warn('Could not secure bridge/secret.token. Recovery: remove extra ACEs or delete the file and restart.');
          return 'agy-' + crypto.randomBytes(24).toString('hex');
        }
        return saved;
      }
    }
  } catch (err) {
    console.warn('Could not read saved secret.token file:', err.message);
  }

  const token = 'agy-' + crypto.randomBytes(24).toString('hex');
  try {
    fs.writeFileSync(file, token, { encoding: 'utf8', mode: 0o600 });
  } catch (err) {
    console.warn('Could not persist secret.token file:', err.message);
    return token;
  }
  let secured = false;
  try {
    secured = restrict(file) === true;
  } catch {
    secured = false;
  }
  if (!secured) {
    try {
      if (tokensMatch(fs.readFileSync(file, 'utf8'), token)) fs.unlinkSync(file);
    } catch {
    }
    console.warn('Could not secure bridge/secret.token. Recovery: remove extra ACEs or delete the file and restart.');
    return 'agy-' + crypto.randomBytes(24).toString('hex');
  }
  return token;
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

export const SHARED_TOKEN = getOrCreateSharedToken();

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

export function tokensMatch(provided, expected = SHARED_TOKEN) {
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
