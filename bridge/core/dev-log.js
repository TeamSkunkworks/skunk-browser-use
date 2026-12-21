import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import childProcess from 'child_process';
import { Readable } from 'stream';
import { StringDecoder } from 'string_decoder';
import { bridgeRevision, extensionSourceRevision, MESSAGE_CONTRACT_ID } from '../build-identity.js';
import { supportActionExecution } from '../../extension/shared/action-execution.js';
import { supportPreQueryFailure } from '../../extension/shared/pre-query-failure.js';

const UNSAFE_CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const DEV_LOG_MAX_BYTES_DEFAULT = 20 * 1024 * 1024;
const SEEN_PREAMBLES_LIMIT = 500;
const RAW_WRITE_QUEUE_LIMIT = 32;
const SUPPORT_WRITE_QUEUE_LIMIT = 128;
const SUPPORT_WRITE_QUEUE_MAX_BYTES = 4 * 1024 * 1024;
const SUPPORT_FILE_CHECKS_LIMIT = 128;
const WINDOWS_RAW_STDERR_LIMIT = 8192;
const WINDOWS_RAW_TIMEOUT_MS = 10_000;
const SAFE_TYPE = /^[a-z][a-z0-9_]{0,63}$/;
const SAFE_ID = /^[A-Za-z0-9._:-]{1,80}$/;
const SAFE_LABEL = /^[A-Za-z0-9._:+-]{1,80}$/;
const ACTION_NAME = /^[a-z_]{1,40}$/;
const MODIFIER_NAMES = new Set(['alt', 'option', 'ctrl', 'control', 'meta', 'cmd', 'command', 'win', 'shift']);
const ACTION_INT_FIELDS = ['ref', 'toRef', 'tabId', 'x', 'y', 'toX', 'toY', 'amount', 'timeoutMs', 'maxLength', 'maxRows', 'maxBytes'];
const ACTION_BOOL_FIELDS = ['press_enter', 'append', 'accept', 'checked'];
const USAGE_FIELDS = ['inputTokens', 'uncachedInputTokens', 'outputTokens', 'thinkingTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalInputTokens', 'totalTokens'];
const USAGE_UNITS = new Set(['per-turn', 'cumulative']);
const TIMING_FIELDS = ['queueMs', 'sessionMs', 'modelMs', 'startupMs'];
const REJECTED_JSON_CHAR_LIMIT = 64 * 1024;
const REJECTED_JSON_KEYS = [
  'action', 'actions', 'args', 'reason', 'message', 'text', 'note', 'error', 'code',
  'ref', 'url', 'goal', 'goalSummary', 'goalAchieved', 'expectedHosts', 'expectedHost',
  'estimatedSteps', 'followups', 'response', 'structured_output',
];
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

const seenPreambles = new Map();
const preambleGenerations = new Map();
const verifiedRawInodes = new Set();
const supportFileChecks = new Map();
const supportSeparationWarnedPaths = new Set();
let restrictOverride = null;
let ownerSidOverride = null;
let ownerUidOverride = null;
let windowsRawWriterOverride = null;
let windowsRawCommand;
const supportWriteQueue = [];
let supportWriteActive = null;
let supportWriteBytes = 0;
let supportWriteDroppedLines = 0;
let supportWriteByteLimitDrops = 0;
const rawWriteQueue = [];
let rawWriteActive = null;
let rawWriteGeneration = 0;
const rawWriteFlushWaiters = [];
let rawWriteDroppedLines = 0;
let rawQueueFullWarningLogged = false;
let writeWarningLogged = false;
let permissionWarningLogged = false;
let rawPathWarned = false;
let versions;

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

function sameSupportData(value, sanitized) {
  if (Array.isArray(value) || Array.isArray(sanitized)) {
    return Array.isArray(value) && Array.isArray(sanitized)
      && value.length === sanitized.length
      && value.every((item, index) => sameSupportData(item, sanitized[index]));
  }
  if (!value || !sanitized || typeof value !== 'object' || typeof sanitized !== 'object') return Object.is(value, sanitized);
  const keys = Object.keys(value);
  return keys.length === Object.keys(sanitized).length
    && keys.every((key) => Object.hasOwn(sanitized, key) && sameSupportData(value[key], sanitized[key]));
}

export function effectiveDevLogFilePath(env = process.env, { warn = true } = {}) {
  return resolveSupportLogPath(devLogFilePath(env), { warn });
}

function defaultSupportSibling(supportPath) {
  return supportPath.toLowerCase().endsWith('.jsonl')
    ? `${supportPath.slice(0, -'.jsonl'.length)}.support.jsonl`
    : `${supportPath}.support.jsonl`;
}

const SUPPORT_TOP_LEVEL_KEYS = new Set([
  'ts',
  'runId',
  'step',
  'attempt',
  'kind',
  'requestId',
  'conversationId',
  'backend',
  'versions',
  'model',
  'effort',
  'scope',
  'usage',
  'usageUnit',
  'timings',
  'tokens',
  'streamed',
  'aborted',
  'errorType',
  'data',
]);

