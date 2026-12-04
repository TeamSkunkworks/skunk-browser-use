import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { spawnSync } from 'child_process';

const UNSAFE_CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const DEV_LOG_MAX_BYTES_DEFAULT = 20 * 1024 * 1024;
const SEEN_PREAMBLES_LIMIT = 500;
const SAFE_TYPE = /^[a-z][a-z0-9_]{0,63}$/;
const SAFE_ID = /^[A-Za-z0-9._:-]{1,80}$/;
const SAFE_LABEL = /^[A-Za-z0-9._:+-]{1,80}$/;
const ACTION_NAME = /^[a-z_]{1,40}$/;
const MODIFIER_NAMES = new Set(['alt', 'option', 'ctrl', 'control', 'meta', 'cmd', 'command', 'win', 'shift']);
const ACTION_INT_FIELDS = ['ref', 'toRef', 'tabId', 'x', 'y', 'toX', 'toY', 'amount', 'timeoutMs', 'maxLength', 'maxRows', 'maxBytes'];
const ACTION_BOOL_FIELDS = ['press_enter', 'append', 'accept', 'checked'];
const USAGE_FIELDS = ['inputTokens', 'outputTokens', 'thinkingTokens', 'cacheReadTokens', 'totalTokens'];
const TIMING_FIELDS = ['queueMs', 'sessionMs', 'modelMs', 'startupMs'];
const EXACT_ERROR_TYPES = new Map([
  ['operation aborted by user', 'aborted'],
  ['작업이 중지되었습니다.', 'aborted'],
  ['질의가 일시정지되었습니다.', 'paused'],
  ['이전 cli 프로세스가 아직 종료되지 않았습니다. 잠시 후 다시 이어서 실행하세요.', 'previous_process_pending'],
  ['토큰 예산에 도달했습니다.', 'budget'],
  ['error', 'model_error'],
  ['timeout', 'timeout'],
  ['failed', 'model_error'],
]);
const KNOWN_ERROR_TYPES = new Set([
  ...EXACT_ERROR_TYPES.values(),
  'invalid_action',
  'no_action',
  'invalid_json',
  'action_not_allowed',
  'action_args',
  'missing_action',
  'batch_invalid',
  'plan_invalid',
  'agy_session_ended',
  'agy_session_aborted',
  'agy_session_timeout',
  'agy_screen_unsupported',
  'agy_screen_limit',
  'agy_screen_too_large',
  'agent_not_logged_in',
  'agent_previous_process_pending',
  'agent_request_failed',
]);
const SDDL_ALIAS_SIDS = new Map([
  ['SY', 'S-1-5-18'],
  ['WD', 'S-1-1-0'],
  ['BA', 'S-1-5-32-544'],
  ['BU', 'S-1-5-32-545'],
  ['BG', 'S-1-5-32-546'],
  ['AU', 'S-1-5-11'],
  ['CO', 'S-1-3-0'],
  ['CG', 'S-1-3-1'],
  ['OW', 'S-1-3-4'],
  ['IU', 'S-1-5-4'],
  ['AN', 'S-1-5-7'],
  ['ED', 'S-1-5-9'],
  ['NU', 'S-1-5-2'],
  ['SU', 'S-1-5-6'],
  ['RC', 'S-1-5-12'],
  ['AC', 'S-1-15-2-1'],
]);
const PACKAGE_JSON = new URL('../package.json', import.meta.url);
const MANIFEST_JSON = new URL('../extension/manifest.json', import.meta.url);

const seenPreambles = new Set();
const restrictedPaths = new Map();
let restrictOverride = null;
let ownerSidOverride = null;
let ownerUidOverride = null;
let writeWarningLogged = false;
let permissionWarningLogged = false;
let rawPathWarned = false;
let cachedVersions;
let cachedUserSid = '';

export function isDevMode(env = process.env) {
  return /^(1|true)$/i.test(String(env.AGY_BRIDGE_DEV || '').trim());
}

export function isDevRawMode(env = process.env) {
  return /^(1|true)$/i.test(String(env.AGY_BRIDGE_DEV_RAW || '').trim());
}

