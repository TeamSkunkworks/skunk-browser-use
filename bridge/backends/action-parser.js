import { clampInt, clipText } from '../../extension/agent/page-tools.js';
import { READ_ONLY_ACTIONS, localActionsFor, normalizeExecScope } from '../../extension/shared/exec-scope.js';
import { HOISTABLE_ARG_FIELDS, MAX_BATCH_ACTIONS, batchActionsFor } from './action-schema.js';
import { RESULT_TARGET_LENGTH, batchDetailLimit } from './batch-result-limits.js';

const ALLOWED_ACTIONS = new Set([
  'snapshot',
  'click',
  'click_at',
  'type',
  'form_input',
  'scroll',
  'press_key',
  'hover',
  'navigate',
  'find',
  'list_tabs',
  'switch_tab',
  'new_tab',
  'javascript',
  'read_console',
  'read_network',
  'double_click',
  'right_click',
  'drag',
  'upload',
  'dialog',
  'close_tab',
  'read',
  'extract_table',
  'get_read_result',
  'wait',
  'history',
  'find_search',
  'list_tools',
  'call_tool',
  'batch',
  'save_pdf',
  'save_download',
  'done',
]);

const LOCAL_REQUIRED_FIELDS = {
  list_dir: ['path'],
  read_file: ['path'],
  write_file: ['path', 'content'],
  shell: ['command'],
};

const READ_FILE_METADATA_BUDGET = 80;

function actionFieldIsEmpty(value) {
  return value == null || (typeof value === 'string' && value.trim() === '');
}

function hasKeyArg(value) {
  return value === ' ' || !actionFieldIsEmpty(value);
}

function hoistArgsFields(action) {
  const nested = action.args;
  if (!nested || typeof nested !== 'object' || Array.isArray(nested)) return;
  let moved = false;
  for (const key of HOISTABLE_ARG_FIELDS) {
    if (!Object.hasOwn(nested, key)) continue;
    const preservesText = key === 'text' && ['type', 'form_input'].includes(action.action) && typeof action.text === 'string';
    const present = preservesText || (action.action === 'press_key' && key === 'key'
      ? hasKeyArg(action[key])
      : !actionFieldIsEmpty(action[key]));
    if (present || nested[key] == null) continue;
    action[key] = nested[key];
    delete nested[key];
    moved = true;
  }
  if (moved && Object.keys(nested).length === 0) delete action.args;
}

const JSON_CANDIDATE_LIMIT = 200;
const OBJECT_ARRAY_START = /\[\s*\{/y;

function startsObjectArray(text, start) {
  OBJECT_ARRAY_START.lastIndex = start;
  return OBJECT_ARRAY_START.test(text);
}

function spanContains(outer, inner) {
  return inner.start >= outer.start && inner.end <= outer.end;
}

function trimmedSpan(text, start, end) {
  if (end <= start) return null;
  const raw = text.slice(start, end);
  const body = raw.trim();
  if (!body) return null;
  const lead = raw.length - raw.trimStart().length;
  return { text: body, start: start + lead, end: start + lead + body.length };
}

function balancedJsonSpans(text) {
  const spans = [];
  const stack = [];
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      if (char === '\\') i += 1;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"' && stack.length > 0) {
      inString = true;
      continue;
    }
    if (char === '{' || char === '[') {
      stack.push(i);
      continue;
    }
    if (char !== '}' && char !== ']') continue;
    if (stack.length === 0) continue;
    const start = stack.pop();
    const closer = text[start] === '{' ? '}' : ']';
    if (char !== closer || (char === ']' && !startsObjectArray(text, start))) continue;
    spans.push([start, i + 1]);
  }
  spans.sort((left, right) => left[0] - right[0] || right[1] - left[1]);
  return spans;
}

function legacyJsonSpan(text) {
  const firstBrace = text.indexOf('{');
  let bracket = text.indexOf('[');
  while (bracket !== -1 && (firstBrace === -1 || bracket < firstBrace)) {
    if (startsObjectArray(text, bracket)) {
      return trimmedSpan(text, bracket, text.lastIndexOf(']') + 1);
    }
    bracket = text.indexOf('[', bracket + 1);
  }
  if (firstBrace === -1) return null;
  return trimmedSpan(text, firstBrace, text.lastIndexOf('}') + 1);
}

