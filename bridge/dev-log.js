import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { spawnSync } from 'child_process';
import { publicPageUrl } from '../extension/agent/page-tools.js';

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
const PACKAGE_JSON = new URL('../package.json', import.meta.url);
const MANIFEST_JSON = new URL('../extension/manifest.json', import.meta.url);

const seenPreambles = new Set();
const restrictedPaths = new Map();
let restrictOverride = null;
let writeWarningLogged = false;
let permissionWarningLogged = false;
let rawPathWarned = false;
let cachedVersions;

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
  if (!support || !sameFile(requested, support)) return requested;
  const sibling = defaultRawSibling(support);
  if (!sibling || sameFile(sibling, support)) return '';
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
  let size = 0;
  try {
    size = fs.statSync(resolvedPath).size;
  } catch {
    return;
  }
  if (size + incomingBytes <= maxBytes) return;
  const rotated = `${resolvedPath}.1`;
  fs.renameSync(resolvedPath, rotated);
  restrictedPaths.delete(resolvedPath);
  if (restrict) ensureOwnerOnly(rotated);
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
}

export function setDevLogPermissionRestrictorForTests(restrict) {
  restrictOverride = typeof restrict === 'function' ? restrict : null;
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
  if (/^[a-z][a-z0-9_]{0,40}$/i.test(line) && line === line.toUpperCase() && /[A-Z]/.test(line)) return safeType(line);
  return '';
}

export function supportErrorType(error) {
  if (error && typeof error === 'object') {
    if (error.budgetExhausted === true) return 'budget';
    const code = safeType(error.code);
    if (code) return code;
    if (error.name === 'AbortError') return 'aborted';
  }
  const message = typeof error === 'string' ? error : error?.message;
  return classifySupportError(message) || 'unclassified';
}

function resolveErrorType(context, body) {
  const explicit = safeType(context.errorType);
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
  const url = publicPageUrl(value);
  if (!url || url.length > 300 || /[?#]/.test(url) || /^[a-z][a-z\d+.-]*:\/\/[^/?#\s]*@/i.test(url)) return '';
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

function fileIdentity(file) {
  try {
    const stats = fs.statSync(file, { bigint: true });
    if (stats.ino === 0n) return null;
    return `${stats.dev}:${stats.ino}`;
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

function cachedRestrictionMatches(resolvedPath) {
  const cached = restrictedPaths.get(resolvedPath);
  if (!cached) return false;
  const identity = fileIdentity(resolvedPath);
  if (identity && identity === cached) return true;
  restrictedPaths.delete(resolvedPath);
  return false;
}

function rememberRestriction(resolvedPath) {
  const identity = fileIdentity(resolvedPath);
  if (identity) restrictedPaths.set(resolvedPath, identity);
}

function restrictWindows(file) {
  const principals = [...new Set([os.userInfo().username, 'SYSTEM'])];
  const grants = principals.flatMap((principal) => ['/grant:r', `${principal}:F`]);
  const result = spawnSync('icacls', [file, '/inheritance:r', ...grants], { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || 'icacls failed').trim());
}

function restrictToOwner(resolvedPath) {
  if (restrictOverride) restrictOverride(resolvedPath);
  if (process.platform !== 'win32') {
    if ((fs.statSync(resolvedPath).mode & 0o077) !== 0) fs.chmodSync(resolvedPath, 0o600);
    if ((fs.statSync(resolvedPath).mode & 0o077) !== 0) {
      throw new Error('dev log permissions remained broader than 0600');
    }
    return;
  }
  restrictWindows(resolvedPath);
}

function ensureOwnerOnly(resolvedPath) {
  if (process.platform === 'win32' && cachedRestrictionMatches(resolvedPath)) return true;
  let created = false;
  try {
    if (!fs.existsSync(resolvedPath)) {
      const fd = fs.openSync(resolvedPath, 'a', 0o600);
      fs.closeSync(fd);
      created = true;
    }
    restrictToOwner(resolvedPath);
    if (process.platform === 'win32') rememberRestriction(resolvedPath);
    return true;
  } catch (err) {
    if (created) {
      try {
        fs.unlinkSync(resolvedPath);
      } catch {
        created = false;
      }
    }
    syncWarningFlags();
    warnOnce(permissionWarning, `[Bridge][dev] Failed to restrict dev log permissions at ${resolvedPath}: ${err?.message || err}`);
    rememberWarningFlags();
    return false;
  }
}

function appendLine(resolvedPath, serialized, restrict) {
  if (restrict && !ensureOwnerOnly(resolvedPath)) return;
  const fd = fs.openSync(resolvedPath, 'a', restrict ? 0o600 : 0o644);
  try {
    fs.writeSync(fd, serialized);
  } finally {
    fs.closeSync(fd);
  }
}

function noteRawSeparation(env, supportPath, rawPath) {
  if (!isDevRawMode(env) || !supportPath || rawPathWarned) return;
  const configured = String(env.AGY_BRIDGE_DEV_RAW_LOG || '').trim();
  const requested = configured || defaultRawSibling(supportPath);
  const requestedCollides = Boolean(requested) && sameFile(requested, supportPath);
  const destinationCollides = Boolean(rawPath) && sameFile(rawPath, supportPath);
  if (!requestedCollides && !destinationCollides) return;
  rawPathWarned = true;
  if (rawPath && !destinationCollides) {
    console.warn(`[Bridge][dev] Raw log path matches the support log. Writing raw entries to ${rawPath} instead.`);
    return;
  }
  console.warn('[Bridge][dev] Raw log path matches the support log. Skipping raw log.');
}

function writeEntry(filePath, serialized, restrict, maxBytes) {
  const resolvedPath = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  try {
    rotateDevLogIfNeeded(resolvedPath, Buffer.byteLength(serialized, 'utf8'), maxBytes, restrict);
  } catch (err) {
    syncWarningFlags();
    warnOnce(writeWarning, `[Bridge][dev] Failed to rotate dev log at ${filePath}: ${err?.message || err}`);
    rememberWarningFlags();
  }
  appendLine(resolvedPath, serialized, restrict);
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
  if (!rawPath || (supportPath && sameFile(rawPath, supportPath))) return;
  try {
    writeEntry(rawPath, `${JSON.stringify(rawEntry)}\n`, true, maxBytes);
  } catch (err) {
    syncWarningFlags();
    warnOnce(writeWarning, `[Bridge][dev] Failed to write dev log to ${rawPath}: ${err?.message || err}`);
    rememberWarningFlags();
  }
}