export function devLogFilePath(env = process.env) {
  return String(env.AGY_BRIDGE_DEV_LOG || '').trim();
}

export function devLogRawFilePath(env = process.env) {
  if (!isDevRawMode(env)) return '';
  const support = devLogFilePath(env);
  const configured = String(env.AGY_BRIDGE_DEV_RAW_LOG || '').trim();
  const requested = configured || (support ? defaultRawSibling(support) : '');
  if (!requested) return '';
  if (!support || !sameSupportLogFile(requested, support)) return requested;
  const sibling = defaultRawSibling(support);
  if (!sibling || sameSupportLogFile(sibling, support)) return '';
  return sibling;
}

export function devLogMaxBytes(env = process.env) {
  const configured = Number.parseInt(env.AGY_BRIDGE_DEV_LOG_MAX_BYTES || '', 10);
  return Number.isSafeInteger(configured) && configured > 0 ? configured : DEV_LOG_MAX_BYTES_DEFAULT;
}

function defaultRawSibling(supportPath) {
  return supportPath.toLowerCase().endsWith('.jsonl')
    ? `${supportPath.slice(0, -'.jsonl'.length)}.raw.jsonl`
    : `${supportPath}.raw.jsonl`;
}

function rotateDevLogIfNeeded(resolvedPath, incomingBytes, maxBytes, restrict) {
  let stats;
  try {
    stats = fs.statSync(resolvedPath);
  } catch {
    return true;
  }
  if (restrict && !stats.isFile()) return false;
  if (stats.size + incomingBytes <= maxBytes) return true;
  const rotated = `${resolvedPath}.1`;
  fs.renameSync(resolvedPath, rotated);
  restrictedPaths.delete(resolvedPath);
  if (!restrict || ensureOwnerOnly(rotated)) return true;
  restoreUnrestrictedRotation(resolvedPath, rotated);
  return false;
}

function restoreUnrestrictedRotation(resolvedPath, rotated) {
  try {
    if (!fs.existsSync(resolvedPath)) {
      fs.renameSync(rotated, resolvedPath);
      return;
    }
  } catch {
  }
  try {
    if (fs.existsSync(rotated)) fs.unlinkSync(rotated);
  } catch {
  }
}

function rememberPreamble(hash) {
  if (seenPreambles.size >= SEEN_PREAMBLES_LIMIT) seenPreambles.delete(seenPreambles.values().next().value);
  seenPreambles.add(hash);
}