function* jsonCandidates(text) {
  for (const match of text.matchAll(/```(json\b)?\s*([\s\S]*?)\s*```/gid)) {
    const [start, end] = match.indices[2];
    if (!match[1] && text[start] !== '{' && !startsObjectArray(text, start)) continue;
    const span = trimmedSpan(text, start, end);
    if (span) yield span;
  }
  for (const [start, end] of balancedJsonSpans(text)) {
    yield { text: text.slice(start, end), start, end };
  }
}

function normalizePlan(parsed) {
  if (Array.isArray(parsed)) {
    if (parsed.length !== 1) throw new Error('Plan must be a single JSON object');
    parsed = parsed[0];
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Plan must be a single JSON object, but received non-object');
  }
  const actionName = typeof parsed.action === 'string' ? parsed.action.toLowerCase().trim() : '';
  if (actionName !== 'plan') {
    throw new Error(actionName
      ? `Plan response must use action "plan", but received "${actionName}"`
      : 'Plan response must use action "plan"');
  }
  const rawGoalSummary = parsed.goalSummary || parsed.goal;
  const goalSummary = typeof rawGoalSummary === 'string' ? rawGoalSummary.trim() : '';
  if (!goalSummary) throw new Error('Plan needs a non-empty "goalSummary"');
  const hostSource = Array.isArray(parsed.expectedHosts)
    ? parsed.expectedHosts
    : (typeof parsed.expectedHost === 'string' ? [parsed.expectedHost] : []);
  const expectedHosts = hostSource
    .filter((host) => typeof host === 'string')
    .map((host) => host.trim())
    .filter(Boolean);
  const steps = Number(parsed.estimatedSteps);
  const estimatedSteps = Number.isFinite(steps) && steps > 0 ? Math.round(steps) : null;
  const reason = typeof parsed.reason === 'string' ? parsed.reason.trim() : '';
  const plan = { action: 'plan', goalSummary, expectedHosts };
  if (estimatedSteps != null) plan.estimatedSteps = estimatedSteps;
  if (reason) plan.reason = reason;
  return plan;
}

function extractValidated(rawOutput, normalize) {
  const isObject = rawOutput && typeof rawOutput === 'object';
  let responseText = isObject ? '' : String(rawOutput || '');
  let decoded;
  if (isObject) {
    decoded = rawOutput;
  } else {
    try {
      decoded = JSON.parse(responseText);
    } catch {
    }
  }
  if (!decoded?.action && decoded?.structured_output && typeof decoded.structured_output === 'object') {
    return normalize(decoded.structured_output);
  }
  if (!decoded?.action && typeof decoded?.response === 'string') {
    responseText = decoded.response;
    try {
      decoded = JSON.parse(responseText);
    } catch {
      decoded = undefined;
    }
  }
  if (decoded !== undefined) return normalize(decoded);

  let firstFailure = null;
  const rejected = [];
  let attempts = 0;
  const consider = (candidate) => {
    if (!candidate || rejected.some((span) => spanContains(span, candidate))) return null;
    attempts += 1;
    let parsed;
    try {
      parsed = JSON.parse(candidate.text);
    } catch {
      firstFailure ??= new Error('JSON parsing failed');
      return null;
    }
    try {
      return normalize(parsed);
    } catch (error) {
      firstFailure ??= error;
      rejected.push(candidate);
      return null;
    }
  };
  for (const candidate of jsonCandidates(responseText)) {
    if (attempts >= JSON_CANDIDATE_LIMIT) break;
    const action = consider(candidate);
    if (action) return action;
  }
  const legacy = legacyJsonSpan(responseText);
  if (legacy && !rejected.some((span) => spanContains(span, legacy))) {
    const action = consider(legacy);
    if (action) return action;
  }
  if (!firstFailure) throw new Error('No JSON object found in response');
  throw firstFailure;
}

export function extractAndValidateAction(rawOutput, scope = 'browser') {
  return extractValidated(rawOutput, (parsed) => normalizeAction(parsed, scope));
}

export function extractAndValidatePlan(rawOutput) {
  return extractValidated(rawOutput, normalizePlan);
}

function allowedActionsFor(scope) {
  if (normalizeExecScope(scope) === 'read-only') return new Set(READ_ONLY_ACTIONS);
  return new Set([...ALLOWED_ACTIONS, ...localActionsFor(scope)]);
}

