import { CLIPPED_ELEMENTS_NOTE, COLLAPSED_ELEMENTS_NOTE, collectCustomElements, controlDisabled, CUSTOM_GRID_ROLES, CUSTOM_INTERACTIVE_ROLES, customRoleCountExpression, customRolePagePrelude, describedCustomRole, formatUnreadFrameLabels, FRAME_TEXT_LIMIT, frameTextBlock, getFrameContextScript, getSnapshotScript, INTERACTIVE_QUERY, isNonEmptyFrameDoc, labelHelpersSource, MAX_FRAME_PROBES, PDF_VIEWER_NOTE, pageModalHelpersSource, redactFrameLabel, redactSensitiveBodyText, SRCDOC_FRAME_LABEL, uncheckedBlankFramesNote, unreadFramesNote, viewportGapOf } from './dom-snapshot.js';
import { bytesFromBase64, jpegPixelSize } from './gif-frames.js';
import { ignoreError, ignoreErrorAsync } from './ignore-error.js';
import { getPageFingerprintScript, PAGE_FINGERPRINT_SCRIPT } from './page-fingerprint.js';
import { ACTION_RESULT_CAP, capTextOnce, clampInt, clipText, countPdfPages, DIALOG_MESSAGE_CAP, DOWNLOAD_MIME_TYPES, formatSearchDetail, formatToolsDetail, MAX_DOWNLOAD_BYTES, MAX_PDF_BYTES, redactNetUrl, sanitizeDownloadFilename, sanitizePdfFilename, saveBlobToFile, sliceRead, sliceTable, utf8ByteLength } from './page-tools.js';
import { MODEL_SCREEN_JPEG_QUALITY, MODEL_SCREEN_MAX_SIDE, modelScreenFrameFits } from './screen-capture.js';
import { createSecretVault, isSecretAllowedForUrl } from '../secret-values.js';
import { mcpGoalHostAllowed } from '../mcp-policy.js';
import { buildMcpActivationGuard, CANCEL_MCP_MOUSE_ACTIVATION, EARLY_MCP_ACTIVATION_GUARD, STOP_MCP_ACTIVATION_GUARD } from './page-scripts/mcp-activation.js';
import { buildResolveAndClickScript, buildHoverScript } from './page-scripts/click.js';
import { buildFocusAndSelectScript, buildCommitValueScript, buildFormInputScript, buildReadValueScript, buildSettledReadValueScript, buildTypedTextCheckScript, normalizeInputTextForTag } from './page-scripts/input.js';
import { buildFindScript, buildReadTextScript, buildExtractTableScript, buildFindSearchScript } from './page-scripts/read.js';
import { buildWaitProbeScript, buildFrameHostShownScript, buildSiteToolScript, buildPageScript, buildClearRefsScript } from './page-scripts/control.js';
import { buildFileInputScript, buildDropTargetScript } from './page-scripts/upload.js';
import { buildSmartScrollScript, buildScrollRefScript } from './page-scripts/scroll.js';
import { buildSettleScript, buildSettleWatchScript, buildSettleReadScript, buildSettleStopScript } from './page-scripts/settle.js';
import { dropAimSource, findRefSource, frameOffsetSource, hitTestSource, sanitizeRef } from './page-scripts/shared.js';

export { PAGE_FINGERPRINT_SCRIPT, redactFrameLabel, redactNetUrl };
export {
  buildResolveAndClickScript,
  buildFocusAndSelectScript,
  buildCommitValueScript,
  buildFormInputScript,
  buildFindScript,
  buildReadTextScript,
  buildExtractTableScript,
  buildWaitProbeScript,
  buildFrameHostShownScript,
  buildFileInputScript,
  buildDropTargetScript,
  buildFindSearchScript,
  buildSiteToolScript,
  buildPageScript,
  buildClearRefsScript,
  buildReadValueScript,
  buildSettledReadValueScript,
  buildTypedTextCheckScript,
  buildHoverScript,
  buildSmartScrollScript,
  buildScrollRefScript,
  buildSettleScript,
  buildSettleWatchScript,
  buildSettleReadScript,
  buildSettleStopScript,
};

const PANEL_SHOT_MAX_SIDE = 1024;
const PANEL_SHOT_MAX_LENGTH = 250000;

function logIgnored(error) {
  console.debug('CDP command ignored:', error?.message || error);
}

function isContextLostError(error) {
  return /Cannot find context with specified id|Execution context was destroyed|Cannot find default execution context/i.test(String(error?.message || ''));
}

function decodedJpegSize(data) {
  if (typeof data !== 'string' || !data) return null;
  try {
    return jpegPixelSize(bytesFromBase64(data));
  } catch {
    return null;
  }
}

function isEvaluationError(error) {
  return Boolean(error?.isEvaluationError) || String(error?.message || '').startsWith('CDP evaluation error:');
}

function parseSecretOrigin(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return '';
  try {
    const { origin } = new URL(rawUrl);
    return origin && origin !== 'null' ? origin.toLowerCase() : '';
  } catch {
    return '';
  }
}

function evaluationError(details, fallback) {
  const detail = details ? JSON.stringify(details) : '';
  return new Error(detail ? `${fallback}: ${detail}` : fallback);
}

function customRoleSignature(matches) {
  return matches
    .filter((item) => item.role && item.backendDOMNodeId)
    .map((item) => `${item.backendDOMNodeId}:${item.role}`)
    .sort()
    .join('\n');
}

function valueFailure(result, fallbackReason) {
  const reason = result?.reason || fallbackReason;
  return { ok: false, reason, ...(reason === 'value_rejected' && result.value !== undefined ? { value: result.value } : {}) };
}

const MODIFIER_BITS = new Map([
  ['alt', 1], ['option', 1],
  ['ctrl', 2], ['control', 2],
  ['meta', 4], ['cmd', 4], ['command', 4], ['win', 4],
  ['shift', 8],
]);

function modifierNames(modifiers) {
  const names = Array.isArray(modifiers) ? modifiers : String(modifiers || '').split('+');
  return names.map((name) => String(name || '').toLowerCase().trim()).filter(Boolean);
}

export function modifierBits(modifiers) {
  return modifierNames(modifiers).reduce((mod, name) => mod | (MODIFIER_BITS.get(name) || 0), 0);
}

const DIALOG_EXEMPT_METHODS = new Set(['Page.handleJavaScriptDialog', 'Target.getTargetInfo']);

const LONG_LIVED_REQUEST_TYPES = new Set(['EventSource', 'WebSocket', 'Ping']);
const OOPIF_NETWORK_RESOURCE_TYPES = new Set(['Document', 'XHR', 'Fetch', 'EventSource', 'WebSocket']);
const FRAME_TARGET_TYPES = new Set(['iframe', 'page']);
const WORKER_TARGET_TYPES = new Set(['worker', 'service_worker']);

function isFrameTargetType(type) {
  return FRAME_TARGET_TYPES.has(type);
}

function isWorkerTargetType(type) {
  return WORKER_TARGET_TYPES.has(type);
}

function shouldTrackChildNetworkType(source, childSession, type) {
  if (!source?.sessionId || !isFrameTargetType(childSession?.type)) return true;
  return OOPIF_NETWORK_RESOURCE_TYPES.has(type);
}

function networkRequestKey(sessionId, requestId) {
  if (!requestId) return '';
  return sessionId ? `${sessionId}:${requestId}` : requestId;
}
function executionContextPrefix(sessionId) {
  return `${sessionId || ''}\0`;
}

function executionContextKey(sessionId, contextId) {
  return `${executionContextPrefix(sessionId)}${contextId}`;
}
const SETTLE_TIMEOUT_MS = 3000;
const SETTLE_REPEAT_TIMEOUT_MS = 1000;
const SETTLE_STALE_REQUEST_MS = 1000;
const SETTLE_POLL_MS = 40;
const SETTLE_POLL_MIN_MS = 5;
const UPLOAD_DIRECTORY_WAIT_MS = 30000;
const UPLOAD_DIRECTORY_POLL_MS = 25;

export function hiddenSettleDelayMs(idle, quietMs) {
  if (!(idle >= 0) || idle >= quietMs) return SETTLE_POLL_MS;
  return Math.min(SETTLE_POLL_MS, Math.max(SETTLE_POLL_MIN_MS, quietMs - idle));
}

function isClickCoordinate(value) {
  return (typeof value === 'number' || (typeof value === 'string' && value.trim() !== ''))
    && Number.isFinite(Number(value));
}

function hoverMoveBeforeClick(x, y, modifiers) {
  return { type: 'mouseMoved', x, y, modifiers };
}

const REF_CLEANUP_TIMEOUT_MS = 1000;
const PAGE_FINGERPRINT_EXTERNAL_SCRIPT = getPageFingerprintScript({ externalFrames: true });
export const MAX_CHILD_FRAMES = 8;
export const MAX_FRAME_CONCURRENCY = 4;
export const CUSTOM_ROLE_ELEMENT_LIMIT = 16;
export const FRAME_READ_TIMEOUT_MS = 1500;
const FRAME_REF_BLOCK = 1000;

const FUNCTION_KEYS = Object.fromEntries(Array.from({ length: 12 }, (_, index) => {
  const name = `F${index + 1}`;
  return [name.toLowerCase(), { key: name, code: name, vk: 112 + index }];
}));

const NAMED_KEYS = {
  ...FUNCTION_KEYS,
  enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', vk: 9 },
  escape: { key: 'Escape', code: 'Escape', vk: 27 },
  esc: { key: 'Escape', code: 'Escape', vk: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  pageup: { key: 'PageUp', code: 'PageUp', vk: 33 },
  home: { key: 'Home', code: 'Home', vk: 36 },
  end: { key: 'End', code: 'End', vk: 35 },
  delete: { key: 'Delete', code: 'Delete', vk: 46 },
  del: { key: 'Delete', code: 'Delete', vk: 46 },
  insert: { key: 'Insert', code: 'Insert', vk: 45 },
  contextmenu: { key: 'ContextMenu', code: 'ContextMenu', vk: 93 },
  space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
};

const US_SYMBOL_KEYS = Object.fromEntries([
  ['1', '!', 'Digit1', 49],
  ['2', '@', 'Digit2', 50],
  ['3', '#', 'Digit3', 51],
  ['4', '$', 'Digit4', 52],
  ['5', '%', 'Digit5', 53],
  ['6', '^', 'Digit6', 54],
  ['7', '&', 'Digit7', 55],
  ['8', '*', 'Digit8', 56],
  ['9', '(', 'Digit9', 57],
  ['0', ')', 'Digit0', 48],
  [';', ':', 'Semicolon', 186],
  ['=', '+', 'Equal', 187],
  [',', '<', 'Comma', 188],
  ['-', '_', 'Minus', 189],
  ['.', '>', 'Period', 190],
  ['/', '?', 'Slash', 191],
  ['`', '~', 'Backquote', 192],
  ['[', '{', 'BracketLeft', 219],
  ['\\', '|', 'Backslash', 220],
  [']', '}', 'BracketRight', 221],
  ["'", '"', 'Quote', 222],
].flatMap(([unshifted, shifted, code, vk]) => [
  [unshifted, { shifted, code, vk }],
  [shifted, { shifted, code, vk }],
]));

function namedKey(name) {
  const lower = String(name ?? '').toLowerCase().trim();
  return Object.hasOwn(NAMED_KEYS, lower) ? NAMED_KEYS[lower] : null;
}

function isKnownKeyName(name) {
  return name.length === 1 || Boolean(namedKey(name));
}

export function splitKeyCombo(name) {
  const raw = String(name ?? '');
  if (raw.length <= 1 || !raw.includes('+')) return { key: raw, modifiers: [] };
  const plusKey = raw.endsWith('++');
  const parts = (plusKey ? raw.slice(0, -2) : raw).split('+').map((part) => part.trim());
  return { key: plusKey ? '+' : parts.pop(), modifiers: parts };
}

export function keyDescriptor(name, modifiers = 0) {
  const raw = String(name ?? '');
  const named = namedKey(raw) || (raw === ' ' ? NAMED_KEYS.space : null);
  const shortcut = (modifiers & (1 | 2 | 4)) !== 0;
  if (named) {
    return { key: named.key, code: named.code, windowsVirtualKeyCode: named.vk, text: shortcut ? undefined : named.text };
  }
  if (raw.length === 1) {
    const upper = raw.toUpperCase();
    const shifted = (modifiers & 8) !== 0;
    let key = raw;
    let code = '';
    let vk = 0;
    if (/[a-z]/i.test(raw)) {
      code = `Key${upper}`;
      vk = upper.charCodeAt(0);
      if (shifted) key = upper;
    } else if (Object.hasOwn(US_SYMBOL_KEYS, raw)) {
      const symbol = US_SYMBOL_KEYS[raw];
      code = symbol.code;
      vk = symbol.vk;
      if (shifted) key = symbol.shifted;
    }
    return { key, code, windowsVirtualKeyCode: vk, text: shortcut ? undefined : key };
  }
  return { key: raw, code: raw, windowsVirtualKeyCode: 0, text: undefined };
}

export async function dispatchKeyPress(send, name, modifiers = 0) {
  const { key, code, windowsVirtualKeyCode, text } = keyDescriptor(name, modifiers);
  const base = { key, code, windowsVirtualKeyCode, modifiers };
  await send({ ...base, type: text ? 'keyDown' : 'rawKeyDown', ...(text ? { text } : {}) });
  await send({ ...base, type: 'keyUp' });
}

export function flattenFrameTree(frameTree) {
  const out = [];
  function walk(node) {
    if (!node?.frame) return;
    out.push(node.frame);
    for (const child of node.childFrames || []) walk(child);
  }
  walk(frameTree);
  return out;
}

export function networkIsQuiet({ inflight, lastEventAt, now, quietMs }) {
  if (inflight > 0) return false;
  return now - lastEventAt >= quietMs;
}

export function requestBlocksSettle(request, { since = 0, now = Date.now(), staleMs = SETTLE_STALE_REQUEST_MS } = {}) {
  if (!request || request.worker || LONG_LIVED_REQUEST_TYPES.has(request.type)) return false;
  if (request.startedAt < since) return false;
  return request.type === 'Document' || now - request.startedAt < staleMs;
}

export function frameUrlKey(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return String(url || '');
  }
}

export function frameListed(frameUrl, pageUrl, hints) {
  if (!frameUrl || !hints?.length) return false;
  const want = frameUrlKey(frameUrl);
  for (const hint of hints) {
    if (!hint || hint === 'cross-origin-frame') continue;
    if (hint === frameUrl) return true;
    const abs = ignoreError(() => new URL(hint, pageUrl || frameUrl).href, null);
    if (abs && (abs === frameUrl || frameUrlKey(abs) === want)) return true;
    if (frameUrlKey(hint) === want) return true;
  }
  return false;
}

export function shouldReadChildFrame(frameUrl, pageUrl, blockedHints) {
  if (!frameUrl || frameUrl === 'about:blank') return false;
  if (frameUrl === SRCDOC_FRAME_LABEL) return frameListed(frameUrl, pageUrl, blockedHints);
  const crossOrigin = ignoreError(() => new URL(frameUrl).origin !== new URL(pageUrl).origin, true);
  if (crossOrigin) return true;
  return frameListed(frameUrl, pageUrl, blockedHints);
}

function readableFrameUrl(frameUrl) {
  return Boolean(frameUrl);
}

function unreadFrameNotes(unread, uncertainBlankCount = 0) {
  const notes = [];
  if (unread?.length) notes.push(unreadFramesNote(unread.map((url) => redactFrameLabel(url))));
  if (uncertainBlankCount > 0) notes.push(uncheckedBlankFramesNote(uncertainBlankCount));
  return notes;
}

function blankFrameNonEmptyExpression() {
  return `((${isNonEmptyFrameDoc.toString()})(document))`;
}

function settleBeforeDeadline(task, deadline) {
  let timer;
  return Promise.race([
    Promise.resolve(task).then((value) => ({ completed: true, value })),
    new Promise((resolve) => {
      const check = () => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) resolve({ completed: false });
        else timer = setTimeout(check, remaining);
      };
      check();
    }),
  ]).finally(() => clearTimeout(timer));
}

async function runLimited(items, limit, fn) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}
function createCommandLimiter(limit) {
  let active = 0;
  const waiting = [];
  return {
    async run(task) {
      if (active >= limit) await new Promise((resolve) => waiting.push(resolve));
      else active += 1;
      try {
        return await task();
      } finally {
        const next = waiting.shift();
        if (next) next();
        else active -= 1;
      }
    },
  };
}

export function formatConsoleRow(row) {
  const level = String(row?.level || 'log').replace(/[\r\n]+/g, ' ');
  const text = String(row?.text || '').replace(/[\r\n]+/g, ' ');
  return `${level}: ${text}`;
}
function webOriginOf(value) {
  if (typeof value !== 'string' || !value) return '';
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : '';
  } catch {
    return '';
  }
}

const CONSOLE_PREVIEW_LIMIT = 10;
const CONSOLE_PREVIEW_DEPTH = 2;
const CONSOLE_COLLECTION_SUBTYPES = new Set(['map', 'set', 'weakmap', 'weakset']);
const CONSOLE_PREVIEW_SUBTYPES = new Set(['array', 'map', 'set', 'weakmap', 'weakset', 'promise']);
const CONSOLE_STACK_LIMIT = 5;
const CONSOLE_LINE_LIMIT = 500;
const CONSOLE_MIN_STACK_BUDGET = 220;
const CONSOLE_STACK_FN_LIMIT = 40;
const CONSOLE_STACK_URL_LIMIT = 60;

function formatConsolePrimitive(obj) {
  if (!obj || typeof obj !== 'object') return '';
  if (obj.type === 'undefined') return 'undefined';
  if (obj.subtype === 'null') return 'null';
  if (Object.prototype.hasOwnProperty.call(obj, 'value')) return String(obj.value);
  if (obj.unserializableValue != null) return String(obj.unserializableValue);
  return obj.description || obj.className || obj.type || '';
}

function shouldUseConsolePreview(obj) {
  if (!obj || typeof obj !== 'object') return false;
  if (obj.type === 'function') return false;
  return !obj.subtype || CONSOLE_PREVIEW_SUBTYPES.has(obj.subtype);
}

function formatPreviewProp(prop, depth) {
  if (!prop || typeof prop !== 'object') return '';
  if (
    prop.valuePreview
    && depth < CONSOLE_PREVIEW_DEPTH
    && shouldUseConsolePreview(prop)
    && shouldUseConsolePreview(prop.valuePreview)
  ) {
    return formatObjectPreview(prop.valuePreview, depth + 1);
  }
  if (prop.type === 'undefined') return 'undefined';
  if (prop.subtype === 'null') return 'null';
  if (prop.type === 'function') return 'ƒ';
  if (prop.type === 'accessor') return '(...)';
  if (prop.type === 'string') return JSON.stringify(prop.value ?? '');
  if (CONSOLE_COLLECTION_SUBTYPES.has(prop.subtype)) {
    return prop.value || prop.description || prop.subtype;
  }
  if (prop.value != null) return String(prop.value);
  return prop.description || prop.valuePreview?.description || prop.subtype || prop.type || '';
}

function formatObjectPreview(preview, depth = 0) {
  if (!preview || typeof preview !== 'object') return '';
  if (!shouldUseConsolePreview(preview)) {
    return preview.description || preview.value || preview.className || preview.subtype || preview.type || '';
  }
  if (Array.isArray(preview.entries)) {
    const entries = preview.entries.slice(0, CONSOLE_PREVIEW_LIMIT).map((entry) => {
      const valueText = formatObjectPreview(entry?.value, depth + 1);
      if (!entry?.key) return valueText;
      return `${formatObjectPreview(entry.key, depth + 1)} => ${valueText}`;
    });
    if (preview.overflow || preview.entries.length > CONSOLE_PREVIEW_LIMIT) entries.push('...');
    const prefix = preview.description ? `${preview.description} ` : '';
    return `${prefix}{${entries.join(', ')}}`;
  }
  if (CONSOLE_COLLECTION_SUBTYPES.has(preview.subtype)) {
    return preview.description || preview.value || preview.className || preview.subtype || '';
  }
  if (!Array.isArray(preview.properties)) {
    if (preview.type === 'string') return JSON.stringify(preview.value ?? '');
    return formatConsolePrimitive(preview);
  }
  const props = preview.properties;
  if (preview.subtype === 'array') {
    const items = props.slice(0, CONSOLE_PREVIEW_LIMIT).map((prop) => (
      /^\d+$/.test(prop.name) ? formatPreviewProp(prop, depth) : `${prop.name}: ${formatPreviewProp(prop, depth)}`
    ));
    if (preview.overflow || props.length > CONSOLE_PREVIEW_LIMIT) items.push('...');
    return `[${items.join(', ')}]`;
  }
  if (props.length === 0 && !preview.overflow) {
    return preview.description && preview.description !== 'Object' ? preview.description : '{}';
  }
  const items = props.slice(0, CONSOLE_PREVIEW_LIMIT).map((prop) => `${prop.name}: ${formatPreviewProp(prop, depth)}`);
  if (preview.overflow || props.length > CONSOLE_PREVIEW_LIMIT) items.push('...');
  return `{${items.join(', ')}}`;
}

function formatConsoleArg(arg) {
  if (!arg || typeof arg !== 'object') return '';
  if (arg.type === 'undefined') return 'undefined';
  if (arg.subtype === 'null') return 'null';
  if (Object.prototype.hasOwnProperty.call(arg, 'value')) return String(arg.value);
  if (arg.unserializableValue != null) return String(arg.unserializableValue);
  if (arg.preview && shouldUseConsolePreview(arg) && shouldUseConsolePreview(arg.preview)) {
    return formatObjectPreview(arg.preview, 0);
  }
  return arg.description || arg.className || arg.type || '';
}

function formatConsoleNumberArg(arg, parseFn) {
  if (!arg || arg.type === 'symbol') return 'NaN';
  const raw = Object.prototype.hasOwnProperty.call(arg, 'value')
    ? arg.value
    : (arg.unserializableValue ?? arg.description);
  const num = parseFn(raw);
  return Number.isNaN(num) ? 'NaN' : String(num);
}

function formatConsoleArgs(args) {
  if (!Array.isArray(args) || args.length === 0) return '';
  const first = args[0];
  if (args.length > 1 && first?.type === 'string' && typeof first.value === 'string' && /%[sdifoOc%]/.test(first.value)) {
    let argIdx = 1;
    const formatted = first.value.replace(/%([sdifoOc%])/g, (match, spec) => {
      if (spec === '%') return '%';
      if (argIdx >= args.length) return match;
      const arg = args[argIdx++];
      if (spec === 'c') return '';
      if (spec === 'd' || spec === 'i') return formatConsoleNumberArg(arg, (raw) => Number.parseInt(raw, 10));
      if (spec === 'f') return formatConsoleNumberArg(arg, (raw) => Number.parseFloat(raw));
      return formatConsoleArg(arg);
    });
    const rest = args.slice(argIdx).map(formatConsoleArg);
    return (formatted ? [formatted, ...rest] : rest).join(' ');
  }
  return args.map(formatConsoleArg).join(' ');
}

function formatConsoleText(text, redact) {
  const masked = redact(text);
  const singleLine = masked.replace(/[\r\n]+/g, ' ');
  return singleLine === masked ? masked : redact(singleLine);
}

function formatConsoleStack(stackTrace, budget, redact) {
  const frames = stackTrace?.callFrames;
  if (!Array.isArray(frames) || frames.length === 0) return '';
  const shown = [];
  let used = 0;
  const maxFrames = Math.min(frames.length, CONSOLE_STACK_LIMIT);
  for (let i = 0; i < maxFrames; i += 1) {
    const frame = frames[i];
    const fn = clipText(formatConsoleText(String(frame?.functionName || '(anonymous)'), redact), CONSOLE_STACK_FN_LIMIT);
    const url = frame?.url ? clipText(redactNetUrl(frame.url, redact), CONSOLE_STACK_URL_LIMIT) : '<anonymous>';
    const line = Number.isFinite(frame?.lineNumber) ? frame.lineNumber + 1 : 0;
    const col = Number.isFinite(frame?.columnNumber) ? frame.columnNumber + 1 : 0;
    const entry = `at ${fn} (${url}:${line}:${col})`;
    const remaining = frames.length - (i + 1);
    const suffix = remaining > 0 ? ` +${remaining} more` : '';
    const nextUsed = used + (shown.length > 0 ? 1 : 0) + entry.length;
    if (nextUsed + suffix.length > budget) break;
    shown.push(entry);
    used = nextUsed;
  }
  const remaining = frames.length - shown.length;
  if (remaining > 0) shown.push(`+${remaining} more`);
  return shown.join(' ');
}

export function formatNetworkRow(row) {
  const parts = [row.method, row.status, row.url];
  if (row.redirectTo) parts.push(`→ ${row.redirectTo}`);
  if (row.error) parts.push(row.error);
  if (row.closed) parts.push('(closed)');
  return parts.filter((part) => part !== '' && part != null).join(' ');
}

function tableCursor(cursor) {
  if (!cursor) return { start: 0, digest: '' };
  const parsed = /^(\d+)\.([0-9a-f]{8})$/.exec(String(cursor).trim());
  if (!parsed) return { invalid: true };
  return { start: Number(parsed[1]), digest: parsed[2] };
}

function normalizeExtractTableFormat(format) {
  const kind = typeof format === 'string' ? format.trim().toLowerCase() : (format || 'tsv');
  if (!kind) return 'tsv';
  if (kind === 'csv' || kind === 'md') return 'tsv';
  if (kind === 'tsv' || kind === 'json') return kind;
  return null;
}

export function formatExtractedTable(raw, { format = 'tsv', maxRows, maxLength, cursor } = {}) {
  const kind = normalizeExtractTableFormat(format);
  if (!kind) return { ok: false, reason: 'bad_format' };
  const parsed = tableCursor(cursor);
  if (parsed.invalid) return { ok: false, reason: 'invalid_cursor' };
  if (!raw?.ok) return { ok: false, reason: raw?.reason || 'not_found' };
  const pageRows = clampInt(maxRows, 1, 1000, 1000);
  const pageLength = clampInt(maxLength, 200, 20000, 8000);
  const paging = raw.paging;
  if (!paging || parsed.start > paging.total || (parsed.digest && parsed.digest !== paging.digest)) {
    return { ok: true, detail: 'stale: the table changed since the previous page. Call extract_table again with no cursor.' };
  }
  const sliced = sliceTable(raw.table, { maxRows: pageRows, maxLength: pageLength, format: kind });
  if (sliced.tooWide) {
    const again = parsed.start ? ' and the same cursor' : '';
    const hint = sliced.minLength <= 20000 ? `Call extract_table again with maxLength ${sliced.minLength} or more${again}.` : 'The headers and first row exceed the 20000-character page limit, so this table cannot be paged.';
    return { ok: true, detail: `too_wide: the headers and first row need at least ${sliced.minLength} characters but maxLength is ${sliced.budget}. ${hint}` };
  }
  const offset = parsed.start + sliced.offset;
  const end = offset + sliced.count;
  const truncated = sliced.count > 0 && end < paging.total;
  const range = sliced.count
    ? `rows=${offset + 1}-${end} of ${paging.total}`
    : `rows=0 of ${paging.total}`;
  const coverage = raw.table?.coverage;
  const declared = coverage?.declaredRows ?? null;
  const unknownTotal = coverage?.unknownTotal === true;
  const renderedOnly = Boolean(coverage?.renderedOnly) || unknownTotal;
  const pageIndices = coverage ? coverage.rowIndices.slice(sliced.offset, sliced.offset + sliced.count).filter((index) => index != null) : [];
  const rowindex = pageIndices.length
    ? ` rowindex=${pageIndices.reduce((min, index) => Math.min(min, index), Infinity)}-${pageIndices.reduce((max, index) => Math.max(max, index), 0)}`
    : '';
  const declaredText = declared != null ? ` declared_rows=${declared}` : '';
  const declaredColumnsText = coverage?.declaredColumns != null ? ` declared_columns=${coverage.declaredColumns}` : '';
  const warning = coverage?.missingColumns
    ? (coverage.missingRows ? 'rendered_rows_and_columns_only' : 'rendered_columns_only')
    : 'rendered_rows_only';
  const coverageText = renderedOnly ? ` coverage=rendered_only warning=${warning}` : '';
  const unknownText = unknownTotal ? ' total=unconfirmed' : '';
  const nextCursor = truncated ? `${end}.${paging.digest}` : '';
  const tail = nextCursor ? `cursor=${nextCursor}` : (renderedOnly ? 'rendered_only' : 'end');
  const cellClip = sliced.clipped || raw.table?.bounded ? ' clipped=cells' : '';
  const columnClip = raw.table?.columnsBounded ? ' clipped=columns' : '';
  const hasHeaders = Array.isArray(raw.table?.headers);
  const headersToken = hasHeaders ? '' : ' headers=none';
  const clipped = Boolean(sliced.clipped || raw.table?.bounded || raw.table?.columnsBounded);
  const frameUrl = raw.frame ? redactFrameLabel(raw.frame.url) : '';
  const source = raw.frame ? (frameUrl ? `frame ${frameUrl}` : 'frame') : raw.source;
  return {
    ok: true,
    detail: `source=${source} format=${kind} ${range}${declaredText}${rowindex}${declaredColumnsText}${coverageText}${unknownText}${cellClip}${columnClip}${headersToken} ${tail}\n${sliced.content}`,
    download: {
      format: kind,
      exact: !renderedOnly && !clipped,
      hasHeaders,
      rowCount: sliced.count,
      body: sliced.content,
      nextCursor,
    },
  };
}

export function isAbsolutePath(file) {
  const value = normalizeUploadPath(file);
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('/');
}

function normalizeUploadPath(file) {
  const value = String(file || '').trim();
  const quote = value[0];
  return value.length >= 2 && (quote === '"' || quote === "'") && value.endsWith(quote)
    ? value.slice(1, -1)
    : value;
}