const VERSION_KEYS = new Set(['bridge', 'contract', 'extensionSource', 'node']);
const SUPPORT_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function isValidSupportTimestamp(value) {
  if (typeof value !== 'string' || !SUPPORT_TIMESTAMP.test(value)) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

function entryContainsRawBody(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return true;
  for (const key of Object.keys(entry)) {
    if (!SUPPORT_TOP_LEVEL_KEYS.has(key)) return true;
  }
  if (entry.ts !== undefined && !isValidSupportTimestamp(entry.ts)) return true;
  if (entry.runId !== undefined && entry.runId !== null && (typeof entry.runId !== 'string' || supportId(entry.runId) !== entry.runId)) return true;
  if (entry.step !== undefined && entry.step !== null && !Number.isInteger(entry.step)) return true;
  if (entry.attempt !== undefined && entry.attempt !== null && !Number.isInteger(entry.attempt)) return true;
  if (entry.kind !== undefined && supportLabel(entry.kind) !== entry.kind) return true;
  if (entry.requestId !== undefined && (typeof entry.requestId !== 'string' || supportId(entry.requestId) !== entry.requestId)) return true;
  if (entry.conversationId !== undefined && (typeof entry.conversationId !== 'string' || supportId(entry.conversationId) !== entry.conversationId)) return true;
  if (entry.backend !== undefined && (typeof entry.backend !== 'string' || supportLabel(entry.backend) !== entry.backend)) return true;
  if (entry.model !== undefined && supportLabel(entry.model) !== entry.model) return true;
  if (entry.effort !== undefined && supportLabel(entry.effort) !== entry.effort) return true;
  if (entry.scope !== undefined && supportLabel(entry.scope) !== entry.scope) return true;
  if (entry.tokens !== undefined && (typeof entry.tokens !== 'number' || !Number.isFinite(entry.tokens))) return true;
  if (entry.streamed !== undefined && typeof entry.streamed !== 'boolean') return true;
  if (entry.aborted !== undefined && typeof entry.aborted !== 'boolean') return true;
  if (entry.errorType !== undefined && knownErrorType(entry.errorType) !== entry.errorType && entry.errorType !== 'unclassified') return true;
  if (entry.versions !== undefined) {
    if (!entry.versions || typeof entry.versions !== 'object' || Array.isArray(entry.versions)) return true;
    for (const [k, v] of Object.entries(entry.versions)) {
      if (!VERSION_KEYS.has(k) || typeof v !== 'string' || supportLabel(v) !== v) return true;
    }
  }
  if (entry.usage !== undefined) {
    const usage = supportNumbers(entry.usage, USAGE_FIELDS) || {};
    if (entry.usage?.incomplete === true) usage.incomplete = true;
    if (!Object.keys(usage).length || !sameSupportData(entry.usage, usage)) return true;
  }
  if (entry.usageUnit !== undefined && !USAGE_UNITS.has(entry.usageUnit)) return true;
  if (entry.timings !== undefined) {
    const timings = supportNumbers(entry.timings, TIMING_FIELDS);
    if (!timings || !sameSupportData(entry.timings, timings)) return true;
  }
  if (entry.data === undefined) return false;
  if (!entry.data || typeof entry.data !== 'object' || Array.isArray(entry.data)) return true;
  let sanitized;
  if (entry.kind === 'action') sanitized = supportAction(entry.data);
  else if (entry.kind === 'query.start' || entry.kind === 'query.attempt' || entry.kind === 'query.result' || entry.kind === 'usage.late') sanitized = supportQueryData(entry.kind, entry.data);
  else if (entry.kind === 'run.end') sanitized = supportRunEndData(entry.data);
  else if (entry.kind === 'action.execution') sanitized = supportActionExecution(entry.data);
  else if (entry.kind === 'rejected') sanitized = supportRejectedData(entry.data);
  else return true;
  return !sanitized || !sameSupportData(entry.data, sanitized);
}

function lineContainsRawBody(line) {
  if (!line.trim()) return false;
  try {
    return entryContainsRawBody(JSON.parse(line));
  } catch {
    return true;
  }
}

function sameSupportFileState(before, after) {
  return before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

function checkedSupportFormat(stats) {
  if (stats.size === 0n) return 'support';
  const check = supportFileChecks.get(fileIdentityFromStats(stats));
  if (check && sameSupportFileState(check, stats)) return check.format;
  return undefined;
}

function rememberSupportFormat(stats, format) {
  const identity = fileIdentityFromStats(stats);
  if (!identity) return;
  supportFileChecks.delete(identity);
  if (supportFileChecks.size >= SUPPORT_FILE_CHECKS_LIMIT) {
    supportFileChecks.delete(supportFileChecks.keys().next().value);
  }
  const { size, mtimeNs, ctimeNs } = stats;
  supportFileChecks.set(identity, { size, mtimeNs, ctimeNs, format });
}

function fileContainsRawBody(filePath) {
  try {
    const stats = fs.statSync(filePath, { bigint: true });
    if (!stats.isFile()) return false;
    const checked = checkedSupportFormat(stats);
    if (checked) return checked === 'raw';
    return fs.readFileSync(filePath, 'utf8').split('\n').some(lineContainsRawBody);
  } catch {
    return false;
  }
}

function warnSupportSeparation(supportPath, effective) {
  const key = foldPath(supportPath);
  if (supportSeparationWarnedPaths.has(key)) return;
  supportSeparationWarnedPaths.add(key);
  console.warn(effective
    ? `[Bridge][dev] Support log path ${supportPath} already contains raw-format entries. Writing support entries to ${effective} instead and leaving the existing file unchanged.`
    : `[Bridge][dev] Support log path ${supportPath} already contains raw-format entries. Skipping support log writes and leaving the existing file unchanged.`);
}

function findCleanSupportLogPath(supportPath) {
  let candidate = supportPath;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (!fileContainsRawBody(candidate) && !fileContainsRawBody(`${candidate}.1`)) return candidate;
    if (attempt < 3) candidate = defaultSupportSibling(candidate);
  }
  return '';
}

function resolveSupportLogPath(supportPath, { warn = true } = {}) {
  if (!supportPath) return '';
  const effective = findCleanSupportLogPath(supportPath);
  if (warn && effective !== supportPath) warnSupportSeparation(supportPath, effective);
  return effective;
}

async function supportStats(filePath) {
  try {
    return await fs.promises.stat(filePath, { bigint: true });
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
    return null;
  }
}

function sameSupportFileVersion(before, after) {
  return before.dev === after.dev && before.ino === after.ino && sameSupportFileState(before, after);
}

async function scanSupportFormat(file) {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const decoder = new StringDecoder('utf8');
  let tail = '';
  while (true) {
    const { bytesRead, buffer: data } = await file.read(buffer);
    if (bytesRead === 0) break;
    const chunk = decoder.write(data.subarray(0, bytesRead));
    let start = 0;
    let end = chunk.indexOf('\n');
    if (end < 0) {
      tail += chunk;
      continue;
    }
    if (lineContainsRawBody(tail + chunk.slice(0, end))) return 'raw';
    while (end >= 0) {
      start = end + 1;
      end = chunk.indexOf('\n', start);
      if (end >= 0 && lineContainsRawBody(chunk.slice(start, end))) return 'raw';
    }
    tail = chunk.slice(start);
  }
  tail += decoder.end();
  if (!tail) return 'support';
  return lineContainsRawBody(tail) ? 'raw' : 'unterminated';
}

async function fileContainsRawBodyAsync(filePath, stats) {
  if (!stats?.isFile()) return false;
  const checked = checkedSupportFormat(stats);
  if (checked) return checked === 'raw';
  let file;
  try {
    file = await fs.promises.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    const opened = await file.stat({ bigint: true });
    if (!opened.isFile() || !sameSupportFileVersion(stats, opened)) return true;
    const format = await scanSupportFormat(file);
    if (!sameSupportFileVersion(opened, await file.stat({ bigint: true }))) return true;
    rememberSupportFormat(opened, format);
    return format === 'raw';
  } catch {
    return false;
  } finally {
    await file?.close();
  }
}

async function resolveQueuedSupportLogPath(supportPath) {
  let candidate = supportPath;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const rotatedPath = `${candidate}.1`;
    const [active, rotated] = await Promise.all([supportStats(candidate), supportStats(rotatedPath)]);
    if (!await fileContainsRawBodyAsync(candidate, active) && !await fileContainsRawBodyAsync(rotatedPath, rotated)) {
      if (candidate !== supportPath) warnSupportSeparation(supportPath, candidate);
      return { destination: candidate, stats: active };
    }
    candidate = defaultSupportSibling(candidate);
  }
  warnSupportSeparation(supportPath, '');
  return null;
}