function requireLocalFields(action, actionName) {
  for (const field of LOCAL_REQUIRED_FIELDS[actionName] || []) {
    const value = action[field];
    if (typeof value !== 'string' || (field !== 'content' && value.trim() === '')) {
      throw new Error(`Action "${actionName}" needs a "${field}" string`);
    }
  }
}

const isPresent = (value) => !actionFieldIsEmpty(value);
const isNonEmptyString = (value) => typeof value === 'string' && value.trim() !== '';
const isDoneMessage = (value) => isNonEmptyString(value) || (
  value !== null && typeof value === 'object' && (Array.isArray(value) ? value.length > 0 : Object.keys(value).length > 0)
);
const isStringArray = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string');
const hasTarget = (action) => isPresent(action.ref) || (isPresent(action.x) && isPresent(action.y));
const hasDestination = (action) => isPresent(action.toRef) || (isPresent(action.toX) && isPresent(action.toY));
const hasDesktopPoint = (action) => isPresent(action.x) && isPresent(action.y);

const REQUIRED_ARG_RULES = {
  click: { ok: hasTarget, need: 'a "ref" or both "x" and "y"' },
  double_click: { ok: hasTarget, need: 'a "ref" or both "x" and "y"' },
  right_click: { ok: hasTarget, need: 'a "ref" or both "x" and "y"' },
  click_at: { ok: (a) => isPresent(a.x) && isPresent(a.y), need: 'both "x" and "y"' },
  hover: { ok: (a) => isPresent(a.ref), need: 'a "ref"' },
  drag: { ok: (a) => hasTarget(a) && hasDestination(a), need: 'a source ("ref" or "x" and "y") and a destination ("toRef" or "toX" and "toY")' },
  type: { ok: (a) => isPresent(a.ref) && typeof a.text === 'string', need: 'a "ref" and a "text" string (use "" to clear)' },
  form_input: { ok: (a) => isPresent(a.ref) && (a.option == null || typeof a.option === 'string' || (Array.isArray(a.option) && a.option.every((item) => typeof item === 'string'))) && (typeof a.text === 'string' || typeof a.option === 'string' || Array.isArray(a.option) || typeof a.checked === 'boolean'), need: 'a "ref" and one of "text", "option" (string or string array) or "checked"' },
  upload: { ok: (a) => isPresent(a.ref) && (isNonEmptyString(a.path || a.text) || (Array.isArray(a.files) && a.files.length > 0)), need: 'a "ref" and a "path" string or "files" string array' },
  navigate: { ok: (a) => isNonEmptyString(a.url), need: 'a "url" string' },
  new_tab: { ok: (a) => isNonEmptyString(a.url), need: 'a "url" string' },
  switch_tab: { ok: (a) => isPresent(a.tabId), need: 'a "tabId"' },
  find: { ok: (a) => isNonEmptyString(a.query || a.text), need: 'a "query" string' },
  javascript: { ok: (a) => isNonEmptyString(a.code || a.script || a.text), need: 'a "code" string' },
  wait: { ok: (a) => isPresent(a.ref) || isPresent(a.text) || isNonEmptyString(a.url) || isPresent(a.timeoutMs), need: 'a "ref", "text", "url" or "timeoutMs"' },
  call_tool: { ok: (a) => isNonEmptyString(a.tool || a.text), need: 'a "tool" string' },
  press_key: { ok: (a) => typeof a.key === 'string' && hasKeyArg(a.key), need: 'a "key" string' },
  history: { ok: (a) => isPresent(a.go), need: 'a "go" of "back", "forward" or "reload"' },
  dialog: { ok: (a) => typeof a.accept === 'boolean', need: 'a boolean "accept"' },
  get_read_result: { ok: (a) => typeof a.id === 'string' && a.id.trim() !== '', need: 'an "id" string' },
  save_download: { ok: (a) => isPresent(a.source) && isPresent(a.format), need: 'a "source" ("extract_table" or "read") and a "format" ("csv", "tsv", "json", or "md")' },
  desktop_focus: { ok: (a) => typeof a.id === 'string' && /^[1-9][0-9]*$/.test(a.id), need: 'a window "id" string from desktop_list_windows' },
  desktop_launch: { ok: (a) => isNonEmptyString(a.text), need: 'an application name or executable path in "text"' },
  desktop_click: { ok: hasDesktopPoint, need: 'both "x" and "y"' },
  desktop_drag: { ok: (a) => hasDesktopPoint(a) && isPresent(a.toX) && isPresent(a.toY), need: '"x", "y", "toX" and "toY"' },
  desktop_scroll: { ok: (a) => isPresent(a.direction) && isPresent(a.amount), need: 'a "direction" and an "amount"' },
  desktop_type: { ok: (a) => typeof a.text === 'string' && a.text.length > 0 && a.text.length <= 4096, need: 'a "text" string of 1–4096 characters' },
  desktop_key: { ok: (a) => isNonEmptyString(a.key), need: 'a "key" string' },
  done: { ok: (a) => isDoneMessage(a.message), need: 'a non-empty "message"' },
};