const UPLOAD_MIME_BY_EXTENSION = {
  pdf: ['application/pdf'],
  txt: ['text/plain'],
  csv: ['text/csv', 'application/vnd.ms-excel'],
  html: ['text/html'],
  htm: ['text/html'],
  css: ['text/css'],
  js: ['text/javascript'],
  json: ['application/json'],
  xml: ['application/xml'],
  zip: ['application/zip'],
  doc: ['application/msword'],
  docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  xls: ['application/vnd.ms-excel'],
  xlsx: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ppt: ['application/vnd.ms-powerpoint'],
  pptx: ['application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  png: ['image/png'],
  jpg: ['image/jpeg'],
  jpeg: ['image/jpeg'],
  gif: ['image/gif'],
  webp: ['image/webp'],
  bmp: ['image/bmp'],
  svg: ['image/svg+xml'],
  mp3: ['audio/mpeg'],
  wav: ['audio/wav'],
  ogg: ['audio/ogg', 'video/ogg', 'application/ogg'],
  mp4: ['video/mp4', 'audio/mp4', 'application/mp4'],
  webm: ['video/webm', 'audio/webm'],
  mov: ['video/quicktime'],
};

function uploadAcceptTokens(accept) {
  return String(accept || '')
    .split(',')
    .map((token) => token.trim().toLowerCase())
    .filter((token) => /^\.[^\s/]+$/.test(token) || /^[^\s/*]+\/(\*|[^\s/*]+)$/.test(token) || token === '*/*');
}

export function findUploadAcceptMismatch(files, accept) {
  const tokens = uploadAcceptTokens(accept);
  if (!tokens.length || tokens.includes('*/*')) return '';
  for (const rawFile of files) {
    const file = normalizeUploadPath(rawFile);
    const name = (file.split(/[\\/]/).pop() || '').toLowerCase();
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 ? name.slice(dot + 1) : '';
    const mimes = Object.hasOwn(UPLOAD_MIME_BY_EXTENSION, ext) ? UPLOAD_MIME_BY_EXTENSION[ext] : undefined;
    let matched = false;
    let undecidable = false;
    for (const token of tokens) {
      if (token.startsWith('.')) {
        if (name.endsWith(token)) matched = true;
      } else if (token.endsWith('/*')) {
        if (!mimes) undecidable = true;
        else if (mimes.some((mime) => mime.startsWith(token.slice(0, -1)))) matched = true;
      } else if (token.includes('/')) {
        if (!mimes) undecidable = true;
        else if (mimes.includes(token)) matched = true;
      }
    }
    if (!matched && !undecidable) return file;
  }
  return '';
}

function normalizePathForCheck(p) {
  return String(p || '').replace(/\\/g, '/').toLowerCase().trim();
}

const PATH_WORD_CHAR = /[\p{L}\p{N}_~@%+\-]/u;
const KOREAN_PARTICLE_AT_START = /^(?:으로는|에서는|에게는|한테는|부터는|까지는|하고|이나|이랑|에는|로는|만을|라도|으로|에서|에게|한테|부터|까지|처럼|보다|랑|나|를|을|은|는|이|가|와|과|도|로|에|의|만)(?=[\s.,;:!?)\]"'”’]|$)/u;
const PATH_SENTENCE_END_AFTER_DOTS = /^\.+(?:\s|$|[)\]"'”’,;:!?])/;

function pathContinuesBefore(text, index) {
  const ch = text[index - 1];
  if (!ch) return false;
  if (ch === '/' || ch === '.') return true;
  if (ch === ':') return /(?:^|[^a-z0-9])[a-z]:$/.test(text.slice(0, index));
  return PATH_WORD_CHAR.test(ch);
}

function pathContinuesAfter(text, index) {
  if (index >= text.length) return false;
  const ch = text[index];
  if (ch === '/') return true;
  if (ch === '.') return !PATH_SENTENCE_END_AFTER_DOTS.test(text.slice(index));
  if (!PATH_WORD_CHAR.test(ch)) return false;
  return !KOREAN_PARTICLE_AT_START.test(text.slice(index));
}

function contextMentionsPath(normContext, normFile) {
  let from = 0;
  while (from < normContext.length) {
    const index = normContext.indexOf(normFile, from);
    if (index < 0) return false;
    if (!pathContinuesBefore(normContext, index) && !pathContinuesAfter(normContext, index + normFile.length)) return true;
    from = index + 1;
  }
  return false;
}

export function isUploadPathAllowed(filePath, { allowedContext = '' } = {}) {
  const normFile = normalizePathForCheck(normalizeUploadPath(filePath));
  if (!normFile) return false;
  if (allowedContext) {
    const normContext = normalizePathForCheck(allowedContext);
    if (contextMentionsPath(normContext, normFile)) return true;
  }
  return false;
}

function uploadPathBasename(filePath) {
  const trimmed = String(filePath || '').replace(/[\\/]+$/, '');
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || '';
}

function isUploadApplied(result, clean, webkitdirectory) {
  if (!result?.changed || !Number.isFinite(result.count)) return false;
  if (!webkitdirectory) return result.count === clean.length;
  if (result.count <= 0) return false;
  const expectedNames = new Set(clean.map(uploadPathBasename).filter(Boolean));
  if (expectedNames.size === 0) return false;
  const roots = Array.isArray(result.relativeRoots) ? result.relativeRoots : [];
  const attachedRoots = new Set(roots);
  return roots.every((root) => expectedNames.has(root)) && [...expectedNames].every((name) => attachedRoots.has(name));
}

async function uploadFilesReadable(files) {
  if (!files.length) return false;
  for (const file of files) {
    let reader;
    try {
      reader = file.stream().getReader();
      await reader.read();
    } catch {
      return false;
    } finally {
      if (reader) {
        try { await reader.cancel(); } catch {}
      }
    }
  }
  return true;
}

function storedSecretScrubber(secretEntries, boundShortValues = true, digitRunShort = false) {
  if (!Array.isArray(secretEntries) || !secretEntries.length) return (text) => text;
  const values = new Set(
    secretEntries
      .map((entry) => (typeof entry === 'string' ? entry : entry?.value))
      .filter((val) => typeof val === 'string' && val.length > 0),
  );
  if (!values.size) return (text) => text;
  const maskPrefix = /^\(filled, \d+ chars\)/;
  const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const wordChar = (char) => Boolean(char) && /[\p{L}\p{M}\p{N}_]/u.test(char);
  const tokenSecrets = [];
  const alternatives = [];
  const fieldLiterals = [];
  for (const value of [...values].sort((a, b) => b.length - a.length)) {
    const literal = escape(value);
    if (boundShortValues && maskPrefix.test(value)) {
      tokenSecrets.push(literal);
      continue;
    }
    fieldLiterals.push(literal);
    if (!boundShortValues || value.length >= 8) {
      alternatives.push(literal);
      continue;
    }
    if (digitRunShort && /^\p{Nd}+$/u.test(value)) {
      alternatives.push(`(?<!\\p{Nd})${literal}(?!\\p{Nd})`);
      continue;
    }
    const chars = [...value];
    const left = wordChar(chars[0]) ? '(?<![\\p{L}\\p{M}\\p{N}_])' : '';
    const right = wordChar(chars.at(-1)) ? '(?![\\p{L}\\p{M}\\p{N}_])' : '';
    alternatives.push(`${left}${literal}${right}`);
  }
  const maskGroup = boundShortValues ? [`(${maskPrefix.source.slice(1)})`] : [];
  const pattern = new RegExp([...tokenSecrets, ...maskGroup, ...alternatives].join('|'), 'gu');
  const fieldPattern = new RegExp([...tokenSecrets, ...maskGroup, ...fieldLiterals].join('|'), 'gu');
  const hasStoredValue = (text, minLength = 1) => {
    for (const value of values) {
      if (value.length >= minLength && text.includes(value)) return true;
    }
    return false;
  };
  const hiddenMask = boundShortValues && hasStoredValue('•••') ? '' : '•••';
  const apply = (active) => (text, { generatedMask = false } = {}) => typeof text === 'string'
    ? text.replace(active, (match, existingMask) => {
      if (boundShortValues && existingMask) return hasStoredValue(match, generatedMask && match === text ? 2 : 1) ? hiddenMask : match;
      let length = String(match.length);
      while (boundShortValues && values.has(`(filled, ${length} chars)`)) length = `0${length}`;
      const mask = `(filled, ${length} chars)`;
      return boundShortValues && hasStoredValue(mask) ? hiddenMask : mask;
    })
    : text;
  const scrubBounded = apply(pattern);
  const scrubField = apply(fieldPattern);
  return (text, options = {}) => (options.fieldValue ? scrubField : scrubBounded)(text, options);
}

export function scrubSecretText(text, secretEntries = [], options = {}) {
  return storedSecretScrubber(secretEntries, true, true)(text, options);
}

export function scrubSnapshotOutput(snapshot, secretEntries = [], isolated = false) {
  if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(secretEntries) || !secretEntries.length) return snapshot;
  const scrub = storedSecretScrubber(secretEntries);
  const scrubContext = (context) => {
    if (typeof context === 'string') return scrub(context);
    if (context && typeof context === 'object' && typeof context.text === 'string') {
      const scrubbed = { ...context, text: scrub(context.text) };
      for (const key of ['head', 'tail', 'idText']) {
        if (typeof context[key] === 'string' && scrub(context[key]) !== context[key]) delete scrubbed[key];
      }
      return scrubbed;
    }
    return context;
  };
  const interactiveElements = Array.isArray(snapshot.interactiveElements)
    ? snapshot.interactiveElements.map((item) => {
      if (!item || typeof item !== 'object') return item;
      const isolatedField = isolated && (item.tag === 'input' || item.tag === 'textarea');
      const editableField = item.tag === 'input'
        || item.tag === 'textarea'
        || item.role === 'textbox'
        || item.role === 'searchbox';
      const { isSecret, isPassword, isPayment, isIdentity } = item.flags || {};
      const generatedMask = isolatedField && Boolean(isSecret || isPassword || isPayment || isIdentity);
      const scrubField = (text, asValue) => scrub(text, { generatedMask, fieldValue: asValue });
      return {
        ...item,
        ...(typeof item.text === 'string' ? { text: scrubField(item.text, editableField) } : {}),
        ...(typeof item.value === 'string' ? { value: scrubField(item.value, true) } : {}),
        ...(typeof item.ariaLabel === 'string' ? { ariaLabel: scrub(item.ariaLabel) } : {}),
        ...(typeof item.placeholder === 'string' ? { placeholder: scrub(item.placeholder) } : {}),
        ...(typeof item.title === 'string' ? { title: scrub(item.title) } : {}),
        ...(typeof item.alt === 'string' ? { alt: scrub(item.alt) } : {}),
        ...(typeof item.iconAlt === 'string' ? { iconAlt: scrub(item.iconAlt) } : {}),
        ...(item.context !== undefined ? { context: scrubContext(item.context) } : {}),
        ...(Array.isArray(item.options) ? { options: item.options.map((opt) => (typeof opt === 'string' ? scrub(opt) : opt)) } : {}),
      };
    })
    : snapshot.interactiveElements;
  return {
    ...snapshot,
    ...(typeof snapshot.title === 'string' ? { title: scrub(snapshot.title) } : {}),
    ...(typeof snapshot.visibleText === 'string' ? { visibleText: scrub(snapshot.visibleText) } : {}),
    ...(typeof snapshot.overflowNote === 'string' ? { overflowNote: scrub(snapshot.overflowNote) } : {}),
    interactiveElements,
  };
}

const targetGuards = new WeakMap();

function guardedTarget(target, assertActive) {
  if (assertActive) targetGuards.set(target, assertActive);
  return target;
}

function childTarget(target, sessionId) {
  return guardedTarget({ tabId: target.tabId, sessionId }, targetGuards.get(target));
}

export class CdpController {
  constructor() {
    this.secretVault = createSecretVault([]);
    this.session = null;
    this.mainDocumentRevision = 0;
    this.commandTimeoutMs = 60000;
    this.uploadDirectoryWaitMs = UPLOAD_DIRECTORY_WAIT_MS;
    this.panelShotTimeoutMs = 4000;
    this.panelShotTimeouts = 0;
    this._boundEvent = null;
    this.temporaryFrameSessions = new WeakMap();
    this._boundDetach = null;
    this.resetSessionState();
  }

  resetSessionState() {
    this.storedSecretsByTab = new Map();
    this.frameRefSlots = new Map();
    this.frameRefSeq = 0;
    this.pendingDialogs = new Map();
    this._manualPendingDialog = null;
    this.pendingDialogTarget = null;
    this.popupTabs = new Set();
    this.popupTabUrls = new Map();
    this.consoleLogs = [];
    this.frameExecutionContexts = new Set();
    this.executionContextOrigins = new Map();
    this.retiredExecutionContexts = new Set();
    this.networkLogs = [];
    this.networkRowLoaders = new WeakMap();
    this.webSocketRequests = new WeakMap();
    this.documentRequestSessions = new Map();
    this.mainDocumentLoaderId = null;
    this.mainDocumentRevision++;
    this.downloads = [];
    this.childSessions = new Map();
    this.pendingRequests = new Map();
    this.discardedRequestIds = new Set();
    this.inflight = 0;
    this.lastNetAt = 0;
    this.slowSettleTabId = null;
    this.cachedFingerprint = '';
    this.cachedSnapshot = null;
    this._dialogWaiters = new Set();
    this.dragIntercept = null;
    this._crashWaiters = new Set();
    this.sessionCrashed = false;
    this.modelShots = new Map();
  }

  retireExecutionContext(id) {
    this.retiredExecutionContexts.add(id);
    if (this.retiredExecutionContexts.size > 1024) {
      this.retiredExecutionContexts.delete(this.retiredExecutionContexts.values().next().value);
    }
  }
  clearExecutionContextsForSession(sessionId) {
    const prefix = executionContextPrefix(sessionId);
    for (const key of this.frameExecutionContexts) {
      if (!key.startsWith(prefix)) continue;
      this.frameExecutionContexts.delete(key);
      this.retireExecutionContext(key);
    }
    for (const key of this.executionContextOrigins.keys()) {
      if (key.startsWith(prefix)) this.executionContextOrigins.delete(key);
    }
  }

  pushConsole(level, text, sourceOrigin = '') {
    const redact = this.secretVault.redact;
    const line = clipText(formatConsoleText(String(text || ''), redact), CONSOLE_LINE_LIMIT);
    this.consoleLogs.push({
      level: formatConsoleText(String(level || 'log'), redact),
      text: line,
      ...(webOriginOf(sourceOrigin) ? { sourceOrigin: webOriginOf(sourceOrigin) } : {}),
    });
    if (this.consoleLogs.length > 80) this.consoleLogs.shift();
  }

  pushNetwork(entry) {
    const row = {
      method: String(entry?.method || ''),
      url: String(entry?.url || ''),
      status: entry?.status ?? '',
      ...(entry?.sourceOrigin ? { sourceOrigin: webOriginOf(entry.sourceOrigin) } : {}),
    };
    this.networkLogs.push(row);
    if (this.networkLogs.length > 80) this.networkLogs.shift();
    return row;
  }

  recordWebSocketEvent(source, method, params) {
    const key = networkRequestKey(source.sessionId, params?.requestId);
    if (!key) return;
    if (method === 'Network.webSocketCreated') {
      const row = this.pushNetwork({ method: 'WS', url: redactNetUrl(params.url || '') });
      this.webSocketRequests.set(row, key);
      this.networkRowLoaders.set(row, this.mainDocumentLoaderId);
      return;
    }
    const row = this.networkLogs.findLast((entry) => this.webSocketRequests.get(entry) === key);
    if (row && method === 'Network.webSocketHandshakeResponseReceived') row.status = params?.response?.status ?? '';
    if (row && method === 'Network.webSocketFrameError') row.status = 'failed';
    if (row && method === 'Network.webSocketClosed' && row.status !== 'failed') row.closed = true;
  }

  isDuplicateChildDocumentRequest(sessionId, isWorker, params) {
    if (isWorker || params?.type !== 'Document' || !params?.requestId) return false;
    const owner = this.documentRequestSessions?.get(params.requestId);
    return owner !== undefined && owner !== (sessionId || '');
  }

  noteRequestStart(requestId, type, row, { worker = false, sessionId = '' } = {}) {
    if (!this.pendingRequests) this.pendingRequests = new Map();
    if (requestId && this.pendingRequests.has(requestId)) {
      this.pendingRequests.get(requestId).row = row;
      return;
    }
    const now = Date.now();
    const kind = String(type || '');
    this.pendingRequests.set(requestId || `anon:${this.pendingRequests.size}:${now}`, {
      startedAt: now,
      type: kind,
      row,
      worker: Boolean(worker),
      sessionId,
    });
    this.inflight = this.pendingRequests.size;
    if (kind === 'Document') this.slowSettleTabId = null;
    if (!worker && !LONG_LIVED_REQUEST_TYPES.has(kind)) this.lastNetAt = now;
  }

  noteRequestDone(requestId) {
    if (!this.pendingRequests) this.pendingRequests = new Map();
    const request = requestId ? this.pendingRequests.get(requestId) : null;
    if (request) this.pendingRequests.delete(requestId);
    this.inflight = this.pendingRequests.size;
    if (!request?.worker && !LONG_LIVED_REQUEST_TYPES.has(request?.type)) this.lastNetAt = Date.now();
  }

  clearSessionRequests(sessionId) {
    if (!sessionId) return;
    const prefix = `${sessionId}:`;
    for (const [key, request] of this.pendingRequests || []) {
      if (request.sessionId === sessionId || key.startsWith(prefix)) {
        this.pendingRequests.delete(key);
      }
    }
    for (const key of this.discardedRequestIds || []) {
      if (key.startsWith(prefix)) this.discardedRequestIds.delete(key);
    }
    this.inflight = this.pendingRequests?.size || 0;
  }

  blockingRequestCount(options) {
    let count = 0;
    for (const request of this.pendingRequests?.values() || []) {
      if (requestBlocksSettle(request, options)) count += 1;
    }
    return count;
  }

  consoleDetail() {
    const lines = this.consoleLogs.slice(-40).map(formatConsoleRow);
    return lines.join('\n') || '(empty)';
  }

  networkDetail() {
    const lines = this.networkLogs.slice(-40).map(formatNetworkRow);
    return lines.join('\n') || '(empty)';
  }

  downloadDetail() {
    if (!this.downloads?.length) return '';
    return this.downloads.slice(-10).map((row) => [row.state, row.filename, row.url].filter(Boolean).join(' ')).join('\n');
  }

  frameUrlKey(url) {
    return frameUrlKey(url);
  }

  findChildSession(url, options = {}) {
    if (!this.childSessions) return null;
    const except = options.except;
    const available = [];
    for (const child of this.childSessions.values()) {
      if (!isFrameTargetType(child.type)) continue;
      if (except?.has(child.sessionId)) continue;
      available.push(child);
    }
    if (!url) return null;
    const exact = available.find((child) => child.url === url);
    if (exact) return exact;
    const want = this.frameUrlKey(url);
    const keyed = [];
    for (const child of available) {
      if (child.url && this.frameUrlKey(child.url) === want) keyed.push(child);
    }
    if (keyed.length !== 1) return null;
    if (except?.has(keyed[0].sessionId)) return null;
    return keyed[0];
  }

  async beginSession(tabId, { dialogScopeError, assertActive } = {}) {
    this.panelShotTimeouts = 0;
    if (typeof chrome === 'undefined' || !chrome.debugger) {
      throw new Error('chrome.debugger API not available');
    }
    const token = (this.sessionEpoch = (this.sessionEpoch || 0) + 1);
    if (this.session?.tabId === tabId) {
      this.session.token = token;
      this.session.dialogScopeError = dialogScopeError;
      this.session.target = guardedTarget({ tabId }, assertActive);
      return token;
    }

    await this.endSession();
    if (this.sessionDetach) await this.sessionDetach;
    assertActive?.();
    const target = guardedTarget({ tabId }, assertActive);
    let abandoned = false;
    try {
      await this.invokeDebugger(async () => {
        assertActive?.();
        await chrome.debugger.attach(target, '1.3');
        if (abandoned) await ignoreErrorAsync(() => chrome.debugger.detach(target));
      }, 'attach');
    } catch (err) {
      abandoned = true;
      const msg = String(err?.message || err);
      if (!/already/i.test(msg)) throw err;
      throw new Error(`다른 확장이나 도구가 이 탭을 제어하고 있어 디버거를 연결할 수 없습니다: ${msg}`);
    }
    try {
      assertActive?.();
    } catch (error) {
      await ignoreErrorAsync(() => this.invokeDebugger(() => chrome.debugger.detach(target), 'detach'));
      throw error;
    }
    const session = { tabId, target, token, dialogScopeError };
    this.session = session;
    this.onSessionChange?.(tabId, true);
    this.resetSessionState();

    if (chrome.debugger.onEvent?.addListener) {
      this._boundEvent = (source, method, params) => {
        if (!source) return;
        const isMainTab = source.tabId === tabId;
        const isPopupTab = !isMainTab && Boolean(this.popupTabs?.has(source.tabId));
        if (!isMainTab && !isPopupTab) return;
        if ((isMainTab || isPopupTab) && method === 'Fetch.requestPaused' && session.mcpNavigation) {
          const policy = session.mcpNavigation;
          const allowed = params.resourceType === 'Document' && mcpGoalHostAllowed(params.request?.url, policy.hosts);
          if (!allowed) policy.blocked++;
          const { requestId } = params;
          const command = allowed ? 'Fetch.continueRequest' : 'Fetch.failRequest';
          const options = allowed ? { requestId } : { requestId, errorReason: 'BlockedByClient' };
          this.sendCommand(source, command, options, this.commandTimeoutMs, { allowDuringDialog: true }).catch(logIgnored);
          return;
        }
        if (method === 'Page.windowOpen' && session.mcpNavigation && session.mcpActivationScopes) {
          session.mcpNavigation.blocked++;
          session.mcpNavigation.pendingBlockedPopups = (session.mcpNavigation.pendingBlockedPopups || 0) + 1;
          return;
        }
        if (method === 'Inspector.targetCrashed') {
          if (isPopupTab) {
            this.clearPendingDialog({ tabId: source.tabId });
            return;
          }
          if (!source.sessionId) {
            this.sessionCrashed = true;
            this.clearPendingDialog();
            for (const waiter of this._crashWaiters) {
              ignoreError(() => { waiter.reject(); });
            }
            return;
          }
          for (const waiter of this._crashWaiters) {
            if (waiter.sessionId === source.sessionId) {
              ignoreError(() => { waiter.reject(); });
            }
          }
          return;
        }
        if (method === 'Page.javascriptDialogOpening') {
          const rawUrl = params?.url || (isPopupTab ? this.popupTabUrls?.get(source.tabId) : '') || '';
          const redactedUrl = rawUrl ? redactNetUrl(rawUrl) : '';
          const dialog = params ? { ...params } : { type: 'alert', message: '' };
          if (source.sessionId) dialog.sessionId = source.sessionId;
          if (isPopupTab) {
            dialog.tabId = source.tabId;
            if (redactedUrl) dialog.url = redactedUrl;
            else delete dialog.url;
          }
          const dialogTarget = source.sessionId
            ? { tabId: source.tabId, sessionId: source.sessionId }
            : { tabId: source.tabId };
          const key = this.dialogTargetKey(dialogTarget);
          this._manualPendingDialog = null;
          this.pendingDialogs.delete(key);
          const entry = { target: dialogTarget, dialog, url: params?.url };
          this.pendingDialogs.set(key, entry);
          this.pendingDialogTarget = dialogTarget;
          for (const waiter of this._dialogWaiters) {
            ignoreError(() => { waiter(entry); });
          }
          return;
        }
        if (method === 'Page.javascriptDialogClosed') {
          this.clearPendingDialog({ tabId: source.tabId, sessionId: source.sessionId || '' });
          return;
        }
        if (method === 'Page.frameNavigated' && source.sessionId && params?.frame) {
          const childSession = this.childSessions.get(source.sessionId);
          if (isFrameTargetType(childSession?.type) && (!childSession.frameId || childSession.frameId === params.frame.id)) {
            childSession.frameId = params.frame.id || childSession.frameId;
            childSession.url = params.frame.url || '';
          }
        }
        if (method === 'Page.frameNavigated' && !source.sessionId && params?.frame && !params.frame.parentId) {
          this.retainSameOriginStoredSecrets(source.tabId, params.frame.url);
        }
        if (!isMainTab) return;
        if (method === 'Inspector.targetReloadedAfterCrash' && !source.sessionId) {
          this.sessionCrashed = false;
          return;
        }
        if (method === 'Page.frameNavigated' && !source.sessionId && params?.frame && !params.frame.parentId) {
          this.mainDocumentRevision++;
          this.sessionCrashed = false;
          for (const key of this.frameRefSlots?.keys() || []) {
            if (key.startsWith(`${tabId}:`)) this.frameRefSlots.delete(key);
          }
          this.cachedFingerprint = '';
          this.cachedSnapshot = null;
          const loaderId = params.frame.loaderId || '';
          this.mainDocumentLoaderId = loaderId;
          this.documentRequestSessions?.clear();
          this.consoleLogs.length = 0;
          this.networkLogs = this.networkLogs.filter((row) => loaderId && this.networkRowLoaders.get(row) === loaderId);
          for (const [requestId, { row }] of this.pendingRequests) {
            if (!loaderId || this.networkRowLoaders.get(row) !== loaderId) {
              this.pendingRequests.delete(requestId);
              this.discardedRequestIds.add(requestId);
            }
          }
          this.inflight = this.pendingRequests.size;
          this.lastNetAt = Date.now();
          return;
        }
        if (method === 'Runtime.executionContextCreated') {
          const context = params?.context;
          if (context?.id != null) {
            const key = executionContextKey(source.sessionId, context.id);
            this.retiredExecutionContexts.delete(key);
            this.executionContextOrigins.set(key, webOriginOf(context.origin));
            if (context.auxData?.frameId) this.frameExecutionContexts.add(key);
          }
          return;
        }
        if (method === 'Runtime.executionContextDestroyed') {
          const key = executionContextKey(source.sessionId, params?.executionContextId);
          this.executionContextOrigins.delete(key);
          if (this.frameExecutionContexts.delete(key)) this.retireExecutionContext(key);
          return;
        }
        if (method === 'Runtime.executionContextsCleared') {
          this.clearExecutionContextsForSession(source.sessionId);
          return;
        }
        if (method === 'Runtime.consoleAPICalled' || method === 'Runtime.exceptionThrown') {
          const childSession = source.sessionId ? this.childSessions.get(source.sessionId) : null;
          if (source.sessionId && childSession?.type !== 'service_worker' && childSession?.documentLoaderId !== this.mainDocumentLoaderId) return;
          const contextId = method === 'Runtime.consoleAPICalled'
            ? params?.executionContextId : params?.exceptionDetails?.executionContextId;
          const contextKey = executionContextKey(source.sessionId, contextId);
          if (this.retiredExecutionContexts.has(contextKey)) return;
          const sourceOrigin = this.executionContextOrigins.get(contextKey);
          if (!sourceOrigin && !isWorkerTargetType(childSession?.type)) return;
          if (method === 'Runtime.consoleAPICalled') {
            const type = params?.type || 'log';
            const rawText = formatConsoleArgs(params?.args);
            const includeStack = type === 'trace' || type === 'assert';
            if (includeStack && params?.stackTrace?.callFrames?.length) {
              const maxTextLen = CONSOLE_LINE_LIMIT - CONSOLE_MIN_STACK_BUDGET - 1;
              const text = clipText(formatConsoleText(rawText, this.secretVault.redact), maxTextLen);
              const stackBudget = text ? CONSOLE_LINE_LIMIT - text.length - 1 : CONSOLE_LINE_LIMIT;
              const stack = formatConsoleStack(params.stackTrace, stackBudget, this.secretVault.redact);
              this.pushConsole(type, [text, stack].filter(Boolean).join(' '), sourceOrigin);
            } else {
              this.pushConsole(type, rawText, sourceOrigin);
            }
          } else {
            const details = params?.exceptionDetails || {};
            const exception = details.exception || {};
            this.pushConsole('error', exception.description || String(exception.value ?? '') || details.text || 'exception', sourceOrigin);
          }
          return;
        }
        if (method === 'Input.dragIntercepted') {
          this.dragIntercept = { sessionId: source.sessionId || '', data: params?.data };
          return;
        }
        if (method === 'Network.webSocketCreated' || method === 'Network.webSocketHandshakeResponseReceived'
          || method === 'Network.webSocketFrameError' || method === 'Network.webSocketClosed') {
          const child = source.sessionId && this.childSessions.get(source.sessionId);
          if (source.sessionId && child?.type !== 'service_worker' && child?.documentLoaderId !== this.mainDocumentLoaderId) return;
          this.recordWebSocketEvent(source, method, params);
          return;
        }
        if (method === 'Network.requestWillBeSent') {
          const requestKey = networkRequestKey(source.sessionId, params?.requestId);
          if (this.discardedRequestIds.has(requestKey)) return;
          const childSession = source.sessionId ? this.childSessions.get(source.sessionId) : null;
          if (source.sessionId && childSession?.type !== 'service_worker' && childSession?.documentLoaderId !== this.mainDocumentLoaderId) return;
          if (!shouldTrackChildNetworkType(source, childSession, params?.type)) {
            if (requestKey) this.discardedRequestIds.add(requestKey);
            return;
          }
          const isWorker = isWorkerTargetType(childSession?.type);
          const url = redactNetUrl(params?.request?.url || '');
          const sourceOrigin = webOriginOf(params?.documentURL) || webOriginOf(childSession?.url);
          if (params?.type === 'Document') {
            if (this.isDuplicateChildDocumentRequest(source.sessionId, isWorker, params)) {
              if (requestKey) this.discardedRequestIds.add(requestKey);
              return;
            }
            if (!isWorker && params?.requestId) {
              if (!this.documentRequestSessions) this.documentRequestSessions = new Map();
              this.documentRequestSessions.set(params.requestId, source.sessionId || '');
            }
          }
          const redirect = params?.redirectResponse;
          if (redirect) {
            const previous = this.pendingRequests?.get(requestKey)?.row;
            if (previous && this.networkLogs.includes(previous)) {
              previous.status = redirect.status || previous.status;
              previous.redirectTo = url;
            }
          }
          const row = this.pushNetwork({
            method: params?.request?.method || 'GET',
            url,
            status: '',
            sourceOrigin,
          });
          if (!source.sessionId && params?.loaderId) this.networkRowLoaders.set(row, params.loaderId);
          this.noteRequestStart(requestKey, params?.type, row, {
            worker: isWorker,
            sessionId: source.sessionId || '',
          });
          return;
        }
        if (method === 'Network.responseReceived') {
          const requestKey = networkRequestKey(source.sessionId, params?.requestId);
          if (this.discardedRequestIds.has(requestKey)) return;
          const childSession = source.sessionId ? this.childSessions.get(source.sessionId) : null;
          if (source.sessionId && childSession?.type !== 'service_worker' && childSession?.documentLoaderId !== this.mainDocumentLoaderId) return;
          if (!this.pendingRequests?.has(requestKey) && !shouldTrackChildNetworkType(source, childSession, params?.type)) {
            if (requestKey) this.discardedRequestIds.add(requestKey);
            return;
          }
          const isWorker = isWorkerTargetType(childSession?.type);
          const url = redactNetUrl(params?.response?.url || '');
          const sourceOrigin = webOriginOf(params?.documentURL) || webOriginOf(childSession?.url);
          const status = params?.response?.status || '';
          const row = this.pendingRequests?.get(requestKey)?.row;
          if (row && this.networkLogs.includes(row)) row.status = status;
          else if (row || this.mainDocumentLoaderId === null || isWorker ||
            (!source.sessionId && params?.loaderId && params.loaderId === this.mainDocumentLoaderId)) {
            if (this.isDuplicateChildDocumentRequest(source.sessionId, isWorker, params)) return;
            const responseRow = this.pushNetwork({ method: '', url, status, sourceOrigin });
            if (!source.sessionId && params?.loaderId) this.networkRowLoaders.set(responseRow, params.loaderId);
          }
          return;
        }
        if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
          const requestKey = networkRequestKey(source.sessionId, params?.requestId);
          if (this.discardedRequestIds.delete(requestKey)) return;
          const childSession = source.sessionId ? this.childSessions.get(source.sessionId) : null;
          if (source.sessionId && childSession?.type !== 'service_worker' && childSession?.documentLoaderId !== this.mainDocumentLoaderId) {
            this.noteRequestDone(requestKey);
            return;
          }
          if (source.sessionId && isFrameTargetType(childSession?.type) && !this.pendingRequests?.has(requestKey)) return;
          const row = this.pendingRequests?.get(requestKey)?.row;
          if (method === 'Network.loadingFailed') {
            const status = params?.errorText || 'failed';
            if (row && this.networkLogs.includes(row)) row.status = status;
            else this.pushNetwork({ method: 'ERR', url: row?.url || '', status, sourceOrigin: row?.sourceOrigin || webOriginOf(childSession?.url) });
          }
          this.noteRequestDone(requestKey);
          return;
        }
        if (method === 'Page.downloadWillBegin') {
          this.downloads.push({
            guid: params?.guid || '',
            filename: params?.suggestedFilename || 'download',
            url: redactNetUrl(params?.url || ''),
            state: 'inProgress',
          });
          if (this.downloads.length > 20) this.downloads.shift();
          return;
        }
        if (method === 'Page.downloadProgress') {
          const row = [...this.downloads].reverse().find((item) => item.guid === params?.guid);
          if (row) {
            row.state = params?.state || row.state;
            row.received = params?.receivedBytes;
            row.total = params?.totalBytes;
          }
          return;
        }
        if (method === 'Target.attachedToTarget') {
          const info = params?.targetInfo || {};
          const sessionId = params?.sessionId;
          if (!sessionId) return;
          const isFrame = isFrameTargetType(info.type);
          const isWorker = isWorkerTargetType(info.type);
          if (!isFrame && !isWorker) return;
          const known = this.childSessions.get(sessionId);
          if (known?.autoAttach) {
            if (info.url) known.url = info.url;
            if (info.targetId) known.frameId = info.targetId;
            return;
          }
          this.childSessions.set(sessionId, {
            sessionId,
            frameId: isFrame ? info.targetId || '' : '',
            url: info.url || '',
            type: info.type,
            parentSessionId: source.sessionId,
            documentLoaderId: source.sessionId
              ? this.childSessions.get(source.sessionId)?.documentLoaderId
              : this.mainDocumentLoaderId,
            autoAttach: true,
          });
          const child = childTarget(session.target, sessionId);
          this.sendCommand(child, 'Runtime.enable').catch(logIgnored);
          this.sendCommand(child, 'Network.enable').catch(logIgnored);
          if (!isWorker) {
            if (session.mcpNavigation) this.enableMcpNavigation(session.mcpNavigation, child).catch(logIgnored);
            this.sendCommand(child, 'Page.enable').catch(logIgnored);
            this.sendCommand(child, 'Page.addScriptToEvaluateOnNewDocument', {
              source: EARLY_MCP_ACTIVATION_GUARD,
              worldName: 'agy-browser-use',
            }).catch(logIgnored);
            this.sendCommand(child, 'Target.setAutoAttach', {
              autoAttach: true,
              waitForDebuggerOnStart: false,
              flatten: true,
            }).catch(logIgnored);
          }
          return;
        }
        if (method === 'Target.detachedFromTarget') {
          const detachedId = params?.sessionId;
          if (detachedId) {
            this.childSessions.delete(detachedId);
            session.mcpNavigation?.owners.delete(`${source.tabId ?? tabId}:${detachedId}`);
            this.clearExecutionContextsForSession(detachedId);
            this.clearSessionRequests(detachedId);
            this.clearPendingDialog({ tabId, sessionId: detachedId });
          }
        }
      };
      chrome.debugger.onEvent.addListener(this._boundEvent);
    }
    if (chrome.debugger.onDetach?.addListener) {
      this._boundDetach = (source) => {
        if (!source) return;
        if (source.tabId === tabId) {
          this.noteExternalDetach(tabId);
          return;
        }
        this.forgetPopupTab(source.tabId);
      };
      chrome.debugger.onDetach.addListener(this._boundDetach);
    }
    if (typeof chrome !== 'undefined' && chrome.tabs?.onCreated?.addListener) {
      this._boundTabCreated = (tab) => {
        if (!tab || !Number.isInteger(tab.id)) return;
        if (this.session !== session) return;
        try {
          targetGuards.get(session.target)?.();
        } catch {
          return;
        }
        if (tab.openerTabId === tabId || this.popupTabs?.has(tab.openerTabId)) {
          if (session.mcpNavigation && (session.mcpActivationScopes || session.mcpNavigation.pendingBlockedPopups > 0)) {
            if (session.mcpNavigation.pendingBlockedPopups > 0) session.mcpNavigation.pendingBlockedPopups -= 1;
            else session.mcpNavigation.blocked++;
            if (typeof chrome !== 'undefined' && typeof chrome.tabs?.remove === 'function') {
              void ignoreErrorAsync(() => chrome.tabs.remove(tab.id));
              return;
            }
          }
          const initialUrl = tab.url || tab.pendingUrl || '';
          if (initialUrl) this.popupTabUrls?.set(tab.id, initialUrl);
          void this.attachPopupTab(tab.id, tabId, session);
        }
      };
      chrome.tabs.onCreated.addListener(this._boundTabCreated);
    }
    if (typeof chrome !== 'undefined' && chrome.tabs?.onRemoved?.addListener) {
      this._boundTabRemoved = (removedTabId) => {
        this.storedSecretsByTab?.delete(removedTabId);
        this.forgetPopupTab(removedTabId);
      };
      chrome.tabs.onRemoved.addListener(this._boundTabRemoved);
    }

    await this.sendCommand(target, 'Page.enable').catch(logIgnored);
    assertActive?.();
    await this.sendCommand(target, 'Page.addScriptToEvaluateOnNewDocument', {
      source: EARLY_MCP_ACTIVATION_GUARD,
      worldName: 'agy-browser-use',
    }).catch(logIgnored);
    assertActive?.();
    await this.sendCommand(target, 'Runtime.enable').catch(logIgnored);
    assertActive?.();
    await this.sendCommand(target, 'Network.enable').catch(logIgnored);
    assertActive?.();
    await this.sendCommand(target, 'Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    }).catch(logIgnored);
    return token;
  }

  dialogTargetKey(target) {
    return `${target?.tabId ?? ''}:${target?.sessionId || ''}`;
  }

  currentPendingDialogEntry() {
    if (!this.pendingDialogs?.size) return null;
    let last = null;
    for (const entry of this.pendingDialogs.values()) last = entry;
    return last;
  }

  get pendingDialog() {
    if (this._manualPendingDialog) return this._manualPendingDialog;
    return this.currentPendingDialogEntry()?.dialog || null;
  }

  set pendingDialog(value) {
    if (!value) {
      this._manualPendingDialog = null;
      this.pendingDialogs?.clear();
      this.pendingDialogTarget = null;
      return;
    }
    if (this.session?.tabId != null) {
      this._manualPendingDialog = null;
      const target = { tabId: this.session.tabId };
      const key = this.dialogTargetKey(target);
      this.pendingDialogs.delete(key);
      this.pendingDialogs.set(key, { target, dialog: value, url: value.url });
      this.pendingDialogTarget = target;
      return;
    }
    this._manualPendingDialog = value;
  }

  clearPendingDialog(target = null) {
    if (!target) {
      this._manualPendingDialog = null;
      this.pendingDialogs.clear();
      this.pendingDialogTarget = null;
      this.cachedFingerprint = '';
      this.cachedSnapshot = null;
      return;
    }
    let removed = false;
    if ('sessionId' in target) {
      removed = this.pendingDialogs.delete(this.dialogTargetKey(target));
    } else {
      for (const [key, entry] of this.pendingDialogs) {
        if (entry.target.tabId === target.tabId) {
          this.pendingDialogs.delete(key);
          removed = true;
        }
      }
    }
    if (!removed) return;
    this.pendingDialogTarget = this.currentPendingDialogEntry()?.target || null;
    this.cachedFingerprint = '';
    this.cachedSnapshot = null;
  }

  forgetPopupTab(popupTabId) {
    if (this.session?.mcpNavigation?.owners) {
      const prefix = `${popupTabId}:`;
      for (const key of this.session.mcpNavigation.owners.keys()) {
        if (key.startsWith(prefix)) this.session.mcpNavigation.owners.delete(key);
      }
    }
    if (!this.popupTabs?.delete(popupTabId)) return;
    this.popupTabUrls?.delete(popupTabId);
    this.clearPendingDialog({ tabId: popupTabId });
  }

  async attachPopupTab(popupTabId, ownerTabId, session) {
    if (!Number.isInteger(popupTabId) || popupTabId === ownerTabId) return;
    if (!this.session || this.session !== session || this.session.tabId !== ownerTabId) return;
    const assertActive = targetGuards.get(session.target);
    if (this.popupTabs.has(popupTabId)) return;
    this.popupTabs.add(popupTabId);
    const target = guardedTarget({ tabId: popupTabId }, assertActive);
    let abandoned = false;
    let attachedByUs = false;
    try {
      await this.invokeDebugger(async () => {
        assertActive?.();
        await chrome.debugger.attach(target, '1.3');
        if (abandoned) {
          await ignoreErrorAsync(() => chrome.debugger.detach(target));
          return;
        }
        attachedByUs = true;
      }, 'attach');
    } catch (err) {
      abandoned = true;
      const msg = String(err?.message || err);
      if (!/already/i.test(msg)) {
        this.popupTabs.delete(popupTabId);
        this.popupTabUrls?.delete(popupTabId);
        return;
      }
    }
    if (!this.session || this.session !== session || this.session.tabId !== ownerTabId || !this.popupTabs.has(popupTabId)) {
      this.popupTabs.delete(popupTabId);
      this.popupTabUrls?.delete(popupTabId);
      if (attachedByUs) await ignoreErrorAsync(() => chrome.debugger.detach(target));
      return;
    }
    try {
      assertActive?.();
    } catch {
      this.forgetPopupTab(popupTabId);
      if (attachedByUs) await ignoreErrorAsync(() => chrome.debugger.detach(target));
      return;
    }
    if (session.mcpNavigation) {
      const initialUrl = this.popupTabUrls?.get(popupTabId) || '';
      if (initialUrl && initialUrl !== 'about:blank' && !mcpGoalHostAllowed(initialUrl, session.mcpNavigation.hosts)) {
        session.mcpNavigation.blocked++;
        if (typeof chrome !== 'undefined' && typeof chrome.tabs?.remove === 'function') {
          void ignoreErrorAsync(() => chrome.tabs.remove(popupTabId));
        }
        this.forgetPopupTab(popupTabId);
        if (attachedByUs) await ignoreErrorAsync(() => chrome.debugger.detach(target));
        return;
      }
      await this.enableMcpNavigation(session.mcpNavigation, target).catch(logIgnored);
    }
    if (!this.popupTabUrls?.has(popupTabId) && typeof chrome !== 'undefined' && chrome.tabs?.get) {
      void ignoreErrorAsync(() => chrome.tabs.get(popupTabId), null).then((tab) => {
        const tabUrl = tab?.url || tab?.pendingUrl || '';
        if (tabUrl && this.popupTabs?.has(popupTabId) && !this.popupTabUrls?.has(popupTabId)) {
          this.popupTabUrls.set(popupTabId, tabUrl);
        }
      });
    }
    try {
      await this.sendCommand(target, 'Page.enable');
      await this.sendCommand(target, 'Page.addScriptToEvaluateOnNewDocument', {
        source: EARLY_MCP_ACTIVATION_GUARD,
        worldName: 'agy-browser-use',
      }).catch(logIgnored);
    } catch (err) {
      this.forgetPopupTab(popupTabId);
      if (attachedByUs) await ignoreErrorAsync(() => chrome.debugger.detach(target));
      console.warn('[cdp-controller] popup Page.enable failed:', err?.message || err);
    }
  }

  forgetDebuggerListeners() {
    if (this._boundEvent && chrome.debugger?.onEvent?.removeListener) {
      ignoreError(() => chrome.debugger.onEvent.removeListener(this._boundEvent));
      this._boundEvent = null;
    }
    if (this._boundDetach && chrome.debugger?.onDetach?.removeListener) {
      ignoreError(() => chrome.debugger.onDetach.removeListener(this._boundDetach));
      this._boundDetach = null;
    }
    if (this._boundTabCreated && typeof chrome !== 'undefined' && chrome.tabs?.onCreated?.removeListener) {
      ignoreError(() => chrome.tabs.onCreated.removeListener(this._boundTabCreated));
      this._boundTabCreated = null;
    }
    if (this._boundTabRemoved && typeof chrome !== 'undefined' && chrome.tabs?.onRemoved?.removeListener) {
      ignoreError(() => chrome.tabs.onRemoved.removeListener(this._boundTabRemoved));
      this._boundTabRemoved = null;
    }
  }

  clearAttachedSession() {
    this.session = null;
    this.resetSessionState();
  }

  noteExternalDetach(tabId) {
    if (!this.session || this.session.tabId !== tabId) return;
    const popupTabIds = [...(this.popupTabs || [])];
    this.forgetDebuggerListeners();
    this.clearAttachedSession();
    for (const popupTabId of popupTabIds) {
      void ignoreErrorAsync(() => chrome.debugger.detach({ tabId: popupTabId }));
    }
    this.onSessionChange?.(tabId, false);
  }

  async clearRefs(target) {
    const expression = buildClearRefsScript();
    const sameProcessFrames = async () => {
      let cleaned = false;
      const tree = await ignoreErrorAsync(() => this.sendCommand(target, 'Page.getFrameTree', {}), null);
      const frames = flattenFrameTree(tree?.frameTree);
      if (frames.length) {
        await Promise.all(frames.map((frame) => ignoreErrorAsync(async () => {
          const world = await this.sendCommand(target, 'Page.createIsolatedWorld', { frameId: frame.id, worldName: 'agy-browser-use' });
          if (world?.executionContextId) {
            cleaned = true;
            await this.evaluate(target, expression, { contextId: world.executionContextId });
          }
        })));
      }
      if (!cleaned) {
        await ignoreErrorAsync(() => this.evaluate(target, expression));
      }
    };
    const clears = [
      ignoreErrorAsync(sameProcessFrames),
      ...[...(this.childSessions?.values() || [])]
        .filter((child) => isFrameTargetType(child.type))
        .map((child) => ignoreErrorAsync(() => (
          this.evaluate({ tabId: target.tabId, sessionId: child.sessionId }, expression)
        ))),
    ];
    let timer;
    const expired = new Promise((resolve) => { timer = setTimeout(resolve, REF_CLEANUP_TIMEOUT_MS); });
    await Promise.race([Promise.all(clears), expired]);
    clearTimeout(timer);
  }

  async endSession(token) {
    if (token != null && this.session && this.session.token !== token) return;
    const session = this.session;
    const sessionToken = session?.token;
    if (session) await ignoreErrorAsync(() => this.clearRefs({ tabId: session.tabId }));
    if (this.session !== session || session?.token !== sessionToken) return;
    const popupTabIds = [...(this.popupTabs || [])];
    this.forgetDebuggerListeners();
    if (!session) return;
    this.clearAttachedSession();
    const detaching = Promise.all([
      ignoreErrorAsync(() => this.invokeDebugger(() => chrome.debugger.detach(session.target), 'detach')),
      ...popupTabIds.map((popupTabId) => ignoreErrorAsync(() => this.invokeDebugger(() => chrome.debugger.detach({ tabId: popupTabId }), 'detach'))),
    ]);
    this.sessionDetach = detaching;
    try {
      await detaching;
    } finally {
      if (this.sessionDetach === detaching) this.sessionDetach = null;
    }
    this.onSessionChange?.(session.tabId, false);
  }

  async withDebugger(tabId, fn, options = {}) {
    if (typeof chrome === 'undefined' || !chrome.debugger) {
      throw new Error('chrome.debugger API not available');
    }
    const assertActive = this.runAssertActive;
    const target = guardedTarget({ tabId }, assertActive);
    let abandoned = false;
    try {
      await this.invokeDebugger(async () => {
        assertActive?.();
        await chrome.debugger.attach(target, '1.3');
        if (abandoned) await ignoreErrorAsync(() => chrome.debugger.detach(target));
      }, 'attach', options);
    } catch (err) {
      abandoned = true;
      throw err;
    }
    try {
      assertActive?.();
      return await (options.observeFrames ? this.observeTemporaryFrames(target, () => fn(target)) : fn(target));
    } finally {
      const detaching = Promise.resolve().then(() => chrome.debugger.detach(target));
      detaching.catch(() => {});
      await ignoreErrorAsync(() => this.invokeDebugger(() => detaching, 'detach', options));
    }
  }

  async observeTemporaryFrames(target, capture) {
    const state = { children: new Map(), incomplete: false };
    const pending = new Set();
    const events = chrome.debugger.onEvent;
    const enable = (owner) => this.sendCommand(owner, 'Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
      filter: [{ type: 'iframe' }, { exclude: true }],
    }, FRAME_READ_TIMEOUT_MS).catch(() => { state.incomplete = true; });
    const onEvent = (source, method, params) => {
      if (source?.tabId !== target.tabId || (source.sessionId && !state.children.has(source.sessionId))) return;
      const sessionId = params?.sessionId;
      if (method === 'Target.detachedFromTarget') state.children.delete(sessionId);
      if (method !== 'Target.attachedToTarget' || !sessionId || params.targetInfo?.type !== 'iframe' || state.children.has(sessionId)) return;
      state.children.set(sessionId, {
        sessionId,
        frameId: params.targetInfo.targetId || '',
        type: 'iframe',
        url: params.targetInfo.url || '',
        parentSessionId: source.sessionId,
      });
      const setup = enable(childTarget(target, sessionId));
      pending.add(setup);
      void setup.then(() => pending.delete(setup));
    };
    this.temporaryFrameSessions.set(target, state);
    events?.addListener?.(onEvent);
    try {
      if (events?.addListener) {
        await enable(target);
        while (pending.size) await Promise.all(pending);
      } else {
        state.incomplete = true;
      }
      targetGuards.get(target)?.();
      return await capture();
    } finally {
      events?.removeListener?.(onEvent);
      this.temporaryFrameSessions.delete(target);
    }
  }

  frameSessionsFor(target) {
    return this.temporaryFrameSessions.get(target)?.children ?? this.childSessions;
  }

  invokeDebugger(work, label, { deadline, signal } = {}) {
    return new Promise((resolve, reject) => {
      const remaining = deadline === undefined ? Infinity : deadline - Date.now();
      const timeoutError = () => Object.assign(new Error(`CDP 응답 시간 초과: ${label}`), {
        isCommandTimeout: true,
        isDeadlineExceeded: remaining <= this.commandTimeoutMs,
      });
      const abortError = () => Object.assign(new Error('CDP command aborted'), { isAborted: true });
      if (signal?.aborted || remaining <= 0) {
        reject(signal?.aborted ? abortError() : timeoutError());
        return;
      }
      const finish = (settle, value) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        settle(value);
      };
      const onAbort = () => finish(reject, abortError());
      const timer = setTimeout(() => finish(reject, timeoutError()), Math.min(this.commandTimeoutMs, remaining));
      signal?.addEventListener('abort', onAbort, { once: true });
      Promise.resolve().then(work).then(
        (value) => finish(resolve, value),
        (err) => finish(reject, err),
      );
    });
  }

  async withSession(tabId, fn, options = {}) {
    const guarded = async (target) => {
      try {
        return await fn(target);
      } catch (err) {
        const outcome = this.dialogOutcome(err);
        if (outcome) return outcome;
        throw err;
      }
    };
    if (this.session?.tabId === tabId) {
      targetGuards.get(this.session.target)?.();
      return guarded(this.session.target);
    }
    return this.withDebugger(tabId, guarded, options);
  }

  dialogBlocksTarget(target) {
    return Boolean(this.pendingDialog) && target?.tabId === this.session?.tabId;
  }

  dialogOriginLabel(dialog) {
    const originTabId = dialog?.tabId;
    if (originTabId == null || originTabId === this.session?.tabId) return '';
    const originUrl = dialog?.url ? redactNetUrl(dialog.url) : '';
    return ` [tab ${originTabId}${originUrl ? `: ${originUrl}` : ''}]`;
  }

  pendingDialogScopeError(entry) {
    return this.session?.dialogScopeError?.({ id: entry?.target.tabId, url: entry?.url }) || '';
  }

  dialogOpenedError(entry, alreadyOpen) {
    const scopeError = this.pendingDialogScopeError(entry);
    const dialog = scopeError ? null : entry?.dialog || this.pendingDialog;
    const origin = this.dialogOriginLabel(dialog);
    const dialogMessage = capTextOnce(dialog?.message || '', DIALOG_MESSAGE_CAP);
    const err = new Error(scopeError || `dialog opened${origin}: ${dialog?.type || 'alert'} "${dialogMessage}"`);
    err.dialogScopeError = scopeError;
    err.isDialogOpened = true;
    err.alreadyOpen = alreadyOpen;
    err.dialog = dialog;
    return err;
  }

  targetCrashedError(method) {
    return new Error(method ? `탭 렌더러 충돌: ${method}` : '탭 렌더러 충돌');
  }

  sendCommand(target, method, params = {}, timeoutMs = this.commandTimeoutMs, options = {}) {
    const { commandLimiter } = options;
    if (commandLimiter) {
      return commandLimiter.run(() => this.#dispatchCommand(target, method, params, timeoutMs, options));
    }
    return this.#dispatchCommand(target, method, params, timeoutMs, options);
  }

  #dispatchCommand(target, method, params, timeoutMs, { deadline, signal, allowDuringDialog } = {}) {
    return new Promise((resolve, reject) => {
      if (method !== 'IO.close') targetGuards.get(target)?.();
      const remaining = deadline === undefined ? Infinity : deadline - Date.now();
      const timeoutError = () => {
        const error = new Error(`CDP 응답 시간 초과: ${method}`);
        error.isCommandTimeout = true;
        error.isDeadlineExceeded = remaining <= timeoutMs;
        return error;
      };
      const abortError = () => Object.assign(new Error('CDP command aborted'), { isAborted: true });
      if (signal?.aborted || remaining <= 0) {
        reject(signal?.aborted ? abortError() : timeoutError());
        return;
      }
      const sameSessionTab = Boolean(this.session && target?.tabId === this.session.tabId);
      if (sameSessionTab && this.sessionCrashed) {
        reject(this.targetCrashedError(method));
        return;
      }
      const watchDialog = !DIALOG_EXEMPT_METHODS.has(method) && !allowDuringDialog && sameSessionTab;
      if (watchDialog && this.pendingDialog) {
        reject(this.dialogOpenedError(this.currentPendingDialogEntry(), true));
        return;
      }
      let settled = false;
      let onDialog = null;
      let crashWaiter = null;
      const onAbort = () => finish(reject, abortError());
      const timer = setTimeout(() => finish(reject, timeoutError()), Math.min(timeoutMs, remaining));
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (onDialog) this._dialogWaiters.delete(onDialog);
        if (crashWaiter) this._crashWaiters.delete(crashWaiter);
        signal?.removeEventListener('abort', onAbort);
        if (fn === reject && value instanceof Error) value.message = this.secretVault.redact(value.message);
        fn(value);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      if (sameSessionTab) {
        crashWaiter = {
          sessionId: target?.sessionId || '',
          reject: () => finish(reject, this.targetCrashedError(method)),
        };
        this._crashWaiters.add(crashWaiter);
      }
      if (watchDialog) {
        onDialog = (entry) => finish(reject, this.dialogOpenedError(entry, false));
        this._dialogWaiters.add(onDialog);
      }
      try {
        chrome.debugger.sendCommand(target, method, params, (result) => {
          if (chrome.runtime.lastError) {
            finish(reject, new Error(chrome.runtime.lastError.message));
            return;
          }
          if (settled && method === 'Page.printToPDF' && params.transferMode === 'ReturnAsStream'
              && typeof result?.stream === 'string' && result.stream) {
            void ignoreErrorAsync(() => this.sendCommand(
              target, 'IO.close', { handle: result.stream }, undefined, { allowDuringDialog: true },
            ));
            return;
          }
          finish(resolve, result);
        });
      } catch (err) {
        finish(reject, err);
      }
    });
  }

  dialogOutcome(err) {
    if (!err?.isDialogOpened) return null;
    if (err.dialogScopeError) return { ok: false, reason: err.dialogScopeError };
    const origin = this.dialogOriginLabel(err.dialog);
    const dialogMessage = capTextOnce(err.dialog?.message || '', DIALOG_MESSAGE_CAP);
    const detail = `dialog opened${origin}: ${err.dialog?.type || 'alert'} "${dialogMessage}"`;
    const extra = origin
      ? { tabId: err.dialog.tabId, ...(err.dialog.url ? { url: redactNetUrl(err.dialog.url) } : {}) }
      : {};
    if (err.alreadyOpen) {
      return { ok: false, reason: 'dialog_open', detail: `${detail} (action not performed; answer it with a dialog action)`, ...extra };
    }
    return { ok: true, dialog: true, detail, ...extra };
  }

  async evaluate(target, expression, { userGesture = false, contextId, timeoutMs = this.commandTimeoutMs, deadline, signal, commandLimiter } = {}) {
    const params = {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture,
    };
    if (contextId) params.contextId = contextId;
    const result = await this.sendCommand(target, 'Runtime.evaluate', params, timeoutMs, { deadline, signal, commandLimiter });
    if (result?.exceptionDetails) {
      const error = new Error('CDP evaluation error: ' + this.secretVault.redact(JSON.stringify(result.exceptionDetails)));
      error.isEvaluationError = true;
      throw error;
    }
    return result?.result?.value;
  }

  async capturePanelShot(tabId) {
    if (this.panelShotTimeouts >= 2) return '';
    return this.withSession(tabId, async (target) => {
      try {
        const visibility = await this.sendCommand(target, 'Runtime.evaluate', {
          expression: 'document.visibilityState',
          returnByValue: true,
        }, this.panelShotTimeoutMs);
        if (visibility?.result?.value === 'hidden') return '';
        const meta = await this.#captureViewportMeta(target, PANEL_SHOT_MAX_SIDE);
        if (!meta) return '';
        const clip = meta.clip;
        for (const quality of [40, 25]) {
          const shot = await this.sendCommand(target, 'Page.captureScreenshot', {
            format: 'jpeg',
            quality,
            captureBeyondViewport: false,
            clip,
          }, this.panelShotTimeoutMs);
          const data = shot?.data || '';
          if (data.length <= PANEL_SHOT_MAX_LENGTH) {
            this.panelShotTimeouts = 0;
            return data;
          }
        }
        this.panelShotTimeouts = 0;
        console.warn(`Panel screenshot exceeded the ${PANEL_SHOT_MAX_LENGTH}-character limit at JPEG quality 25.`);
        return '';
      } catch (error) {
        if (error.isCommandTimeout) this.panelShotTimeouts += 1;
        return '';
      }
    });
  }

  async #captureViewportMeta(target, maxSide) {
    const [metrics, dprResult] = await Promise.all([
      this.sendCommand(target, 'Page.getLayoutMetrics', {}, this.panelShotTimeoutMs),
      this.sendCommand(target, 'Runtime.evaluate', {
        expression: 'window.devicePixelRatio',
        returnByValue: true,
      }, this.panelShotTimeoutMs).catch(() => null),
    ]);
    const view = metrics?.cssVisualViewport || {};
    const width = Math.round(view.clientWidth || 0);
    const height = Math.round(view.clientHeight || 0);
    if (width <= 0 || height <= 0) return null;
    const evaluatedDpr = Number(dprResult?.result?.value);
    const layoutDpr = metrics?.visualViewport?.clientWidth > 0
      ? metrics.visualViewport.clientWidth / view.clientWidth
      : 1;
    const dpr = Number.isFinite(evaluatedDpr) && evaluatedDpr > 0
      ? evaluatedDpr
      : (Number.isFinite(layoutDpr) && layoutDpr > 0 ? layoutDpr : 1);
    const scale = Math.min(1, maxSide / (Math.max(width, height) * dpr));
    const imageScale = dpr * scale;
    return {
      clip: { x: view.pageX || 0, y: view.pageY || 0, width, height, scale },
      imageScale,
      imageWidth: Math.round(width * imageScale),
      imageHeight: Math.round(height * imageScale),
      viewportWidth: width,
      viewportHeight: height,
    };
  }

  clearModelShot(tabId) {
    this.modelShots.delete(tabId);
  }

  getModelShotInfo(tabId) {
    return this.modelShots.get(tabId) || null;
  }

  modelPointToCss(tabId, x, y) {
    if (!isClickCoordinate(x) || !isClickCoordinate(y)) return null;
    const nx = Number(x);
    const ny = Number(y);
    const shot = this.modelShots.get(tabId);
    const scale = Number.isFinite(shot?.scale) && shot.scale > 0 ? shot.scale : 1;
    return {
      requestedX: nx,
      requestedY: ny,
      cssX: Math.round(nx / scale),
      cssY: Math.round(ny / scale),
      rawX: nx / scale,
      rawY: ny / scale,
      scale,
    };
  }

  async captureModelShot(tabId) {
    this.clearModelShot(tabId);
    return this.withSession(tabId, async (target) => {
      try {
        const meta = await this.#captureViewportMeta(target, MODEL_SCREEN_MAX_SIDE);
        if (!meta) return '';
        const capture = async (scale) => {
          const shot = await this.sendCommand(target, 'Page.captureScreenshot', {
            format: 'jpeg',
            quality: MODEL_SCREEN_JPEG_QUALITY,
            captureBeyondViewport: false,
            clip: { ...meta.clip, scale },
          }, this.panelShotTimeoutMs);
          return shot?.data || '';
        };
        let data = await capture(meta.imageScale);
        let size = decodedJpegSize(data);
        if (size && Math.max(size.width, size.height) > MODEL_SCREEN_MAX_SIDE) {
          const adjustedScale = meta.imageScale * (MODEL_SCREEN_MAX_SIDE / Math.max(size.width, size.height));
          const retried = await capture(adjustedScale);
          if (retried) {
            data = retried;
            size = decodedJpegSize(data);
          }
        }
        if (data && modelScreenFrameFits(data)) {
          const imageWidth = size ? size.width : meta.imageWidth;
          const imageHeight = size ? size.height : meta.imageHeight;
          const actualScale = size
            ? (size.width >= size.height ? size.width / meta.viewportWidth : size.height / meta.viewportHeight)
            : meta.imageScale;
          this.modelShots.set(tabId, {
            scale: actualScale,
            imageWidth,
            imageHeight,
            viewportWidth: meta.viewportWidth,
            viewportHeight: meta.viewportHeight,
          });
        }
        return data;
      } catch {
        return '';
      }
    });
  }


  async frameOffset(target, frameId) {
    try {
      const owner = await this.sendCommand(target, 'DOM.getFrameOwner', { frameId });
      if (!owner?.backendNodeId) return { x: 0, y: 0 };
      const box = await this.sendCommand(target, 'DOM.getBoxModel', { backendNodeId: owner.backendNodeId });
      const quad = box?.model?.content || box?.model?.border;
      if (!quad || quad.length < 2) return { x: 0, y: 0 };
      return { x: Math.round(quad[0]), y: Math.round(quad[1]) };
    } catch {
      return { x: 0, y: 0 };
    }
  }

  async localFrameContext(target, frameId, commandOptions = {}) {
    const targets = [target, ...Array.from(this.frameSessionsFor(target)?.values() || [])
      .filter((child) => child.type === 'iframe' && child.sessionId !== target.sessionId)
      .map((child) => childTarget(target, child.sessionId))];
    for (const ownerTarget of targets) {
      let owner;
      try {
        owner = await this.sendCommand(ownerTarget, 'DOM.getFrameOwner', { frameId }, undefined, commandOptions);
      } catch {
        continue;
      }
      if (!owner?.backendNodeId) continue;
      let objectId;
      try {
        const resolved = await this.sendCommand(ownerTarget, 'DOM.resolveNode', { backendNodeId: owner.backendNodeId }, undefined, commandOptions);
        objectId = resolved?.object?.objectId;
        if (objectId) {
          const result = await this.sendCommand(ownerTarget, 'Runtime.callFunctionOn', {
            objectId,
            functionDeclaration: getFrameContextScript(),
            returnByValue: true,
          }, undefined, commandOptions);
          const frameContext = result?.result?.value;
          if (frameContext?.clip) return frameContext;
        }
      } catch {
      } finally {
        if (objectId) await ignoreErrorAsync(() => this.sendCommand(ownerTarget, 'Runtime.releaseObject', { objectId }, undefined, commandOptions));
      }
      try {
        const box = await this.sendCommand(ownerTarget, 'DOM.getBoxModel', { backendNodeId: owner.backendNodeId }, undefined, commandOptions);
        const quad = box?.model?.content || box?.model?.border;
        if (quad?.length === 8 && quad.every(Number.isFinite)) {
          return {
            x: Math.round(quad[0]),
            y: Math.round(quad[1]),
            clip: {
              left: Math.min(quad[0], quad[2], quad[4], quad[6]),
              right: Math.max(quad[0], quad[2], quad[4], quad[6]),
              top: Math.min(quad[1], quad[3], quad[5], quad[7]),
              bottom: Math.max(quad[1], quad[3], quad[5], quad[7]),
              collapsed: (quad[0] === quad[2] && quad[2] === quad[4] && quad[4] === quad[6])
                || (quad[1] === quad[3] && quad[3] === quad[5] && quad[5] === quad[7]),
            },
            clippingUnknown: true,
          };
        }
      } catch {
      }
    }
    return { x: 0, y: 0, clippingUnknown: true };
  }

  frameContext(target, frameId, frameParents, contexts, commandOptions = {}) {
    if (!frameId || frameParents.get(frameId) === '') return Promise.resolve({ x: 0, y: 0 });
    if (contexts.has(frameId)) return contexts.get(frameId);
    const pending = (async () => {
      const local = await this.localFrameContext(target, frameId, commandOptions);
      const parentId = frameParents.get(frameId);
      const parent = parentId ? await this.frameContext(target, parentId, frameParents, contexts, commandOptions) : { x: 0, y: 0 };
      const parentScaleX = parent.scaleX ?? 1;
      const parentScaleY = parent.scaleY ?? 1;
      const scaleX = parentScaleX * (local.scaleX ?? 1);
      const scaleY = parentScaleY * (local.scaleY ?? 1);
      const context = {
        x: parent.x + local.x * parentScaleX,
        y: parent.y + local.y * parentScaleY,
      };
      if (scaleX !== 1) context.scaleX = scaleX;
      if (scaleY !== 1) context.scaleY = scaleY;
      if (local.clippingUnknown || parent.clippingUnknown) context.clippingUnknown = true;
      if (local.clip) {
        const scaleBound = (value, scale, offset) => (Number.isFinite(value) ? value * scale + offset : value);
        context.clip = {
          left: Math.max(parent.clip?.left ?? -Infinity, scaleBound(local.clip.left, parentScaleX, parent.x)),
          right: Math.min(parent.clip?.right ?? Infinity, scaleBound(local.clip.right, parentScaleX, parent.x)),
          top: Math.max(parent.clip?.top ?? -Infinity, scaleBound(local.clip.top, parentScaleY, parent.y)),
          bottom: Math.min(parent.clip?.bottom ?? Infinity, scaleBound(local.clip.bottom, parentScaleY, parent.y)),
          collapsed: Boolean(parent.clip?.collapsed || local.clip.collapsed),
        };
      } else if (parent.clip) {
        context.clip = parent.clip;
      }
      return context;
    })();
    contexts.set(frameId, pending);
    return pending;
  }

  frameRefBase(tabId, meta, blockIndex = 0) {
    if (!this.frameRefSlots) this.frameRefSlots = new Map();
    const key = `${tabId}:${meta.frameId || meta.sessionId || meta.url || ''}${blockIndex ? `:block:${blockIndex}` : ''}`;
    if (!this.frameRefSlots.has(key)) {
      this.frameRefSeq = (this.frameRefSeq || 0) + 1;
      this.frameRefSlots.set(key, this.frameRefSeq);
    }
    return (this.frameRefSlots.get(key) * 2 - 1) * FRAME_REF_BLOCK;
  }

  absorbFrameElements(snapshot, inner, offset, meta) {
    const offsetX = offset?.x || 0;
    const offsetY = offset?.y || 0;
    const scaleX = offset?.scaleX ?? 1;
    const scaleY = offset?.scaleY ?? 1;
    for (const el of inner?.interactiveElements || []) {
      if (meta.frameId) el.frameId = meta.frameId;
      if (meta.sessionId) el.sessionId = meta.sessionId;
      if (meta.origin && !el.sourceOrigin) el.sourceOrigin = meta.origin;
      if (el.rect && !meta.frameContext) {
        const x = (el.rect.x || 0) * scaleX + offsetX;
        const y = (el.rect.y || 0) * scaleY + offsetY;
        const width = (el.rect.width || 0) * scaleX;
        const height = (el.rect.height || 0) * scaleY;
        el.rect = {
          ...el.rect,
          x,
          y,
          width,
          height,
          centerX: el.rect.centerX != null ? el.rect.centerX * scaleX + offsetX : x + width / 2,
          centerY: el.rect.centerY != null ? el.rect.centerY * scaleY + offsetY : y + height / 2,
        };
        if (!el.hidden && el.direction !== 'clipped' && el.direction !== 'collapsed') {
          const gap = viewportGapOf(el.rect, snapshot.viewport);
          el.inViewport = !gap.direction;
          el.direction = gap.direction;
        }
      }
      snapshot.interactiveElements.push(el);
      const note = el.direction === 'clipped' ? CLIPPED_ELEMENTS_NOTE : el.direction === 'collapsed' ? COLLAPSED_ELEMENTS_NOTE : '';
      if (note && !snapshot.overflowNote?.includes(note)) {
        snapshot.overflowNote = [snapshot.overflowNote, note].filter(Boolean).join('\n');
      }
    }
    if (inner?.thSortStates) {
      snapshot.thSortStates = [snapshot.thSortStates, inner.thSortStates].filter(Boolean).join(';');
    }
  }

  async eachChildFrame(target, options = {}, visit) {
    const {
      filter = () => true,
      admit,
      probeBlanks = false,
      skipBlankVisit = false,
      concurrency: requestedConcurrency,
      timeoutMs = 0,
      deadline,
      signal,
      commandOptions: sharedCommandOptions,
    } = options;
    const commandOptions = sharedCommandOptions || { deadline, signal };
    commandOptions.deadline ??= deadline ?? Date.now() + (timeoutMs || FRAME_READ_TIMEOUT_MS);
    const operationDeadline = commandOptions.deadline;
    const concurrency = clampInt(requestedConcurrency, 1, MAX_CHILD_FRAMES, MAX_FRAME_CONCURRENCY);

    let tree = null;
    try {
      const treeResult = await settleBeforeDeadline(
        this.sendCommand(target, 'Page.getFrameTree', {}, this.commandTimeoutMs, commandOptions),
        operationDeadline,
      );
      if (treeResult.completed) tree = treeResult.value;
      else commandOptions.deadline = Math.min(commandOptions.deadline, Date.now());
    } catch (err) {
      if (commandOptions.signal?.aborted) throw err;
      if (err?.isDeadlineExceeded || err?.isCommandTimeout) {
        commandOptions.deadline = Math.min(commandOptions.deadline, Date.now());
      }
      tree = null;
    }
    const frameParents = new Map();
    const rememberParents = (node, parentId = '') => {
      if (!node?.frame) return;
      frameParents.set(node.frame.id, node.frame.parentId || parentId);
      for (const child of node.childFrames || []) rememberParents(child, node.frame.id);
    };
    rememberParents(tree?.frameTree);
    const rawCandidates = flattenFrameTree(tree?.frameTree).slice(1).map((frame) => ({
      type: 'frame',
      target,
      frame,
      frameUrl: frame.url || '',
    }));
    const rootId = tree?.frameTree?.frame?.id;
    const sessionRoots = new Map();
    for (const child of this.frameSessionsFor(target)?.values() || []) {
      if (child.type !== 'iframe') continue;
      rawCandidates.push({ type: 'childSession', child, frameUrl: child.url || '' });
    }
    const isBlankCandidate = (cand) => !cand.frameUrl || cand.frameUrl === 'about:blank';
    rawCandidates.sort((a, b) => Number(isBlankCandidate(a)) - Number(isBlankCandidate(b)));
    let blankOrder = 0;
    const ensureBlankOrder = (cand) => {
      if (!cand.blankOrder && isBlankCandidate(cand)) {
        blankOrder += 1;
        cand.blankOrder = blankOrder;
      }
    };
    for (const cand of rawCandidates) {
      ensureBlankOrder(cand);
    }

    const labelOf = (cand) => {
      if (cand.blankOrder && (cand.frameUrl === 'about:blank' || (!cand.frameUrl && cand.type === 'frame'))) {
        return `about:blank #${cand.blankOrder}`;
      }
      return cand.frameUrl || cand.frame?.id || cand.child?.sessionId || 'frame';
    };

    const childScope = (sessionId) => ({ target: childTarget(target, sessionId), contextId: undefined, commandOptions });

    const resolveScope = async (cand) => {
      if (cand.type === 'childSession') {
        const scope = childScope(cand.child.sessionId);
        const localTree = cand.localTree || await this.childFrameTree(scope.target, commandOptions, timeoutMs);
        const mainFrame = localTree?.frame;
        if (!mainFrame && unknownChildUrl(cand)) throw new Error('frame URL unavailable');
        if (mainFrame?.url) cand.frameUrl = cand.child.url = mainFrame.url;
        ensureBlankOrder(cand);
        if (mainFrame?.id) {
          cand.localTree = localTree;
          sessionRoots.set(cand.child.sessionId, mainFrame);
        } else {
          treeFailures.add(labelOf(cand));
        }
        return {
          scope,
          meta: { frameId: '', ownerFrameId: mainFrame?.id || '', sessionId: cand.child.sessionId, url: cand.frameUrl, origin: mainFrame?.securityOrigin || '', label: labelOf(cand) },
        };
      }
      try {
        const world = await this.sendCommand(cand.target, 'Page.createIsolatedWorld', {
          frameId: cand.frame.id,
          worldName: 'agy-browser-use',
        }, this.commandTimeoutMs, commandOptions);
        const contextId = world?.executionContextId;
        if (!contextId) throw new Error('no frame context');
        return {
          scope: { target: cand.target, contextId, commandOptions },
          meta: { frameId: cand.frame.id, sessionId: cand.target.sessionId || '', url: cand.frameUrl, origin: cand.frame.securityOrigin || '', label: labelOf(cand) },
        };
      } catch (err) {
        if (err?.isDeadlineExceeded || err?.isCommandTimeout || err?.isAborted) throw err;
        throw new Error('frame not readable');
      }
    };

    const unknownChildUrl = (cand) => cand.type === 'childSession' && (!cand.frameUrl || cand.frameUrl === 'about:blank');
    const matchesCandidate = (cand) => filter(cand.frameUrl, cand.child?.sessionId ?? cand.target?.sessionId)
      || (probeBlanks && isBlankCandidate(cand));

    const readCandidate = async (cand, { probeOnly = false } = {}) => {
      const read = async () => {
        if (admit) {
          const admitted = await admit(cand, frameParents);
          if (admitted === false) return { skipped: true };
          if (admitted === null) return { ok: false, unread: labelOf(cand), transient: false };
        }
        const { scope, meta } = await resolveScope(cand);
        if (cand.type === 'childSession' && !matchesCandidate(cand)) return { skipped: true };
        if (cand.type === 'childSession' && meta.ownerFrameId) sessionFrames.add(meta.ownerFrameId);
        const frameId = meta.ownerFrameId || meta.frameId;
        if (frameId && readingFrames.has(frameId)) return { skipped: true };
        if (frameId) readingFrames.add(frameId);
        const isBlank = isBlankCandidate(cand);
        if (isBlank) {
          const nonEmpty = await this.evaluate(scope.target, blankFrameNonEmptyExpression(), {
            contextId: scope.contextId,
            ...commandOptions,
          });
          if (!nonEmpty) return { skipped: true, emptyBlank: true };
          if (skipBlankVisit) return { skipped: true };
          if (probeOnly) return { ok: false, unread: labelOf(cand), transient: false, capSkipped: true };
        }
        const value = await visit(scope, meta, commandOptions);
        return { ok: true, value, scope, meta, isBlank };
      };
      try {
        return await read();
      } catch (err) {
        if (commandOptions.signal?.aborted) throw err;
        if (err?.isCommandTimeout || err?.isDeadlineExceeded) {
          commandOptions.deadline = Math.min(commandOptions.deadline, Date.now());
          stopped = true;
        }
        if (probeBlanks && skipBlankVisit && isBlankCandidate(cand)) {
          return { ok: false, uncertainBlank: true };
        }
        return { ok: false, unread: labelOf(cand), transient: err?.message !== 'frame not readable' };
      }
    };

    const treeFailures = new Set();
    const readingFrames = new Set();
    const sessionFrames = new Set();
    const outcomes = new Map();
    let nextIndex = 0;
    let realSuccessCount = 0;
    let blankSuccessCount = 0;
    let blankEvaluatedCount = 0;
    let stopped = false;

    const pickNext = () => {
      if (stopped || commandOptions.signal?.aborted || Date.now() >= commandOptions.deadline) {
        stopped = true;
        return null;
      }
      while (nextIndex < rawCandidates.length) {
        const index = nextIndex;
        nextIndex += 1;
        const cand = rawCandidates[index];
        if (!unknownChildUrl(cand) && !matchesCandidate(cand)) continue;
        if (cand.type === 'frame' && readingFrames.has(cand.frame.id)) continue;
        if (isBlankCandidate(cand) && matchesCandidate(cand)) {
          if (blankEvaluatedCount >= MAX_FRAME_PROBES) continue;
          blankEvaluatedCount += 1;
          return { index, probeOnly: blankSuccessCount >= MAX_CHILD_FRAMES };
        }
        if (realSuccessCount >= MAX_CHILD_FRAMES) {
          continue;
        }
        return { index, probeOnly: false };
      }
      return null;
    };

    const worker = async () => {
      while (!stopped) {
        const next = pickNext();
        if (!next) return;
        const outcome = await readCandidate(rawCandidates[next.index], { probeOnly: next.probeOnly });
        outcomes.set(next.index, outcome);
        if (!outcome.ok) continue;
        if (outcome.isBlank) blankSuccessCount += 1;
        else realSuccessCount += 1;
        if (outcome.value === true) stopped = true;
      }
    };
    const runWorkers = async () => {
      const result = await settleBeforeDeadline(Promise.all(Array.from({
        length: Math.min(concurrency, rawCandidates.length - nextIndex),
      }, worker)), operationDeadline);
      if (!result.completed) {
        commandOptions.deadline = Math.min(commandOptions.deadline, Date.now());
        stopped = true;
      }
    };
    await runWorkers();
    const initialCount = rawCandidates.length;
    for (let index = 0; index < initialCount; index += 1) {
      const cand = rawCandidates[index];
      if (!cand.localTree) continue;
      const frame = cand.localTree.frame;
      rememberParents(cand.localTree, frameParents.get(frame.id));
      const nestedTarget = childScope(cand.child.sessionId).target;
      for (const nestedFrame of flattenFrameTree(cand.localTree).slice(1)) {
        const nested = { type: 'frame', target: nestedTarget, frame: nestedFrame, frameUrl: nestedFrame.url || '' };
        ensureBlankOrder(nested);
        rawCandidates.push(nested);
      }
    }
    for (let index = 0; index < initialCount; index += 1) {
      const cand = rawCandidates[index];
      const frame = cand.localTree?.frame;
      if (frame && !frameParents.get(frame.id)) {
        const parentId = sessionRoots.get(cand.child.parentSessionId)?.id || rootId;
        if (parentId && parentId !== frame.id) frameParents.set(frame.id, parentId);
      }
    }
    if (!stopped && nextIndex < rawCandidates.length) await runWorkers();

    const unread = [...treeFailures];
    const capSkipped = [];
    const results = [];
    let hasReadFailure = treeFailures.size > 0 || commandOptions.deadline <= Date.now();
    let realCount = 0;
    let blankCount = 0;
    let uncertainBlankCount = 0;
    let halt = false;
    for (let index = 0; index < rawCandidates.length; index += 1) {
      const outcome = outcomes.get(index);
      if (!outcome || outcome.skipped) continue;
      if (halt) continue;
      const cand = rawCandidates[index];
      if (!outcome.ok) {
        if (cand.type === 'frame' && sessionFrames.has(cand.frame.id)) continue;
        if (outcome.uncertainBlank) {
          uncertainBlankCount += 1;
          continue;
        }
        if (outcome.transient) hasReadFailure = true;
        unread.push(outcome.unread);
        if (outcome.capSkipped) capSkipped.push(outcome.unread);
        continue;
      }
      if (outcome.isBlank) {
        if (blankCount >= MAX_CHILD_FRAMES) {
          const label = labelOf(cand);
          unread.push(label);
          capSkipped.push(label);
          continue;
        }
        blankCount += 1;
      } else {
        if (realCount >= MAX_CHILD_FRAMES) {
          const label = labelOf(cand);
          unread.push(label);
          capSkipped.push(label);
          continue;
        }
        realCount += 1;
      }
      results.push(outcome);
      if (outcome.value === true) halt = true;
    }
    if (!halt) {
      for (let index = 0; index < rawCandidates.length; index += 1) {
        if (outcomes.has(index)) continue;
        const cand = rawCandidates[index];
        if (!unknownChildUrl(cand) && !matchesCandidate(cand)) continue;
        if (cand.type === 'frame' && sessionFrames.has(cand.frame.id)) continue;
        if (isBlankCandidate(cand) && matchesCandidate(cand)) {
          uncertainBlankCount += 1;
          continue;
        }
        const label = labelOf(cand);
        unread.push(label);
        capSkipped.push(label);
      }
    }

    return { visited: results.length, unread, capSkipped, uncertainBlankCount, hasReadFailure, results, frameParents, frameTreeUnavailable: !tree?.frameTree?.frame?.id };
  }

  async childFrameTree(target, commandOptions = {}, timeoutMs) {
    try {
      const tree = await this.sendCommand(target, 'Page.getFrameTree', {}, timeoutMs || this.commandTimeoutMs, commandOptions);
      return tree?.frameTree || null;
    } catch (err) {
      if (err?.isDeadlineExceeded || err?.isCommandTimeout || err?.isAborted) throw err;
      return null;
    }
  }

  appendFrameText(snapshot, url, text, documentSources) {
    const body = capTextOnce(String(text || ''), FRAME_TEXT_LIMIT).trim();
    if (!body) return;
    const block = frameTextBlock(url, body);
    if (!Array.isArray(snapshot.visibleTextParts)) {
      snapshot.visibleTextParts = [{
        url: snapshot.url,
        text: snapshot.visibleText,
        documentSources: Array.isArray(snapshot.documentSources) ? snapshot.documentSources : [],
      }];
    }
    snapshot.visibleTextParts.push({ url, text: block, documentSources });
    snapshot.visibleText = [snapshot.visibleText, block].filter(Boolean).join('\n');
  }


  async discoverCustomRoles(scope) {
    let count;
    try {
      count = await this.frameEvaluate(scope, customRoleCountExpression(), { contextId: scope.contextId });
    } catch (err) {
      if (err?.isDialogOpened || isContextLostError(err)) throw err;
      return { signature: null, matches: [] };
    }
    if (typeof count !== 'number' || count < 1) return { signature: '', matches: [] };
    try {
      return count <= CUSTOM_ROLE_ELEMENT_LIMIT
        ? await this.partialCustomRoles(scope)
        : await this.queriedCustomRoles(scope);
    } catch (err) {
      if (err?.isDialogOpened || isContextLostError(err)) throw err;
      return { signature: null, matches: [] };
    }
  }

  async partialCustomRoles(scope) {
    const objectGroup = `agy-custom-element-roles-${crypto.randomUUID()}`;
    let incomplete = false;
    try {
      const evaluated = await this.frameCommand(scope, 'Runtime.evaluate', {
        expression: `(() => { ${customRolePagePrelude()} return (${collectCustomElements.toString()})(); })()`,
        returnByValue: false,
        objectGroup,
        ...(scope.contextId ? { contextId: scope.contextId } : {}),
      });
      if (evaluated?.exceptionDetails) throw evaluationError(evaluated.exceptionDetails, 'Custom element discovery failed');
      const objectId = evaluated?.result?.objectId;
      if (!objectId) return { signature: '', matches: [] };
      const properties = await this.frameCommand(scope, 'Runtime.getProperties', { objectId, ownProperties: true });
      const elements = (properties?.result || []).filter((property) => /^\d+$/.test(property.name) && property.value?.objectId);
      if (!elements.length) return { signature: '', matches: [] };
      const raw = [];
      const backendIds = [];
      await runLimited(elements, MAX_FRAME_CONCURRENCY, async (property) => {
        const index = Number(property.name);
        try {
          const tree = await this.frameCommand(scope, 'Accessibility.getPartialAXTree', {
            objectId: property.value.objectId,
            fetchRelatives: false,
          });
          const node = tree?.nodes?.[0];
          raw[index] = node && !node.ignored ? node.role?.value || '' : '';
          backendIds[index] = node?.backendDOMNodeId || 0;
        } catch (err) {
          if (err?.isDialogOpened || isContextLostError(err)) throw err;
          incomplete = true;
          raw[index] = '';
          backendIds[index] = 0;
        }
      });
      const filtered = await this.frameCommand(scope, 'Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function(rawRoles) {
          ${customRolePagePrelude()}
          return this.map((el, index) => acceptedCustomRole(rawRoles[index], (attribute) => el.hasAttribute(attribute)));
        }`,
        arguments: [{ value: raw }],
        returnByValue: true,
      });
      if (filtered?.exceptionDetails) throw evaluationError(filtered.exceptionDetails, 'Custom element role filter failed');
      const roles = filtered?.result?.value || [];
      const matches = [];
      for (let index = 0; index < roles.length; index += 1) {
        if (!roles[index] || !backendIds[index]) {
          if (raw[index] && !backendIds[index]) incomplete = true;
          continue;
        }
        matches.push({ backendDOMNodeId: backendIds[index], role: roles[index] });
      }
      return { signature: incomplete ? null : customRoleSignature(matches), matches };
    } finally {
      await this.frameCommand(scope, 'Runtime.releaseObjectGroup', { objectGroup }).catch(logIgnored);
    }
  }

  async customRoleDocumentIds(scope) {
    const objectGroup = `agy-custom-element-docs-${crypto.randomUUID()}`;
    try {
      const root = await this.frameCommand(scope, 'DOM.getDocument', { depth: 0 });
      const ids = [];
      if (root?.root?.nodeId) ids.push(root.root.nodeId);
      const evaluated = await this.frameCommand(scope, 'Runtime.evaluate', {
        expression: `(() => {
          const docs = [];
          const roots = [document];
          for (let index = 0; index < roots.length; index += 1) {
            let nodes = [];
            try { nodes = [...roots[index].querySelectorAll('*')]; } catch (e) { nodes = []; }
            for (const el of nodes) {
              if (el.shadowRoot) roots.push(el.shadowRoot);
              if (el.localName === 'iframe' || el.localName === 'frame') {
                try {
                  if (el.contentDocument) {
                    docs.push(el.contentDocument);
                    roots.push(el.contentDocument);
                  }
                } catch (e) {}
              }
            }
          }
          return docs;
        })()`,
        returnByValue: false,
        objectGroup,
        ...(scope.contextId ? { contextId: scope.contextId } : {}),
      });
      if (evaluated?.exceptionDetails) throw evaluationError(evaluated.exceptionDetails, 'Frame document discovery failed');
      const objectId = evaluated?.result?.objectId;
      if (!objectId) return ids;
      const properties = await this.frameCommand(scope, 'Runtime.getProperties', { objectId, ownProperties: true });
      const docs = (properties?.result || []).filter((property) => /^\d+$/.test(property.name) && property.value?.objectId);
      for (const property of docs) {
        const requested = await this.frameCommand(scope, 'DOM.requestNode', { objectId: property.value.objectId });
        if (requested?.nodeId) ids.push(requested.nodeId);
      }
      return ids;
    } finally {
      await this.frameCommand(scope, 'Runtime.releaseObjectGroup', { objectGroup }).catch(logIgnored);
    }
  }

  async queriedCustomRoles(scope) {
    const documents = await this.customRoleDocumentIds(scope);
    if (!documents.length) return this.partialCustomRoles(scope);
    const jobs = [];
    for (const nodeId of documents) {
      for (const role of [...CUSTOM_INTERACTIVE_ROLES, ...CUSTOM_GRID_ROLES]) jobs.push({ nodeId, role });
    }
    const found = new Map();
    let incomplete = false;
    await runLimited(jobs, MAX_FRAME_CONCURRENCY, async (job) => {
      try {
        const tree = await this.frameCommand(scope, 'Accessibility.queryAXTree', {
          nodeId: job.nodeId,
          role: job.role,
        });
        for (const node of tree?.nodes || []) {
          if (node.ignored || !node.backendDOMNodeId || found.has(node.backendDOMNodeId)) continue;
          found.set(node.backendDOMNodeId, node.role?.value || job.role);
        }
      } catch (err) {
        if (err?.isDialogOpened || isContextLostError(err)) throw err;
        incomplete = true;
      }
    });
    const matches = [];
    await runLimited([...found.entries()], MAX_FRAME_CONCURRENCY, async ([backendDOMNodeId, axRole]) => {
      try {
        const described = await this.frameCommand(scope, 'DOM.describeNode', { backendNodeId: backendDOMNodeId });
        const role = describedCustomRole(described?.node, axRole);
        if (role) matches.push({ backendDOMNodeId, role });
      } catch (err) {
        if (err?.isDialogOpened || isContextLostError(err)) throw err;
        incomplete = true;
      }
    });
    return { signature: incomplete ? null : customRoleSignature(matches), matches };
  }

  async snapshotWithMatches(scope, options, matches) {
    const active = matches.filter((item) => item.role && item.backendDOMNodeId);
    if (!active.length) {
      return await this.frameEvaluate(scope, getSnapshotScript(options), { contextId: scope.contextId });
    }
    const objectGroup = `agy-custom-element-roles-${crypto.randomUUID()}`;
    try {
      const nodes = [];
      const roles = [];
      let incomplete = false;
      for (const item of active) {
        try {
          const resolved = await this.frameCommand(scope, 'DOM.resolveNode', {
            backendNodeId: item.backendDOMNodeId,
            objectGroup,
            ...(scope.contextId ? { executionContextId: scope.contextId } : {}),
          });
          if (!resolved?.object?.objectId) {
            incomplete = true;
            continue;
          }
          nodes.push({ objectId: resolved.object.objectId });
          roles.push(item.role);
        } catch (err) {
          if (err?.isDialogOpened || isContextLostError(err)) throw err;
          incomplete = true;
        }
      }
      if (!nodes.length) {
        const value = await this.frameEvaluate(scope, getSnapshotScript(options), { contextId: scope.contextId });
        if (value && incomplete) value.customRoleIncomplete = true;
        return value;
      }
      const holder = await this.frameCommand(scope, 'Runtime.evaluate', {
        expression: '[]',
        returnByValue: false,
        objectGroup,
        ...(scope.contextId ? { contextId: scope.contextId } : {}),
      });
      if (holder?.exceptionDetails) throw evaluationError(holder.exceptionDetails, 'Custom element snapshot failed');
      const result = await this.frameCommand(scope, 'Runtime.callFunctionOn', {
        objectId: holder.result.objectId,
        functionDeclaration: [
          'function(roleNames, ...nodes) {',
          'const customRoles = new WeakMap(nodes.map((el, index) => [el, roleNames[index] || ""]));',
          'return (' + getSnapshotScript({ ...options, customRoleSource: 'customRoles' }) + ');',
          '}',
        ].join('\n'),
        arguments: [{ value: roles }, ...nodes],
        returnByValue: true,
        awaitPromise: true,
      });
      if (result?.exceptionDetails) throw evaluationError(result.exceptionDetails, 'Custom element snapshot failed');
      const value = result?.result?.value;
      if (value && incomplete) value.customRoleIncomplete = true;
      return value;
    } finally {
      await this.frameCommand(scope, 'Runtime.releaseObjectGroup', { objectGroup }).catch(logIgnored);
    }
  }

  frameCommand(scope, method, params = {}) {
    return this.sendCommand(scope.target, method, params, undefined, scope.commandOptions || {});
  }

  frameEvaluate(scope, expression, options = {}) {
    return this.evaluate(scope.target, expression, { ...options, ...(scope.commandOptions || {}) });
  }

  async frameUrlForScope(scope) {
    return await ignoreErrorAsync(() => this.frameEvaluate(scope, 'location.href', { contextId: scope.contextId }), '') || '';
  }

  async readDomSnapshot(scope, options, known = null) {
    const tabId = scope.target.tabId;
    const hasSecrets = Boolean(this.storedSecretsByTab.get(tabId)?.size);
    let storedSecretValues = [];
    if (scope.contextId && hasSecrets) {
      const frameUrl = options?.frameUrl || scope.url || await this.frameUrlForScope(scope);
      storedSecretValues = this.storedSecretValuesForTab(tabId, frameUrl);
      if (storedSecretValues.length) options = { ...options, storedSecretValues };
    }
    const found = known || await this.discoverCustomRoles(scope);
    const value = !found.matches?.length
      ? await this.frameEvaluate(scope, getSnapshotScript(options), { contextId: scope.contextId })
      : await this.snapshotWithMatches(scope, options, found.matches);
    if (value && found.signature == null) value.customRoleIncomplete = true;
    if (!scope.contextId && hasSecrets && value) {
      const frameUrl = options?.frameUrl || scope.url || value.url || await this.frameUrlForScope(scope);
      storedSecretValues = this.storedSecretValuesForTab(tabId, frameUrl);
    }
    return scrubSnapshotOutput(value, storedSecretValues, Boolean(scope.contextId));
  }

  async readSnapshotFrame(target, job) {
    const commandOptions = job.scope.commandOptions || {};
    if (commandOptions.signal?.aborted || (commandOptions.deadline !== undefined && Date.now() >= commandOptions.deadline)) {
      job.failed = true;
      return;
    }
    const read = async () => {
      if (job.parent && !job.parent.failed) {
        const includedByParent = await this.frameEvaluate(job.scope, 'Boolean(window.frameElement)', {
          contextId: job.scope.contextId,
        });
        if (includedByParent) return null;
      }
      if (!job.offset) {
        const ownerFrameId = job.meta.frameId || job.meta.ownerFrameId;
        const context = await this.frameContext(target, ownerFrameId, job.frameParents, job.contexts, commandOptions);
        job.offset = context;
        if (context.clip) job.frameContext = { ...context, viewport: job.viewport };
      }
      return await this.readDomSnapshot(job.scope, {
        stableRefs: true,
        refBase: job.refBases[0],
        refBases: job.refBases,
        frameContext: job.frameContext,
        frameUrl: job.meta?.url || '',
      }, job.knownRoles) || undefined;
    };
    try {
      job.inner = await read();
      if (job.inner === undefined) job.failed = true;
    } catch (err) {
      if ((err?.isCommandTimeout || err?.isDeadlineExceeded) && Number.isFinite(commandOptions.deadline)) {
        commandOptions.deadline = Math.min(commandOptions.deadline, Date.now());
      }
      job.failed = true;
    }
  }

  async collectChildFrames(target, snapshot, frameRoles) {
    if (!Array.isArray(snapshot.visibleTextParts)) {
      snapshot.visibleTextParts = [{
        url: snapshot.url,
        text: snapshot.visibleText,
        documentSources: Array.isArray(snapshot.documentSources) ? snapshot.documentSources : [],
      }];
    }
    const commandOptions = {
      deadline: Date.now() + FRAME_READ_TIMEOUT_MS,
      commandLimiter: createCommandLimiter(MAX_FRAME_CONCURRENCY),
    };
    const { visited, unread: rawUnread, uncertainBlankCount = 0, hasReadFailure, results, frameParents = new Map(), frameTreeUnavailable, capSkipped = [] } = await this.eachChildFrame(target, {
      filter: (frameUrl, sessionId) => (sessionId && Boolean(frameUrl) && frameUrl !== 'about:blank')
        || shouldReadChildFrame(frameUrl, snapshot.url, snapshot.crossOriginFrames),
      probeBlanks: true,
      skipBlankVisit: true,
      timeoutMs: FRAME_READ_TIMEOUT_MS,
      commandOptions,
    }, async (scope, meta) => ({
      scope,
      meta,
      refBases: [],
      knownRoles: frameRoles?.get(meta.ownerFrameId || meta.frameId || meta.sessionId),
    }));
    const unread = rawUnread.map((label) => redactFrameLabel(label));
    const documentSources = new Map();
    const addDocumentSource = (source) => {
      const url = typeof source?.url === 'string' ? source.url : '';
      const origin = typeof source?.origin === 'string' ? source.origin : '';
      if (url || origin) documentSources.set(`${url}\u0000${origin}`, { url, origin });
    };
    for (const source of snapshot.documentSources || []) addDocumentSource(source);
    const attachIncomplete = this.temporaryFrameSessions.get(target)?.incomplete;
    if (attachIncomplete) unread.push('하위 프레임 연결 미확인');

    const contexts = new Map();
    const jobs = results.map((item) => ({ ...item.value, frameParents, contexts, viewport: snapshot.viewport }));
    const jobsByFrameId = new Map(jobs.map((job) => [job.meta.frameId || job.meta.ownerFrameId, job]));
    for (const job of jobs) {
      job.refBases.push(this.frameRefBase(target.tabId, job.meta, 0));
      if (!job.meta.frameId || !job.meta.sessionId) continue;
      const parent = jobsByFrameId.get(frameParents.get(job.meta.frameId));
      if (parent && parent !== job && parent.meta.sessionId === job.meta.sessionId) job.parent = parent;
    }
    const totalDeadline = Date.now() + FRAME_READ_TIMEOUT_MS * 2;
    let batchDeadline = Math.min(commandOptions.deadline, totalDeadline);
    let pending = jobs;
    while (pending.length) {
      if (commandOptions.signal?.aborted || Date.now() >= batchDeadline) {
        for (const job of jobs) {
          if (job.complete) continue;
          job.failed = true;
          job.complete = true;
        }
        break;
      }
      const ready = pending.filter((job) => !job.parent || job.parent.complete);
      if (!ready.length) {
        for (const job of pending) {
          job.failed = true;
          job.complete = true;
        }
        break;
      }
      const batchCommandOptions = { ...commandOptions, deadline: batchDeadline };
      for (const job of ready) {
        job.scope = { ...job.scope, commandOptions: batchCommandOptions };
        const needed = job.inner?.refBlocksRequired || 1;
        while (job.refBases.length < needed) job.refBases.push(this.frameRefBase(target.tabId, job.meta, job.refBases.length));
      }
      const result = await settleBeforeDeadline(runLimited(ready, MAX_FRAME_CONCURRENCY, async (job) => {
        await this.readSnapshotFrame(target, job);
        job.complete = job.failed || !job.inner?.refBlocksRequired;
      }), batchDeadline);
      if (!result.completed) {
        batchCommandOptions.deadline = Math.min(batchCommandOptions.deadline, Date.now());
        let progressed = false;
        for (const job of ready) {
          if (job.complete) continue;
          job.failed = true;
          job.complete = true;
          progressed = true;
        }
        const remaining = pending.filter((job) => !job.complete);
        if (progressed && remaining.length && !commandOptions.signal?.aborted && Date.now() < totalDeadline) {
          batchDeadline = Math.min(Date.now() + FRAME_READ_TIMEOUT_MS, totalDeadline);
          pending = remaining;
          continue;
        }
        for (const job of jobs) {
          if (job.complete) continue;
          job.failed = true;
          job.complete = true;
        }
        break;
      }
      pending = pending.filter((job) => !job.complete);
    }

    for (const job of jobs) {
      if (job.inner?.customRoleIncomplete) snapshot.customRoleIncomplete = true;
      if (job.failed) {
        unread.push(redactFrameLabel(job.meta.label || job.meta.url || job.meta.frameId || job.meta.sessionId || 'frame'));
        continue;
      }
      if (!job.inner) continue;
      if (job.offset?.clippingUnknown) {
        const label = redactFrameLabel(job.meta.label || job.meta.url || job.meta.frameId || job.meta.sessionId || 'frame');
        if (!unread.includes(label)) unread.push(label);
      }
      const innerSources = Array.isArray(job.inner.documentSources) ? job.inner.documentSources : [];
      const frameUrl = typeof job.inner.url === 'string' ? job.inner.url : '';
      const currentSource = innerSources.find((source) => source?.url === frameUrl);
      const frameSource = {
        url: frameUrl,
        origin: currentSource?.origin || webOriginOf(frameUrl),
      };
      for (const source of innerSources) addDocumentSource(source);
      if (frameSource.url && !innerSources.some((source) => source?.url === frameSource.url)) {
        addDocumentSource(frameSource);
      }
      this.absorbFrameElements(snapshot, job.inner, job.offset, { frameId: job.meta.frameId, sessionId: job.meta.sessionId, url: frameSource.url, origin: frameSource.origin, frameContext: job.frameContext });
      this.appendFrameText(snapshot, frameSource.url, job.inner.visibleText, innerSources);
    }
    snapshot.documentSources = [...documentSources.values()];
    snapshot.documentSourcesComplete = !frameTreeUnavailable && !rawUnread.length && !hasReadFailure
      && !attachIncomplete && !capSkipped.length && !uncertainBlankCount && !jobs.some((job) => job.failed)
      && !(visited === 0 && snapshot.crossOriginFrames?.length);

    if (hasReadFailure || frameTreeUnavailable || attachIncomplete || jobs.some((job) => job.failed)) snapshot.frameReadIncomplete = true;

    if (visited === 0) {
      for (const hint of snapshot.crossOriginFrames || []) {
        const label = redactFrameLabel(hint);
        if (!unread.includes(label)) unread.push(label);
      }
    }
    const notes = [];
    if (unread.length) {
      snapshot.unreadFrames = unread;
      notes.push(`읽지 못한 프레임: ${formatUnreadFrameLabels(unread)}`);
    }
    if (frameTreeUnavailable) notes.push('[프레임 목록을 확인하지 못했습니다.]');
    if (uncertainBlankCount > 0) {
      snapshot.observationIncomplete = true;
      notes.push(...unreadFrameNotes([], uncertainBlankCount));
    }
    if (notes.length) {
      snapshot.overflowNote = [snapshot.overflowNote, ...notes].filter(Boolean).join('\n');
    }
  }

  blockingDialogFields(target) {
    if (!this.dialogBlocksTarget(target)) return { blockingDialog: null, dialogMessage: '', dialogType: '' };
    const reason = this.pendingDialogScopeError(this.currentPendingDialogEntry());
    if (reason) return { blockingDialog: { reason }, dialogMessage: '', dialogType: '' };
    const dialogType = this.pendingDialog.type || 'alert';
    const dialogMessage = capTextOnce(this.pendingDialog.message || '', DIALOG_MESSAGE_CAP);
    const originTabId = this.pendingDialog.tabId;
    const isPopup = originTabId != null && originTabId !== this.session?.tabId;
    const originUrl = isPopup && this.pendingDialog.url ? redactNetUrl(this.pendingDialog.url) : '';
    const blockingDialog = isPopup
      ? { type: dialogType, message: dialogMessage, tabId: originTabId, ...(originUrl ? { url: originUrl } : {}) }
      : { type: dialogType, message: dialogMessage };
    return { blockingDialog, dialogMessage, dialogType };
  }

  async dialogSnapshot(tabId, target) {
    if (target) targetGuards.get(target)?.();
    let url = '';
    let title = '';
    if (typeof chrome !== 'undefined' && chrome.tabs?.get) {
      const tab = await ignoreErrorAsync(() => chrome.tabs.get(tabId), null);
      if (tab?.url) url = tab.url;
      if (tab?.title) title = tab.title;
    }
    if ((!url || !title) && target) {
      await ignoreErrorAsync(async () => {
        let timer = null;
        try {
          const info = await Promise.race([
            this.sendCommand(target, 'Target.getTargetInfo', {}),
            new Promise((_, reject) => { timer = setTimeout(reject, 300); }),
          ]);
          if (info?.targetInfo?.url && !url) url = info.targetInfo.url;
          if (info?.targetInfo?.title && !title) title = info.targetInfo.title;
        } finally {
          clearTimeout(timer);
        }
      });
    }
    url = url || this.cachedSnapshot?.url || '';
    title = title || this.cachedSnapshot?.title || '';
    const dialogFields = this.blockingDialogFields(target);
    return {
      url,
      title,
      visibleText: dialogFields.blockingDialog?.reason
        ? `[JavaScript dialog outside the MCP target scope: ${dialogFields.blockingDialog.reason}]`
        : `[JavaScript dialog open${this.dialogOriginLabel(this.pendingDialog)} (${dialogFields.dialogType}): ${dialogFields.dialogMessage}]`,
      interactiveElements: [],
      documentSources: [{ url: this.pendingDialog?.url || url, origin: webOriginOf(this.pendingDialog?.url || url) }],
      documentSourcesComplete: true,
      overflowNote: '',
      siteTools: [],
      crossOriginFrames: [],
      timestamp: Date.now(),
      screenshot: '',
      ...dialogFields,
      consoleLogs: this.consoleLogs.slice(-20),
      networkLogs: this.networkLogs.slice(-20),
      downloadText: this.downloadDetail(),
    };
  }

  async readMainDocument(tabId) {
    return this.withSession(tabId, async (target) => {
      const revision = this.mainDocumentRevision;
      const result = await this.sendCommand(target, 'Page.getFrameTree', {}, 2000, { allowDuringDialog: true });
      const frame = result?.frameTree?.frame;
      if (!frame?.id || !frame.loaderId || !frame.url || revision !== this.mainDocumentRevision) return null;
      return { id: JSON.stringify([frame.id, frame.loaderId, revision]), url: frame.url };
    });
  }
  async frameDocumentSource(tabId, { frameId, sessionId } = {}) {
    if (!frameId && !sessionId) return null;
    try {
      return await this.withSession(tabId, async (target) => {
        const scopedResult = await this.scopeStrict(target, { frameId, sessionId });
        if (!scopedResult.ok) return null;
        const source = await this.evaluate(scopedResult.scoped.target, '({ url: String(location.href), origin: String(location.origin) })', {
          contextId: scopedResult.scoped.contextId,
        });
        return source && typeof source.url === 'string' && typeof source.origin === 'string' ? source : null;
      }, { observeFrames: true });
    } catch {
      return null;
    }
  }

  async takeSnapshot(tabId, { discoverSiteTools = true } = {}) {
    return this.withSession(tabId, async (target) => {
      try {
        return await this.captureSnapshot(tabId, target, discoverSiteTools);
      } catch (err) {
        if (err?.isDialogOpened) return this.dialogSnapshot(tabId, target);
        throw err;
      }
    }, { observeFrames: true });
  }

  async captureSnapshot(tabId, target, discoverSiteTools = true) {
    if (this.dialogBlocksTarget(target)) {
      return this.dialogSnapshot(tabId, target);
    }

    const started = Date.now();
    let siteToolNames = [];
    if (discoverSiteTools) {
      const siteTools = await this.evaluate(target, buildSiteToolScript('list'), { timeoutMs: 2000 }).catch((error) => {
        console.debug('Site tool discovery failed:', error?.message || error);
        return null;
      });
      if (siteTools?.reason && siteTools.reason !== 'no_site_tools') {
        console.debug('Site tool discovery failed:', siteTools.reason);
      }
      if (siteTools?.ok) siteToolNames = siteTools.tools.map((tool) => tool.name).slice(0, 12);
    }
    const scoped = await this.scopeFor(target);
    let fingerprint = '';
    let pageUrl = '';
    let discovery = null;
    const frameRoles = new Map();
    try {
      const script = PAGE_FINGERPRINT_EXTERNAL_SCRIPT;
      const page = await this.evaluateScoped(target, {}, script, scoped);
      pageUrl = page?.url || '';
      const pageFp = page?.fingerprint;
      const frameFp = [...(this.frameSessionsFor(target)?.values() || [])]
        .filter((child) => isFrameTargetType(child.type))
        .map((child) => child.url || '')
        .sort()
        .join(',');
      const keys = [];
      let complete = Boolean(pageFp);
      if (complete && page.needsExternalFrames) {
        const externalFrameUrls = [...(page.externalFrameUrls || [])];
        const { visited, unread = [], capSkipped = [], hasReadFailure } = await this.eachChildFrame(target, {
          concurrency: 1,
          timeoutMs: FRAME_READ_TIMEOUT_MS,
          filter: (frameUrl, sessionId) => (sessionId && readableFrameUrl(frameUrl))
            || shouldReadChildFrame(frameUrl, page.url, externalFrameUrls),
        }, async (scope, meta) => {
          const inner = await this.frameEvaluate(scope, script, { contextId: scope.contextId });
          if (!inner?.fingerprint) complete = false;
          let childSignature = '';
          if (inner?.roleCandidateCount) {
            const childRoles = await this.discoverCustomRoles(scope);
            if (childRoles.signature == null) complete = false;
            else frameRoles.set(meta.ownerFrameId || meta.frameId || meta.sessionId, childRoles);
            childSignature = childRoles.signature || '';
          }
          externalFrameUrls.push(...(inner?.externalFrameUrls || []));
          keys.push([meta.frameId, meta.sessionId, meta.url, inner?.fingerprint, childSignature]);
        });
        const capCounts = new Map();
        for (const item of capSkipped) capCounts.set(item, (capCounts.get(item) || 0) + 1);
        const hasNonCapUnread = unread.some((item) => {
          const remaining = capCounts.get(item) || 0;
          if (remaining > 0) {
            capCounts.set(item, remaining - 1);
            return false;
          }
          return true;
        });
        if (!visited || hasReadFailure || hasNonCapUnread) complete = false;
      }
      if (complete && page?.roleCandidateCount) {
        discovery = await this.discoverCustomRoles(scoped);
        if (discovery.signature == null) complete = false;
      }
      fingerprint = complete && !this.temporaryFrameSessions.has(target)
        ? JSON.stringify([tabId, pageFp, frameFp, keys, discovery?.signature || '']) : '';
    } catch {
      fingerprint = '';
      discovery = null;
    }
    if (fingerprint && fingerprint === this.cachedFingerprint && this.cachedSnapshot) {
      return {
        ...this.cachedSnapshot,
        siteTools: siteToolNames,
        consoleLogs: this.consoleLogs.slice(-20),
        networkLogs: this.networkLogs.slice(-20),
        downloadText: this.downloadDetail(),
        ...this.blockingDialogFields(target),
        screenshot: '',
        snapshotMs: Date.now() - started,
      };
    }

    let snapshot;
    try {
      snapshot = await this.readDomSnapshot(scoped, { stableRefs: true, frameUrl: pageUrl }, discovery) || {};
    } catch (err) {
      if (!scoped.contextId || err?.isDialogOpened || err?.isCommandTimeout || err?.isAborted || !isContextLostError(err)) throw err;
      Object.assign(scoped, await this.scopeFor(target));
      snapshot = await this.readDomSnapshot(scoped, { stableRefs: true }) || {};
    }
    snapshot.interactiveElements = snapshot.interactiveElements || [];
    snapshot.siteTools = siteToolNames;

    if (snapshot.pdfViewer) {
      snapshot.observationIncomplete = true;
      snapshot.overflowNote = [snapshot.overflowNote, PDF_VIEWER_NOTE].filter(Boolean).join('\n');
    } else {
      await this.collectChildFrames(target, snapshot, frameRoles).catch((err) => {
        logIgnored(err);
        snapshot.frameReadIncomplete = true;
        snapshot.documentSourcesComplete = false;
      });
    }
    if (Array.isArray(snapshot.crossOriginFrames)) {
      snapshot.crossOriginFrames = snapshot.crossOriginFrames.map((hint) => redactFrameLabel(hint));
    }
    if (snapshot.customRoleIncomplete || snapshot.frameReadIncomplete || snapshot.unreadFrames?.length) {
      snapshot.observationIncomplete = true;
    }
    if (snapshot.customRoleIncomplete || snapshot.frameReadIncomplete) {
      fingerprint = '';
      delete snapshot.customRoleIncomplete;
      delete snapshot.frameReadIncomplete;
    }

    Object.assign(snapshot, this.blockingDialogFields(target));
    snapshot.consoleLogs = this.consoleLogs.slice(-20);
    snapshot.networkLogs = this.networkLogs.slice(-20);
    snapshot.downloadText = this.downloadDetail();
    snapshot.screenshot = '';
    snapshot.snapshotMs = Date.now() - started;
    if (this.temporaryFrameSessions.has(target)) return snapshot;
    if (fingerprint && !this.dialogBlocksTarget(target)) {
      this.cachedFingerprint = fingerprint;
      this.cachedSnapshot = snapshot;
    } else {
      this.cachedFingerprint = '';
      this.cachedSnapshot = null;
    }

    return snapshot;
  }

  enableMcpNavigation(policy, { tabId, sessionId }) {
    const key = `${tabId}:${sessionId || ''}`;
    if (!policy.owners.has(key)) {
      const owner = sessionId ? { tabId, sessionId } : { tabId };
      policy.owners.set(key, this.sendCommand(owner, 'Fetch.enable', {
        patterns: [{ resourceType: 'Document' }],
      }, this.commandTimeoutMs, { allowDuringDialog: true }));
    }
    return policy.owners.get(key);
  }

  async withMcpActivationPolicy(tabId, hosts, work) {
    if (this.session?.tabId !== tabId || !this._boundEvent) return { ok: false, reason: 'mcp_host_not_allowed' };
    const session = this.session;
    const { target } = session;
    const policy = this.session.mcpNavigation ??= { hosts, owners: new Map(), blocked: 0, pendingBlockedPopups: 0 };
    policy.hosts = hosts;
    const startBlocked = policy.blocked;
    const owners = [target];
    for (const frame of this.childSessions.values()) {
      if (isFrameTargetType(frame.type)) owners.push(childTarget(target, frame.sessionId));
    }
    for (const popupTabId of this.popupTabs || []) {
      owners.push({ tabId: popupTabId });
    }
    const scopes = [];
    const guard = buildMcpActivationGuard(hosts);
    let result;
    let blocked = false;
    try {
      try {
        await Promise.all(owners.map((owner) => this.enableMcpNavigation(policy, owner)));
        for (const owner of owners) {
          const frames = flattenFrameTree((await this.sendCommand(owner, 'Page.getFrameTree'))?.frameTree);
          if (!frames.length) return { ok: false, reason: 'mcp_host_not_allowed' };
          for (const { id } of frames) {
            const scope = await this.scopeFor(owner, { frameId: id, allowMainWorld: false });
            scopes.push(scope);
            if (await this.evaluate(owner, guard, { contextId: scope.contextId }) !== true) {
              return { ok: false, reason: 'mcp_host_not_allowed' };
            }
          }
        }
      } catch (error) {
        const dialog = this.dialogOutcome(error);
        if (dialog) return dialog;
        if (error?.isAborted || error?.isDeadlineExceeded) throw error;
        return { ok: false, reason: 'mcp_host_not_allowed' };
      }
      session.mcpActivationScopes = scopes;
      result = await work();
    } finally {
      delete session.mcpActivationScopes;
      await Promise.all(scopes.map(async ({ target: scopeTarget, contextId }) => {
        const owner = scopeTarget.sessionId
          ? { tabId: scopeTarget.tabId, sessionId: scopeTarget.sessionId }
          : { tabId: scopeTarget.tabId };
        const response = await this.sendCommand(owner, 'Runtime.evaluate', {
          expression: STOP_MCP_ACTIVATION_GUARD, contextId, returnByValue: true,
        }, this.commandTimeoutMs, { allowDuringDialog: true }).catch(logIgnored);
        if (response?.result?.value === true) blocked = true;
      }));
    }
    return blocked || policy.blocked !== startBlocked ? { ok: false, reason: 'mcp_host_not_allowed' } : result;
  }

  async scopeFor(target, { sessionId, frameId, allowMainWorld = true, deadline, signal } = {}) {
    const scopedTarget = sessionId ? childTarget(target, sessionId) : target;
    const local = Boolean(sessionId && !frameId);
    if (local && allowMainWorld) return { target: scopedTarget, contextId: undefined, local };
    try {
      const targetFrameId = frameId || (await this.sendCommand(scopedTarget, 'Page.getFrameTree', {}, this.commandTimeoutMs, { deadline, signal }))?.frameTree?.frame?.id;
      if (!targetFrameId) throw new Error('missing frame id');
      const world = await this.sendCommand(scopedTarget, 'Page.createIsolatedWorld', { frameId: targetFrameId, worldName: 'agy-browser-use' }, this.commandTimeoutMs, { deadline, signal });
      if (!world?.executionContextId) throw new Error('missing isolated world context');
      return { target: scopedTarget, contextId: world.executionContextId, local };
    } catch (err) {
      if (err?.isDialogOpened || err?.isDeadlineExceeded || err?.isAborted || !allowMainWorld || (sessionId && frameId)) throw err;
      console.warn('Isolated world unavailable, using main world:', err?.message || err);
      return { target, contextId: undefined, local: false };
    }
  }

  async scopeStrict(target, { sessionId, frameId } = {}) {
    try {
      return { ok: true, scoped: await this.scopeFor(target, { sessionId, frameId, allowMainWorld: false }) };
    } catch (err) {
      if (err?.isDialogOpened) throw err;
      return { ok: false, reason: 'isolated_world_failed' };
    }
  }

  async sourceGuardedExpression(scope, build, sourceAllowed) {
    if (!sourceAllowed) return build(scope);
    if (!scope.contextId) return null;
    const url = await this.frameUrlForScope(scope);
    if (!url || !await sourceAllowed(url)) return null;
    const expression = await build(scope, url);
    return expression && `(() => location.href === ${JSON.stringify(url)} && self.origin === location.origin
      ? (${expression})
      : { ok: false, reason: 'mcp_host_not_allowed' })()`;
  }

  async evaluateFrameSource(scope, meta, build, sourceAllowed, options = {}) {
    if (sourceAllowed && !scope.contextId) {
      const fresh = await this.scopeFor(scope.target, { ...options, ...(scope.commandOptions || {}), frameId: meta.ownerFrameId || meta.frameId, allowMainWorld: false });
      scope = scope.commandOptions ? { ...fresh, commandOptions: scope.commandOptions } : fresh;
    }
    const expression = await this.sourceGuardedExpression(scope, (current, url) => build(current, meta, url), sourceAllowed);
    return expression ? this.frameEvaluate(scope, expression, { ...options, contextId: scope.contextId }) : null;
  }

  async evaluateScoped(target, scopeOptions, expression, scoped, options = {}) {
    const build = typeof expression === 'function' ? expression : () => expression;
    const { sourceAllowed, ...evaluateOptions } = options;
    const evaluateIn = async (scope) => {
      const guarded = await this.sourceGuardedExpression(scope, build, sourceAllowed);
      return guarded ? this.evaluate(scope.target, guarded, { ...evaluateOptions, contextId: scope.contextId })
        : { ok: false, reason: 'mcp_host_not_allowed' };
    };
    try {
      if (sourceAllowed && !scoped.contextId) {
        Object.assign(scoped, await this.scopeFor(target, { ...scopeOptions, ...evaluateOptions, allowMainWorld: false }));
      }
      return await evaluateIn(scoped);
    } catch (err) {
      if (
        !scoped.contextId
        || err?.isDialogOpened
        || err?.isCommandTimeout
        || err?.isAborted
        || !isContextLostError(err)
      ) {
        throw err;
      }
      const fresh = await this.scopeFor(target, { ...scopeOptions, ...evaluateOptions, allowMainWorld: !sourceAllowed });
      Object.assign(scoped, fresh);
      return evaluateIn(fresh);
    }
  }

  async resolveRefPoint(target, { ref, frameId, sessionId, scroll = true, rejectDisabled = false, settled = false }) {
    if (!ref) return { ok: false, reason: 'missing_ref' };
    const scopedResult = await this.scopeStrict(target, { sessionId, frameId });
    if (!scopedResult.ok) return scopedResult;
    const scoped = scopedResult.scoped;
    let hit;
    try {
      hit = await this.evaluate(
        scoped.target,
        buildResolveAndClickScript(ref, { scroll, rejectDisabled, settled }),
        { userGesture: !settled, contextId: scoped.contextId },
      );
    } catch (err) {
      if (err?.isDialogOpened) throw err;
      if (isContextLostError(err)) {
        return { ok: false, reason: 'context_destroyed' };
      }
      throw err;
    }
    if (!hit?.ok || typeof hit.x !== 'number') {
      return { ok: false, reason: hit?.reason || 'not_found' };
    }
    if (scoped.local) {
      return { ok: true, x: hit.x, y: hit.y, inputTarget: scoped.target };
    }
    const offset = frameId && !hit.frameOffsetApplied ? await this.frameOffset(target, frameId) : { x: 0, y: 0 };
    return { ok: true, x: hit.x + offset.x, y: hit.y + offset.y, inputTarget: target };
  }

  async releaseBlockedMcpClick(target, params) {
    const scopes = this.session?.mcpActivationScopes;
    if (!scopes?.length) return;
    const armed = await Promise.all(scopes.map(({ target: { sessionId }, contextId }) => {
      const owner = sessionId ? { tabId: target.tabId, sessionId } : { tabId: target.tabId };
      return this.evaluate(owner, CANCEL_MCP_MOUSE_ACTIVATION, { contextId });
    }));
    if (!armed.every((value) => value === true)) return;
    await this.sendCommand(target, 'Input.dispatchMouseEvent', {
      ...params, type: 'mouseReleased', buttons: 0,
    });
  }

  async dispatchClick(target, x, y, { button = 'left', clickCount = 1, modifiers, resolvePoint, guardRelease } = {}) {
    if (!isClickCoordinate(x) || !isClickCoordinate(y)) {
      return { ok: false, reason: 'bad_point' };
    }
    let px = Math.round(Number(x));
    let py = Math.round(Number(y));
    const name = button === 'right' ? 'right' : button === 'middle' ? 'middle' : 'left';
    const buttons = name === 'right' ? 2 : name === 'middle' ? 4 : 1;
    const bits = modifierBits(modifiers);
    const hidden = await this.isPageHidden(target);
    for (let attempt = 0; ; attempt++) {
      if (!hidden) {
        await this.sendCommand(target, 'Input.dispatchMouseEvent', hoverMoveBeforeClick(px, py, bits));
      }
      if (!resolvePoint) break;
      const fresh = await resolvePoint({ x: px, y: py });
      if (!fresh.ok) return fresh;
      const nextX = Math.round(fresh.x);
      const nextY = Math.round(fresh.y);
      if (nextX === px && nextY === py) break;
      if (attempt === 1) return { ok: false, reason: 'covered' };
      px = nextX;
      py = nextY;
    }
    const count = name === 'left' && Number(clickCount) === 2 ? 2 : 1;
    const checkPoint = async () => {
      const fresh = await resolvePoint({ x: px, y: py });
      if (!fresh?.ok) return fresh || { ok: false, reason: 'covered' };
      return Math.round(fresh.x) === px && Math.round(fresh.y) === py
        ? null : { ok: false, reason: 'covered' };
    };
    for (let index = 1; index <= count; index++) {
      if (index > 1 && resolvePoint) {
        const blocked = await checkPoint();
        if (blocked) return blocked;
      }
      const params = { x: px, y: py, button: name, clickCount: index, modifiers: bits };
      await this.sendCommand(target, 'Input.dispatchMouseEvent', { ...params, type: 'mousePressed', buttons });
      if (guardRelease) {
        let blocked;
        try {
          blocked = await checkPoint();
        } catch (error) {
          await this.releaseBlockedMcpClick(target, params).catch(logIgnored);
          throw error;
        }
        if (blocked) {
          await this.releaseBlockedMcpClick(target, params);
          return blocked;
        }
      }
      await this.sendCommand(target, 'Input.dispatchMouseEvent', { ...params, type: 'mouseReleased', buttons: 0 });
    }
    return { ok: true, x: px, y: py, button: name, clickCount: count, modifiers: bits };
  }

  async isPageHidden(target) {
    const state = await this.evaluate(target, 'document.visibilityState').catch(() => '');
    return state === 'hidden';
  }

  async dispatchDrag(target, x1, y1, x2, y2, { resolveStart } = {}) {
    const steps = 8;
    const hidden = await this.isPageHidden(target);
    let startX = Math.round(Number(x1) || 0);
    let startY = Math.round(Number(y1) || 0);
    const endX = Math.round(Number(x2) || 0);
    const endY = Math.round(Number(y2) || 0);
    this.dragIntercept = null;
    await this.sendCommand(target, 'Input.setInterceptDrags', { enabled: true }).catch(logIgnored);
    let lastX = startX;
    let lastY = startY;
    const move = async (params) => {
      if (hidden) {
        await this.sendCommand(target, 'Input.dispatchMouseEvent', params, 50).catch((error) => {
          if (!error.isCommandTimeout) throw error;
        });
      } else {
        await this.sendCommand(target, 'Input.dispatchMouseEvent', params);
      }
      lastX = params.x;
      lastY = params.y;
    };
    const release = (x, y) => this.sendCommand(target, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1, buttons: 0 });
    let buttonDown = false;
    try {
      await move({ type: 'mouseMoved', x: startX, y: startY });
      if (resolveStart) {
        for (let attempt = 0; ; attempt += 1) {
          const fresh = await resolveStart({ x: startX, y: startY });
          if (!fresh?.ok) return fresh || { ok: false, reason: 'covered' };
          const nextX = Math.round(fresh.x);
          const nextY = Math.round(fresh.y);
          if (nextX === startX && nextY === startY) break;
          if (attempt === 1) return { ok: false, reason: 'covered' };
          startX = nextX;
          startY = nextY;
          await move({ type: 'mouseMoved', x: startX, y: startY });
        }
      }
      buttonDown = true;
      await this.sendCommand(target, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: startX, y: startY, button: 'left', clickCount: 1, buttons: 1 });
      for (let i = 1; i <= steps; i += 1) {
        const x = Math.round(startX + ((endX - startX) * i) / steps);
        const y = Math.round(startY + ((endY - startY) * i) / steps);
        await move({ type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
      }
      for (let attempt = 0; hidden && !this.dragIntercept && attempt < 20; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const intercept = this.dragIntercept;
      const html5 = intercept?.sessionId === (target.sessionId || '') && Boolean(intercept.data);
      if (html5) {
        for (const type of ['dragEnter', 'dragOver', 'drop']) {
          await this.sendCommand(target, 'Input.dispatchDragEvent', { type, x: endX, y: endY, data: intercept.data });
        }
      }
      buttonDown = false;
      await release(endX, endY);
      const mode = html5 ? 'html5 drag dispatched' : 'mouse drag only';
      return { ok: true, detail: `dragged to ${endX},${endY} (${mode})` };
    } catch (error) {
      if (buttonDown) await release(lastX, lastY).catch(logIgnored);
      throw error;
    } finally {
      await this.sendCommand(target, 'Input.setInterceptDrags', { enabled: false }).catch(logIgnored);
    }
  }

  async #inputViewport(target) {
    let viewport = null;
    try {
      viewport = await this.evaluate(target, '({ width: innerWidth, height: innerHeight })');
    } catch (err) {
      if (err?.isDialogOpened) throw err;
    }
    return Number.isFinite(viewport?.width) && viewport.width > 0
      && Number.isFinite(viewport?.height) && viewport.height > 0 ? viewport : null;
  }

  #pointInViewport(x, y, { width, height }) {
    return x >= 0 && y >= 0 && Math.round(x) < width && Math.round(y) < height;
  }

  async #childInputOffset(target, child, viewport) {
    try {
      const tree = await this.sendCommand(child, 'Page.getFrameTree');
      const frameId = tree?.frameTree?.frame?.id;
      if (!frameId) return null;
      const owner = await this.sendCommand(target, 'DOM.getFrameOwner', { frameId });
      if (!owner?.backendNodeId) return null;
      const box = await this.sendCommand(target, 'DOM.getBoxModel', { backendNodeId: owner.backendNodeId });
      const quad = box?.model?.content;
      if (quad?.length !== 8 || !quad.every(Number.isFinite)) return null;
      const [x, y, right, top, farRight, bottom, left, farBottom] = quad;
      return right - x === viewport.width && bottom - y === viewport.height
        && top === y && farRight === right && left === x && farBottom === bottom ? { x, y } : null;
    } catch (err) {
      if (err?.isDialogOpened) throw err;
      return null;
    }
  }

  async dispatchClickInView(tabId, target, x, y, options = {}) {
    const point = this.modelPointToCss(tabId, x, y);
    if (!point) return { ok: false, reason: 'bad_point' };
    const viewport = await this.#inputViewport(target);
    if (!viewport) return { ok: false, reason: 'viewport_unavailable' };
    if (!this.#pointInViewport(point.rawX, point.rawY, viewport)) return { ok: false, reason: 'out_of_view' };
    const { cssX: px, cssY: py } = point;
    const result = await this.dispatchClick(target, px, py, options);
    if (!result?.ok) return result;
    const detail = point.scale !== 1
      ? `image (${point.requestedX}, ${point.requestedY}) -> css (${px}, ${py})`
      : undefined;
    return {
      ...result,
      ...(detail ? { detail } : {}),
      requestedX: point.requestedX,
      requestedY: point.requestedY,
      cssX: px,
      cssY: py,
    };
  }

  async click(tabId, { ref, frameId, sessionId, x, y, button, clickCount, modifiers, resolvePoint }) {
    return this.withSession(tabId, async (target) => {
      if (!ref && x != null && y != null) {
        return this.dispatchClickInView(tabId, target, x, y, { button, clickCount, modifiers, resolvePoint, guardRelease: Boolean(resolvePoint) });
      }
      const params = { ref, frameId, sessionId, rejectDisabled: true };
      const point = await this.resolveRefPoint(target, params);
      if (!point.ok) return point;
      return this.dispatchClick(point.inputTarget || target, point.x, point.y, {
        button, clickCount, modifiers,
        guardRelease: Boolean(resolvePoint),
        resolvePoint: async (currentPoint) => {
          const fresh = await this.resolveRefPoint(target, { ...params, settled: true });
          if (!fresh.ok || !resolvePoint) return fresh;
          const validated = await resolvePoint(currentPoint);
          return validated?.ok ? fresh : validated;
        },
      });
    });
  }

  async doubleClick(tabId, params) {
    return this.click(tabId, { ...params, button: 'left', clickCount: 2 });
  }

  async rightClick(tabId, params) {
    return this.click(tabId, { ...params, button: 'right', clickCount: 1 });
  }

  async drag(tabId, params) {
    return this.withSession(tabId, async (target) => {
      let x1;
      let y1;
      let startPoint = null;
      let inputTarget = target;
      if (params.ref) {
        const start = await this.resolveRefPoint(target, params);
        if (!start.ok) return start;
        x1 = start.x;
        y1 = start.y;
        inputTarget = start.inputTarget || target;
      } else {
        startPoint = this.modelPointToCss(tabId, params.x, params.y);
        if (!startPoint) return { ok: false, reason: 'bad_point' };
        x1 = startPoint.rawX;
        y1 = startPoint.rawY;
      }
      let x2;
      let y2;
      let endPoint = null;
      if (params.toRef) {
        const end = await this.resolveRefPoint(target, {
          ref: params.toRef,
          frameId: params.toFrameId,
          sessionId: params.toSessionId,
        });
        if (!end.ok) return end;
        if (params.ref && (end.inputTarget?.sessionId || '') !== (inputTarget.sessionId || '')) {
          return { ok: false, reason: 'cross_frame_drag' };
        }
        if (startPoint) inputTarget = end.inputTarget || target;
        x2 = end.x;
        y2 = end.y;
        if (params.ref) {
          const settled = await this.resolveRefPoint(target, { ...params, scroll: false });
          if (!settled.ok) {
            return settled.reason === 'out_of_view' ? { ok: false, reason: 'source_scrolled_out_of_view' } : settled;
          }
          if ((settled.inputTarget?.sessionId || '') !== (inputTarget.sessionId || '')) {
            return { ok: false, reason: 'cross_frame_drag' };
          }
          x1 = settled.x;
          y1 = settled.y;
        }
      } else {
        endPoint = this.modelPointToCss(tabId, params.toX, params.toY);
        if (!endPoint) return { ok: false, reason: 'bad_point' };
        x2 = endPoint.rawX;
        y2 = endPoint.rawY;
      }
      if (![x1, y1, x2, y2].every((value) => Number.isFinite(value))) {
        return { ok: false, reason: 'bad_point' };
      }
      const viewport = await this.#inputViewport(target);
      if (!viewport) return { ok: false, reason: 'viewport_unavailable' };
      if ((startPoint && !this.#pointInViewport(x1, y1, viewport))
        || (endPoint && !this.#pointInViewport(x2, y2, viewport))) {
        return { ok: false, reason: 'out_of_view' };
      }
      let inputViewport = viewport;
      if (inputTarget.sessionId) {
        inputViewport = await this.#inputViewport(inputTarget);
        if (!inputViewport) return { ok: false, reason: 'viewport_unavailable' };
        if (startPoint || endPoint) {
          const offset = await this.#childInputOffset(target, inputTarget, inputViewport);
          if (!offset) return { ok: false, reason: 'cross_frame_drag' };
          if (startPoint) {
            x1 -= offset.x;
            y1 -= offset.y;
          } else {
            x2 -= offset.x;
            y2 -= offset.y;
          }
          if (!this.#pointInViewport(x1 + offset.x, y1 + offset.y, viewport)
            || !this.#pointInViewport(x2 + offset.x, y2 + offset.y, viewport)) {
            return { ok: false, reason: 'out_of_view' };
          }
        }
      }
      if (!this.#pointInViewport(x1, y1, inputViewport) || !this.#pointInViewport(x2, y2, inputViewport)) {
        return { ok: false, reason: 'out_of_view' };
      }
      const result = await this.dispatchDrag(inputTarget, x1, y1, x2, y2, params.ref ? {
        resolveStart: () => this.resolveRefPoint(target, {
          ref: params.ref,
          frameId: params.frameId,
          sessionId: params.sessionId,
          settled: true,
        }),
      } : {});
      if (!result?.ok) return result;
      const coords = {};
      const conversions = [];
      if (startPoint) {
        coords.requestedX = startPoint.requestedX;
        coords.requestedY = startPoint.requestedY;
        coords.cssX = startPoint.cssX;
        coords.cssY = startPoint.cssY;
        if (startPoint.scale !== 1) {
          conversions.push(`image (${startPoint.requestedX}, ${startPoint.requestedY}) -> css (${startPoint.cssX}, ${startPoint.cssY})`);
        }
      }
      if (endPoint) {
        coords.requestedToX = endPoint.requestedX;
        coords.requestedToY = endPoint.requestedY;
        coords.toCssX = endPoint.cssX;
        coords.toCssY = endPoint.cssY;
        if (endPoint.scale !== 1) {
          conversions.push(`to image (${endPoint.requestedX}, ${endPoint.requestedY}) -> css (${endPoint.cssX}, ${endPoint.cssY})`);
        }
      }
      const detail = conversions.length > 0
        ? (result.detail ? `${result.detail} (${conversions.join(', ')})` : conversions.join(', '))
        : result.detail;
      return Object.keys(coords).length ? { ...result, ...(detail ? { detail } : {}), ...coords } : result;
    });
  }

  async clearFileInput(target, { nodeId, objectId }) {
    await this.sendCommand(target, 'DOM.setFileInputFiles', { nodeId, files: [] }).catch((err) => {
      if (err?.isDialogOpened) throw err;
      logIgnored(err);
    });
    await this.sendCommand(target, 'Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: 'function() { if (this.files && this.files.length) this.value = ""; }',
      returnByValue: true,
    }).catch((err) => {
      if (err?.isDialogOpened) throw err;
      logIgnored(err);
    });
  }

  async uploadToDropTarget(scoped, targetObjectId, clean) {
    let tempInputObjectId = '';
    let mainTargetObjectId = '';
    try {
      if (scoped.contextId) {
        const described = await this.sendCommand(scoped.target, 'DOM.describeNode', { objectId: targetObjectId }).catch(logIgnored);
        const backendNodeId = described?.node?.backendNodeId;
        if (backendNodeId) {
          const resolved = await this.sendCommand(scoped.target, 'DOM.resolveNode', { backendNodeId }).catch(logIgnored);
          mainTargetObjectId = resolved?.object?.objectId || '';
        }
      }
      const effectiveTargetObjectId = mainTargetObjectId || targetObjectId;
      const prep = await this.sendCommand(scoped.target, 'Runtime.callFunctionOn', {
        objectId: effectiveTargetObjectId,
        functionDeclaration: `function() {
          ${controlDisabled.toString()}
          if (controlDisabled(this)) return 'disabled';
          const doc = this.ownerDocument || document;
          const input = doc.createElement('input');
          input.type = 'file';
          input.multiple = true;
          return input;
        }`,
        returnByValue: false,
      }).catch((err) => {
        if (err?.isDialogOpened) throw err;
        return null;
      });
      if (prep?.result?.value === 'disabled') return { ok: false, reason: 'disabled' };
      tempInputObjectId = prep?.result?.objectId || '';
      if (!tempInputObjectId || prep?.result?.subtype === 'null') return { ok: false, reason: 'upload_not_applied' };
      try {
        await this.sendCommand(scoped.target, 'DOM.setFileInputFiles', { objectId: tempInputObjectId, files: clean });
      } catch (err) {
        if (err?.isDialogOpened) throw err;
        return { ok: false, reason: 'upload_not_applied' };
      }
      const dropped = await this.sendCommand(scoped.target, 'Runtime.callFunctionOn', {
        objectId: effectiveTargetObjectId,
        arguments: [{ objectId: tempInputObjectId }],
        functionDeclaration: `async function(tempInput) {
          const attached = Array.from((tempInput && tempInput.files) || []);
          if (attached.length !== ${clean.length}) return { accepted: false, count: attached.length };
          let allReadable = attached.length > 0;
          for (const file of attached) {
            if (typeof file?.stream !== 'function') {
              allReadable = false;
              break;
            }
            let reader = null;
            try {
              reader = file.stream().getReader();
              await reader.read();
            } catch (_) {
              allReadable = false;
              break;
            } finally {
              if (reader) {
                try { await reader.cancel(); } catch (_) {}
              }
            }
          }
          if (!allReadable) return { allReadable: false };
          const doc = this.ownerDocument || document;
          const win = doc.defaultView || window;
          ${frameOffsetSource()}
          ${hitTestSource()}
          ${dropAimSource()}
          const aim = findDropPoint(this, frameOffsetOf);
          if (aim.reason) return { accepted: false, dropDispatched: false, blocked: aim.reason };
          const clientX = aim.x;
          const clientY = aim.y;
          const dt = new win.DataTransfer();
          for (const file of attached) dt.items.add(file);
          let activeDrop = null;
          let readBy = '';
          const globalNodes = [win, doc, doc.documentElement, doc.body];
          const noteFilesRead = () => {
            if (!activeDrop) return;
            const fromGlobal = activeDrop.currentTarget !== this && globalNodes.includes(activeDrop.currentTarget);
            if (!fromGlobal) readBy = 'target';
            else if (!readBy) readBy = 'document';
          };
          const dtProto = win.DataTransfer && win.DataTransfer.prototype;
          const filesDesc = dtProto ? Object.getOwnPropertyDescriptor(dtProto, 'files') : null;
          const origFiles = dt.files;
          const origItems = dt.items;
          const ProxyCtor = win.Proxy || Proxy;
          const wrapItem = (item) => {
            if (!item || typeof item !== 'object') return item;
            return new ProxyCtor(item, {
              get(target, prop) {
                const value = Reflect.get(target, prop, target);
                if (typeof value !== 'function') return value;
                if (prop === 'getAsFile' || prop === 'webkitGetAsEntry') {
                  return (...args) => {
                    if (target.kind === 'file') noteFilesRead();
                    return value.apply(target, args);
                  };
                }
                return value.bind(target);
              },
            });
          };
          const itemsProxy = origItems
            ? (() => {
                const wrapper = {
                  get length() {
                    return origItems.length;
                  },
                  item(index) {
                    return wrapItem(origItems[index]);
                  },
                  add(...args) {
                    return origItems.add(...args);
                  },
                  remove(...args) {
                    return origItems.remove(...args);
                  },
                  clear() {
                    return origItems.clear();
                  },
                  [Symbol.iterator]: function* () {
                    for (let i = 0; i < origItems.length; i += 1) {
                      yield wrapItem(origItems[i]);
                    }
                  },
                };
                for (let i = 0; i < origItems.length; i += 1) {
                  Object.defineProperty(wrapper, i, {
                    enumerable: true,
                    get: () => wrapItem(origItems[i]),
                  });
                }
                return wrapper;
              })()
            : origItems;
          Object.defineProperty(dt, 'files', {
            configurable: true,
            enumerable: true,
            get() {
              noteFilesRead();
              return filesDesc && filesDesc.get ? filesDesc.get.call(this) : origFiles;
            },
          });
          Object.defineProperty(dt, 'items', {
            configurable: true,
            enumerable: true,
            get() {
              return itemsProxy;
            },
          });
          const init = { bubbles: true, cancelable: true, composed: true, dataTransfer: dt, clientX, clientY, view: win };
          this.dispatchEvent(new win.DragEvent('dragenter', init));
          const overEvent = new win.DragEvent('dragover', init);
          this.dispatchEvent(overEvent);
          let dropCanceled = false;
          if (overEvent.defaultPrevented) {
            const dropEvent = new win.DragEvent('drop', init);
            activeDrop = dropEvent;
            try {
              this.dispatchEvent(dropEvent);
            } finally {
              activeDrop = null;
            }
            dropCanceled = dropEvent.defaultPrevented;
          } else {
            this.dispatchEvent(new win.DragEvent('dragleave', init));
          }
          return {
            accepted: Boolean(overEvent.defaultPrevented && dropCanceled && readBy),
            dropDispatched: Boolean(overEvent.defaultPrevented),
            read_by: readBy,
            count: attached.length,
            target: {
              id: this.id || '',
              name: (this.getAttribute && this.getAttribute('name')) || this.name || '',
              ref: (this.getAttribute && this.getAttribute('data-agy-ref')) || '',
            },
          };
        }`,
        returnByValue: true,
        awaitPromise: true,
      }).catch((err) => {
        if (err?.isDialogOpened) throw err;
        return null;
      });
      const result = dropped?.result?.value;
      if (!result) {
        return {
          ok: false,
          reason: 'drop_unverified',
          detail: 'drop dispatch result could not be read; the page may already have processed the files, check the screen before retrying',
        };
      }
      if (result.allReadable === false) return { ok: false, reason: 'file_not_found' };
      if (result.blocked) return { ok: false, reason: result.blocked };
      if (result.count !== clean.length) return { ok: false, reason: 'upload_not_applied' };
      if (!result.accepted) {
        return { ok: false, reason: result.dropDispatched ? 'drop_unverified' : 'drop_not_dispatched' };
      }
      const reported = result.target && typeof result.target === 'object' ? result.target : {};
      const target = {
        id: clipText(reported.id || '', 80),
        name: clipText(reported.name || '', 80),
        ref: reported.ref || '',
      };
      const readBy = result.read_by === 'document' ? 'document' : 'target';
      const reader = readBy === 'document'
        ? `document-level drop listener read ${result.count} file(s), so the target may not be the element that received them`
        : `drop handler read ${result.count} file(s)`;
      return {
        ok: true,
        acceptance_verified: false,
        read_by: readBy,
        detail: `${reader}; acceptance not verified; target ${JSON.stringify(target)}`,
        target,
      };
    } finally {
      if (mainTargetObjectId) {
        await this.sendCommand(scoped.target, 'Runtime.releaseObject', { objectId: mainTargetObjectId }).catch(logIgnored);
      }
      if (tempInputObjectId) {
        await this.sendCommand(scoped.target, 'Runtime.releaseObject', { objectId: tempInputObjectId }).catch(logIgnored);
      }
    }
  }

  async upload(tabId, { ref, path, files, sessionId, frameId, allowedContext } = {}) {
    const list = [];
    if (Array.isArray(files)) {
      for (const file of files) list.push(String(file || '').trim());
    }
    if (path) list.push(String(path).trim());
    const clean = list.map(normalizeUploadPath).filter(Boolean);
    if (!ref) return { ok: false, reason: 'missing_ref' };
    if (!clean.length) return { ok: false, reason: 'missing_path' };
    if (clean.some((file) => !isAbsolutePath(file))) return { ok: false, reason: 'absolute_path_required' };
    if (allowedContext !== undefined) {
      if (clean.some((file) => !isUploadPathAllowed(file, { allowedContext }))) {
        return { ok: false, reason: 'path_not_allowed' };
      }
    }
    let expression;
    let dropTargetExpression;
    try {
      expression = buildFileInputScript(ref);
      dropTargetExpression = buildDropTargetScript(ref);
    } catch {
      return { ok: false, reason: 'bad_ref' };
    }
    return this.withSession(tabId, async (target) => {
      if (sessionId && !frameId) {
        const tree = await this.sendCommand(childTarget(target, sessionId), 'Page.getFrameTree', {}).catch((err) => {
          if (err?.isDialogOpened) throw err;
          return null;
        });
        frameId = tree?.frameTree?.frame?.id;
        if (!frameId) return { ok: false, reason: 'isolated_world_failed' };
      }
      const scopedResult = await this.scopeStrict(target, { sessionId, frameId });
      if (!scopedResult.ok) return scopedResult;
      const scoped = scopedResult.scoped;
      let objectId = '';
      let targetObjectId = '';
      let stageId = '';
      let trackerId = '';
      try {
        await this.sendCommand(scoped.target, 'DOM.getDocument', { depth: 0, pierce: true }).catch(logIgnored);
        const evaluated = await this.sendCommand(scoped.target, 'Runtime.evaluate', {
          expression,
          returnByValue: false,
          awaitPromise: true,
          ...(scoped.contextId ? { contextId: scoped.contextId } : {}),
        });
        if (evaluated?.exceptionDetails) return { ok: false, reason: 'not_found' };
        objectId = evaluated?.result?.objectId || '';
        if (!objectId || evaluated?.result?.subtype === 'null') {
          const targetEval = await this.sendCommand(scoped.target, 'Runtime.evaluate', {
            expression: dropTargetExpression,
            returnByValue: false,
            awaitPromise: true,
            ...(scoped.contextId ? { contextId: scoped.contextId } : {}),
          });
          if (targetEval?.exceptionDetails) return { ok: false, reason: 'not_found' };
          targetObjectId = targetEval?.result?.objectId || '';
          if (!targetObjectId || targetEval?.result?.subtype === 'null') return { ok: false, reason: 'not_found' };
          return await this.uploadToDropTarget(scoped, targetObjectId, clean);
        }
        const node = await this.sendCommand(scoped.target, 'DOM.requestNode', { objectId });
        if (!node?.nodeId) return { ok: false, reason: 'not_found' };
        const inputInfo = await this.sendCommand(scoped.target, 'Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: `function() { ${controlDisabled.toString()} return { multiple: !!this.multiple, webkitdirectory: !!this.webkitdirectory, accept: this.getAttribute("accept") || "", disabled: controlDisabled(this) }; }`,
          returnByValue: true,
        }).catch((err) => {
          if (err?.isDialogOpened) throw err;
          return null;
        });
        const info = inputInfo?.result?.value;
        if (!info) return { ok: false, reason: 'upload_not_applied' };
        if (info.disabled) return { ok: false, reason: 'disabled' };
        if (!info.multiple && clean.length > 1) return { ok: false, reason: 'multiple_not_allowed' };
        if (!info.webkitdirectory && findUploadAcceptMismatch(clean, info.accept)) return { ok: false, reason: 'file_type_not_accepted' };
        if (info.webkitdirectory) {
          const stage = await this.sendCommand(scoped.target, 'Runtime.callFunctionOn', {
            objectId,
            functionDeclaration: `function() {
              const input = this.ownerDocument.createElement('input');
              input.type = 'file';
              input.webkitdirectory = true;
              input.multiple = this.multiple;
              return input;
            }`,
          });
          stageId = stage?.result?.objectId || '';
          if (!stageId) return { ok: false, reason: 'upload_not_applied' };
        }
        const tracking = await this.sendCommand(scoped.target, 'Runtime.callFunctionOn', {
          objectId: stageId || objectId,
          functionDeclaration: `function() {
            const tracker = { input: this, changed: false };
            tracker.listener = (event) => { if (event.target === this) tracker.changed = true; };
            this.addEventListener('change', tracker.listener, true);
            tracker.cancel = () => { tracker.canceled = true; };
            if (this.webkitdirectory) this.addEventListener('cancel', tracker.cancel, true);
            return tracker;
          }`,
          returnByValue: false,
        });
        trackerId = tracking?.result?.objectId || '';
        if (!trackerId) return { ok: false, reason: 'upload_not_applied' };
        try {
          await this.sendCommand(scoped.target, 'DOM.setFileInputFiles', {
            ...(stageId ? { objectId: stageId } : { nodeId: node.nodeId }),
            files: clean,
          });
        } catch (err) {
          if (err?.isDialogOpened) throw err;
          return { ok: false, reason: 'not_file_input' };
        }
        const applied = await this.sendCommand(scoped.target, 'Runtime.callFunctionOn', {
          objectId: trackerId,
          arguments: [{ value: Boolean(stageId) }, { value: uploadAcceptTokens(info.accept) }],
          functionDeclaration: `async function(staged, tokens) {
            ${uploadFilesReadable.toString()}
            const input = this.input;
            if (staged) {
              const deadline = Date.now() + ${this.uploadDirectoryWaitMs};
              while (!this.changed && !this.canceled && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, ${UPLOAD_DIRECTORY_POLL_MS}));
              }
            }
            if (staged && !this.changed) return { changed: false };
            const files = input.files;
            if (staged) {
              this.files = files;
              const relativeRoots = new Set();
              const unrestricted = !tokens.length || tokens.includes('*/*');
              for (const file of files) {
                relativeRoots.add(file.webkitRelativePath.split('/')[0] || file.name);
                if (!unrestricted) {
                  const name = file.name.toLowerCase();
                  const type = file.type.toLowerCase();
                  if (!tokens.some((token) => token.startsWith('.') ? name.endsWith(token)
                    : token.endsWith('/*') ? type.startsWith(token.slice(0, -1)) : type === token)) {
                    return { typeRejected: true };
                  }
                }
              }
              return { count: files.length, relativeRoots: [...relativeRoots], changed: true };
            }
            return {
              count: files.length,
              allReadable: await uploadFilesReadable(files),
              changed: this.changed,
              target: { id: input.id || '', name: input.name || '', ref: input.getAttribute('data-agy-ref') || '' },
            };
          }`,
          returnByValue: true,
          awaitPromise: true,
        }).catch((err) => {
          if (err?.isDialogOpened) throw err;
          return null;
        });
        const result = applied?.result?.value;
        if (result?.typeRejected) return { ok: false, reason: 'file_type_not_accepted' };
        if (!isUploadApplied(result, clean, info.webkitdirectory)) {
          if (!stageId) await this.clearFileInput(scoped.target, { nodeId: node.nodeId, objectId });
          return { ok: false, reason: 'upload_not_applied' };
        }
        if (stageId) {
          const committed = await this.sendCommand(scoped.target, 'Runtime.callFunctionOn', {
            objectId,
            arguments: [{ objectId: trackerId }, { value: info.accept }, { value: clean.length }],
            functionDeclaration: `async function(tracker, accept, requestedCount) {
              ${controlDisabled.toString()}
              ${uploadFilesReadable.toString()}
              const files = tracker.files;
              if (!await uploadFilesReadable(files)) return { reason: 'file_not_found' };
              if (!this.isConnected || this.type !== 'file' || !this.webkitdirectory
                || (!this.multiple && requestedCount > 1)
                || (this.getAttribute('accept') || '') !== accept) return { reason: 'upload_not_applied' };
              if (controlDisabled(this)) return { reason: 'disabled' };
              const target = { id: this.id || '', name: this.name || '', ref: this.getAttribute('data-agy-ref') || '' };
              this.files = files;
              this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
              this.dispatchEvent(new Event('change', { bubbles: true }));
              return { target };
            }`,
            returnByValue: true,
            awaitPromise: true,
          });
          const outcome = committed?.result?.value;
          if (!outcome?.target) return { ok: false, reason: outcome?.reason || 'upload_not_applied' };
          result.target = outcome.target;
          result.allReadable = true;
        }
        if (result.allReadable !== true) {
          await this.clearFileInput(scoped.target, { nodeId: node.nodeId, objectId });
          return { ok: false, reason: 'file_not_found' };
        }
        const reported = result.target && typeof result.target === 'object' ? result.target : {};
        const target = {
          id: clipText(reported.id || '', 80),
          name: clipText(reported.name || '', 80),
          ref: reported.ref || '',
        };
        return { ok: true, detail: `uploaded ${result.count} file(s); change input ${JSON.stringify(target)}`, target };
      } catch (err) {
        if (err?.isDialogOpened) throw err;
        if (isContextLostError(err)) return { ok: false, reason: 'context_destroyed' };
        return { ok: false, reason: 'not_found' };
      } finally {
        if (trackerId) {
          await this.sendCommand(scoped.target, 'Runtime.callFunctionOn', {
            objectId: trackerId,
            functionDeclaration: `function() {
              this.input.removeEventListener('change', this.listener, true);
              this.input.removeEventListener('cancel', this.cancel, true);
            }`,
          }).catch(logIgnored);
          await this.sendCommand(scoped.target, 'Runtime.releaseObject', { objectId: trackerId }).catch(logIgnored);
        }
        if (stageId) await this.sendCommand(scoped.target, 'Runtime.releaseObject', { objectId: stageId }).catch(logIgnored);
        if (objectId) await this.sendCommand(scoped.target, 'Runtime.releaseObject', { objectId }).catch(logIgnored);
        if (targetObjectId) await this.sendCommand(scoped.target, 'Runtime.releaseObject', { objectId: targetObjectId }).catch(logIgnored);
      }
    });
  }

  async clickAt(tabId, { x, y, resolvePoint }) {
    return this.withSession(tabId, async (target) => (
      this.dispatchClickInView(tabId, target, x, y, { resolvePoint, guardRelease: Boolean(resolvePoint) })
    ));
  }

  async inspectRefDestination(tabId, { ref, frameId, sessionId } = {}) {
    let safeRef;
    try {
      safeRef = sanitizeRef(ref);
    } catch {
      return null;
    }
    try {
      return await this.withSession(tabId, async (target) => {
        const scopedResult = await this.scopeStrict(target, { frameId, sessionId });
        if (!scopedResult.ok) return null;
        const scoped = scopedResult.scoped;
        const result = await this.evaluate(scoped.target, `(() => {
          ${labelHelpersSource()}
          ${findRefSource(safeRef)}
          const el = findRef();
          if (!el) return null;
          let href = rawHrefOf(el);
          let resolvedHref = href == null ? '' : resolvedHrefOf(el);
          let resolvedFormAction = '';
          let opensNewTab = href != null && !isAllowedNavigationTarget(linkTargetOf(el));
          for (let node = el; node; node = parentNodeOf(node)) {
            if (node !== el && node.matches?.('a, area') && rawHrefOf(node) != null) {
              const destination = resolvedHrefOf(node);
              if (!destination || (href != null && resolvedHref !== destination)) return null;
              href = rawHrefOf(node);
              resolvedHref = destination;
              if (!isAllowedNavigationTarget(linkTargetOf(node))) opensNewTab = true;
            }
            const control = node.matches?.('label') && node.namespaceURI === 'http://www.w3.org/1999/xhtml'
              ? node.control : node;
            if (control === undefined) return null;
            if (isSubmitControl(control) && !isAllowedNavigationTarget(formTargetOf(control, control.form))) {
              opensNewTab = true;
            }
            const action = resolvedFormActionOf(control);
            if (action === null || (action && resolvedFormAction && action !== resolvedFormAction)) return null;
            if (action) resolvedFormAction = action;
          }
          const hasHref = href != null;
          if (hasHref && !resolvedHref) return null;
          const enterOpensNewTab = !isAllowedNavigationTarget(enterFormTargetOf(el));
          return {
            href: href ?? '',
            hasHref,
            resolvedHref,
            resolvedFormAction,
            enterFormAction: enterFormActionOf(el),
            sourceOrigin: String(el.ownerDocument?.defaultView?.location?.origin || ''),
            ...(opensNewTab ? { opensNewTab: true } : {}),
            ...(enterOpensNewTab ? { enterOpensNewTab: true } : {}),
          };
        })()`, { contextId: scoped.contextId });
        return result && typeof result === 'object' ? result : null;
      }, { observeFrames: true });
    } catch {
      return null;
    }
  }

  async inspectPoint(tabId, { x, y }) {
    const point = this.modelPointToCss(tabId, x, y);
    if (!point) return null;
    const nx = point.cssX;
    const ny = point.cssY;
    try {
      return await this.withSession(tabId, async (target) => {
        const objectGroup = `agy-point-hit-${crypto.randomUUID()}`;
        let objectGroupTarget = target;
        try {
          const hit = await this.sendCommand(target, 'DOM.getNodeForLocation', {
            x: Math.round(nx),
            y: Math.round(ny),
            includeUserAgentShadowDOM: true,
          });
          if (!hit?.backendNodeId) return null;
          const frameId = hit.frameId || '';
          const childSession = frameId
            ? [...(this.frameSessionsFor(target)?.values() || [])]
              .find((entry) => isFrameTargetType(entry.type) && entry.frameId === frameId)
            : null;
          const sessionId = childSession?.sessionId || '';
          const scoped = await this.scopeFor(target, {
            ...(frameId ? { frameId } : {}),
            ...(sessionId ? { sessionId } : {}),
            allowMainWorld: false,
          });
          objectGroupTarget = scoped.target;
          const described = await this.sendCommand(scoped.target, 'DOM.describeNode', {
            backendNodeId: hit.backendNodeId,
            depth: 0,
            pierce: true,
          });
          if (described?.node?.shadowRootType === 'closed'
            || described?.node?.shadowRoots?.some((root) => root.shadowRootType === 'closed')) return null;
          const resolved = await this.sendCommand(scoped.target, 'DOM.resolveNode', {
            backendNodeId: hit.backendNodeId,
            objectGroup,
            ...(scoped.contextId ? { executionContextId: scoped.contextId } : {}),
          });
          const objectId = resolved?.object?.objectId;
          if (!objectId) return null;
          const inspected = await this.sendCommand(scoped.target, 'Runtime.callFunctionOn', {
            objectId,
            functionDeclaration: `function() {
              ${labelHelpersSource()}
              let hit = this;
              while (hit && hit.nodeType !== 1) hit = hit.parentNode || hit.host;
              if (!hit) return null;
              let interactive = null;
              let activation = null;
              for (let node = hit; node; node = parentNodeOf(node)) {
                const tagName = String(node.tagName || '').toLowerCase();
                const hasHref = rawHrefOf(node) != null;
                if (tagName === 'label' && isSubmitControl(node.control)) {
                  activation = node.control;
                  break;
                }
                if (node.matches?.('a[href], area[href], button')
                  || ((tagName === 'a' || tagName === 'area') && hasHref)
                  || isSubmitControl(node)) {
                  activation = node;
                  break;
                }
                if (!interactive && node.matches?.(${JSON.stringify(INTERACTIVE_QUERY)})) interactive = node;
              }
              const el = activation || interactive || hit;
              const tag = String(el.tagName || '').toLowerCase();
              if (tag === 'iframe' || tag === 'frame') return null;
              const ariaLabel = asText(el.getAttribute?.('aria-label') || '');
              const computed = accessibleName(el, ariaLabel);
              const linkHref = rawHrefOf(el);
              const href = linkHref ?? '';
              const hasHref = linkHref != null;
              const resolvedHref = resolvedHrefOf(el);
              const resolvedFormAction = resolvedFormActionOf(el);
              const sourceOrigin = el.ownerDocument?.defaultView?.location?.origin || '';
              if ((hasHref && !resolvedHref) || resolvedFormAction === null) return null;
              const opensNewTab = (hasHref && !isAllowedNavigationTarget(linkTargetOf(el)))
                || (isSubmitControl(el) && !isAllowedNavigationTarget(formTargetOf(el, el.form)));
              return {
                tag,
                role: (el.getAttribute?.('role') || '').toLowerCase(),
                ariaLabel: computed || ariaLabel,
                text: asText(el.innerText || el.textContent || el.value || ''),
                name: el.getAttribute?.('name') || '',
                placeholder: asText(el.getAttribute?.('placeholder') || ''),
                href,
                hasHref,
                sourceOrigin,
                resolvedHref,
                resolvedFormAction,
                ...(opensNewTab ? { opensNewTab: true } : {}),
              };
            }`,
            returnByValue: true,
          });
          const value = inspected?.result?.value;
          return !inspected?.exceptionDetails && value && typeof value === 'object'
            ? { ...value, ...(frameId ? { frameId } : {}), ...(sessionId ? { sessionId } : {}) }
            : null;
        } finally {
          await ignoreErrorAsync(() => this.sendCommand(objectGroupTarget, 'Runtime.releaseObjectGroup', { objectGroup }));
        }
      }, { observeFrames: true });
    } catch {
      return null;
    }
  }

  async focusedElementScope(target) {
    const frameSessions = this.frameSessionsFor(target);
    let scopedTarget = target;
    let frameId = '';
    for (let depth = 0; depth < MAX_CHILD_FRAMES; depth++) {
      const tree = await this.sendCommand(scopedTarget, 'Page.getFrameTree');
      const frameTree = tree?.frameTree;
      const currentFrameId = frameId || frameTree?.frame?.id;
      if (!currentFrameId) return null;
      const scoped = await this.scopeFor(scopedTarget, { frameId: currentFrameId, allowMainWorld: false });
      const objectGroup = `agy-focused-element-${crypto.randomUUID()}`;
      let keepObjectGroup = false;
      try {
        const focused = await this.sendCommand(scoped.target, 'Runtime.evaluate', {
          objectGroup,
          expression: `(() => {
            let el = document.activeElement;
            while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
            return el || null;
          })()`,
          returnByValue: false,
          ...(scoped.contextId ? { contextId: scoped.contextId } : {}),
        });
        const objectId = focused?.result?.objectId;
        if (focused?.exceptionDetails || !objectId) return null;
        const { node } = await this.sendCommand(scoped.target, 'DOM.describeNode', { objectId, depth: 0, pierce: true });
        if (!node) return null;
        if (!/^(?:iframe|frame)$/i.test(node.nodeName || '')) {
          const source = await this.evaluate(
            scoped.target,
            '({ url: String(location.href), origin: String(location.origin) })',
            { contextId: scoped.contextId },
          );
          if (!source || typeof source.url !== 'string' || typeof source.origin !== 'string') return null;
          keepObjectGroup = true;
          return {
            target: scoped.target,
            contextId: scoped.contextId,
            frameId: currentFrameId,
            objectId,
            objectGroup,
            node,
            source,
          };
        }
        if (!node.backendNodeId) return null;
        let focusedFrameId = '';
        for (const child of flattenFrameTree(frameTree).filter((frame) => frame.parentId === currentFrameId)) {
          const owner = await this.sendCommand(scoped.target, 'DOM.getFrameOwner', { frameId: child.id }).catch(() => null);
          if (owner?.backendNodeId !== node.backendNodeId) continue;
          if (focusedFrameId) return null;
          focusedFrameId = child.id;
        }
        if (!focusedFrameId) return null;
        const childSession = [...(frameSessions?.values() || [])].find(
          (entry) => isFrameTargetType(entry.type) && entry.frameId === focusedFrameId,
        );
        scopedTarget = childSession ? childTarget(target, childSession.sessionId) : scopedTarget;
        frameId = focusedFrameId;
      } finally {
        if (!keepObjectGroup) {
          await ignoreErrorAsync(() => this.sendCommand(scoped.target, 'Runtime.releaseObjectGroup', { objectGroup }));
        }
      }
    }
    return null;
  }

  async focusedKeyTarget(tabId, { key }) {
    try {
      return await this.withSession(tabId, async (target) => {
        const focused = await this.focusedElementScope(target);
        if (!focused) return null;
        try {
          const source = focused.source && typeof focused.source.url === 'string'
            && typeof focused.source.origin === 'string'
            ? {
              ...focused.source,
              frameId: focused.frameId,
              ...(focused.target.sessionId ? { sessionId: focused.target.sessionId } : {}),
            }
            : null;
          const closedRoot = focused.node.shadowRoots?.find((root) => root.shadowRootType === 'closed');
          if (closedRoot) {
            const { object } = await this.sendCommand(focused.target, 'DOM.resolveNode', {
              backendNodeId: closedRoot.backendNodeId,
              objectGroup: focused.objectGroup,
              ...(focused.contextId ? { executionContextId: focused.contextId } : {}),
            });
            if (!object?.objectId) return { source, destination: null };
            const innerFocus = await this.sendCommand(focused.target, 'Runtime.callFunctionOn', {
              objectId: object.objectId,
              functionDeclaration: 'function () { return this.activeElement !== null; }',
              returnByValue: true,
            });
            if (innerFocus?.exceptionDetails || innerFocus?.result?.value !== false) {
              return { source, destination: null };
            }
          }
          if (!key) return { source, destination: null };

          const destination = await this.sendCommand(focused.target, 'Runtime.callFunctionOn', {
            objectId: focused.objectId,
            functionDeclaration: `function () {
              ${labelHelpersSource()}
              const formAction = resolvedFormActionOf(this);
              const submitTarget = isSubmitControl(this) ? formTargetOf(this, this.form) : '';
              if (${key === 'Space'}) {
                const opensNewTab = isSubmitControl(this) && !isAllowedNavigationTarget(submitTarget);
                return opensNewTab ? { destination: formAction, opensNewTab: true } : formAction;
              }
              for (let node = this; node; node = parentNodeOf(node)) {
                if (!node.matches?.('a, area') || rawHrefOf(node) == null) continue;
                const destination = resolvedHrefOf(node);
                const submitDestination = formAction === '' ? enterFormActionOf(this) : formAction;
                const resolved = destination && (submitDestination === '' || submitDestination === destination) ? destination : null;
                const opensNewTab = !isAllowedNavigationTarget(linkTargetOf(node))
                  || (formAction === '' ? !isAllowedNavigationTarget(enterFormTargetOf(this)) : !isAllowedNavigationTarget(submitTarget));
                return opensNewTab ? { destination: resolved, opensNewTab: true } : resolved;
              }
              const enterTarget = formAction === '' ? enterFormTargetOf(this) : submitTarget;
              const resolved = formAction === '' ? enterFormActionOf(this) : formAction;
              return isAllowedNavigationTarget(enterTarget) ? resolved : { destination: resolved, opensNewTab: true };
            }`,
            returnByValue: true,
          });
          const value = destination?.result?.value;
          const rawDestination = value && typeof value === 'object' ? value.destination : value;
          const opensNewTab = Boolean(!destination?.exceptionDetails && value && typeof value === 'object' && value.opensNewTab);
          return {
            source,
            destination: !destination?.exceptionDetails && typeof rawDestination === 'string' ? rawDestination : null,
            ...(opensNewTab ? { opensNewTab: true } : {}),
          };
        } finally {
          await ignoreErrorAsync(() => this.sendCommand(focused.target, 'Runtime.releaseObjectGroup', {
            objectGroup: focused.objectGroup,
          }));
        }
      }, { observeFrames: true });
    } catch {
      return null;
    }
  }

  async focusedDocumentSource(tabId) {
    return (await this.focusedKeyTarget(tabId, { key: '' }))?.source || null;
  }

  async focusedKeyDestination(tabId, { key }) {
    return (await this.focusedKeyTarget(tabId, { key }))?.destination ?? null;
  }

  async runPageScript(tabId, { code }) {
    return this.withSession(tabId, async (target) => {
      const source = String(code || '');
      if (!source.trim()) return { ok: false, reason: 'empty_code' };
      const result = await this.evaluate(target, buildPageScript(source), { userGesture: true });
      if (!result || result.ok === false) return { ok: false, reason: result?.reason || 'script_error' };
      return { ok: true, detail: capTextOnce(String(result.value ?? ''), ACTION_RESULT_CAP) };
    });
  }

  async verifyScopedSource(scoped, { sourceAllowed, expectedOrigin } = {}) {
    if (!sourceAllowed && !expectedOrigin) return { ok: true, url: '' };
    if (!scoped.contextId) return { ok: false, reason: 'mcp_host_not_allowed' };
    const source = await ignoreErrorAsync(
      () => this.evaluate(
        scoped.target,
        '({ url: String(location.href), origin: String(location.origin), same: self.origin === location.origin })',
        { contextId: scoped.contextId },
      ),
      null,
    );
    if (!source?.same || !source.url) return { ok: false, reason: 'mcp_host_not_allowed' };
    if (sourceAllowed && !await sourceAllowed(source.url)) return { ok: false, reason: 'mcp_host_not_allowed' };
    if (expectedOrigin && source.origin !== expectedOrigin) return { ok: false, reason: 'mcp_host_not_allowed' };
    return { ok: true, url: source.url, origin: source.origin };
  }

  guardDocumentExpression(expression, verified) {
    if (!verified?.url) return expression;
    return `(() => location.href === ${JSON.stringify(verified.url)} && self.origin === location.origin
      ? (${expression})
      : { ok: false, reason: 'mcp_host_not_allowed' })()`;
  }

  async verifyScopedInputActive(scoped, verified) {
    if (!verified?.url) return true;
    const ok = await ignoreErrorAsync(() => this.evaluate(
      scoped.target,
      `location.href === ${JSON.stringify(verified.url)} && self.origin === location.origin && document.activeElement?.tagName !== 'IFRAME' && document.activeElement?.tagName !== 'FRAME'`,
      { contextId: scoped.contextId },
    ), false);
    return ok === true;
  }

  async formInput(tabId, { ref, text, option, checked, frameId, sessionId, sourceAllowed, expectedOrigin }) {
    return this.withSession(tabId, async (target) => {
      if (!ref) return { ok: false, reason: 'missing_ref' };
      const scopedResult = await this.scopeStrict(target, { sessionId, frameId });
      if (!scopedResult.ok) return scopedResult;
      const scoped = scopedResult.scoped;
      const verified = await this.verifyScopedSource(scoped, { sourceAllowed, expectedOrigin });
      if (!verified.ok) return { ok: false, reason: verified.reason };
      ({ text, option } = await this.resolveSecretInput(scoped, { text, option }));
      let result;
      try {
        result = await this.evaluate(
          scoped.target,
          this.guardDocumentExpression(buildFormInputScript(ref, text, option, checked), verified),
          { userGesture: true, contextId: scoped.contextId },
        );
      } catch (err) {
        if (err?.isDialogOpened) throw err;
        if (isContextLostError(err)) {
          return { ok: false, reason: 'context_destroyed' };
        }
        throw err;
      }
      if (result?.editable) {
        if (typeof text !== 'string') return { ok: false, reason: 'needs_text' };
        return this.typeInScope(scoped, { ref, text, sourceAllowed, expectedOrigin, verifiedSource: verified });
      }
      if (result?.ok) return { ok: true, detail: result.detail ?? (result.value != null ? `value=${result.value}` : `checked=${result.checked}`) };
      return { ok: false, reason: result?.reason || 'not_editable', ...(result?.detail ? { detail: result.detail } : {}) };
    });
  }

  async readFrameTexts(target, sourceAllowed) {
    const hasSecrets = Boolean(this.storedSecretsByTab.get(target.tabId)?.size);
    const blocks = [];
    let excludedSourceCount = 0;
    const { unread, uncertainBlankCount = 0, results = [], frameTreeUnavailable } = await this.eachChildFrame(target, {
      filter: (frameUrl) => {
        if (!readableFrameUrl(frameUrl) || (sourceAllowed && !sourceAllowed(frameUrl))) {
          if (sourceAllowed) excludedSourceCount += 1;
          return false;
        }
        return true;
      },
      timeoutMs: FRAME_READ_TIMEOUT_MS,
    }, async (scope, meta) => {
      let frameUrl = meta.url;
      let storedSecretValues = [];
      const read = await this.evaluateFrameSource(scope, meta, async (current, _meta, url) => {
        frameUrl = url || frameUrl;
        if (hasSecrets && !frameUrl) frameUrl = await this.frameUrlForScope(current);
        if (hasSecrets) storedSecretValues = this.storedSecretValuesForTab(target.tabId, frameUrl);
        return buildReadTextScript(undefined, current.contextId ? storedSecretValues : []);
      }, sourceAllowed);
      if (sourceAllowed && (!read || read.reason === 'mcp_host_not_allowed')) excludedSourceCount += 1;
      const body = storedSecretScrubber(storedSecretValues)(String(read?.text || '').trim());
      return body ? frameTextBlock(frameUrl, body) : '';
    });
    for (const item of results) {
      if (item.value) blocks.push(item.value);
    }
    const notes = unreadFrameNotes(unread, uncertainBlankCount);
    if (frameTreeUnavailable) notes.push('[프레임 목록을 확인하지 못했습니다.]');
    if (excludedSourceCount) notes.push('허용 호스트 밖이거나 출처를 확인할 수 없는 프레임은 읽지 않았습니다.');
    return { text: blocks.join('\n'), notes };
  }

  async readText(tabId, { ref, cursor, maxLength, frameId, sessionId, sourceAllowed } = {}) {
    return this.withSession(tabId, async (target) => {
      const hasSecrets = Boolean(this.storedSecretsByTab.get(tabId)?.size);
      let baseExpression;
      try {
        baseExpression = buildReadTextScript(ref);
      } catch {
        return { ok: false, reason: 'bad_ref' };
      }
      const scopeOptions = { ...(ref ? { sessionId, frameId } : {}), allowMainWorld: !sourceAllowed };
      let scoped;
      try {
        scoped = await this.scopeFor(target, scopeOptions);
      } catch (err) {
        if (err?.isDialogOpened) throw err;
        return { ok: false, reason: 'not_found' };
      }
      let storedSecretValues = [];
      let isolated = false;
      const buildExpression = async (scope, url) => {
        if (!hasSecrets) return baseExpression;
        isolated = Boolean(scope.contextId);
        const frameUrl = url || await this.frameUrlForScope(scope);
        storedSecretValues = this.storedSecretValuesForTab(tabId, frameUrl);
        return scope.contextId && storedSecretValues.length ? buildReadTextScript(ref, storedSecretValues) : baseExpression;
      };
      const raw = await this.evaluateScoped(target, scopeOptions, buildExpression, scoped, { sourceAllowed });
      if (!raw?.ok) return { ok: false, reason: raw?.reason || 'not_found' };
      const rawText = String(raw.text ?? '');
      let text = storedSecretScrubber(storedSecretValues)(rawText, {
        generatedMask: isolated && raw.generatedMask === true,
        fieldValue: raw.fieldValue === true,
      });
      if (ref && (frameId || sessionId)) {
        text = redactSensitiveBodyText(text);
      }
      let notes = [];
      if (!ref) {
        const frames = await this.readFrameTexts(target, sourceAllowed);
        text = [text, frames.text].filter(Boolean).join('\n');
        notes = frames.notes;
      }
      const partial = notes.length > 0;
      const sliced = sliceRead(text, { cursor, maxLength });
      if (sliced.invalid) return { ok: false, reason: 'invalid_cursor' };
      if (sliced.stale) {
        return { ok: true, detail: 'stale: the page changed the text already read. Call read again with no cursor.' };
      }
      const tail = sliced.truncated ? `cursor=${sliced.cursor}` : 'end';
      return {
        ok: true,
        ...(partial ? { partial: true } : {}),
        detail: `source=${raw.source} offset=${sliced.offset} length=${sliced.length}${partial ? ' coverage=partial' : ''} ${tail}\n${sliced.content}${partial ? `\n${notes.join('\n')}` : ''}`,
        download: {
          exact: !partial,
          nextCursor: sliced.cursor,
          text: sliced.span,
        },
      };
    });
  }

  async isFrameInActiveModal(target, frameId, frameParents, commandOptions = {}) {
    if (!frameId) return false;
    const chain = [];
    const seen = new Set();
    let current = frameId;
    while (current && !seen.has(current) && frameParents?.get(current)) {
      seen.add(current);
      chain.push(current);
      current = frameParents.get(current);
    }
    if (!chain.length) chain.push(frameId);
    const topFrameId = chain[chain.length - 1];
    for (const id of chain) {
      let owner;
      try {
        owner = await this.sendCommand(target, 'DOM.getFrameOwner', { frameId: id }, undefined, commandOptions);
      } catch {
        return false;
      }
      if (!owner?.backendNodeId) return false;
      let objectId;
      try {
        const resolved = await this.sendCommand(target, 'DOM.resolveNode', { backendNodeId: owner.backendNodeId }, undefined, commandOptions);
        objectId = resolved?.object?.objectId;
        if (!objectId) return false;
        const result = await this.sendCommand(target, 'Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: `function (requireModal) {
            ${pageModalHelpersSource()}
            const doc = this.ownerDocument;
            if (!doc?.defaultView) return false;
            const styleOf = styleFor(doc);
            if (!reachableNode(doc, this, styleOf)) return false;
            if (!requireModal) return true;
            const activeModals = activeModalsIn(doc, styleOf);
            return activeModals.some((modal) => insideNode(this, modal));
          }`,
          arguments: [{ value: id === topFrameId }],
          returnByValue: true,
        }, undefined, commandOptions);
        if (result?.exceptionDetails || !result?.result?.value) return false;
      } catch {
        return false;
      } finally {
        if (objectId) await ignoreErrorAsync(() => this.sendCommand(target, 'Runtime.releaseObject', { objectId }, undefined, commandOptions));
      }
    }
    return true;
  }

  async extractTable(tabId, { ref, cursor, maxRows, maxLength, format, frameId, sessionId, sourceAllowed } = {}) {
    const kind = normalizeExtractTableFormat(format);
    if (!kind) return { ok: false, reason: 'bad_format' };
    const parsed = tableCursor(cursor);
    if (parsed.invalid) return { ok: false, reason: 'invalid_cursor' };
    const pageRows = clampInt(maxRows, 1, 1000, 1000);
    const pageLength = clampInt(maxLength, 200, 20000, 8000);
    return this.withSession(tabId, async (target) => {
      let expression;
      try {
        expression = buildExtractTableScript(ref, { start: parsed.start, maxRows: pageRows, maxLength: pageLength });
      } catch {
        return { ok: false, reason: 'bad_ref' };
      }
      const scopeOptions = { ...(ref ? { sessionId, frameId } : {}), allowMainWorld: !sourceAllowed };
      let scoped;
      try {
        scoped = await this.scopeFor(target, scopeOptions);
      } catch (err) {
        if (err?.isDialogOpened) throw err;
        return { ok: false, reason: 'not_found' };
      }
      const hasSecrets = Boolean(this.storedSecretsByTab.get(tabId)?.size);
      let tableUrl = '';
      const tableScript = hasSecrets ? async (scope, url) => {
        tableUrl = url || await this.frameUrlForScope(scope);
        return expression;
      } : expression;
      let raw = await this.evaluateScoped(target, scopeOptions, tableScript, scoped, { sourceAllowed });
      if (!ref && !raw?.ok && raw?.reason === 'no_table') {
        if (!raw?.hasActiveModal) {
          const childRaw = await this.findInChildFrames(target, expression, { sourceAllowed });
          if (childRaw?.ok) raw = childRaw;
        } else {
          const childRaw = await this.findInChildFrames(target, async (scope, meta) => {
            if (meta.sessionId || !meta.frameId) return null;
            return (await this.isFrameInActiveModal(target, meta.frameId, meta.frameParents, scope.commandOptions)) ? expression : null;
          }, { sourceAllowed });
          if (childRaw?.ok) raw = childRaw;
        }
      }
      if (hasSecrets && raw?.ok) {
        const storedSecretValues = this.storedSecretValuesForTab(tabId, raw.frame ? raw.frame.url : tableUrl);
        if (storedSecretValues.length) {
          const scrub = storedSecretScrubber(storedSecretValues);
          const { headers, rows } = raw.table;
          raw = { ...raw, table: { ...raw.table, headers: headers?.map((cell) => scrub(cell)) ?? null, rows: rows.map((row) => row.map((cell) => scrub(cell))) } };
        }
      }
      return formatExtractedTable(raw, { format: kind, maxRows: pageRows, maxLength: pageLength, cursor });
    });
  }

  async frameHostShown(targets, frameId, commandOptions = {}) {
    if (!frameId) return null;
    for (const target of Array.isArray(targets) ? targets : [targets]) {
      if (!target) continue;
      const shown = await this.frameHostShownOn(target, frameId, commandOptions);
      if (shown !== null) return shown;
    }
    return null;
  }

  async frameHostShownOn(target, frameId, commandOptions = {}) {
    let objectId = '';
    try {
      const owner = await this.sendCommand(target, 'DOM.getFrameOwner', { frameId }, undefined, commandOptions);
      if (!owner?.backendNodeId) return null;
      const resolved = await this.sendCommand(target, 'DOM.resolveNode', { backendNodeId: owner.backendNodeId }, undefined, commandOptions);
      objectId = resolved?.object?.objectId || '';
      if (!objectId) return null;
      const result = await this.sendCommand(target, 'Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: buildFrameHostShownScript(),
        returnByValue: true,
      }, undefined, commandOptions);
      if (result?.exceptionDetails || typeof result?.result?.value !== 'boolean') return null;
      return result.result.value;
    } catch (err) {
      if (err?.isAborted || err?.isDeadlineExceeded || err?.isCommandTimeout || err?.isDialogOpened) throw err;
      return null;
    } finally {
      if (objectId) await ignoreErrorAsync(() => this.sendCommand(target, 'Runtime.releaseObject', { objectId }, undefined, commandOptions));
    }
  }

  cachedFrameHostShown(targets, frameId, commandOptions, cache) {
    if (cache.has(frameId)) return cache.get(frameId);
    const pending = this.frameHostShown(targets, frameId, commandOptions);
    cache.set(frameId, pending);
    return pending;
  }

  frameOwnerTargets(target, cand) {
    const targets = [];
    const seen = new Set();
    const add = (ownerTarget) => {
      if (!ownerTarget || seen.has(ownerTarget.sessionId || '')) return;
      seen.add(ownerTarget.sessionId || '');
      targets.push(ownerTarget);
    };
    if (cand.type === 'childSession') add(childTarget(target, cand.child.sessionId));
    else add(cand.target);
    add(target);
    for (const child of this.frameSessionsFor(target)?.values() || []) {
      if (child.type === 'iframe' && child.sessionId) add(childTarget(target, child.sessionId));
    }
    return targets;
  }

  frameHostChain(frameId, frameParents) {
    const ids = [];
    const seen = new Set();
    let current = frameId;
    while (current && !seen.has(current)) {
      seen.add(current);
      const parent = frameParents?.get(current);
      if (!parent) break;
      ids.push(current);
      current = parent;
    }
    if (!ids.length && frameId) ids.push(frameId);
    return ids;
  }

  async childFrameHostId(target, cand, commandOptions) {
    if (cand.type !== 'childSession') return cand.frame?.id || '';
    if (cand.localTree?.frame?.id) return cand.localTree.frame.id;
    const tree = await this.childFrameTree(childTarget(target, cand.child.sessionId), commandOptions, FRAME_READ_TIMEOUT_MS);
    if (tree?.frame?.id) {
      cand.localTree = tree;
      if (tree.frame.url) cand.frameUrl = cand.child.url = tree.frame.url;
      return tree.frame.id;
    }
    return cand.child?.frameId || '';
  }

  async childFrameHostVisible(target, cand, frameParents, commandOptions, cache) {
    const frameId = await this.childFrameHostId(target, cand, commandOptions);
    if (!frameId) return null;
    const ownerTargets = this.frameOwnerTargets(target, cand);
    let unknown = false;
    for (const id of this.frameHostChain(frameId, frameParents)) {
      const shown = await this.cachedFrameHostShown(ownerTargets, id, commandOptions, cache);
      if (shown === false) return false;
      if (shown !== true) unknown = true;
    }
    return unknown ? null : true;
  }

  async textInChildFrames(target, text, commandOptions = {}, sourceAllowed) {
    const expression = buildWaitProbeScript({ text, state: 'visible' });
    const frameDeadline = Math.min(commandOptions.deadline ?? Infinity, Date.now() + FRAME_READ_TIMEOUT_MS);
    const hostCommandOptions = { ...commandOptions, deadline: frameDeadline };
    const hostShown = new Map();
    const { unread = [], uncertainBlankCount = 0, results = [], frameTreeUnavailable } = await this.eachChildFrame(target, {
      filter: (frameUrl) => readableFrameUrl(frameUrl) && (!sourceAllowed || sourceAllowed(frameUrl)),
      timeoutMs: FRAME_READ_TIMEOUT_MS,
      commandOptions: hostCommandOptions,
      admit: (cand, frameParents) => this.childFrameHostVisible(target, cand, frameParents, hostCommandOptions, hostShown),
    }, async (scope, meta) => {
      const probe = await this.evaluateFrameSource(scope, meta, () => expression, sourceAllowed, commandOptions);
      return Boolean(probe?.present);
    });
    return {
      present: results.some((item) => Boolean(item.value)),
      unread,
      uncertainBlankCount,
      frameTreeUnavailable: Boolean(frameTreeUnavailable),
    };
  }

  async waitFor(tabId, { ref, text, url, state, timeoutMs, frameId, sessionId, signal, sourceAllowed } = {}) {
    if (signal?.aborted) return { ok: false, reason: 'aborted' };
    const timeout = clampInt(timeoutMs, 200, 15000, 5000);
    const waitText = String(text || '').trim();
    const waitUrl = String(url || '');
    if (state === 'hidden' && !ref && !waitText) {
      return { ok: false, reason: 'bad_wait', detail: 'wait with state "hidden" requires text or ref' };
    }
    if (!ref && !waitText && !waitUrl.trim()) {
      if (timeoutMs === undefined || timeoutMs === null || timeoutMs === '') return { ok: false, reason: 'bad_wait' };
      let timer;
      let onAbort;
      const aborted = new Promise((resolve) => {
        onAbort = () => resolve('aborted');
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      const outcome = await Promise.race([
        new Promise((resolve) => { timer = setTimeout(() => resolve('done'), timeout); }),
        aborted,
      ]);
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      return outcome === 'aborted' ? { ok: false, reason: 'aborted' } : { ok: true, detail: `waited ${timeout}ms` };
    }
    const deadline = Date.now() + timeout;
    return this.withSession(tabId, async (target) => {
      const pending = new AbortController();
      const commandOptions = { deadline, signal: pending.signal };
      const checkChildText = !ref && Boolean(waitText);
      const urlExpression = waitUrl && ref && (frameId || sessionId) ? buildWaitProbeScript({ url }) : null;
      let expression;
      try {
        expression = buildWaitProbeScript({ ref, text, url: urlExpression ? undefined : url, state });
      } catch {
        return { ok: false, reason: 'bad_ref' };
      }
      const scopeOptions = { ...(ref ? { sessionId, frameId } : {}), ...commandOptions, allowMainWorld: !sourceAllowed };
      let onAbort;
      const aborted = new Promise((resolve) => {
        onAbort = () => {
          pending.abort();
          resolve(null);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      if (signal?.aborted) pending.abort();
      try {
        const scoped = await this.scopeFor(target, scopeOptions).catch((err) => {
          if (err?.isDialogOpened || err?.isDeadlineExceeded || err?.isAborted) throw err;
          return null;
        });
        if (!scoped) return { ok: false, reason: 'not_found' };
        const urlScope = urlExpression ? await this.scopeFor(target, { ...commandOptions, allowMainWorld: !sourceAllowed }) : null;
        while (true) {
          if (signal?.aborted) return { ok: false, reason: 'aborted' };
          if (Date.now() >= deadline) return { ok: false, reason: 'timeout' };
          const urlProbe = !urlScope ? null : await Promise.race([
            this.evaluateScoped(target, commandOptions, urlExpression, urlScope, { ...commandOptions, sourceAllowed }),
            aborted,
          ]);
          if (urlProbe?.reason === 'mcp_host_not_allowed') return urlProbe;
          const urlMatched = !urlScope || urlProbe?.matched;
          const probe = urlMatched ? await Promise.race([
            this.evaluateScoped(target, scopeOptions, expression, scoped, { ...commandOptions, sourceAllowed }),
            aborted,
          ]) : null;
          if (probe?.reason === 'mcp_host_not_allowed') return probe;
          if (signal?.aborted) return { ok: false, reason: 'aborted' };
          if (Date.now() >= deadline) return { ok: false, reason: 'timeout' };
          if (checkChildText && (!waitUrl || probe?.urlMatched)) {
            const childResult = probe?.present ? { present: false, unread: [] } : await this.textInChildFrames(target, text, commandOptions, sourceAllowed);
            if (signal?.aborted) return { ok: false, reason: 'aborted' };
            if (Date.now() >= deadline) return { ok: false, reason: 'timeout' };
            const present = Boolean(probe?.present || childResult.present);
            const matched = state === 'hidden' ? !present : present;
            if (matched && !(state === 'hidden' && childResult.frameTreeUnavailable)) {
              if (state === 'hidden' && (childResult.unread.length || childResult.uncertainBlankCount > 0)) {
                const unreadFrames = childResult.unread.map((frameUrl) => redactFrameLabel(frameUrl));
                const notes = unreadFrameNotes(childResult.unread, childResult.uncertainBlankCount);
                return {
                  ok: true,
                  ...(unreadFrames.length ? { unreadFrames } : {}),
                  ...(childResult.uncertainBlankCount > 0 ? { uncertainBlankCount: childResult.uncertainBlankCount } : {}),
                  detail: `hidden (읽은 프레임 기준)\n${notes.join('\n')}`,
                };
              }
              return { ok: true, detail: state === 'hidden' ? 'hidden' : 'visible' };
            }
          } else if (probe?.matched) {
            return { ok: true, detail: probe.detail || 'matched' };
          }
          const left = deadline - Date.now();
          if (left <= 0) return { ok: false, reason: 'timeout' };
          let timer;
          await Promise.race([
            new Promise((resolve) => { timer = setTimeout(resolve, Math.min(150, left)); }),
            aborted,
          ]);
          clearTimeout(timer);
        }
      } catch (err) {
        if (err?.isAborted) return { ok: false, reason: 'aborted' };
        if (err?.isDeadlineExceeded) return { ok: false, reason: 'timeout' };
        throw err;
      } finally {
        signal?.removeEventListener('abort', onAbort);
        pending.abort();
      }
    }, { deadline, signal }).catch((err) => {
      if (err?.isAborted) return { ok: false, reason: 'aborted' };
      if (err?.isDeadlineExceeded) return { ok: false, reason: 'timeout' };
      throw err;
    });
  }

  async findSearch(tabId, { sourceAllowed } = {}) {
    return this.withSession(tabId, async (target) => {
      const script = buildFindSearchScript();
      const scoped = await this.scopeFor(target, { allowMainWorld: !sourceAllowed });
      let result = await this.evaluateScoped(target, {}, script, scoped, { sourceAllowed });
      if (result?.reason === 'mcp_host_not_allowed') return result;
      if (!result?.fields?.length) {
        const childResult = await this.findInChildFrames(
          target,
          script,
          { sourceAllowed },
          (candidate) => Boolean(candidate?.ok && candidate.fields?.length),
          (candidate) => Boolean(candidate?.ok && candidate.toggles?.length),
          (candidate) => Boolean(!result?.searchable && candidate?.ok && (candidate.links?.length || candidate.template)),
        );
        if (childResult?.ok) result = childResult;
        else if (childResult) {
          result = {
            ...result,
            ...(childResult.unreadFrames ? { unreadFrames: childResult.unreadFrames } : {}),
            ...(childResult.uncertainBlankCount > 0 ? { uncertainBlankCount: childResult.uncertainBlankCount } : {}),
            ...(childResult.detail ? { detail: [result?.detail, childResult.detail].filter(Boolean).join('\n') } : {}),
          };
        }
      }
      if (!result?.ok) {
        return {
          ok: false,
          reason: result?.reason || 'search_failed',
          ...(result?.unreadFrames?.length ? { unreadFrames: result.unreadFrames } : {}),
          ...(result?.uncertainBlankCount > 0 ? { uncertainBlankCount: result.uncertainBlankCount } : {}),
          ...(result?.detail ? { detail: result.detail } : {}),
        };
      }
      const detail = formatSearchDetail(result);
      const unread = {
        ...(result.unreadFrames?.length ? { unreadFrames: result.unreadFrames } : {}),
        ...(result.uncertainBlankCount > 0 ? { uncertainBlankCount: result.uncertainBlankCount } : {}),
      };
      if ((result.unreadFrames?.length || result.uncertainBlankCount > 0) && !result.searchable) {
        return { ok: false, reason: 'not_found', ...unread, detail };
      }
      return { ok: true, ...unread, detail };
    });
  }

  async listSiteTools(tabId) {
    return this.withSession(tabId, async (target) => {
      const result = await this.evaluate(target, buildSiteToolScript('list', '', {}));
      if (!result?.ok) return { ok: false, reason: result?.reason || 'no_site_tools' };
      return { ok: true, detail: formatToolsDetail(result) };
    });
  }

  async callSiteTool(tabId, { tool, args } = {}) {
    if (!String(tool || '').trim()) return { ok: false, reason: 'missing_tool' };
    return this.withSession(tabId, async (target) => {
      let result;
      try {
        result = await this.evaluate(target, buildSiteToolScript('call', tool, args));
      } catch (error) {
        if (!isEvaluationError(error)) throw error;
        const message = this.secretVault.redact(String(error?.message || ''));
        console.debug('Site tool evaluation failed:', message);
        return { ok: false, reason: 'tool_error', detail: capTextOnce(message, ACTION_RESULT_CAP) };
      }
      if (!result?.ok) return { ok: false, reason: result?.reason || 'tool_not_found' };
      return { ok: true, detail: capTextOnce(result.detail || 'called', ACTION_RESULT_CAP) };
    });
  }

  async findInChildFrames(target, scriptOrBuilder, { sourceAllowed } = {}, accept = (result) => Boolean(result?.ok), ...fallbackChecks) {
    const build = typeof scriptOrBuilder === 'function' ? scriptOrBuilder : () => scriptOrBuilder;
    let found = null;
    let fallback = null;
    let fallbackRank = fallbackChecks.length;
    const { unread = [], uncertainBlankCount = 0, frameTreeUnavailable } = await this.eachChildFrame(target, { filter: readableFrameUrl, concurrency: 1, timeoutMs: FRAME_READ_TIMEOUT_MS }, async (scope, meta) => {
      const result = await this.evaluateFrameSource(scope, meta, build, sourceAllowed);
      const accepted = accept(result);
      const rank = accepted ? -1 : fallbackChecks.findIndex((check, index) => index < fallbackRank && check(result));
      if (!accepted && rank === -1) return false;
      const match = { ...result, frame: { frameId: meta.frameId, sessionId: meta.sessionId, url: meta.url } };
      if (accepted) found = match;
      else {
        fallback = match;
        fallbackRank = rank;
      }
      return accepted;
    });
    if (found || fallback) return found || fallback;
    if (!unread.length && !uncertainBlankCount && !frameTreeUnavailable) return null;
    const unreadFrames = unread.map((frameUrl) => redactFrameLabel(frameUrl));
    const notes = unreadFrameNotes(unread, uncertainBlankCount);
    if (frameTreeUnavailable) notes.push('[프레임 목록을 확인하지 못했습니다.]');
    return {
      ok: false,
      ...(unreadFrames.length ? { unreadFrames } : {}),
      ...(uncertainBlankCount > 0 ? { uncertainBlankCount } : {}),
      ...(notes.length ? { detail: notes.join('\n') } : {}),
    };
  }

  async find(tabId, { query, sourceAllowed }) {
    return this.withSession(tabId, async (target) => {
      const hasSecrets = Boolean(this.storedSecretsByTab.get(tabId)?.size);
      const scoped = await this.scopeFor(target, { allowMainWorld: !sourceAllowed });
      const buildScript = async (scope, approvedUrl) => {
        if (!hasSecrets || !scope.contextId) return buildFindScript(query, []);
        const url = approvedUrl || await this.frameUrlForScope(scope);
        return buildFindScript(query, this.storedSecretValuesForTab(tabId, url));
      };
      let result = await this.evaluateScoped(target, {}, buildScript, scoped, { sourceAllowed });
      let matchedChildFrame = null;
      if (!result?.ok && result?.reason !== 'empty' && result?.reason !== 'mcp_host_not_allowed') {
        const frameScript = async (scope, meta, approvedUrl) => {
          const url = approvedUrl || (hasSecrets ? await this.frameUrlForScope(scope) : meta.url);
          if (hasSecrets) matchedChildFrame = { scope, url };
          return buildFindScript(query, hasSecrets && scope.contextId ? this.storedSecretValuesForTab(tabId, url) : []);
        };
        const childResult = await this.findInChildFrames(target, frameScript, { sourceAllowed });
        if (childResult?.ok) result = childResult;
        else {
          matchedChildFrame = null;
          if (childResult) {
            result = {
              ...result,
              ...(childResult.unreadFrames ? { unreadFrames: childResult.unreadFrames } : {}),
              ...(childResult.uncertainBlankCount > 0 ? { uncertainBlankCount: childResult.uncertainBlankCount } : {}),
              ...(childResult.detail ? { detail: [result?.detail, childResult.detail].filter(Boolean).join('\n') } : {}),
            };
          }
        }
      }
      if (!result?.ok) {
        return {
          ok: false,
          reason: result?.reason || 'not_found',
          ...(result?.unreadFrames ? { unreadFrames: result.unreadFrames } : {}),
          ...(result?.uncertainBlankCount > 0 ? { uncertainBlankCount: result.uncertainBlankCount } : {}),
          ...(result?.detail ? { detail: result.detail } : {}),
        };
      }
      let text = result.text || '';
      if (hasSecrets && text) {
        const fieldValue = result.fieldValue === true;
        const fallback = matchedChildFrame ? !matchedChildFrame.scope?.contextId : !scoped.contextId;
        if (fallback || fieldValue) {
          const url = matchedChildFrame ? matchedChildFrame.url : await this.frameUrlForScope(scoped);
          text = scrubSecretText(text, this.storedSecretValuesForTab(tabId, url), { fieldValue });
        }
      }
      if (result.fieldValue === true) text = clipText(text, 80);
      if (result.blocked) return { ok: true, detail: `found "${text}" - blocked by inert content or an open modal dialog, so it is not listed in the next observation` };
      if (!result.listed) return { ok: true, detail: `found "${text}" - scrolled into view` };
      this.cachedSnapshot = null;
      return { ok: true, detail: `found "${text}" - listed in the next observation, tagged (found)` };
    });
  }

  async type(tabId, { ref, text, append = false, press_enter, frameId, sessionId, enterDestination, beforeEnter, sourceAllowed, expectedOrigin }) {
    return this.withSession(tabId, async (target) => {
      if (!ref) return { ok: false, reason: 'missing_ref' };
      const scopedResult = await this.scopeStrict(target, { sessionId, frameId });
      if (!scopedResult.ok) return scopedResult;
      const scoped = scopedResult.scoped;
      const verified = await this.verifyScopedSource(scoped, { sourceAllowed, expectedOrigin });
      if (!verified.ok) return { ok: false, reason: verified.reason };
      ({ text } = await this.resolveSecretInput(scoped, { text }));
      return this.typeInScope(scoped, {
        ref, text, append, pressEnter: press_enter, enterDestination, beforeEnter, sourceAllowed, expectedOrigin, verifiedSource: verified,
      });
    });
  }

  async resolveSecretInput(scoped, fields) {
    const redacted = this.secretVault.redact(fields);
    if (!Object.values(redacted).flat().some((value) => typeof value === 'string' && value.includes('{{secret:'))) return fields;
    if (!scoped.contextId) {
      const frameId = (await this.sendCommand(scoped.target, 'Page.getFrameTree', {}))?.frameTree?.frame?.id;
      if (!frameId) throw new Error('secret_domain_not_allowed');
      const world = await this.sendCommand(scoped.target, 'Page.createIsolatedWorld', { frameId, worldName: 'agy-browser-use' });
      if (!world?.executionContextId) throw new Error('secret_domain_not_allowed');
      scoped.contextId = world.executionContextId;
    }
    scoped.secretInput = true;
    const resolvedNames = new Set();
    const collectSecretNames = (value) => {
      if (typeof value !== 'string') return;
      for (const match of value.matchAll(/\{\{secret:([^{}]+)\}\}/g)) resolvedNames.add(match[1]);
    };
    for (const value of Object.values(redacted)) {
      if (Array.isArray(value)) value.forEach(collectSecretNames);
      else collectSecretNames(value);
    }
    const domainSets = [...resolvedNames]
      .map((name) => this.secretVault.entries.find((entry) => entry.name === name)?.domains || [])
      .filter((domains) => domains.length > 0);
    scoped.secretDomains = domainSets.length
      ? domainSets.reduce((acc, list) => acc.filter((host) => list.includes(host)))
      : [];
    const url = await this.evaluate(scoped.target, 'location.href', { contextId: scoped.contextId });
    let entryHost = '';
    try {
      entryHost = new URL(url).hostname;
    } catch {
      entryHost = '';
    }
    scoped.secretEntryHost = entryHost;
    scoped.secretEntryOrigin = parseSecretOrigin(url);
    return Object.fromEntries(Object.entries(redacted).map(([key, value]) => [
      key,
      Array.isArray(value) ? value.map((item) => this.secretVault.resolve(item, url)) : this.secretVault.resolve(value, url),
    ]));
  }

  storedSecretValuesForTab(tabId, frameUrl = '') {
    const storedSecrets = this.storedSecretsByTab.get(tabId);
    if (!storedSecrets?.size) return [];
    const entries = [];
    const seen = new Set();
    for (const stored of storedSecrets.values()) {
      for (const item of stored.values.values()) {
        const allowedDomains = item.domains?.length ? item.domains : (item.entryHost ? [item.entryHost] : null);
        if (!allowedDomains || !isSecretAllowedForUrl(allowedDomains, frameUrl)) continue;
        const entry = stored.identity ? { value: item.value, ...stored.identity } : { value: item.value };
        const key = JSON.stringify(entry);
        if (seen.has(key)) continue;
        seen.add(key);
        entries.push(entry);
      }
    }
    return entries;
  }

  retainSameOriginStoredSecrets(tabId, frameUrl = '') {
    const storedSecrets = this.storedSecretsByTab.get(tabId);
    if (!storedSecrets?.size) return;
    const navigatedOrigin = parseSecretOrigin(frameUrl);
    if (!navigatedOrigin) {
      this.storedSecretsByTab.delete(tabId);
      return;
    }
    for (const [marker, stored] of storedSecrets) {
      for (const [scopeKey, item] of stored.values) {
        if (!item.entryOrigin || item.entryOrigin !== navigatedOrigin) {
          stored.values.delete(scopeKey);
        }
      }
      if (!stored.values.size) storedSecrets.delete(marker);
    }
    if (!storedSecrets.size) this.storedSecretsByTab.delete(tabId);
  }

  rememberStoredSecrets(storedSecrets, marker, values, identity = null, domains = null, entryHost = '', entryOrigin = '') {
    const normalizedDomains = Array.isArray(domains) ? [...domains] : [];
    const normalizedEntryHost = typeof entryHost === 'string' ? entryHost : '';
    const normalizedEntryOrigin = parseSecretOrigin(entryOrigin);
    for (const value of values || []) {
      if (!value) continue;
      let stored = storedSecrets.get(marker);
      if (!stored) {
        stored = {
          values: new Map(),
          identity: identity || null,
        };
        storedSecrets.set(marker, stored);
      } else if (identity) {
        stored.identity = identity;
      }
      const scopeKey = JSON.stringify([value, normalizedDomains, normalizedEntryHost, normalizedEntryOrigin]);
      stored.values.set(scopeKey, {
        value,
        domains: normalizedDomains,
        entryHost: normalizedEntryHost,
        entryOrigin: normalizedEntryOrigin,
      });
    }
  }

  async typeInScope(scoped, { ref, text, append = false, pressEnter = false, enterDestination, beforeEnter, sourceAllowed, expectedOrigin, verifiedSource }) {
    const verified = verifiedSource || await this.verifyScopedSource(scoped, { sourceAllowed, expectedOrigin });
    if (!verified.ok) return { ok: false, reason: verified.reason };
    const preTypeToken = text ? crypto.randomUUID() : '';
    let focused;
    try {
      focused = await this.evaluate(scoped.target, this.guardDocumentExpression(buildFocusAndSelectScript(ref, append, preTypeToken), verified), { userGesture: true, contextId: scoped.contextId });
    } catch (err) {
      if (err?.isDialogOpened) throw err;
      if (isContextLostError(err)) {
        return { ok: false, reason: 'context_destroyed' };
      }
      throw err;
    }
    if (focused && focused.ok === false) return focused;

    const expectedText = append === true ? (focused?.previousEditorText ?? focused?.previousValue ?? '') + (text || '') : text;
    const replacePlain = !scoped.secretInput && append !== true;
    const secretMarker = scoped.secretInput ? focused?.secretMarker || crypto.randomUUID() : '';
    const tabId = scoped.target.tabId;
    let storedSecrets = this.storedSecretsByTab.get(tabId);
    if (secretMarker && !storedSecrets) {
      storedSecrets = new Map();
      this.storedSecretsByTab.set(tabId, storedSecrets);
    }
    if (secretMarker || (replacePlain && focused?.secretMarker != null)) this.cachedSnapshot = null;
    let detail;
    if (text === '' && append !== true) {
      let deleted = false;
      if (focused?.previousValue && !focused.directValue) {
        if (!await this.verifyScopedInputActive(scoped, verified)) return { ok: false, reason: 'mcp_host_not_allowed' };
        await dispatchKeyPress((params) => this.sendCommand(scoped.target, 'Input.dispatchKeyEvent', params), 'Backspace');
        const settled = await ignoreErrorAsync(() => this.evaluate(scoped.target, buildSettledReadValueScript(ref), { contextId: scoped.contextId }), null);
        deleted = settled === '';
      }
      const cleared = deleted ? { ok: true, value: '' } : focused?.richText || focused?.directValue
        ? await this.evaluate(scoped.target, this.guardDocumentExpression(buildCommitValueScript(ref, '', secretMarker), verified), { userGesture: true, contextId: scoped.contextId })
        : { ok: !focused?.previousValue, value: focused?.previousValue || '' };
      if (!cleared?.ok || cleared.value !== '') return valueFailure(cleared, 'not_cleared');
      let current = null;
      try {
        current = await this.evaluate(scoped.target, this.guardDocumentExpression(buildReadValueScript(ref, replacePlain), verified), { contextId: scoped.contextId });
      } catch {
        return { ok: false, reason: 'not_cleared' };
      }
      if ((replacePlain ? current?.value : current) !== '') return { ok: false, reason: 'not_cleared' };
      if (storedSecrets?.delete(current?.clearedMarker)) this.cachedSnapshot = null;
    } else if (text) {
      const typed = !focused?.directValue;
      if (!typed) {
        const committed = await this.evaluate(scoped.target, this.guardDocumentExpression(buildCommitValueScript(ref, expectedText, secretMarker), verified), { userGesture: true, contextId: scoped.contextId });
        if (secretMarker) this.rememberStoredSecrets(storedSecrets, secretMarker, committed?.storedSecretValues, committed?.secretIdentity || focused?.secretIdentity, scoped.secretDomains, scoped.secretEntryHost, scoped.secretEntryOrigin);
        if (!committed?.ok) return valueFailure(committed, 'not_applied');
      } else {
        if (!await this.verifyScopedInputActive(scoped, verified)) return { ok: false, reason: 'mcp_host_not_allowed' };
        if (append === true && !focused?.richText) {
          await dispatchKeyPress((params) => this.sendCommand(scoped.target, 'Input.dispatchKeyEvent', params), 'End');
        }
        await this.sendCommand(scoped.target, 'Input.insertText', { text });
        if (secretMarker) {
          const normalizedExpectedText = normalizeInputTextForTag(focused?.tagName, expectedText);
          const remembered = normalizedExpectedText === expectedText ? [expectedText] : [normalizedExpectedText, expectedText];
          this.rememberStoredSecrets(storedSecrets, secretMarker, remembered, focused?.secretIdentity, scoped.secretDomains, scoped.secretEntryHost, scoped.secretEntryOrigin);
        }
      }
      await this.evaluate(scoped.target, buildSettledReadValueScript(ref), { contextId: scoped.contextId });
      const expectedIdentity = focused?.secretIdentity
        ? { ...focused.secretIdentity, ...(focused.inputType ? { type: focused.inputType } : {}) }
        : null;
      const check = await ignoreErrorAsync(() => this.evaluate(scoped.target, this.guardDocumentExpression(buildTypedTextCheckScript(ref, expectedText, focused?.previousValue, typed, scoped.secretInput, replacePlain, secretMarker, expectedIdentity, focused?.tagName, preTypeToken), verified), { contextId: scoped.contextId }), null);
      if (secretMarker) this.rememberStoredSecrets(storedSecrets, secretMarker, check?.storedSecretValues, check?.secretIdentity || focused?.secretIdentity, scoped.secretDomains, scoped.secretEntryHost, scoped.secretEntryOrigin);
      if (storedSecrets?.delete(check?.clearedMarker)) this.cachedSnapshot = null;
      detail = check?.detail;
      if (!check?.applied) return valueFailure(check, 'not_applied');
    }

    if (append !== true && focused?.previousValue?.length) {
      detail = [detail, `replaced ${focused.previousValue.length} chars`].filter(Boolean).join('; ');
    }

    if (pressEnter) {
      if (beforeEnter) {
        const ready = await beforeEnter();
        if (!ready?.ok) return ready || { ok: false, reason: 'submit_destination_changed' };
      } else if (enterDestination !== undefined && (typeof enterDestination !== 'string'
        || await this.focusedKeyDestination(tabId, { key: 'Enter' }) !== enterDestination)) {
        return { ok: false, reason: 'submit_destination_changed' };
      }
      await dispatchKeyPress((params) => this.sendCommand(scoped.target, 'Input.dispatchKeyEvent', params), 'Enter');
    }
    return { ok: true, ...(detail ? { detail } : {}) };
  }

  async scroll(tabId, { direction = 'down', amount = 300, ref, frameId, sessionId }) {
    const distance = typeof amount === 'string' && /^\d+$/.test(amount) ? Number(amount) : amount;
    if (!Number.isSafeInteger(distance) || distance < 0) return { ok: false, reason: 'bad_amount' };
    return this.withSession(tabId, async (target) => {
      let deltaX = 0;
      let deltaY = 0;
      switch (String(direction || 'down').toLowerCase()) {
        case 'up':
          deltaY = -distance;
          break;
        case 'left':
          deltaX = -distance;
          break;
        case 'right':
          deltaX = distance;
          break;
        case 'down':
        default:
          deltaY = distance;
          break;
      }
      if (ref) {
        const scopeOptions = { sessionId, frameId };
        const scoped = await this.scopeFor(target, scopeOptions);
        return this.evaluateScoped(target, scopeOptions, buildScrollRefScript(ref, deltaX, deltaY), scoped);
      }
      const scoped = await this.scopeFor(target);
      return this.evaluateScoped(target, {}, buildSmartScrollScript(deltaX, deltaY), scoped);
    });
  }

  async pressKey(tabId, { key, modifiers, beforeInput }) {
    const combo = splitKeyCombo(key);
    const names = [...modifierNames(combo.modifiers), ...modifierNames(modifiers)];
    if (!isKnownKeyName(combo.key)) return { ok: false, reason: 'unknown_key' };
    if (names.some((name) => !MODIFIER_BITS.has(name))) return { ok: false, reason: 'unknown_modifier' };
    return this.withSession(tabId, async (target) => {
      const prepared = await beforeInput?.();
      if (beforeInput && !prepared?.ok) return prepared || { ok: false, reason: 'mcp_host_not_allowed' };
      const inputTarget = prepared?.sessionId ? childTarget(target, prepared.sessionId) : target;
      let blocked;
      await dispatchKeyPress(async (params) => {
        if (beforeInput && params.type === 'keyUp' && params.code === 'Space') {
          const fresh = await beforeInput();
          if (!fresh?.ok || fresh.sessionId !== prepared.sessionId) {
            blocked = fresh?.ok === false ? fresh : { ok: false, reason: 'mcp_host_not_allowed' };
            return;
          }
        }
        await this.sendCommand(inputTarget, 'Input.dispatchKeyEvent', params);
      }, combo.key, modifierBits(names));
      if (blocked) return blocked;
      return { ok: true };
    });
  }

  async hover(tabId, { ref, frameId, sessionId }) {
    return this.withSession(tabId, async (target) => {
      if (!ref) return { ok: false, reason: 'missing_ref' };
      const scopedResult = await this.scopeStrict(target, { sessionId, frameId });
      if (!scopedResult.ok) return scopedResult;
      const scoped = scopedResult.scoped;
      let hit;
      try {
        hit = await this.evaluate(scoped.target, buildHoverScript(ref), { userGesture: true, contextId: scoped.contextId });
      } catch (err) {
        if (err?.isDialogOpened) throw err;
        if (isContextLostError(err)) {
          return { ok: false, reason: 'context_destroyed' };
        }
        throw err;
      }
      if (!hit?.ok) return { ok: false, reason: hit?.reason || 'not_found' };
      const { synthetic, ...result } = hit;
      if (!synthetic && typeof hit.x === 'number') {
        const offset = !scoped.local && frameId && !hit.frameOffsetApplied ? await this.frameOffset(target, frameId) : { x: 0, y: 0 };
        await this.sendCommand(scoped.local ? scoped.target : target, 'Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: hit.x + offset.x,
          y: hit.y + offset.y,
        });
      }
      return result;
    });
  }

  settleLimit(tabId, timeoutMs) {
    return this.slowSettleTabId === tabId ? Math.min(timeoutMs, SETTLE_REPEAT_TIMEOUT_MS) : timeoutMs;
  }

  async waitForSettle(tabId, options = {}) {
    if (this.hasBlockingDialog()) return 'dialog';
    const timeoutMs = clampInt(options.timeoutMs, 50, SETTLE_TIMEOUT_MS, SETTLE_TIMEOUT_MS);
    const quietMs = clampInt(options.quietMs, 20, 1000, 200);
    const since = Number(options.since) || 0;
    return this.withSession(tabId, async (target) => {
      const started = Date.now();
      if (!this.blockingRequestCount({ since, now: started })) this.lastNetAt = started;
      const limit = this.settleLimit(tabId, timeoutMs);
      let probeTimer;
      const hidden = await Promise.race([
        this.isPageHidden(target),
        new Promise((resolve) => { probeTimer = setTimeout(resolve, limit - (Date.now() - started), false); }),
      ]);
      clearTimeout(probeTimer);
      targetGuards.get(target)?.();
      const outcome = hidden
        ? await this.settleHiddenPage(target, { since, quietMs, started, limit })
        : await this.settleVisiblePage(target, { since, quietMs, started, limit });
      if (outcome !== 'dialog') this.slowSettleTabId = outcome === 'timeout' ? tabId : null;
      return outcome;
    });
  }

  async settleVisiblePage(target, { since, quietMs, started, limit }) {
    let dom = 'pending';
    const domDone = this.evaluate(target, buildSettleScript(quietMs, limit)).then(
      (value) => { dom = value; },
      () => { dom = 'skipped'; },
    );
    const pause = () => new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
    while (Date.now() - started < limit) {
      targetGuards.get(target)?.();
      if (this.hasBlockingDialog()) return 'dialog';
      const now = Date.now();
      const inflight = this.blockingRequestCount({ since, now });
      if (dom !== 'pending' && networkIsQuiet({ inflight, lastEventAt: this.lastNetAt, now, quietMs })) {
        return dom === 'timeout' ? 'timeout' : 'quiet';
      }
      await (dom === 'pending' ? Promise.race([domDone, pause()]) : pause());
    }
    return 'timeout';
  }

  async settleHiddenPage(target, { since, quietMs, started, limit }) {
    const deadline = started + limit;
    const token = crypto.randomUUID();
    const watchOptions = { deadline };
    let armed = false;
    let cleanup = false;
    let outcome = 'timeout';
    try {
      try {
        armed = await this.evaluate(target, buildSettleWatchScript(token, deadline), watchOptions) === true;
        cleanup = armed;
      } catch (err) {
        cleanup = Boolean(err?.isCommandTimeout);
      }
      while (Date.now() < deadline) {
        targetGuards.get(target)?.();
        if (this.hasBlockingDialog()) {
          outcome = 'dialog';
          break;
        }
        const now = Date.now();
        const inflight = this.blockingRequestCount({ since, now });
        const networkQuiet = networkIsQuiet({ inflight, lastEventAt: this.lastNetAt, now, quietMs });
        const idle = armed
          ? await this.evaluate(target, buildSettleReadScript(networkQuiet ? quietMs : undefined, token), watchOptions).catch(() => -1)
          : -1;
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        if (this.hasBlockingDialog()) {
          outcome = 'dialog';
          break;
        }
        const domQuiet = !(idle >= 0) || idle >= quietMs;
        if (domQuiet && networkQuiet && networkIsQuiet({ inflight, lastEventAt: this.lastNetAt, now, quietMs })) {
          outcome = 'quiet';
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(remaining, hiddenSettleDelayMs(idle, quietMs))));
      }
    } finally {
      if (cleanup) {
        const remaining = deadline - Date.now();
        const stopped = this.evaluate(target, buildSettleStopScript(token), { timeoutMs: Math.max(1, remaining) }).catch(logIgnored);
        if (remaining > 0) await stopped;
      }
    }
    return outcome === 'quiet' && Date.now() >= deadline ? 'timeout' : outcome;
  }
  hasBlockingDialog() {
    return Boolean(this.pendingDialog);
  }


  async acknowledgeDialog(tabId, accept, promptText) {
    if (!this.session || this.session.tabId !== tabId) {
      return { ok: false, reason: !this.session ? 'no_session' : 'tab_mismatch' };
    }
    targetGuards.get(this.session.target)?.();
    const entry = this.currentPendingDialogEntry();
    const scopeError = this.pendingDialogScopeError(entry);
    if (scopeError) return { ok: false, reason: scopeError };
    const dialog = entry?.dialog || this.pendingDialog;
    const target = entry?.target || this.pendingDialogTarget || this.session.target;
    const params = { accept: accept !== false };
    if (dialog?.type === 'prompt' || promptText) params.promptText = String(promptText || '');
    try {
      await this.sendCommand(target, 'Page.handleJavaScriptDialog', params);
      if (this.pendingDialogs.get(this.dialogTargetKey(target)) === entry) {
        this.clearPendingDialog({ tabId: target.tabId, sessionId: target.sessionId || '' });
      }
      return { ok: true, detail: accept === false ? 'dismissed' : 'accepted' };
    } catch (err) {
      return { ok: false, reason: err?.message || 'dialog_failed' };
    }
  }

  async savePdf(tabId, { landscape, printBackground, filename, maxBytes, signal } = {}) {
    return this.withSession(tabId, async (target) => {
      try {
        signal?.throwIfAborted();
        const printParams = { transferMode: 'ReturnAsStream' };
        if (landscape !== undefined) printParams.landscape = Boolean(landscape);
        if (printBackground !== undefined) printParams.printBackground = Boolean(printBackground);

        const { stream } = await this.sendCommand(target, 'Page.printToPDF', printParams, undefined, { signal }) ?? {};
        if (typeof stream !== 'string' || !stream) return { ok: false, reason: 'pdf_failed' };

        const byteLimit = clampInt(maxBytes, 1, MAX_PDF_BYTES, MAX_PDF_BYTES);
        const chunks = [];
        let byteLength = 0;
        try {
          while (true) {
            const size = Math.min(64 * 1024, byteLimit - byteLength + 1);
            const { data, base64Encoded, eof } = await this.sendCommand(
              target, 'IO.read', { handle: stream, size }, undefined, { signal },
            );
            if (typeof data !== 'string' || (!data && !eof)) return { ok: false, reason: 'pdf_failed' };
            const padding = base64Encoded ? (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0) : 0;
            const sizeInBytes = base64Encoded ? Math.floor(data.length * 3 / 4) - padding : data.length;
            if (sizeInBytes > byteLimit - byteLength) return { ok: false, reason: 'size_limit_exceeded' };
            if (data) {
              const chunk = base64Encoded ? atob(data) : data;
              chunks.push(chunk);
              byteLength += chunk.length;
            }
            if (eof) break;
          }
        } finally {
          void ignoreErrorAsync(() => this.sendCommand(
            target, 'IO.close', { handle: stream }, undefined, { allowDuringDialog: true },
          ));
        }
        signal?.throwIfAborted();
        targetGuards.get(target)?.();
        if (!byteLength) return { ok: false, reason: 'pdf_failed' };

        let targetUrl = '';
        let targetTitle = '';
        if (typeof chrome !== 'undefined' && chrome.tabs?.get && Number.isInteger(tabId)) {
          const tab = await ignoreErrorAsync(() => chrome.tabs.get(tabId), null);
          if (tab) {
            targetUrl = tab.url || '';
            targetTitle = tab.title || '';
          }
        }
        if (!targetUrl) {
          const info = await ignoreErrorAsync(() => this.sendCommand(target, 'Target.getTargetInfo', {}), null);
          targetUrl = info?.targetInfo?.url || '';
          targetTitle = info?.targetInfo?.title || targetTitle;
        }

        signal?.throwIfAborted();
        targetGuards.get(target)?.();
        const pages = countPdfPages(chunks.join(''));
        const bytes = new Uint8Array(byteLength);
        let offset = 0;
        for (const chunk of chunks) {
          for (let i = 0; i < chunk.length; i += 1) bytes[offset++] = chunk.charCodeAt(i);
        }
        const safeName = sanitizePdfFilename(filename, targetTitle);
        const blob = new Blob([bytes], { type: 'application/pdf' });
        if (!saveBlobToFile(blob, safeName)) return { ok: false, reason: 'download_failed' };

        const redactedUrl = redactNetUrl(targetUrl);
        const pageText = pages === 1 ? '1 page' : `${pages} pages`;
        const downloadEntry = {
          guid: `pdf-${Date.now()}`,
          filename: `${safeName} (${pageText})`,
          url: redactedUrl,
          state: 'unconfirmed',
          received: 0,
          total: byteLength,
        };
        this.downloads.push(downloadEntry);
        if (this.downloads.length > 20) this.downloads.shift();

        const detail = [downloadEntry.state, downloadEntry.filename, downloadEntry.url].filter(Boolean).join(' ');
        return { ok: true, detail };
      } catch (err) {
        if (err?.isDialogOpened) throw err;
        return { ok: false, reason: err?.message || 'pdf_failed' };
      }
    });
  }

  async saveDownload(tabId, { content, format, filename, maxBytes, signal } = {}) {
    const assertActive = this.runAssertActive;
    const fmt = String(format || '').trim().toLowerCase();
    const mimeType = DOWNLOAD_MIME_TYPES[fmt];
    if (!mimeType) return { ok: false, reason: 'bad_format' };
    if (typeof content !== 'string') return { ok: false, reason: 'no_source_result' };
    const payload = fmt === 'csv' ? `\uFEFF${content}` : content;
    const byteLength = utf8ByteLength(payload);
    const byteLimit = clampInt(maxBytes, 1, MAX_DOWNLOAD_BYTES, MAX_DOWNLOAD_BYTES);
    if (byteLength > byteLimit) {
      return { ok: false, reason: 'size_limit_exceeded' };
    }
    let targetUrl = '';
    let targetTitle = '';
    if (typeof chrome !== 'undefined' && chrome.tabs?.get && Number.isInteger(tabId)) {
      const tab = await ignoreErrorAsync(() => chrome.tabs.get(tabId), null);
      if (tab) {
        targetUrl = tab.url || '';
        targetTitle = tab.title || '';
      }
    }
    signal?.throwIfAborted();
    assertActive?.();
    const safeName = sanitizeDownloadFilename(filename, fmt, targetTitle);
    const blob = typeof Blob !== 'undefined'
      ? new Blob([payload], { type: mimeType })
      : (typeof Buffer !== 'undefined' ? Buffer.from(payload, 'utf8') : payload);
    if (!saveBlobToFile(blob, safeName)) return { ok: false, reason: 'download_failed' };
    const downloadEntry = {
      guid: `download-${Date.now()}`,
      filename: safeName,
      url: redactNetUrl(targetUrl),
      state: 'unconfirmed',
      received: 0,
      total: byteLength,
    };
    this.downloads.push(downloadEntry);
    if (this.downloads.length > 20) this.downloads.shift();
    const detail = [downloadEntry.state, downloadEntry.filename, downloadEntry.url].filter(Boolean).join(' ');
    return { ok: true, detail };
  }
}
