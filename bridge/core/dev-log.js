import path from 'node:path';
import crypto from 'node:crypto';
import { bridgeRevision, extensionSourceRevision, MESSAGE_CONTRACT_ID } from '../build-identity.js';
import { resetDevLogWarnings, sameSupportLogFile, warnDevLogWrite } from './dev-log-files.js';
import { flushRawWrites, resetRawWrites, writeRawLog } from './dev-log-raw-writer.js';
import { isSupportUsageUnit, supportEntry, supportId, supportLabel, supportRunEndData } from './dev-log-support-schema.js';
import { enqueueSupportWrite, flushSupportWrites, resetSupportWrites, resolveSupportLogPath } from './dev-log-support-writer.js';

export {
  setDevLogOwnerSidForTests,
  setDevLogOwnerUidForTests,
  setDevLogPermissionRestrictorForTests,
  setDevLogWindowsRawWriterForTests,
} from './dev-log-raw-file.js';
export { classifySupportError, knownErrorType, supportErrorType } from './dev-log-support-schema.js';

const UNSAFE_CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const DEV_LOG_MAX_BYTES_DEFAULT = 20 * 1024 * 1024;

let rawPathWarned = false;
let versions;

function supportVersions() {
  if (!versions) {
    versions = { contract: MESSAGE_CONTRACT_ID, node: process.version };
    const bridge = bridgeRevision();
    if (bridge !== null) versions.bridge = bridge;
    const extensionSource = extensionSourceRevision();
    if (extensionSource !== null) versions.extensionSource = extensionSource;
  }
  return versions;
}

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

export function effectiveDevLogFilePath(env = process.env, { warn = true } = {}) {
  return resolveSupportLogPath(devLogFilePath(env), { warn });
}

export function resetDevLog() {
  resetSupportWrites();
  resetDevLogWarnings();
  rawPathWarned = false;
  resetRawWrites();
}

export async function flushDevLog() {
  const rawFlush = flushRawWrites();
  await Promise.all([flushSupportWrites(), rawFlush]);
}

export function printableText(text) {
  return String(text)
    .split(/\r?\n/)
    .map((line) => line.replace(UNSAFE_CONTROL_CHARS, (ch) => `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`))
    .join('\n');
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

function inferKind(title, backend = 'agy') {
  if (typeof title !== 'string') return 'log';
  for (const phase of ['preamble', 'observation', 'retry', 'goal']) {
    if (title.startsWith(`${backend} stdin (${phase})`)) return `stdin.${phase}`;
  }
  for (const kind of ['reasoning', 'action', 'rejected']) {
    if (title.startsWith(`${backend} ${kind}`)) return kind;
  }
  if (title.includes('failed') || title.includes('aborted') || title.includes('error')) return 'error';
  return 'log';
}

function formatTitleFromContext(context) {
  const step = context.step ?? '?';
  const attempt = context.attempt ?? 1;
  const backend = supportLabel(context.backend) ?? 'agy';
  switch (context.kind) {
    case 'stdin.preamble':
      return `${backend} stdin (preamble)`;
    case 'stdin.observation':
      return `${backend} stdin (observation)`;
    case 'stdin.goal':
      return `${backend} stdin (goal)`;
    case 'stdin.retry':
      return `${backend} stdin (retry)`;
    case 'reasoning': {
      const tokens = Number(context.tokens) || 0;
      const suffix = tokens > 0 ? ` (thinking ${tokens} tokens)` : '';
      return context.streamed === false
        ? `${backend} reasoning not streamed${suffix}`
        : `${backend} reasoning${suffix}`;
    }
    case 'action':
      return `${backend} action (step ${step}, attempt ${attempt})`;
    case 'rejected':
      return `${backend} rejected (step ${step}, attempt ${attempt})`;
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
    context = extraContext && typeof extraContext === 'object' ? { ...extraContext } : {};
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

  const kind = supportLabel(context.kind || inferKind(title, supportLabel(context.backend) ?? undefined)) ?? 'log';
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

  const usageUnit = isSupportUsageUnit(context.usageUnit) ? context.usageUnit : undefined;
  const maxBytes = devLogMaxBytes(env);
  const supportPath = configuredSupportPath ? path.resolve(configuredSupportPath) : '';
  let supportWrite;
  if (supportPath) {
    try {
      const entry = supportEntry(base, context, body, usageUnit, supportVersions());
      supportWrite = enqueueSupportWrite(supportPath, entry, maxBytes, Boolean(rawPath));
    } catch (err) {
      warnDevLogWrite(`[Bridge][dev] Failed to prepare support log for ${configuredSupportPath}: ${err?.message || err}`);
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

  writeRawLog(rawPath, buildRawSerialized, preambleHash, maxBytes, supportPath, supportWrite);
}