const isNonNegativeIntegerArg = (value) => {
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(number) && number >= 0;
};

const oneOfArg = (values) => ({
  ok: (value) => typeof value === 'string' && values.includes(value.trim().toLowerCase()),
  normalize: (value) => value.trim().toLowerCase(),
  need: `one of ${values.map((item) => `"${item}"`).join(', ')}`,
});

const stringArg = { ok: (value) => typeof value === 'string', need: 'a string' };
const desktopCoordinateArg = { ok: isNonNegativeIntegerArg, normalize: Number, need: 'a non-negative integer' };
const desktopPointArgs = { x: desktopCoordinateArg, y: desktopCoordinateArg };

const TYPED_ARG_RULES = {
  type: { press_enter: { ok: (value) => typeof value === 'boolean', need: 'a boolean' } },
  upload: { path: stringArg, text: stringArg, files: { ok: (value) => Array.isArray(value) && value.every(isNonEmptyString), need: 'a non-empty filename string array' } },
  find: { query: stringArg },
  javascript: { code: stringArg },
  call_tool: { tool: stringArg, args: { ok: (value) => typeof value === 'object' && !Array.isArray(value), need: 'an object' } },
  scroll: {
    amount: { ok: isNonNegativeIntegerArg, integer: true, need: 'a non-negative integer' },
    direction: oneOfArg(['down', 'up', 'left', 'right']),
  },
  wait: { state: oneOfArg(['visible', 'hidden']), url: stringArg, text: stringArg },
  history: { go: oneOfArg(['back', 'forward', 'reload']) },
  extract_table: {
    format: {
      ok: (value) => typeof value === 'string' && ['tsv', 'json', 'csv', 'md'].includes(value.trim().toLowerCase()),
      normalize: (value) => {
        const lower = value.trim().toLowerCase();
        return lower === 'csv' || lower === 'md' ? 'tsv' : lower;
      },
      need: 'one of "tsv", "json", "csv", "md"',
    },
  },
  save_download: {
    source: oneOfArg(['extract_table', 'read']),
    format: oneOfArg(['csv', 'tsv', 'json', 'md']),
    all: { ok: (value) => typeof value === 'boolean', need: 'a boolean' },
  },
  desktop_click: {
    ...desktopPointArgs,
    button: oneOfArg(['left', 'right', 'middle']),
    count: { ok: (value) => isNonNegativeIntegerArg(value) && [1, 2].includes(Number(value)), normalize: Number, need: '1 or 2' },
  },
  desktop_drag: { ...desktopPointArgs, toX: desktopCoordinateArg, toY: desktopCoordinateArg },
  desktop_scroll: {
    direction: oneOfArg(['down', 'up', 'left', 'right']),
    amount: { ok: (value) => isNonNegativeIntegerArg(value) && Number(value) >= 1 && Number(value) <= 20, normalize: Number, need: 'an integer from 1 to 20' },
  },
  desktop_key: {
    modifiers: {
      ok: (value) => isStringArray(value) && value.every((modifier) => ['ctrl', 'alt', 'shift', 'meta'].includes(modifier.toLowerCase())),
      normalize: (value) => [...new Set(value.map((modifier) => modifier.toLowerCase()))],
      need: 'a string array containing ctrl, alt, shift, or meta',
    },
  },
};

const INTEGER_ARG_FIELDS = ['ref', 'toRef', 'tabId', 'timeoutMs', 'maxLength', 'maxRows', 'maxBytes'];

