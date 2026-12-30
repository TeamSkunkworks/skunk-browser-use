import { supportActionExecution } from '../../extension/shared/action-execution.js';
import { supportPreQueryFailure } from '../../extension/shared/pre-query-failure.js';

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
  'agent_session_ended',
  'agent_session_timeout',
  'agent_screen_unsupported',
  'agent_screen_limit',
  'agent_screen_too_large',
  'agy_session_ended',
  'agy_session_aborted',
  'agy_session_timeout',
  'agy_screen_unsupported',
  'agy_screen_limit',
  'agy_screen_too_large',
  'agy_stream_line_limit',
  'agent_stream_line_limit',
  'agent_output_limit',
  'agent_rate_limit',
  'agent_unsupported',
  'agent_not_installed',
  'agent_not_logged_in',
  'agent_previous_process_pending',
  'agent_request_failed',
  'agent_cleanup_failed',
]);

const ERROR_CODE_ALIASES = new Map([
  ['linelimitexceeded', 'agent_stream_line_limit'],
  ['outputlimitexceeded', 'agent_output_limit'],
  ['unsupported', 'agent_unsupported'],
  ['notinstalled', 'agent_not_installed'],
  ['notloggedin', 'agent_not_logged_in'],
  ['ratelimit', 'agent_rate_limit'],
]);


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

export function entryContainsRawBody(entry) {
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

export function lineContainsRawBody(line) {
  if (!line.trim()) return false;
  try {
    return entryContainsRawBody(JSON.parse(line));
  } catch {
    return true;
  }
}

export function isSupportUsageUnit(value) {
  return USAGE_UNITS.has(value);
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
  if (/\b(?:agy_stream_line_limit|stream record exceeded the line limit)\b/i.test(line)) return 'agent_stream_line_limit';
  if (/\b(?:turn text exceeded the output limit|output exceeded the status limit)\b/i.test(line)) return 'agent_output_limit';
  if (/\b(?:rate.?limit|too many requests|quota exceeded|insufficient_quota|usage limit|billing\s*(?:limit|hard\s*limit|quota|exceeded|disabled|error|account)|(?:http|status|code)\s*[:=]?\s*429)\b/i.test(line)) return 'agent_rate_limit';
  if (/\b(?:does not confirm an empty effective tool list|bridge requires grok\b|unsupportedWrapper)\b/i.test(line)) return 'agent_unsupported';
  return '';
}

export function supportErrorType(error) {
  if (error && typeof error === 'object') {
    if (error.budgetExhausted === true) return 'budget';
    const rawCode = safeType(error.code);
    const alias = ERROR_CODE_ALIASES.get(rawCode);
    if (alias) return alias;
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

export function supportId(value) {
  const text = String(value ?? '');
  return SAFE_ID.test(text) ? text : null;
}

export function supportLabel(value) {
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

export const RUN_END_OUTCOMES = new Set(['done', 'incomplete', 'stopped', 'needs_confirm', 'error', 'paused_steps', 'paused_time', 'paused_budget', 'paused_read_chunks', 'paused_stall']);

export function supportRunEndData(data) {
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

export function supportEntry(base, context, body, usageUnit, versions) {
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