export function resetDevLog() {
  seenPreambles.clear();
  restrictedPaths.clear();
  writeWarningLogged = false;
  permissionWarningLogged = false;
  rawPathWarned = false;
  restrictOverride = null;
  ownerSidOverride = null;
  ownerUidOverride = null;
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

export function printableText(text) {
  return String(text)
    .split(/\r?\n/)
    .map((line) => line.replace(UNSAFE_CONTROL_CHARS, (ch) => `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`))
    .join('\n');
}

function safeType(value) {
  const text = String(value ?? '').trim().toLowerCase();
  return SAFE_TYPE.test(text) ? text : '';
}

function knownErrorType(value) {
  const text = safeType(value);
  return KNOWN_ERROR_TYPES.has(text) ? text : '';
}

export function classifySupportError(text) {
  const line = String(text ?? '').split(/\r?\n/, 1)[0].trim();
  if (!line || line.length > 500) return '';
  const folded = line.toLowerCase();
  if (EXACT_ERROR_TYPES.has(line)) return EXACT_ERROR_TYPES.get(line);
  if (EXACT_ERROR_TYPES.has(folded)) return EXACT_ERROR_TYPES.get(folded);
  if (/^failed to get valid action from [a-z0-9_-]+ after 3 attempts\b/i.test(line)) return 'invalid_action';
  if (/^no action in [a-z0-9_-]+ result$/i.test(line)) return 'no_action';
  if (/^no json object found in response:/i.test(line)) return 'invalid_json';
  if (/^action "[^"\n]{1,80}" is not allowed\b/i.test(line)) return 'action_not_allowed';
  if (/^action "[^"\n]{1,80}" needs\b/i.test(line)) return 'action_args';
  if (/^missing "action" string field\b/i.test(line)) return 'missing_action';
  if (/^action must be a single json object\b/i.test(line)) return 'invalid_action';
  if (/^batch needs\b/i.test(line) || /^batch allows at most\b/i.test(line) || /^batch action \d+\b/i.test(line)) return 'batch_invalid';
  if (/^plan must be\b/i.test(line) || /^plan needs\b/i.test(line)) return 'plan_invalid';
  return '';
}

export function supportErrorType(error) {
  if (error && typeof error === 'object') {
    if (error.budgetExhausted === true) return 'budget';
    const code = knownErrorType(error.code);
    if (code) return code;
    if (error.name === 'AbortError') return 'aborted';
  }
  const message = typeof error === 'string' ? error : error?.message;
  return classifySupportError(message) || 'unclassified';
}

function resolveErrorType(context, body) {
  const explicit = knownErrorType(context.errorType);
  if (explicit) return explicit;
  const reason = context.data && typeof context.data === 'object' && typeof context.data.reason === 'string'
    ? context.data.reason
    : '';
  return classifySupportError(reason) || classifySupportError(body) || 'unclassified';
}

function readVersion(url) {
  try {
    const parsed = JSON.parse(fs.readFileSync(url, 'utf8'));
    return typeof parsed.version === 'string' && parsed.version.length <= 40 ? parsed.version : null;
  } catch {
    return null;
  }
}

function logVersions() {
  if (!cachedVersions) {
    cachedVersions = {
      bridge: readVersion(PACKAGE_JSON),
      extension: readVersion(MANIFEST_JSON),
      node: process.version,
    };
  }
  return cachedVersions;
}

function supportId(value) {
  const text = String(value ?? '');
  return SAFE_ID.test(text) ? text : null;
}

function supportLabel(value) {
  if (value === null) return null;
  if (typeof value !== 'string' || !SAFE_LABEL.test(value)) return undefined;
  return value;
}

function supportNumbers(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out = {};
  for (const key of keys) {
    if (typeof value[key] === 'number' && Number.isFinite(value[key])) out[key] = value[key];
  }
  return Object.keys(out).length ? out : undefined;
}

function supportUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 2000) return '';
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return '';
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) return '';
  const url = `${parsed.origin}${parsed.pathname}`;
  if (!url || url.length > 300 || /[?#@]/.test(url)) return '';
  return url;
}

function supportAction(value, depth = 0) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || depth > 3) return undefined;
  const name = typeof value.action === 'string' ? value.action.trim().toLowerCase() : '';
  if (!ACTION_NAME.test(name)) return undefined;
  const out = { action: name };
  for (const key of ACTION_INT_FIELDS) {
    if (Number.isInteger(value[key])) out[key] = value[key];
  }
  for (const key of ACTION_BOOL_FIELDS) {
    if (typeof value[key] === 'boolean') out[key] = value[key];
  }
  if (['down', 'up', 'left', 'right'].includes(value.direction)) out.direction = value.direction;
  if (['csv', 'tsv', 'json', 'md'].includes(value.format)) out.format = value.format;
  if (value.source === 'extract_table' || value.source === 'read') out.source = value.source;
  if (Array.isArray(value.modifiers)) {
    const modifiers = [...new Set(value.modifiers
      .map((item) => String(item || '').toLowerCase().trim())
      .filter((item) => MODIFIER_NAMES.has(item)))];
    if (modifiers.length) out.modifiers = modifiers;
  }
  const url = supportUrl(value.url);
  if (url) out.url = url;
  if (name === 'batch' && Array.isArray(value.actions)) {
    const actions = value.actions.slice(0, 20).map((item) => supportAction(item, depth + 1)).filter(Boolean);
    if (actions.length) out.actions = actions;
  }
  return out;
}