async function rotateSupportLog(destination, stats) {
  const rotated = `${destination}.1`;
  await fs.promises.rename(destination, rotated);
  const format = checkedSupportFormat(stats);
  if (!format) return;
  const moved = await supportStats(rotated).catch(() => null);
  const identity = fileIdentityFromStats(stats);
  if (moved?.isFile() && identity && identity === fileIdentityFromStats(moved)
    && moved.size === stats.size && moved.mtimeNs === stats.mtimeNs) {
    rememberSupportFormat(moved, format);
  }
}

async function appendSupportLine(destination, stats, serialized, bytes, containsRaw) {
  const file = await fs.promises.open(destination, 'a', 0o644);
  let before;
  let clean;
  try {
    before = await file.stat({ bigint: true });
    if (!before.isFile() || (before.size > 0n && (!stats || !sameSupportFileVersion(stats, before)))) {
      throw new Error('support log changed before append');
    }
    clean = !containsRaw && before.ino !== 0n && checkedSupportFormat(before) === 'support';
    await file.appendFile(serialized);
  } finally {
    await file.close();
  }
  if (clean) {
    const after = await supportStats(destination).catch(() => null);
    if (after?.dev === before.dev && after.ino === before.ino && after.size === before.size + BigInt(bytes)) {
      rememberSupportFormat(after, 'support');
    }
  }
}