function requireActionArgs(action, actionName) {
  const rule = REQUIRED_ARG_RULES[actionName];
  if (rule && !rule.ok(action)) {
    throw new Error(`Action "${actionName}" needs ${rule.need}`);
  }
  for (const field of ['x', 'y', 'toX', 'toY']) {
    const value = action[field];
    if (actionFieldIsEmpty(value)) continue;
    if ((typeof value !== 'number' && typeof value !== 'string')
      || !Number.isFinite(Number(value))) {
      throw new Error(`Action "${actionName}" needs "${field}" to be a finite number or numeric string`);
    }
  }
  for (const field of INTEGER_ARG_FIELDS) {
    const value = action[field];
    if (actionFieldIsEmpty(value)) continue;
    let normalized = typeof value === 'string' ? value.trim() : value;
    if (field === 'tabId' && (actionName === 'switch_tab' || actionName === 'close_tab')
      && typeof normalized === 'string' && /^#\d+$/.test(normalized)) {
      normalized = normalized.slice(1);
    }
    if (!isNonNegativeIntegerArg(normalized)) {
      throw new Error(`Action "${actionName}" needs "${field}" to be a non-negative integer`);
    }
    if (['ref', 'toRef'].includes(field) && Number(normalized) === 0) {
      throw new Error(`Action "${actionName}" needs "${field}" to be a positive integer`);
    }
    if (normalized !== value) action[field] = normalized;
  }
  for (const [field, rule] of Object.entries(TYPED_ARG_RULES[actionName] ?? {})) {
    const value = action[field];
    if (value == null) continue;
    if (rule.normalize && actionFieldIsEmpty(value)) {
      delete action[field];
      continue;
    }
    const normalized = rule.integer && typeof value === 'string' ? value.trim() : value;
    if (!rule.ok(normalized)) {
      throw new Error(`Action "${actionName}" needs "${field}" to be ${rule.need}`);
    }
    if (rule.normalize) action[field] = rule.normalize(normalized);
    else if (normalized !== value) action[field] = normalized;
  }
}

const MAX_FOLLOWUPS = 3;
const FOLLOWUP_LENGTH = 80;

function normalizeFollowups(value) {
  if (!Array.isArray(value)) return null;
  const items = value
    .filter((item) => typeof item === 'string')
    .map((item) => clipText(item.trim(), FOLLOWUP_LENGTH).trim())
    .filter(Boolean)
    .slice(0, MAX_FOLLOWUPS);
  return items.length ? items : null;
}

function unwrapAction(value, allowed) {
  const keys = Object.keys(value);
  if (keys.length !== 1) return value;
  const key = keys[0];
  const action = key.trim().toLowerCase();
  if (!allowed.has(action)) return value;
  const args = value[key];
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.hasOwn(args, 'action')) return value;
  return { ...args, action };
}

function normalizeAction(parsed, scope = 'browser') {
  if (Array.isArray(parsed)) {
    parsed = parsed.length > 1 ? { action: 'batch', actions: parsed } : parsed[0];
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Action must be a single JSON object, but received non-object');
  }

  if (Array.isArray(parsed.actions) && !parsed.action) {
    if (parsed.actions.length === 1) {
      parsed = parsed.actions[0];
    } else if (parsed.actions.length > 1) {
      parsed = { ...parsed, action: 'batch' };
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Action must be a single JSON object, but received non-object');
  }

  const allowed = allowedActionsFor(scope);
  if (!Object.hasOwn(parsed, 'action')) parsed = unwrapAction(parsed, allowed);
  if (!parsed.action || typeof parsed.action !== 'string') {
    throw new Error('Missing "action" string field in action object');
  }

  const actionName = parsed.action.toLowerCase().trim();

  if (!allowed.has(actionName)) {
    throw new Error(`Action "${actionName}" is not allowed. Allowed actions are: ${Array.from(allowed).join(', ')}`);
  }

  parsed.action = actionName;

  if (actionName !== 'call_tool') hoistArgsFields(parsed);
  requireLocalFields(parsed, actionName);

  if (actionName === 'batch') return normalizeBatch(parsed, scope);

  if (actionName === 'done') {
    if (actionFieldIsEmpty(parsed.message) || (parsed.message && typeof parsed.message === 'object' && !isDoneMessage(parsed.message))) {
      parsed.message = [parsed.answer, parsed.text, parsed.result, parsed.summary].find(isDoneMessage);
    }
    parsed.followups = normalizeFollowups(parsed.followups);
    if (!parsed.followups) delete parsed.followups;
  }

  requireActionArgs(parsed, actionName);

  if (!parsed.reason) {
    parsed.reason = typeof parsed.message === 'string' && parsed.message ? parsed.message : `Perform ${actionName}`;
  }

  return parsed;
}

function normalizeBatch(batch, scope) {
  const items = batch.actions;
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('batch needs a non-empty "actions" array');
  }
  if (items.length > MAX_BATCH_ACTIONS) {
    throw new Error(`batch allows at most ${MAX_BATCH_ACTIONS} actions, but received ${items.length}`);
  }
  const fallbackReason = items.length === 1 ? batch.reason : '';
  const actions = items.map((item, index) => normalizeBatchItem(item, index, fallbackReason, scope));
  if (actions.length === 1) return actions[0];
  if (actions.some((item) => item.action === 'read_file')) {
    const labelBudget = actions.reduce((total, item) => total + item.action.length + RESULT_TARGET_LENGTH + 5, 0);
    const readLimit = batchDetailLimit(actions.length, labelBudget) - READ_FILE_METADATA_BUDGET;
    for (const item of actions) {
      if (item.action === 'read_file') item.maxLength = clampInt(item.maxLength, 1, readLimit, readLimit);
    }
  }
  batch.actions = actions;
  if (!batch.reason) {
    batch.reason = `Perform ${actions.map((item) => item.action).join(', ')}`;
  }
  return batch;
}