function supportQueryData(kind, data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const out = {};
  if (kind === 'query.start' && ['plan', 'action', 'correction'].includes(data.phase)) out.phase = data.phase;
  if (kind === 'query.attempt') {
    if (Number.isInteger(data.revives) && data.revives >= 0 && data.revives < 1000) out.revives = data.revives;
    if (typeof data.success === 'boolean') out.success = data.success;
  }
  if (kind === 'query.result') {
    if (typeof data.success === 'boolean') out.success = data.success;
    if (typeof data.done === 'boolean') out.done = data.done;
  }
  return Object.keys(out).length ? out : undefined;
}

function copyLabel(entry, key, value) {
  if (value === undefined) return;
  const label = supportLabel(value);
  if (label !== undefined) entry[key] = label;
}

function supportEntry(base, context, body) {
  const entry = {
    ...base,
    versions: logVersions(),
  };
  copyLabel(entry, 'model', context.model);
  copyLabel(entry, 'effort', context.effort);
  copyLabel(entry, 'scope', context.scope);
  const usage = supportNumbers(context.usage, USAGE_FIELDS);
  if (usage) {
    if (context.usage?.incomplete === true) usage.incomplete = true;
    entry.usage = usage;
  } else if (context.usage?.incomplete === true) {
    entry.usage = { incomplete: true };
  }
  const timings = supportNumbers(context.timings, TIMING_FIELDS);
  if (timings) entry.timings = timings;
  if (typeof context.tokens === 'number' && Number.isFinite(context.tokens)) entry.tokens = context.tokens;
  if (typeof context.streamed === 'boolean') entry.streamed = context.streamed;
  if (typeof context.aborted === 'boolean') entry.aborted = context.aborted;
  if (entry.kind === 'action') {
    const data = supportAction(context.data);
    if (data) entry.data = data;
  } else if (entry.kind === 'query.start' || entry.kind === 'query.attempt' || entry.kind === 'query.result') {
    const data = supportQueryData(entry.kind, context.data);
    if (data) entry.data = data;
  } else if (entry.kind === 'error' || entry.kind === 'rejected') {
    entry.errorType = resolveErrorType(context, body);
  }
  return entry;
}

function warnOnce(flag, message) {
  if (flag.logged) return;
  flag.logged = true;
  console.warn(message);
}

const writeWarning = { logged: false };
const permissionWarning = { logged: false };

function syncWarningFlags() {
  writeWarning.logged = writeWarningLogged;
  permissionWarning.logged = permissionWarningLogged;
}

function rememberWarningFlags() {
  writeWarningLogged = writeWarning.logged;
  permissionWarningLogged = permissionWarning.logged;
}

function foldPath(file) {
  const resolved = path.resolve(file);
  if (process.platform !== 'win32') return resolved;
  return stripWinExtended(resolved).toLocaleLowerCase('en-US');
}

function stripWinExtended(file) {
  if (file.startsWith('\\\\?\\UNC\\')) return `\\\\${file.slice(8)}`;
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
    if (!stat.isSymbolicLink()) return current;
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

function fileIdentityFromStats(stats) {
  if (stats.ino === 0n) return null;
  return `${stats.dev}:${stats.ino}`;
}

function fileIdentity(file) {
  try {
    return fileIdentityFromStats(fs.statSync(file, { bigint: true }));
  } catch {
    return null;
  }
}

function sameFile(a, b) {
  if (!a || !b) return false;
  if (canonicalPath(a) === canonicalPath(b)) return true;
  const left = fileIdentity(a);
  const right = fileIdentity(b);
  return Boolean(left && right && left === right);
}

function sameSupportLogFile(file, supportPath) {
  return sameFile(file, supportPath) || sameFile(file, `${supportPath}.1`);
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

function cachedRestrictionMatches(resolvedPath, identity) {
  const cached = restrictedPaths.get(resolvedPath);
  if (!cached) return false;
  if (identity && identity === cached) return true;
  restrictedPaths.delete(resolvedPath);
  return false;
}

function rememberRestriction(resolvedPath, identity) {
  if (identity) restrictedPaths.set(resolvedPath, identity);
}

function currentUserSid() {
  if (cachedUserSid) return cachedUserSid;
  const result = spawnSync('whoami', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true });
  const sid = /S-1-[0-9-]+/.exec(result.stdout || '')?.[0];
  if (result.status !== 0 || !sid) throw new Error((result.stderr || result.stdout || 'whoami failed').trim());
  cachedUserSid = sid;
  return sid;
}

function fileOwnerSid(file) {
  if (ownerSidOverride) return ownerSidOverride(file);
  const owner = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference = 'Stop'; try { ([System.IO.File]::GetAccessControl($env:AGY_BRIDGE_DEV_LOG_OWNER_PATH)).GetOwner([System.Security.Principal.SecurityIdentifier]).Value } catch { [Console]::Error.WriteLine($_); exit 1 }"], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, AGY_BRIDGE_DEV_LOG_OWNER_PATH: file },
  });
  const sid = String(owner.stdout || '').trim();
  if (owner.status !== 0 || !/^S-1-[0-9-]+$/i.test(sid)) {
    throw new Error((owner.stderr || owner.stdout || owner.error?.message || 'Unable to determine dev log owner').trim());
  }
  return sid;
}