function rotateRawLogIfNeeded(resolvedPath, incomingBytes, maxBytes, supportPaths, ensure = ensureOwnerOnly) {
  let stats;
  let identity;
  try {
    stats = fs.lstatSync(resolvedPath);
    if (process.platform !== 'win32') {
      identity = fileIdentityFromStats(fs.lstatSync(resolvedPath, { bigint: true }));
    }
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
  fs.renameSync(resolvedPath, rotated);
  bumpPreambleGeneration(resolvedPath);
  const owned = ensure(rotated);
  if (owned && typeof owned.then === 'function') {
    return owned.then((ok) => {
      if (ok) return true;
      restoreUnrestrictedRotation(resolvedPath, rotated);
      return false;
    });
  }
  if (owned) return true;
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

function preambleStateKey(filePath) {
  return foldPath(filePath);
}

function preambleGeneration(filePath) {
  return preambleGenerations.get(preambleStateKey(filePath)) || 0;
}

function bumpPreambleGeneration(filePath) {
  const key = preambleStateKey(filePath);
  if (!seenPreambles.has(key) && !preambleGenerations.has(key)) return;
  preambleGenerations.set(key, (preambleGenerations.get(key) || 0) + 1);
}

function preambleBodyPreserved(filePath, hash) {
  const record = seenPreambles.get(preambleStateKey(filePath))?.get(hash);
  if (!record || record.generation !== preambleGeneration(filePath)) return false;
  return record.identity === fileIdentity(filePath);
}

function rememberPreambleBody(filePath, hash) {
  const key = preambleStateKey(filePath);
  let seen = seenPreambles.get(key);
  if (!seen) {
    if (seenPreambles.size >= SEEN_PREAMBLES_LIMIT) seenPreambles.delete(seenPreambles.keys().next().value);
    seen = new Map();
    seenPreambles.set(key, seen);
  }
  if (seen.has(hash)) seen.delete(hash);
  else if (seen.size >= SEEN_PREAMBLES_LIMIT) seen.delete(seen.keys().next().value);
  seen.set(hash, { generation: preambleGeneration(filePath), identity: fileIdentity(filePath) });
}

function planRawSerialized(filePath, buildSerialized, preambleHash) {
  const omitted = preambleHash ? preambleBodyPreserved(filePath, preambleHash) : false;
  return { omitted, serialized: buildSerialized(omitted) };
}

function replanRawSerialized(filePath, buildSerialized, preambleHash, plan) {
  if (!preambleHash) return plan;
  const omitted = preambleBodyPreserved(filePath, preambleHash);
  return omitted === plan.omitted ? plan : { omitted, serialized: buildSerialized(omitted) };
}

function rememberWrittenPreamble(filePath, preambleHash, omitted) {
  if (preambleHash && !omitted) rememberPreambleBody(filePath, preambleHash);
}

export function resetDevLog() {
  seenPreambles.clear();
  preambleGenerations.clear();
  verifiedRawInodes.clear();
  supportFileChecks.clear();
  supportSeparationWarnedPaths.clear();
  for (const job of supportWriteQueue) {
    supportWriteBytes -= job.bytes;
    job.finish?.();
  }
  supportWriteQueue.length = 0;
  supportWriteDroppedLines = 0;
  supportWriteByteLimitDrops = 0;
  writeWarningLogged = false;
  permissionWarningLogged = false;
  rawPathWarned = false;
  rawWriteDroppedLines = 0;
  rawQueueFullWarningLogged = false;
  restrictOverride = null;
  ownerSidOverride = null;
  ownerUidOverride = null;
  windowsRawWriterOverride = null;
  rawWriteGeneration += 1;
  rawWriteQueue.length = 0;
  if (!rawWriteActive) settleRawWriteFlush();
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

export async function flushDevLog() {
  const rawFlush = rawWriteActive || rawWriteQueue.length
    ? new Promise((resolve) => rawWriteFlushWaiters.push(resolve))
    : undefined;
  await Promise.all([supportWriteActive, rawFlush]);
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

export function knownErrorType(value) {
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
  if (/^(?:no json object found in response|json parsing failed)(?::|$)/i.test(line)) return 'invalid_json';
  if (/^action "[^"\n]{1,80}" is not allowed\b/i.test(line)) return 'action_not_allowed';
  if (/^action "[^"\n]{1,80}" needs\b/i.test(line)) return 'action_args';
  if (/^missing "action" string field\b/i.test(line)) return 'missing_action';
  if (/^action must be a single json object\b/i.test(line)) return 'invalid_action';
  if (/^batch needs\b/i.test(line) || /^batch allows at most\b/i.test(line) || /^batch action \d+\b/i.test(line)) return 'batch_invalid';
  if (/^plan must be\b/i.test(line) || /^plan needs\b/i.test(line)) return 'plan_invalid';
  if (/^failed to start conversation\b/i.test(line)) return 'model_error';
  if (/\b(?:unavailable\s*\(code\s*503\)|no capacity available|our servers are experiencing high traffic)\b/i.test(line)) return 'model_error';
  return '';
}

export function supportErrorType(error) {
  if (error && typeof error === 'object') {
    if (error.budgetExhausted === true) return 'budget';
    const code = knownErrorType(error.code) || knownErrorType(error.errorType);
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

function supportOrigin(value) {
  if (typeof value !== 'string' || !value || value.length > 2000) return '';
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return '';
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) return '';
  return parsed.origin.length <= 300 ? parsed.origin : '';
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
  const origin = supportOrigin(value.url);
  if (origin) out.url = origin;
  if (name === 'batch' && Array.isArray(value.actions)) {
    const actions = value.actions.slice(0, 20).map((item) => supportAction(item, depth + 1)).filter(Boolean);
    if (actions.length) out.actions = actions;
  }
  return out;
}

const RUN_END_OUTCOMES = new Set(['done', 'incomplete', 'stopped', 'needs_confirm', 'error', 'paused_steps', 'paused_time', 'paused_budget', 'paused_read_chunks', 'paused_stall']);

function supportRunEndData(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  if (data.connectionLost === true) return { connectionLost: true };
  const out = {};
  if (Number.isSafeInteger(data.endedAt) && data.endedAt > 0 && data.endedAt <= 8.64e15) out.endedAt = data.endedAt;
  if (typeof data.outcome === 'string' && RUN_END_OUTCOMES.has(data.outcome)) out.outcome = data.outcome;
  if (Number.isInteger(data.steps) && data.steps >= 0 && data.steps <= 100000) out.steps = data.steps;
  if (out.outcome === 'error') {
    const preQueryFailure = supportPreQueryFailure(data.preQueryFailure);
    if (preQueryFailure) out.preQueryFailure = preQueryFailure;
  }
  return Object.keys(out).length ? out : undefined;
}

function supportQueryData(kind, data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const out = {};
  if (kind === 'query.start' && ['plan', 'action', 'correction'].includes(data.phase)) out.phase = data.phase;
  if (kind === 'query.attempt' || kind === 'usage.late') {
    if (Number.isInteger(data.revives) && data.revives >= 0 && data.revives < 1000) out.revives = data.revives;
  }
  if (kind === 'query.attempt') {
    if (typeof data.submitted === 'boolean') out.submitted = data.submitted;
    if (['plan', 'action', 'correction'].includes(data.phase)) out.phase = data.phase;
    if (typeof data.success === 'boolean') out.success = data.success;
    if (data.success === false) {
      const errorType = knownErrorType(data.errorType) || (data.errorType === 'unclassified' ? 'unclassified' : '');
      if (errorType) out.errorType = errorType;
    }
  }
  if (kind === 'query.result') {
    if (typeof data.success === 'boolean') out.success = data.success;
    if (typeof data.done === 'boolean') out.done = data.done;
  }
  return Object.keys(out).length ? out : undefined;
}

function rejectedResponseData(raw) {
  if (typeof raw !== 'string') return undefined;
  const data = { responseChars: raw.length, hasCodeFence: raw.includes('```') };
  if (raw.length > REJECTED_JSON_CHAR_LIMIT) return data;

  const candidates = [raw];
  if (data.hasCodeFence) {
    const fenced = /```(?:json\b)?([\s\S]*?)```/i.exec(raw);
    if (fenced) candidates.push(fenced[1]);
  }
  for (const candidate of candidates) {
    let parsed;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      data.jsonKeys = REJECTED_JSON_KEYS.filter((key) => Object.hasOwn(parsed, key));
    }
    break;
  }
  return data;
}

function supportRejectedData(data) {
  if (!Number.isSafeInteger(data.responseChars) || data.responseChars < 0 || typeof data.hasCodeFence !== 'boolean') return undefined;
  const out = { responseChars: data.responseChars, hasCodeFence: data.hasCodeFence };
  if (Array.isArray(data.jsonKeys) && data.jsonKeys.length <= REJECTED_JSON_KEYS.length) {
    out.jsonKeys = REJECTED_JSON_KEYS.filter((key) => data.jsonKeys.includes(key));
  }
  return out;
}

function copyLabel(entry, key, value) {
  if (value === undefined) return;
  const label = supportLabel(value);
  if (label !== undefined) entry[key] = label;
}

function supportEntry(base, context, body, usageUnit) {
  if (!versions) {
    versions = { contract: MESSAGE_CONTRACT_ID, node: process.version };
    const bridge = bridgeRevision();
    if (bridge !== null) versions.bridge = bridge;
    const extensionSource = extensionSourceRevision();
    if (extensionSource !== null) versions.extensionSource = extensionSource;
  }
  const entry = {
    ...base,
    versions,
  };
  copyLabel(entry, 'model', context.model);
  copyLabel(entry, 'effort', context.effort);
  copyLabel(entry, 'scope', context.scope);
  const incomplete = context.usage?.incomplete === true;
  const usage = supportNumbers(context.usage, USAGE_FIELDS) || (incomplete ? {} : undefined);
  if (usage) {
    if (incomplete) usage.incomplete = true;
    entry.usage = usage;
    if (usageUnit !== undefined) entry.usageUnit = usageUnit;
  }
  const timings = supportNumbers(context.timings, TIMING_FIELDS);
  if (timings) entry.timings = timings;
  if (typeof context.tokens === 'number' && Number.isFinite(context.tokens)) entry.tokens = context.tokens;
  if (typeof context.streamed === 'boolean') entry.streamed = context.streamed;
  if (typeof context.aborted === 'boolean') entry.aborted = context.aborted;
  if (entry.kind === 'action') {
    const data = supportAction(context.data);
    if (data) entry.data = data;
  } else if (entry.kind === 'query.start' || entry.kind === 'query.attempt' || entry.kind === 'query.result' || entry.kind === 'usage.late') {
    const data = supportQueryData(entry.kind, context.data);
    if (data) entry.data = data;
  } else if (entry.kind === 'run.end') {
    const data = supportRunEndData(context.data);
    if (data) entry.data = data;
  } else if (entry.kind === 'action.execution') {
    const data = supportActionExecution(context.data);
    if (data) entry.data = data;
  } else if (entry.kind === 'error' || entry.kind === 'rejected') {
    entry.errorType = resolveErrorType(context, body);
    if (entry.kind === 'rejected') {
      const data = rejectedResponseData(context.data?.raw);
      if (data) entry.data = data;
    }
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
  const rotatedRaw = `${file}.1`;
  const rotatedSupport = `${supportPath}.1`;
  return sameFile(file, supportPath)
    || sameFile(file, rotatedSupport)
    || sameFile(rotatedRaw, supportPath)
    || sameFile(rotatedRaw, rotatedSupport);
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

function settleRawWriteFlush() {
  if (rawWriteActive || rawWriteQueue.length) return;
  if (rawWriteDroppedLines > 1) {
    console.warn(`[Bridge][dev] Dropped ${rawWriteDroppedLines} dev log lines while the write queue was full`);
  }
  rawWriteDroppedLines = 0;
  rawQueueFullWarningLogged = false;
  const waiters = rawWriteFlushWaiters.splice(0);
  for (const resolve of waiters) resolve();
}

async function drainRawWrites() {
  while (rawWriteQueue.length) {
    const job = rawWriteQueue.shift();
    rawWriteActive.lines = 1;
    try {
      await writeQueuedRawEntries(job);
    } catch (err) {
      if (job.generation === rawWriteGeneration) warnRawWrite(job.filePath, err);
    }
  }
  rawWriteActive = null;
  settleRawWriteFlush();
}

function warnRawWrite(filePath, err) {
  syncWarningFlags();
  warnOnce(writeWarning, `[Bridge][dev] Failed to write dev log to ${filePath}: ${err?.message || err}`);
  rememberWarningFlags();
}

function warnRawQueueFull(filePath) {
  rawWriteDroppedLines += 1;
  if (rawQueueFullWarningLogged) return;
  rawQueueFullWarningLogged = true;
  console.warn(`[Bridge][dev] Failed to write dev log to ${filePath}: dev log write queue is full`);
}

function enqueueRawWrite(filePath, buildSerialized, preambleHash, maxBytes, supportPath, supportWrite, windows) {
  if (rawWriteQueue.length + (rawWriteActive?.lines ?? 0) >= RAW_WRITE_QUEUE_LIMIT) {
    warnRawQueueFull(filePath);
    return;
  }
  rawWriteQueue.push({ filePath, buildSerialized, preambleHash, maxBytes, supportPath, supportWrite, windows, generation: rawWriteGeneration });
  if (!rawWriteActive) {
    rawWriteActive = { lines: 0 };
    void drainRawWrites();
  }
}

async function writeWindowsRawLog(file, lines, supportPaths, create) {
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

function warnRestrictionFailure(file, err) {
  syncWarningFlags();
  warnOnce(permissionWarning, `[Bridge][dev] Failed to restrict dev log permissions at ${file}: ${err?.message || err}`);
  rememberWarningFlags();
}

async function ensureQueuedRawOwner(resolvedPath, supportPaths, generation) {
  if (generation !== rawWriteGeneration) return true;
  try {
    restrictOverride?.(resolvedPath);
    await writeWindowsRawLog(resolvedPath, [], supportPaths, false);
    return true;
  } catch (err) {
    if (generation !== rawWriteGeneration) return true;
    warnRestrictionFailure(resolvedPath, err);
    return false;
  }
}

async function appendQueuedRawLog(file, lines, supportPaths, generation) {
  try {
    if (generation !== rawWriteGeneration) return false;
    if (restrictOverride) {
      await writeWindowsRawLog(file, [], supportPaths, true);
      if (generation !== rawWriteGeneration) return false;
      restrictOverride(file);
    }
    if (generation !== rawWriteGeneration || supportPaths.some((support) => sameSupportLogFile(file, support))) return false;
    await writeWindowsRawLog(file, lines, supportPaths, true);
    return true;
  } catch (err) {
    if (generation !== rawWriteGeneration) return false;
    warnRestrictionFailure(file, err);
    return false;
  }
}

function knownSupportFormat(filePath) {
  try {
    const stats = fs.statSync(filePath, { bigint: true });
    return stats.isFile() ? checkedSupportFormat(stats) : 'support';
  } catch (err) {
    return err?.code === 'ENOENT' ? 'support' : undefined;
  }
}

function knownSupportDestination(supportPath) {
  let candidate = supportPath;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const current = knownSupportFormat(candidate);
    if (current === undefined) return undefined;
    if (current !== 'raw') {
      const rotated = knownSupportFormat(`${candidate}.1`);
      if (rotated === undefined) return undefined;
      if (rotated !== 'raw') return candidate;
    }
    candidate = defaultSupportSibling(candidate);
  }
  return '';
}

async function resolveRawSupportPath(job) {
  const written = await job.supportWrite;
  if (written !== undefined || job.generation !== rawWriteGeneration) return written;
  return (await resolveQueuedSupportLogPath(job.supportPath))?.destination || '';
}

async function writeQueuedRawEntries(job) {
  const { filePath, buildSerialized, preambleHash, maxBytes, supportPath, generation, windows } = job;
  if (generation !== rawWriteGeneration) return;
  const supportPaths = [];
  let destination;
  if (supportPath) {
    if (windows) {
      destination = await resolveRawSupportPath(job);
      if (generation !== rawWriteGeneration) return;
    }
    supportPaths.push(supportPath);
    for (let attempt = 1; attempt < 4; attempt += 1) {
      supportPaths.push(defaultSupportSibling(supportPaths.at(-1)));
    }
    if (restrictOverride || supportPaths.slice(1).some((support) => sameSupportLogFile(filePath, support))) {
      let effective = windows ? destination : (restrictOverride ? undefined : knownSupportDestination(supportPath));
      if (effective === undefined) effective = await resolveRawSupportPath(job);
      if (generation !== rawWriteGeneration) return;
      supportPaths.length = 1;
      if (effective && effective !== supportPath) supportPaths.push(effective);
    }
  }
  if (!windows) {
    writeRawEntry(filePath, buildSerialized, preambleHash, maxBytes, supportPaths);
    return;
  }

  const resolvedPath = filePath;
  if (supportPaths.some((support) => sameSupportLogFile(resolvedPath, support))) return;
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  let plan = planRawSerialized(resolvedPath, buildSerialized, preambleHash);
  try {
    let rotated = rotateRawLogIfNeeded(
      resolvedPath,
      Buffer.byteLength(plan.serialized),
      maxBytes,
      supportPaths,
      (rotatedPath) => ensureQueuedRawOwner(rotatedPath, supportPaths, generation),
    );
    if (rotated && typeof rotated.then === 'function') rotated = await rotated;
    if (rotated === false || generation !== rawWriteGeneration) return;
  } catch (err) {
    if (generation !== rawWriteGeneration) return;
    syncWarningFlags();
    warnOnce(writeWarning, `[Bridge][dev] Failed to rotate dev log at ${filePath}: ${err?.message || err}`);
    rememberWarningFlags();
  }

  plan = replanRawSerialized(resolvedPath, buildSerialized, preambleHash, plan);
  const lines = [plan.serialized];
  if (!preambleHash && !restrictOverride && rawWriteQueue.length) {
    const existingBytes = fs.lstatSync(resolvedPath, { throwIfNoEntry: false })?.size ?? 0;
    let bytes = existingBytes + Buffer.byteLength(plan.serialized);
    while (bytes < maxBytes && rawWriteQueue.length) {
      const next = rawWriteQueue[0];
      if (!next.windows || next.generation !== generation || next.filePath !== filePath
        || next.preambleHash || next.maxBytes !== maxBytes || next.supportPath !== supportPath) break;
      let serialized;
      try {
        serialized = next.buildSerialized(false);
      } catch {
        break;
      }
      const nextBytes = Buffer.byteLength(serialized);
      if (bytes + nextBytes > maxBytes) break;
      if (supportPath) {
        const nextDestination = await resolveRawSupportPath(next);
        if (generation !== rawWriteGeneration) return;
        if (nextDestination !== destination) break;
      }
      rawWriteQueue.shift();
      rawWriteActive.lines += 1;
      lines.push(serialized);
      bytes += nextBytes;
    }
  }
  if (!await appendQueuedRawLog(resolvedPath, lines, supportPaths, generation)) return;
  if (generation === rawWriteGeneration) rememberWrittenPreamble(resolvedPath, preambleHash, plan.omitted);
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
    throw new Error('dev log already exists without verified owner-only creation');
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

function appendRawLine(resolvedPath, serialized, supportPaths) {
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

function warnSupportByteLimitDrops() {
  if (!supportWriteByteLimitDrops) return;
  const count = supportWriteByteLimitDrops;
  supportWriteByteLimitDrops = 0;
  console.warn(`[Bridge][dev] Dropped ${count} support log ${count === 1 ? 'line' : 'lines'} (write queue byte limit)`);
}

async function drainSupportWrites() {
  while (supportWriteQueue.length) {
    const { filePath, serialized, maxBytes, bytes, containsRaw, finish } = supportWriteQueue.shift();
    let destination;
    try {
      const target = await resolveQueuedSupportLogPath(filePath);
      destination = target?.destination || '';
      if (!target) {
        supportWriteDroppedLines += 1;
        continue;
      }
      let { stats } = target;
      if (!stats) await fs.promises.mkdir(path.dirname(destination), { recursive: true });
      if (stats && stats.size + BigInt(bytes) > BigInt(maxBytes)) {
        try {
          await rotateSupportLog(destination, stats);
          stats = null;
        } catch (err) {
          syncWarningFlags();
          warnOnce(writeWarning, `[Bridge][dev] Failed to rotate support log at ${destination}: ${err?.message || err}`);
          rememberWarningFlags();
        }
      }
      await appendSupportLine(destination, stats, serialized, bytes, containsRaw);
    } catch (err) {
      supportWriteDroppedLines += 1;
      syncWarningFlags();
      warnOnce(writeWarning, `[Bridge][dev] Failed to write support log to ${filePath}: ${err?.message || err}`);
      rememberWarningFlags();
    } finally {
      supportWriteBytes -= bytes;
      finish?.(destination);
    }
  }
  if (supportWriteDroppedLines) {
    console.warn(`[Bridge][dev] Dropped ${supportWriteDroppedLines} support log lines (queue full or write failed)`);
    supportWriteDroppedLines = 0;
  }
  warnSupportByteLimitDrops();
  supportWriteActive = null;
}

function enqueueSupportWrite(filePath, entry, maxBytes, needsDestination) {
  const serialized = `${JSON.stringify(entry)}\n`;
  const bytes = Buffer.byteLength(serialized);
  if (supportWriteBytes + bytes > SUPPORT_WRITE_QUEUE_MAX_BYTES) {
    supportWriteByteLimitDrops += 1;
    if (!supportWriteActive) warnSupportByteLimitDrops();
    return;
  }
  if (supportWriteQueue.length + Number(Boolean(supportWriteActive)) >= SUPPORT_WRITE_QUEUE_LIMIT) {
    supportWriteDroppedLines += 1;
    return;
  }
  const result = needsDestination ? Promise.withResolvers() : undefined;
  supportWriteQueue.push({
    filePath,
    serialized,
    maxBytes,
    bytes,
    containsRaw: entryContainsRawBody(entry),
    finish: result?.resolve,
  });
  supportWriteBytes += bytes;
  supportWriteActive ??= drainSupportWrites();
  return result?.promise;
}

function writeRawEntry(filePath, buildSerialized, preambleHash, maxBytes, supportPaths) {
  const resolvedPath = path.resolve(filePath);
  if (supportPaths.some((support) => sameSupportLogFile(resolvedPath, support))) return false;
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  let plan = planRawSerialized(resolvedPath, buildSerialized, preambleHash);
  try {
    if (rotateRawLogIfNeeded(resolvedPath, Buffer.byteLength(plan.serialized), maxBytes, supportPaths) === false) return false;
  } catch (err) {
    syncWarningFlags();
    warnOnce(writeWarning, `[Bridge][dev] Failed to rotate dev log at ${filePath}: ${err?.message || err}`);
    rememberWarningFlags();
  }
  plan = replanRawSerialized(resolvedPath, buildSerialized, preambleHash, plan);
  if (!appendRawLine(resolvedPath, plan.serialized, supportPaths)) return false;
  rememberWrittenPreamble(resolvedPath, preambleHash, plan.omitted);
  return true;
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
      return supportLabel(context.kind) ?? 'log';
  }
}

function logOrdinal(value) {
  const number = typeof value === 'string' && value.trim() ? Number(value) : value;
  return Number.isInteger(number) ? number : null;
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

  const rawMode = isDevRawMode(env);
  const configuredSupportPath = devLogFilePath(env);
  const rawPath = rawMode ? devLogRawFilePath(env) : '';
  const rawText = rawPath || (rawMode && context.toConsole !== false) ? String(body) : '';
  const text = rawText ? printableText(rawText) : '';

  if (context.toConsole !== false) {
    const consoleText = rawMode ? text : '';
    console.log(consoleText ? `[Bridge][dev] ${title}\n${consoleText}` : `[Bridge][dev] ${title}`);
  }

  if (!configuredSupportPath && !rawPath) return;

  const kind = supportLabel(context.kind || inferKind(title)) ?? 'log';
  const base = {
    ts: new Date().toISOString(),
    runId: supportId(context.runId),
    step: logOrdinal(context.step),
    attempt: logOrdinal(context.attempt),
    kind,
  };
  const requestId = supportId(context.requestId);
  if (requestId) base.requestId = requestId;
  const conversationId = supportId(context.conversationId);
  if (conversationId) base.conversationId = conversationId;
  if (context.backend && supportLabel(context.backend)) base.backend = context.backend;

  const usageUnit = USAGE_UNITS.has(context.usageUnit) ? context.usageUnit : undefined;
  const maxBytes = devLogMaxBytes(env);
  const supportPath = configuredSupportPath ? path.resolve(configuredSupportPath) : '';
  let supportWrite;
  if (supportPath) {
    try {
      const entry = supportEntry(base, context, body, usageUnit);
      supportWrite = enqueueSupportWrite(supportPath, entry, maxBytes, Boolean(rawPath));
    } catch (err) {
      syncWarningFlags();
      warnOnce(writeWarning, `[Bridge][dev] Failed to prepare support log for ${configuredSupportPath}: ${err?.message || err}`);
      rememberWarningFlags();
    }
  }
  noteRawSeparation(env, configuredSupportPath, rawPath);
  if (!rawPath) return;

  const preambleHash = kind === 'stdin.preamble'
    ? crypto.createHash('sha256').update(rawText, 'utf8').digest('hex').slice(0, 16)
    : '';
  const buildRawSerialized = (omitted) => {
    const rawEntry = { ...base };
    if (kind === 'stdin.preamble') {
      rawEntry.hash = preambleHash;
      rawEntry.length = rawText.length;
      if (omitted) rawEntry.omitted = true;
      else rawEntry.text = text;
    } else if (kind !== 'run.end' && context.data == null) {
      rawEntry.text = text;
    }
    const rawData = kind === 'run.end' ? supportRunEndData(context.data) : context.data;
    if (rawData !== undefined) rawEntry.data = rawData;
    if (kind === 'action' || kind === 'error' || kind === 'query.attempt' || kind === 'usage.late') {
      for (const key of ['model', 'effort', 'scope', 'usage', 'timings']) {
        if (context[key] !== undefined) rawEntry[key] = context[key];
      }
      if (usageUnit !== undefined && rawEntry.usage && typeof rawEntry.usage === 'object') {
        rawEntry.usageUnit = usageUnit;
      }
    }
    if (context.tokens !== undefined) rawEntry.tokens = context.tokens;
    if (context.streamed !== undefined) rawEntry.streamed = context.streamed;
    if (context.aborted !== undefined) rawEntry.aborted = context.aborted;
    return `${JSON.stringify(rawEntry)}\n`;
  };

  const windows = Boolean(process.platform === 'win32' || windowsRawWriterOverride);
  if (windows || supportPath || rawWriteActive) {
    enqueueRawWrite(path.resolve(rawPath), buildRawSerialized, preambleHash, maxBytes, supportPath, supportWrite, windows);
    return;
  }
  try {
    writeRawEntry(rawPath, buildRawSerialized, preambleHash, maxBytes, []);
  } catch (err) {
    syncWarningFlags();
    warnOnce(writeWarning, `[Bridge][dev] Failed to write dev log to ${rawPath}: ${err?.message || err}`);
    rememberWarningFlags();
  }
}