function normalizeBatchItem(item, index, fallbackReason, scope) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new Error(`Batch action ${index + 1} must be a JSON object`);
  }
  const allowed = batchActionsFor(scope);
  if (!Object.hasOwn(item, 'action')) {
    if (typeof item.type === 'string' && allowed.has(item.type.trim().toLowerCase())) {
      const { type, ...args } = item;
      item = { ...args, action: type };
    } else {
      item = unwrapAction(item, allowed);
    }
  }
  if (!item.action || typeof item.action !== 'string') {
    throw new Error(`Batch action ${index + 1} is missing the "action" string field`);
  }
  const actionName = item.action.toLowerCase().trim();
  if (!allowed.has(actionName)) {
    throw new Error(`Action "${actionName}" is not allowed inside batch. Batch actions are: ${Array.from(allowed).join(', ')}`);
  }
  item.action = actionName;
  hoistArgsFields(item);
  requireLocalFields(item, actionName);
  requireActionArgs(item, actionName);
  if (!item.reason) {
    item.reason = fallbackReason || `Perform ${actionName}`;
  }
  return item;
}

export function stripAnsi(text) {
  return String(text || '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
}

export function parseStreamLine(line) {
  const clean = stripAnsi(line).trim();
  if (!clean.startsWith('{')) return null;
  try {
    return JSON.parse(clean);
  } catch {
    return null;
  }
}

const REASONING_KIND = /think|reason|thought/i;
const REASONING_FIELDS = ['thinking', 'reasoning', 'thought'];
const REASONING_KIND_TEXT_FIELDS = ['text_delta', 'text', 'content'];

function firstText(source, fields) {
  for (const field of fields) {
    if (typeof source[field] === 'string' && source[field]) return source[field];
  }
  return '';
}

export function reasoningFromStreamEvent(event) {
  if (!event || typeof event !== 'object' || event.event === 'result') return '';
  const step = event.step_update && typeof event.step_update === 'object' ? event.step_update : event;
  const named = firstText(step, REASONING_FIELDS);
  if (named) return named;
  const kind = step === event ? event.event : step.step_type;
  return REASONING_KIND.test(String(kind || '')) ? firstText(step, REASONING_KIND_TEXT_FIELDS) : '';
}

function valueFromResultEvent(event, extract) {
  if (!event || event.event !== 'result') return null;
  const result = event.result || {};
  if (result.structured_output && typeof result.structured_output === 'object') {
    return extract(result.structured_output);
  }
  if (typeof result.response === 'string' && result.response.trim()) {
    return extract(result.response);
  }
  return null;
}

export function actionFromResultEvent(event, scope = 'browser') {
  return valueFromResultEvent(event, (value) => extractAndValidateAction(value, scope));
}

export function planFromResultEvent(event) {
  return valueFromResultEvent(event, extractAndValidatePlan);
}