function listAcePrincipals(file) {
  const listed = spawnSync('icacls', [file], { encoding: 'utf8', windowsHide: true });
  if (listed.status !== 0) throw new Error((listed.stderr || listed.stdout || 'icacls failed').trim());
  const lines = String(listed.stdout || '').split(/\r?\n/);
  const prefix = `${file} `;
  if (!lines[0]?.startsWith(prefix)) throw new Error('unexpected icacls listing');
  const rows = [lines[0].slice(prefix.length)];
  for (const line of lines.slice(1)) {
    if (/^\s+\S/.test(line)) rows.push(line.trim());
    else break;
  }
  return rows.map((row) => {
    const split = row.lastIndexOf(':(');
    if (split <= 0) throw new Error('unexpected icacls ACE');
    return row.slice(0, split);
  });
}

function isAllowedPrincipal(principal, username, userSid) {
  const key = principal.toLowerCase();
  const user = username.toLowerCase();
  return key === 'system'
    || key === 'nt authority\\system'
    || key === 's-1-5-18'
    || key === userSid.toLowerCase()
    || key === user
    || key.endsWith(`\\${user}`);
}

function readDaclSddl(file) {
  const aclFile = path.join(os.tmpdir(), `agy-dev-log-acl-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
  try {
    const saved = spawnSync('icacls', [file, '/save', aclFile, '/Q'], { encoding: 'utf8', windowsHide: true });
    if (saved.status !== 0 || !fs.existsSync(aclFile)) {
      throw new Error((saved.stderr || saved.stdout || 'icacls /save failed').trim());
    }
    const text = fs.readFileSync(aclFile, 'utf16le').replace(/^\uFEFF/, '');
    const sddl = text.split(/\r?\n/).map((line) => line.trim()).find((line) => /^D:[A-Z]*\(/.test(line));
    if (!sddl) throw new Error('icacls /save did not include a DACL');
    return sddl;
  } finally {
    try {
      fs.rmSync(aclFile, { force: true });
    } catch {
    }
  }
}

function daclAces(sddl) {
  return [...sddl.matchAll(/\(([A-Z]+);([^;]*);([^;]*);[^;]*;[^;]*;([^)]+)\)/g)].map((match) => ({
    type: match[1],
    flags: match[2],
    rights: match[3],
    trustee: match[4].toUpperCase(),
  }));
}

function isAllowedTrustee(trustee, userSid) {
  return trustee === 'SY' || trustee === 'S-1-5-18' || trustee === userSid.toUpperCase();
}

function foreignTrustees(sddl, userSid) {
  return [...new Set(daclAces(sddl).map((ace) => ace.trustee).filter((trustee) => !isAllowedTrustee(trustee, userSid)))];
}

function assertOwnerAcl(sddl, userSid) {
  const header = /^D:([^()]*)/.exec(sddl);
  if (!header || !header[1].includes('P')) throw new Error('dev log ACL is not protected');
  const aces = daclAces(sddl);
  if (!aces.length) throw new Error('dev log ACL is empty');
  const user = userSid.toUpperCase();
  let userAllow = false;
  let systemAllow = false;
  for (const ace of aces) {
    if (ace.flags.includes('ID')) throw new Error('dev log ACL kept an inherited ACE');
    if (!isAllowedTrustee(ace.trustee, userSid)) throw new Error(`dev log ACL kept ${ace.trustee}`);
    if (ace.type !== 'A') continue;
    if (ace.trustee === user && ace.rights.toUpperCase() === 'FA') userAllow = true;
    if ((ace.trustee === 'SY' || ace.trustee === 'S-1-5-18') && ace.rights.toUpperCase() === 'FA') systemAllow = true;
  }
  if (!userAllow || !systemAllow) throw new Error('dev log ACL does not grant the current user and SYSTEM');
}

function removeAce(file, target) {
  spawnSync('icacls', [file, '/remove', target, '/Q'], { encoding: 'utf8', windowsHide: true });
}

function restrictWindows(file) {
  const username = os.userInfo().username;
  const userSid = currentUserSid();
  if (fileOwnerSid(file).toUpperCase() !== userSid.toUpperCase()) {
    throw new Error('dev log is not owned by the current user');
  }
  const granted = spawnSync('icacls', [file, '/inheritance:r', '/grant:r', `${username}:F`, '/grant:r', '*S-1-5-18:F', '/Q'], { encoding: 'utf8', windowsHide: true });
  if (granted.status !== 0) throw new Error((granted.stderr || granted.stdout || 'icacls failed').trim());
  for (const principal of listAcePrincipals(file)) {
    if (!isAllowedPrincipal(principal, username, userSid)) {
      removeAce(file, /^S-1-/i.test(principal) ? `*${principal}` : principal);
    }
  }
  for (const trustee of foreignTrustees(readDaclSddl(file), userSid)) {
    const sid = trustee.startsWith('S-1-') ? trustee : SDDL_ALIAS_SIDS.get(trustee);
    if (sid) removeAce(file, `*${sid}`);
  }
  assertOwnerAcl(readDaclSddl(file), userSid);
}

function fileOwnerUid(file, fd) {
  return ownerUidOverride ? ownerUidOverride(file) : fs.fstatSync(fd).uid;
}

function restrictToOwner(resolvedPath, fd, identity) {
  if (restrictOverride) restrictOverride(resolvedPath);
  const stats = assertRegularFile(fd);
  if (process.platform !== 'win32') {
    const currentUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    if (currentUid !== undefined && fileOwnerUid(resolvedPath, fd) !== currentUid) {
      throw new Error('dev log is not owned by the current user');
    }
    if ((stats.mode & 0o077) !== 0) fs.fchmodSync(fd, 0o600);
    if ((fs.fstatSync(fd).mode & 0o077) !== 0) {
      throw new Error('dev log permissions remained broader than 0600');
    }
    return;
  }
  if (!identity || fileIdentity(resolvedPath) !== identity) {
    throw new Error('dev log path changed during permission check');
  }
  restrictWindows(resolvedPath);
  if (fileIdentity(resolvedPath) !== identity) {
    throw new Error('dev log path changed during permission check');
  }
}

function assertRegularFile(fd) {
  const stats = fs.fstatSync(fd);
  if (!stats.isFile()) throw new Error('dev log is not a regular file');
  return stats;
}

function openRestrictedLog(resolvedPath) {
  const flags = fs.constants.O_WRONLY
    | fs.constants.O_APPEND
    | fs.constants.O_CREAT
    | (fs.constants.O_NOFOLLOW ?? 0)
    | (fs.constants.O_NONBLOCK ?? 0);
  return fs.openSync(resolvedPath, flags, 0o600);
}

function ensureOwnerOnly(resolvedPath, fd) {
  let ownedFd = false;
  try {
    if (fd === undefined) {
      fd = openRestrictedLog(resolvedPath);
      ownedFd = true;
    }
    assertRegularFile(fd);
    const identity = fileIdentityFromStats(fs.fstatSync(fd, { bigint: true }));
    if (process.platform === 'win32' && cachedRestrictionMatches(resolvedPath, identity)) return true;
    restrictToOwner(resolvedPath, fd, identity);
    if (process.platform === 'win32') rememberRestriction(resolvedPath, identity);
    return true;
  } catch (err) {
    syncWarningFlags();
    warnOnce(permissionWarning, `[Bridge][dev] Failed to restrict dev log permissions at ${resolvedPath}: ${err?.message || err}`);
    rememberWarningFlags();
    return false;
  } finally {
    if (ownedFd) fs.closeSync(fd);
  }
}

function appendLine(resolvedPath, serialized, restrict, supportPath) {
  const fd = restrict
    ? openRestrictedLog(resolvedPath)
    : fs.openSync(resolvedPath, 'a', 0o644);
  try {
    if (restrict && sameSupportLogHandle(fd, resolvedPath, supportPath)) return;
    if (restrict && !ensureOwnerOnly(resolvedPath, fd)) return;
    if (restrict && sameSupportLogHandle(fd, resolvedPath, supportPath)) return;
    fs.writeSync(fd, serialized);
  } finally {
    fs.closeSync(fd);
  }
}

function noteRawSeparation(env, supportPath, rawPath) {
  if (!isDevRawMode(env) || !supportPath || rawPathWarned) return;
  const configured = String(env.AGY_BRIDGE_DEV_RAW_LOG || '').trim();
  const requested = configured || defaultRawSibling(supportPath);
  const requestedCollides = Boolean(requested) && sameSupportLogFile(requested, supportPath);
  const destinationCollides = Boolean(rawPath) && sameSupportLogFile(rawPath, supportPath);
  if (!requestedCollides && !destinationCollides) return;
  rawPathWarned = true;
  if (rawPath && !destinationCollides) {
    console.warn(`[Bridge][dev] Raw log path matches the support log. Writing raw entries to ${rawPath} instead.`);
    return;
  }
  console.warn('[Bridge][dev] Raw log path matches the support log. Skipping raw log.');
}

function writeEntry(filePath, serialized, restrict, maxBytes, supportPath) {
  const resolvedPath = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  try {
    if (rotateDevLogIfNeeded(resolvedPath, Buffer.byteLength(serialized, 'utf8'), maxBytes, restrict) === false) return;
  } catch (err) {
    syncWarningFlags();
    warnOnce(writeWarning, `[Bridge][dev] Failed to rotate dev log at ${filePath}: ${err?.message || err}`);
    rememberWarningFlags();
  }
  appendLine(resolvedPath, serialized, restrict, supportPath);
}

function inferKind(title) {
  if (typeof title !== 'string') return 'log';
  if (title.startsWith('agy stdin (preamble)')) return 'stdin.preamble';
  if (title.startsWith('agy stdin (observation)')) return 'stdin.observation';
  if (title.startsWith('agy stdin (retry)')) return 'stdin.retry';
  if (title.startsWith('agy stdin (goal)')) return 'stdin.goal';
  if (title.startsWith('agy reasoning')) return 'reasoning';
  if (title.startsWith('agy action')) return 'action';
  if (title.startsWith('agy rejected')) return 'rejected';
  if (title.includes('failed') || title.includes('aborted') || title.includes('error')) return 'error';
  return 'log';
}

function formatTitleFromContext(context) {
  const step = context.step ?? '?';
  const attempt = context.attempt ?? 1;
  switch (context.kind) {
    case 'stdin.preamble':
      return 'agy stdin (preamble)';
    case 'stdin.observation':
      return 'agy stdin (observation)';
    case 'stdin.goal':
      return 'agy stdin (goal)';
    case 'stdin.retry':
      return 'agy stdin (retry)';
    case 'reasoning': {
      const tokens = Number(context.tokens) || 0;
      const suffix = tokens > 0 ? ` (thinking ${tokens} tokens)` : '';
      return context.streamed === false
        ? `agy reasoning not streamed${suffix}`
        : `agy reasoning${suffix}`;
    }
    case 'action':
      return `agy action (step ${step}, attempt ${attempt})`;
    case 'rejected':
      return `agy rejected (step ${step}, attempt ${attempt})`;
    case 'error':
      return `step ${context.aborted ? 'aborted' : 'failed'} (step ${step})`;
    default:
      return context.kind || 'log';
  }
}

export function devLog(titleOrContext, body = '', extraContext, env = process.env) {
  if (!isDevMode(env)) return;

  let title;
  let context;
  if (typeof titleOrContext === 'object' && titleOrContext !== null) {
    context = { ...titleOrContext, ...extraContext };
    title = formatTitleFromContext(context);
  } else {
    title = String(titleOrContext);
    context = extraContext && typeof extraContext === 'object' ? extraContext : {};
  }

  if (context.step === undefined) {
    const stepMatch = title.match(/\bstep\s+(\d+)/i);
    if (stepMatch) context.step = Number(stepMatch[1]);
  }
  if (context.attempt === undefined) {
    const attemptMatch = title.match(/\battempt\s+(\d+)/i);
    if (attemptMatch) context.attempt = Number(attemptMatch[1]);
  }

  const rawText = String(body);
  const text = printableText(rawText);
  const rawMode = isDevRawMode(env);

  if (context.toConsole !== false) {
    const consoleText = rawMode ? text : '';
    console.log(consoleText ? `[Bridge][dev] ${title}\n${consoleText}` : `[Bridge][dev] ${title}`);
  }

  const supportPath = devLogFilePath(env);
  if (!supportPath && !devLogRawFilePath(env)) return;

  const kind = context.kind || inferKind(title);
  const base = {
    ts: new Date().toISOString(),
    runId: supportId(context.runId),
    step: Number.isInteger(Number(context.step)) ? Number(context.step) : null,
    attempt: Number.isInteger(Number(context.attempt)) ? Number(context.attempt) : null,
    kind,
  };
  const requestId = supportId(context.requestId);
  if (requestId) base.requestId = requestId;
  const conversationId = supportId(context.conversationId);
  if (conversationId) base.conversationId = conversationId;
  if (context.backend && context.backend !== 'agy' && supportLabel(context.backend)) base.backend = context.backend;

  let preambleHash = '';
  let preambleOmitted = false;
  if (kind === 'stdin.preamble') {
    preambleHash = crypto.createHash('sha256').update(rawText, 'utf8').digest('hex').slice(0, 16);
    preambleOmitted = seenPreambles.has(preambleHash);
    if (!preambleOmitted) rememberPreamble(preambleHash);
  }

  const rawEntry = { ...base };
  if (kind === 'stdin.preamble') {
    rawEntry.hash = preambleHash;
    rawEntry.length = rawText.length;
    if (preambleOmitted) rawEntry.omitted = true;
    else rawEntry.text = text;
  } else if (context.data == null) {
    rawEntry.text = text;
  }
  if (context.data !== undefined) rawEntry.data = context.data;
  if (kind === 'action' || kind === 'error' || kind === 'query.attempt') {
    for (const key of ['model', 'effort', 'scope', 'usage', 'timings']) {
      if (context[key] !== undefined) rawEntry[key] = context[key];
    }
  }
  if (context.tokens !== undefined) rawEntry.tokens = context.tokens;
  if (context.streamed !== undefined) rawEntry.streamed = context.streamed;
  if (context.aborted !== undefined) rawEntry.aborted = context.aborted;

  const maxBytes = devLogMaxBytes(env);
  if (supportPath) {
    try {
      writeEntry(supportPath, `${JSON.stringify(supportEntry(base, context, rawText))}\n`, false, maxBytes);
    } catch (err) {
      syncWarningFlags();
      warnOnce(writeWarning, `[Bridge][dev] Failed to write dev log to ${supportPath}: ${err?.message || err}`);
      rememberWarningFlags();
    }
  }
  const rawPath = devLogRawFilePath(env);
  noteRawSeparation(env, supportPath, rawPath);
  if (!rawPath || (supportPath && sameSupportLogFile(rawPath, supportPath))) return;
  try {
    writeEntry(rawPath, `${JSON.stringify(rawEntry)}\n`, true, maxBytes, supportPath);
  } catch (err) {
    syncWarningFlags();
    warnOnce(writeWarning, `[Bridge][dev] Failed to write dev log to ${rawPath}: ${err?.message || err}`);
    rememberWarningFlags();
  }
}
