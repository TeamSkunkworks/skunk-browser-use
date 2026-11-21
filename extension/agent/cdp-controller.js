import { areaLayoutHelpersSource, clearAgyRefs, CLIPPED_ELEMENTS_NOTE, COLLAPSED_ELEMENTS_NOTE, collectCustomElements, composePageTextSource, controlDisabled, CUSTOM_GRID_ROLES, CUSTOM_INTERACTIVE_ROLES, customRoleCountExpression, customRolePagePrelude, describedCustomRole, formatUnreadFrameLabels, FRAME_TEXT_LIMIT, frameTextBlock, getFrameContextScript, getSnapshotScript, INTERACTIVE_QUERY, isNonEmptyFrameDoc, labelHelpersSource, MAX_FRAME_PROBES, PDF_VIEWER_NOTE, pageModalHelpersSource, redactFrameLabel, redactSensitiveBodyText, SECRET_INPUT_ATTRIBUTE, secretFieldIdentity, SRCDOC_FRAME_LABEL, stripPrivateUse, uncheckedBlankFramesNote, unreadFramesNote, viewportGapOf } from './dom-snapshot.js';
import { bytesFromBase64, jpegPixelSize } from './gif-frames.js';
import { ignoreError, ignoreErrorAsync, ignoreErrorSource } from './ignore-error.js';
import { createInteractionScope } from './interaction-scope.js';
import { getPageFingerprintScript, PAGE_FINGERPRINT_SCRIPT } from './page-fingerprint.js';
import { ACTION_RESULT_CAP, capTextOnce, clampInt, clipText, countPdfPages, decodeBase64Pdf, DOWNLOAD_MIME_TYPES, formatSearchDetail, formatToolsDetail, MAX_DOWNLOAD_BYTES, MAX_PDF_BYTES, pageTextCapInline, redactNetUrl, sanitizeDownloadFilename, sanitizePdfFilename, saveBlobToFile, sliceRead, sliceTable, textHelpersSource, utf8ByteLength } from './page-tools.js';
import { MODEL_SCREEN_JPEG_QUALITY, MODEL_SCREEN_MAX_SIDE, modelScreenFrameFits } from './screen-capture.js';
import { createSecretVault, isSecretAllowedForUrl } from '../secret-values.js';

export { PAGE_FINGERPRINT_SCRIPT, redactFrameLabel, redactNetUrl };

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

function sanitizeRef(ref) {
  if (ref === null || ref === undefined) {
    throw new Error('Element ref cannot be null or undefined');
  }
  const str = String(ref).trim();
  if (!/^\d+$/.test(str)) {
    throw new Error(`Invalid element ref: ${ref}`);
  }
  const n = Number(str);
  if (n < 1) {
    throw new Error(`Invalid element ref: ${ref}`);
  }
  return n;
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
const SETTLE_TIMEOUT_MS = 3000;
const SETTLE_REPEAT_TIMEOUT_MS = 1000;
const SETTLE_STALE_REQUEST_MS = 1000;
const SETTLE_REPEAT_LIMIT = 3;
const SETTLE_POLL_MS = 40;
const SETTLE_POLL_MIN_MS = 5;
const UPLOAD_DIRECTORY_WAIT_MS = 5000;
const UPLOAD_DIRECTORY_POLL_MS = 25;
const UPLOAD_DIRECTORY_GUARD_MS = 30000;
const UPLOAD_DIRECTORY_GUARD_KEY = 'agy.uploadDirectoryGuard';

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

function findRefSource(refLiteral) {
  return `
    ${ignoreErrorSource()}
    const sel = '[data-agy-ref="${refLiteral}"]';
    function scanRoot(root) {
      if (!root || typeof root.querySelector !== 'function') return null;
      const direct = root.querySelector(sel);
      if (direct) return direct;
      const hosts = root.querySelectorAll('*');
      for (const node of hosts) {
        if (node.shadowRoot) {
          const inner = scanRoot(node.shadowRoot);
          if (inner) return inner;
        }
      }
      const frames = root.querySelectorAll('iframe, frame');
      for (const frame of frames) {
        const inner = ignoreError(() => frame.contentDocument && scanRoot(frame.contentDocument), null);
        if (inner) return inner;
      }
      return null;
    }
    function findRef() {
      return scanRoot(document);
    }
  `;
}

function frameOffsetSource() {
  return `
    function frameOffsetOf(doc) {
      let x = 0;
      let y = 0;
      let scaleX = 1;
      let scaleY = 1;
      let depth = 0;
      const frames = [];
      let view = doc && doc.defaultView;
      while (view && view.frameElement && depth < 16) {
        const frame = view.frameElement;
        const parentDoc = frame.ownerDocument;
        const parentView = parentDoc && parentDoc.defaultView;
        if (!parentDoc || !parentView) break;
        const box = frame.getBoundingClientRect();
        const style = parentView.getComputedStyle(frame);
        const frameScaleX = frame.offsetWidth > 0 ? box.width / frame.offsetWidth : 1;
        const frameScaleY = frame.offsetHeight > 0 ? box.height / frame.offsetHeight : 1;
        const padX = ((frame.clientLeft || 0) + (parseFloat(style.paddingLeft) || 0)) * frameScaleX;
        const padY = ((frame.clientTop || 0) + (parseFloat(style.paddingTop) || 0)) * frameScaleY;
        const stepX = box.x + padX;
        const stepY = box.y + padY;
        x = stepX + x * frameScaleX;
        y = stepY + y * frameScaleY;
        scaleX *= frameScaleX;
        scaleY *= frameScaleY;
        frames.push({ frame, doc: parentDoc, x: stepX, y: stepY, scaleX: frameScaleX, scaleY: frameScaleY });
        view = parentView;
        depth += 1;
      }
      return { x, y, scaleX, scaleY, depth, frames };
    }
  `;
}

function deepFromPoint(doc, px, py) {
  if (!doc || typeof doc.elementFromPoint !== 'function') return null;
  let node = doc.elementFromPoint(px, py);
  for (let i = 0; node && node.shadowRoot && typeof node.shadowRoot.elementFromPoint === 'function' && i < 8; i++) {
    const inner = node.shadowRoot.elementFromPoint(px, py);
    if (!inner || inner === node) break;
    node = inner;
  }
  return node;
}

function hitOwns(top, el) {
  if (!top || !el) return false;
  if (top === el) return true;
  if (typeof el.contains === 'function' && el.contains(top)) return true;
  let node = top;
  for (let i = 0; node && i < 24; i++) {
    if (node === el) return true;
    if (node.parentElement) {
      node = node.parentElement;
      continue;
    }
    const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
    if (root && root.host && root.host !== node) {
      node = root.host;
      continue;
    }
    break;
  }
  return false;
}

function hitTestSource() {
  return [deepFromPoint, hitOwns].map((fn) => fn.toString()).join('\n');
}

function outsideViewport(view, point) {
  return point.x < 0 || point.y < 0 || point.x >= view.innerWidth || point.y >= view.innerHeight;
}

function dropPointState(doc, target, chain, point) {
  if (outsideViewport(doc.defaultView, point)) return 'out_of_view';
  if (!hitOwns(deepFromPoint(doc, point.x, point.y), target)) return 'covered';
  let x = point.x;
  let y = point.y;
  for (const step of chain) {
    x = step.x + x * step.scaleX;
    y = step.y + y * step.scaleY;
    if (outsideViewport(step.doc.defaultView, { x, y })) return 'out_of_view';
    if (!hitOwns(deepFromPoint(step.doc, x, y), step.frame)) return 'covered';
  }
  return 'ok';
}

function dropAreas(target, view) {
  const box = target.getBoundingClientRect();
  if (box.width > 0 && box.height > 0) return [{ el: target, box }];
  const areas = [];
  for (const el of target.querySelectorAll('*')) {
    if (areas.length >= 20) break;
    const elBox = el.getBoundingClientRect();
    if (elBox.width <= 0 || elBox.height <= 0) continue;
    if (view.getComputedStyle(el).visibility === 'hidden') continue;
    areas.push({ el, box: elBox });
  }
  return areas;
}

function findDropPoint(target, frameOffsetOf) {
  const doc = target.ownerDocument;
  const view = doc.defaultView;
  const style = view.getComputedStyle(target);
  if (style.display === 'none' || style.visibility === 'hidden') return { reason: 'not_visible' };
  let areas = dropAreas(target, view);
  if (areas.length === 0) return { reason: 'not_visible' };
  const first = areas[0].box;
  const center = { x: first.left + first.width / 2, y: first.top + first.height / 2 };
  if (dropPointState(doc, target, frameOffsetOf(doc).frames, center) !== 'ok') {
    try { areas[0].el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
    areas = dropAreas(target, view);
  }
  const chain = frameOffsetOf(doc).frames;
  let sawCovered = false;
  for (const { box } of areas) {
    const left = Math.max(box.left, 0);
    const top = Math.max(box.top, 0);
    const right = Math.min(box.left + box.width, view.innerWidth);
    const bottom = Math.min(box.top + box.height, view.innerHeight);
    if (right <= left || bottom <= top) continue;
    for (const fy of [0.5, 0.25, 0.75, 0.1, 0.9]) {
      for (const fx of [0.5, 0.25, 0.75, 0.1, 0.9]) {
        const point = { x: left + (right - left) * fx, y: top + (bottom - top) * fy };
        const state = dropPointState(doc, target, chain, point);
        if (state === 'ok') return point;
        if (state === 'covered') sawCovered = true;
      }
    }
  }
  return { reason: sawCovered ? 'covered' : 'out_of_view' };
}

function dropAimSource() {
  return [outsideViewport, dropAreas, dropPointState, findDropPoint].map((fn) => fn.toString()).join('\n');
}

function highlightSource(outlineColor = '#8b5cf6', boxShadow = '0 0 10px rgba(139, 92, 246, 0.6)', durationMs = 600) {
  const boxCss = boxShadow ? `el.style.boxShadow = ${JSON.stringify(boxShadow)};` : '';
  return `
    function highlight(el) {
      if (!el) return;
      const key = Symbol.for('agy.highlight');
      const saved = el[key] || (el[key] = { outline: el.style.outline, boxShadow: el.style.boxShadow });
      clearTimeout(saved.timer);
      el.style.outline = '3px solid ${outlineColor}';
      ${boxCss}
      saved.timer = setTimeout(() => {
        el.style.outline = saved.outline;
        el.style.boxShadow = saved.boxShadow;
        delete el[key];
      }, ${durationMs});
    }
  `;
}

function elementShownSource(minSize = 1) {
  return `
    ${ignoreErrorSource()}
    function shown(el) {
      if (!el || !el.getBoundingClientRect) return false;
      const rect = el.getBoundingClientRect();
      if ((rect.width || 0) < ${minSize} || (rect.height || 0) < ${minSize}) return false;
      const style = ignoreError(() => window.getComputedStyle(el), null);
      if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
      return true;
    }
  `;
}

function refOfSource() {
  return `
    function refOf(el) {
      const raw = el && el.getAttribute ? el.getAttribute('data-agy-ref') : '';
      return raw && /^\\d+$/.test(String(raw)) ? Number(raw) : 0;
    }
  `;
}

export function buildResolveAndClickScript(ref, { scroll = true, rejectDisabled = false } = {}) {
  const cleanRef = sanitizeRef(ref);
  const disabledGuard = rejectDisabled
    ? `${controlDisabled.toString()}
    if (controlDisabled(el)) return { ok: false, reason: 'disabled' };`
    : '';
  return `(() => {
    ${areaLayoutHelpersSource()}
    ${findRefSource(cleanRef)}
    ${highlightSource('#8b5cf6', '0 0 12px rgba(139, 92, 246, 0.7)', 700)}
    ${frameOffsetSource()}
    let el = findRef();
    if (!el) return { ok: false, reason: 'not_found' };
    ${disabledGuard}
    const host = imageMapHostOf(el);
    const target = host || el;
    if (${scroll}) ignoreError(() => { target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); });
    highlight(target);
    const rect = (host && areaRectOf(el, host)) || el.getBoundingClientRect();
    const view = el.ownerDocument.defaultView;
    function boxVisible(node, box) {
      if (!box || box.width <= 0 || box.height <= 0) return false;
      const style = ignoreError(() => view.getComputedStyle(node), null);
      return style?.display !== 'none' && style?.visibility !== 'hidden';
    }
    const targetVisible = boxVisible(target, rect);
    const frame = frameOffsetOf(el.ownerDocument);
    let aim = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    function pointOutOfView(px, py, docView) {
      if (px < 0 || py < 0) return true;
      if (docView && typeof docView.innerWidth === 'number' && typeof docView.innerHeight === 'number') {
        return px >= docView.innerWidth || py >= docView.innerHeight;
      }
      return false;
    }
    function pointOutsideViews(point) {
      if (pointOutOfView(point.x, point.y, view)) return true;
      let px = point.x;
      let py = point.y;
      for (const step of frame.frames) {
        px = step.x + px * step.scaleX;
        py = step.y + py * step.scaleY;
        if (pointOutOfView(px, py, step.doc && step.doc.defaultView)) return true;
      }
      return false;
    }
    function outOfView(point) {
      if (${scroll}) return false;
      return pointOutsideViews(point);
    }
    if (targetVisible && outOfView(aim)) return { ok: false, reason: 'out_of_view' };
    ${hitTestSource()}
    function slottedHitOwns(top, el, point) {
      const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
      if (!root || !root.host || typeof root.elementsFromPoint !== 'function') return false;
      if (!hitOwns(top, root.host)) return false;
      return hitOwns(root.elementsFromPoint(point.x, point.y)[0], el);
    }
    function findLabels(input, predicate) {
      const labels = input.labels ? Array.from(input.labels) : [];
      return labels.filter((label) => boxVisible(label, label.getBoundingClientRect()) && (!predicate || predicate(label)));
    }
    function clickPointOf(point) {
      return {
        x: Math.round(point.x * frame.scaleX + frame.x),
        y: Math.round(point.y * frame.scaleY + frame.y),
        frameOffsetApplied: frame.depth > 0,
      };
    }
    function aimPoint() {
      return clickPointOf(aim);
    }
    function localHitPoint(point) {
      const top = clickPointOf(point);
      return {
        x: frame.scaleX ? (top.x - frame.x) / frame.scaleX : point.x,
        y: frame.scaleY ? (top.y - frame.y) / frame.scaleY : point.y,
      };
    }
    const coverable = el.ownerDocument === document || Boolean(el.ownerDocument && el.ownerDocument.elementFromPoint);
    function ancestorsClearAt(p) {
      let px = p.x;
      let py = p.y;
      for (const step of frame.frames) {
        px = step.x + px * step.scaleX;
        py = step.y + py * step.scaleY;
        if (!step.doc || typeof step.doc.elementFromPoint !== 'function') continue;
        if (pointOutOfView(px, py, step.doc.defaultView)) return { ok: false, outOfView: true };
        const ancestorHit = deepFromPoint(step.doc, px, py);
        if (!ancestorHit) return { ok: false, outOfView: true };
        if (!hitOwns(ancestorHit, step.frame)) return { ok: false, outOfView: false };
      }
      return { ok: true, outOfView: false };
    }
    function hitsTargetAt(point) {
      const p = localHitPoint(point);
      const hit = deepFromPoint(el.ownerDocument, p.x, p.y);
      const localOk = hitOwns(hit, el) || (host && hitOwns(hit, host)) || slottedHitOwns(hit, target, p);
      if (!localOk) return { localHit: hit, localOk: false, ok: false, outOfView: false };
      const ancestor = ancestorsClearAt(p);
      if (!ancestor.ok) return { localHit: hit, localOk: true, ok: false, outOfView: ancestor.outOfView };
      return { localHit: hit, localOk: true, ok: true, outOfView: false };
    }
    function findUncoveredPoint() {
      const hasView = view && typeof view.innerWidth === 'number' && typeof view.innerHeight === 'number';
      const left = hasView ? Math.max(rect.x, 0) : rect.x;
      const right = hasView ? Math.min(rect.x + rect.width, view.innerWidth) : rect.x + rect.width;
      const topY = hasView ? Math.max(rect.y, 0) : rect.y;
      const bottomY = hasView ? Math.min(rect.y + rect.height, view.innerHeight) : rect.y + rect.height;
      const w = right - left;
      const h = bottomY - topY;
      if (w <= 0 || h <= 0) return { point: null, outOfView: true };
      const xs = [];
      const ys = [];
      function collect(start, len, list) {
        const edge = Math.min(1, len / 4);
        const pad = Math.min(3, len / 4);
        const raw = [
          start + len * 0.5,
          start + len * 0.25,
          start + len * 0.75,
          start + len * 0.1,
          start + len * 0.9,
          start + pad,
          start + len - pad,
          start + edge,
          start + len - edge,
          Math.ceil(start),
          Math.floor(start + len - 1e-6),
        ];
        for (const v of raw) {
          const rounded = Math.round(v);
          if (rounded >= start && rounded < start + len && !list.includes(rounded)) list.push(rounded);
        }
        if (list.length === 0) list.push(Math.round(start + len / 2));
      }
      collect(left, w, xs);
      collect(topY, h, ys);
      let anyInView = !hitOutOfView && !pointOutsideViews(aim);
      const seen = new Set();
      function tryPoint(x, y) {
        if (x === aim.x && y === aim.y) return null;
        const key = x + ',' + y;
        if (seen.has(key)) return null;
        seen.add(key);
        const pt = { x, y };
        const hitResult = hitsTargetAt(pt);
        if (hitResult.ok) return { point: pt, outOfView: false };
        if (!hitResult.outOfView && !pointOutsideViews(pt)) anyInView = true;
        return null;
      }
      for (const y of ys) {
        for (const x of xs) {
          const found = tryPoint(x, y);
          if (found) return found;
        }
      }
      const maxScanProbes = 240;
      let scanProbes = 0;
      function scanPoint(x, y) {
        if ((x === aim.x && y === aim.y) || seen.has(x + ',' + y)) return null;
        scanProbes++;
        return tryPoint(x, y);
      }
      const stepY = Math.max(2, Math.ceil(h / 80));
      const stepX = Math.max(2, Math.ceil(w / 80));
      const scanXs = xs.slice(0, 3);
      const scanYs = ys.slice(0, 3);
      const scanStartX = Math.ceil(left);
      const scanStartY = Math.ceil(topY);
      const maxCols = Math.max(scanXs.length, scanYs.length);
      for (let i = 0; i < maxCols && scanProbes < maxScanProbes; i++) {
        if (i < scanXs.length) {
          const x = scanXs[i];
          for (let y = scanStartY; y < bottomY && scanProbes < maxScanProbes; y += stepY) {
            const found = scanPoint(x, y);
            if (found) return found;
          }
        }
        if (i < scanYs.length && scanProbes < maxScanProbes) {
          const y = scanYs[i];
          for (let x = scanStartX; x < right && scanProbes < maxScanProbes; x += stepX) {
            const found = scanPoint(x, y);
            if (found) return found;
          }
        }
      }
      return { point: null, outOfView: !anyInView };
    }
    function resolveLabelAim(label) {
      if (!targetVisible && ${scroll}) {
        ignoreError(() => { label.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); });
      }
      const box = label.getBoundingClientRect();
      if (!boxVisible(label, box)) return { ok: false, reason: 'not_visible' };
      const labelAim = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      if (outOfView(labelAim)) return { ok: false, reason: 'out_of_view' };
      if (coverable) {
        const labelHit = localHitPoint(labelAim);
        const labelLocalOk = hitOwns(deepFromPoint(el.ownerDocument, labelHit.x, labelHit.y), label);
        const labelAncestor = labelLocalOk ? ancestorsClearAt(labelHit) : { ok: false, outOfView: false };
        if (!labelLocalOk || !labelAncestor.ok) {
          if (labelAncestor.outOfView && !${scroll}) return { ok: false, reason: 'out_of_view' };
          return { ok: false, reason: 'covered' };
        }
      }
      return { ok: true, point: labelAim };
    }
    const { localHit, localOk, ok: hitTarget, outOfView: hitOutOfView } = hitsTargetAt(aim);
    if (!hitTarget && (!targetVisible || coverable)) {
      if (targetVisible && hitOutOfView && !${scroll}) return { ok: false, reason: 'out_of_view' };
      const tag = (el.tagName || '').toUpperCase();
      const type = (el.getAttribute('type') || '').toLowerCase();
      const role = (el.getAttribute('role') || '').trim().toLowerCase().split(/\\s+/)[0];
      const positionDependent = Boolean(host)
        || tag === 'CANVAS'
        || tag === 'SELECT'
        || tag === 'TEXTAREA'
        || tag === 'AREA'
        || (tag === 'INPUT' && type === 'range');
      const skipLabelRoute = tag === 'SELECT' || (tag === 'INPUT' && type === 'range');
      const useLabel = !targetVisible || !skipLabelRoute;
      const labelCandidates = useLabel
        ? (targetVisible
          ? (coverable ? findLabels(el, (candidate) => localOk || hitOwns(localHit, candidate)) : [])
          : findLabels(el))
        : [];
      let labelResult = null;
      for (const candidate of labelCandidates) {
        labelResult = resolveLabelAim(candidate);
        if (labelResult.ok || labelResult.reason !== 'covered') break;
      }
      if (labelResult && labelResult.ok) {
        aim = labelResult.point;
      } else {
        if (!targetVisible) return labelResult || { ok: false, reason: 'not_visible' };
        if (labelResult && labelResult.reason !== 'covered') return labelResult;
        const allowUncovered = !positionDependent && (
          tag === 'BUTTON'
          || (tag === 'A' && el.hasAttribute('href'))
          || tag === 'SUMMARY'
          || (tag === 'INPUT' && ['button', 'submit', 'reset', 'checkbox', 'radio'].includes(type))
          || ['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option'].includes(role)
        );
        const uncoveredResult = allowUncovered
          ? findUncoveredPoint()
          : { point: null, outOfView: hitOutOfView || pointOutsideViews(aim) };
        if (uncoveredResult.point) {
          aim = uncoveredResult.point;
        } else {
          if (uncoveredResult.outOfView) return { ok: false, reason: 'out_of_view' };
          const toggle = tag === 'INPUT' && (type === 'checkbox' || type === 'radio');
          const unlabeled = toggle && !(el.labels && el.labels.length);
          return { ok: false, reason: unlabeled ? 'covered_by_label_missing' : 'covered', ...aimPoint() };
        }
      }
    }
    ignoreError(() => el.focus({ preventScroll: ${!scroll} }));
    return { ok: true, ...aimPoint() };
  })()`;
}

export function buildFocusAndSelectScript(ref, append = false, preTypeToken = '') {
  const cleanRef = sanitizeRef(ref);
  const preTypeTokenJson = JSON.stringify(preTypeToken || '');
  return `(() => {
    ${findRefSource(cleanRef)}
    ${highlightSource('#6366f1', '0 0 10px rgba(99, 102, 241, 0.6)', 700)}
    ${secretFieldIdentity.toString()}
    const el = findRef();
    if (!el) return { ok: false, reason: 'not_found' };
    if (el.readOnly || el.matches(':disabled')) return { ok: false, reason: 'not_editable' };
    highlight(el);
    ignoreError(() => { el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); });
    el.focus();
    if (el.getRootNode().activeElement !== el) return { ok: false, reason: 'not_focusable' };
    const previousValue = 'value' in el ? String(el.value || '') : (el.textContent || '');
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      if (${append === true}) ignoreError(() => el.setSelectionRange(previousValue.length, previousValue.length));
      else if (typeof el.select === 'function') el.select();
    } else if (el.isContentEditable) {
      const r = el.ownerDocument.createRange();
      r.selectNodeContents(el);
      const s = el.ownerDocument.defaultView.getSelection();
      if (s) {
        s.removeAllRanges();
        s.addRange(r);
        if (${append === true}) s.collapseToEnd();
      }
    }
    const preTypeToken = ${preTypeTokenJson};
    if (preTypeToken) {
      const storeKey = Symbol.for('agy.preTypeEditables');
      const store = globalThis[storeKey] || (globalThis[storeKey] = new Map());
      if (store.size > 16) store.clear();
      const existing = new WeakSet();
      const recordExisting = (root) => {
        if (!root || typeof root.querySelectorAll !== 'function') return;
        for (const node of root.querySelectorAll(el.tagName)) existing.add(node);
        for (const node of root.querySelectorAll('*')) {
          if (node.shadowRoot) recordExisting(node.shadowRoot);
        }
        for (const frame of root.querySelectorAll('iframe, frame')) {
          ignoreError(() => frame.contentDocument && recordExisting(frame.contentDocument), null);
        }
      };
      recordExisting(document);
      store.set(preTypeToken, existing);
    }
    return { ok: true, previousValue, tagName: el.tagName, inputType: el.tagName === 'INPUT' ? String(el.type || '').toLowerCase() : '', secretMarker: el.getAttribute(${JSON.stringify(SECRET_INPUT_ATTRIBUTE)}), secretIdentity: secretFieldIdentity(el), directValue: el.tagName === 'INPUT' && ['date', 'datetime-local', 'month', 'week', 'time', 'color', 'range'].includes(el.type), richText: el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA' && !!el.isContentEditable };
  })()`;
}

function normalizeInputTextForTag(tagName, text) {
  if (tagName === 'INPUT') return text.replace(/(?:\r\n|\r|\n)+$/, '').replace(/\r\n|\r|\n/g, ' ');
  if (tagName === 'TEXTAREA') return text.replace(/\r\n|\r/g, '\n');
  return text;
}

function expectedStoredValueSource() {
  return `${normalizeInputTextForTag.toString()}
    function normalizeInputText(el, text) {
      return normalizeInputTextForTag(el.tagName, text);
    }
    function clipInputText(el, text) {
      const normalized = normalizeInputText(el, text);
      return el.maxLength >= 0 ? clipText(normalized, el.maxLength) : normalized;
    }
    function expectedStoredValue(el, text, typed = false) {
      if (!(el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') || el.type === 'file') return text;
      const clipped = typed ? clipInputText(el, text) : (el.maxLength >= 0 ? clipText(text, el.maxLength) : text);
      const probe = document.createElement(el.tagName.toLowerCase());
      if (el.tagName === 'INPUT') {
        probe.type = el.type;
        for (const name of ['min', 'max', 'step', 'multiple']) {
          if (el.hasAttribute(name)) probe.setAttribute(name, el.getAttribute(name));
        }
      }
      probe.value = clipped;
      return probe.value === '' && clipped !== '' ? null : probe.value;
    }
    function matchesStoredValue(el, text, value, typed = false) {
      const expected = expectedStoredValue(el, text, typed);
      return expected !== null && (value === expected || (typed && value === clipInputText(el, text)));
    }`;
}

function shownValueSource(secretInput) {
  return `${labelHelpersSource()}
    function shownValue(el, value) {
      if (${Boolean(secretInput)}) return value ? '(filled, ' + value.length + ' chars)' : '';
      const flags = sensitiveValueFlags(el, accessibleName(el, el.getAttribute('aria-label') || ''));
      return isSensitiveValue(flags) ? maskSensitiveText(value) : value;
    }`;
}

function setTextValueSource(secretMarker) {
  return `${shownValueSource(secretMarker)}
    ${expectedStoredValueSource()}
    function setElementTextValue(el, text) {
      if (el.readOnly || el.matches(':disabled')) return false;
      if (!el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, composed: true, cancelable: true, data: text, inputType: text ? 'insertText' : 'deleteContentBackward' }))) return false;
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
        text = el.maxLength >= 0 ? clipText(text, el.maxLength) : text;
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const desc = Object.getOwnPropertyDescriptor(proto, 'value');
        if (desc && desc.set) desc.set.call(el, text);
        else el.value = text;
      } else if (el.isContentEditable) {
        el.textContent = text;
      } else {
        return false;
      }
      if (secretMarker) {
        el.setAttribute(SECRET_INPUT_ATTRIBUTE, secretMarker);
        writtenValue = readValue();
      }
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }
  `;
}

export function buildCommitValueScript(ref, text, secretMarker = '') {
  const cleanRef = sanitizeRef(ref);
  const textJson = JSON.stringify(text ?? '');
  return `(async () => {
    ${findRefSource(cleanRef)}
    ${setTextValueSource(secretMarker)}
    const el = findRef();
    if (!el) return { ok: false, reason: 'not_found' };
    const text = ${textJson};
    const secretMarker = ${JSON.stringify(secretMarker)};
    let writtenValue;
    const readValue = () => ('value' in el ? el.value : (el.textContent || ''));
    const secretResult = (value) => writtenValue === undefined ? {} : { storedSecretValues: [writtenValue, value], secretIdentity: secretFieldIdentity(el) };
    const rejected = () => {
      const value = readValue();
      return { ok: false, reason: 'value_rejected', value: shownValue(el, value), ...secretResult(value) };
    };
    if (expectedStoredValue(el, text) === null) return rejected();
    if (!setElementTextValue(el, text)) {
      return { ok: false, reason: 'not_editable' };
    }
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 200);
      requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); resolve(); }));
    });
    const value = readValue();
    if (!matchesStoredValue(el, text, value)) return rejected();
    return { ok: true, value: ${secretMarker ? 'shownValue(el, value)' : 'value'}, ...secretResult(value) };
  })()`;
}

export function buildFormInputScript(ref, text, option, checked) {
  const cleanRef = sanitizeRef(ref);
  const textJson = JSON.stringify(text ?? '');
  const optionJson = JSON.stringify(option ?? null);
  const checkedJson = typeof checked === 'boolean' ? String(checked) : 'null';
  return `(() => {
    ${findRefSource(cleanRef)}
    const el = findRef();
    if (!el) return { ok: false, reason: 'not_found' };
    const text = ${textJson};
    const option = ${optionJson};
    const checked = ${checkedJson};
    ignoreError(() => { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); });
    ignoreError(() => el.focus());
    const nextFrame = () => new Promise((resolve) => {
      const timer = setTimeout(resolve, 100);
      requestAnimationFrame(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (type === 'checkbox' || type === 'radio') {
      if (typeof checked !== 'boolean') return { ok: false, reason: 'needs_checked' };
      if (el.checked === checked) return { ok: true, checked: !!el.checked };
      el.click();
      return nextFrame().then(nextFrame).then(() => (
        el.checked === checked ? { ok: true, checked: !!el.checked } : { ok: false, reason: 'not_applied' }
      ));
    }
    if (el.tagName === 'SELECT') {
      if (el.matches(':disabled')) return { ok: false, reason: 'not_editable' };
      const wants = Array.isArray(option) ? option : [String(option ?? text ?? '')];
      if (!wants.every((item) => typeof item === 'string')) return { ok: false, reason: 'invalid_option' };
      if (!el.multiple && wants.length !== 1) return { ok: false, reason: 'needs_multiple' };
      const opts = Array.from(el.options || []);
      const optionDisabled = (item) => item.disabled || Boolean(item.closest('optgroup')?.disabled);
      const selected = new Set();
      for (const want of wants) {
        const matching = opts.filter((item) => item.value === want || item.label === want || item.text === want);
        if (!matching.length) {
          const query = want.trim().toLowerCase();
          const ranked = opts.map((item, index) => {
            const terms = [item.label, item.text, item.value].map((part) => String(part || '').toLowerCase());
            const rank = query && terms.some((part) => part.includes(query)) ? 0
              : query && terms.some((part) => part.startsWith(query[0])) ? 1 : 2;
            return { item, index, rank };
          }).filter(({ item, rank }) => rank < 2 && !optionDisabled(item)).sort((a, b) => a.rank - b.rank || a.index - b.index);
          return { ok: false, reason: 'option_not_found', detail: {
            input: want,
            candidates: ranked.slice(0, 8).map(({ item }) => ({ label: item.label || item.text, value: item.value })),
          } };
        }
        const match = matching.find((item) => !optionDisabled(item));
        if (!match) {
          return { ok: false, reason: 'option_disabled', detail: { input: want, value: matching[0].value } };
        }
        selected.add(match);
      }
      if (el.multiple) {
        for (const item of opts) item.selected = selected.has(item);
      } else {
        selected.values().next().value.selected = true;
      }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      const selectedItems = Array.from(selected);
      return nextFrame().then(nextFrame).then(() => {
        if (el.isConnected === false) return { ok: false, reason: 'not_applied' };
        const current = el.selectedOptions
          ? Array.from(el.selectedOptions)
          : Array.from(el.options || []).filter((item) => item.selected);
        const applied = current.length === selected.size && (
          selectedItems.every((item) => item.isConnected !== false)
            ? current.every((item) => selected.has(item))
            : selectedItems.every((item) => current.some((cur) => cur.value === item.value && (cur.label === item.label || cur.text === item.text)))
        );
        if (!applied) return { ok: false, reason: 'not_applied' };
        return el.multiple
          ? { ok: true, detail: 'values=' + JSON.stringify(current.map((item) => item.value)) }
          : { ok: true, value: el.value };
      });
    }
    if (el.isContentEditable || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      if (el.readOnly || el.matches(':disabled')) return { ok: false, reason: 'not_editable' };
      return { ok: true, editable: true };
    }
    return { ok: false, reason: 'not_editable' };
  })()`;
}

export function buildFindScript(query, storedSecretValues = []) {
  const needle = JSON.stringify(clipText(String(query || ''), 200));
  return `(() => {
    ${ignoreErrorSource()}
    ${labelHelpersSource(storedSecretValues)}
    const needle = ${needle}.replace(/\\s+/g, ' ').trim().toLowerCase();
    if (!needle) return { ok: false, reason: 'empty' };
    const SKIPPED_TEXT_PARENTS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'CANVAS', 'VIDEO', 'AUDIO', 'IFRAME']);
    function textHolderVisible(el) {
      if (typeof el.checkVisibility !== 'function') return true;
      try { return el.checkVisibility({ visibilityProperty: true, checkVisibilityCSS: true, checkOpacity: true }); } catch (e) { return true; }
    }
    function collectTextHolders(root, texts) {
      const doc = root.ownerDocument || document;
      if (!doc || typeof doc.createTreeWalker !== 'function') return;
      let walker = null;
      walker = ignoreError(() => doc.createTreeWalker(root, 4), null);
      while (walker) {
        const node = walker.nextNode();
        if (!node) break;
        const holder = node.parentElement || (node.parentNode && node.parentNode.host) || null;
        if (!holder || SKIPPED_TEXT_PARENTS.has(holder.tagName)) continue;
        if (isSensitiveValueControl(holder) || hasInheritedSensitiveAncestor(holder)) continue;
        if (String(node.data || '').length < needle.length) continue;
        const text = maskSensitivePlainText(String(node.data || '').replace(/\\s+/g, ' '));
        const at = text.toLowerCase().indexOf(needle);
        if (at >= 0) { const from = Math.max(0, at - 20); const low = text.charCodeAt(from); const start = from > 0 && low >= 0xDC00 && low <= 0xDFFF ? from - 1 : from; texts.push({ holder, slot: node.assignedSlot || null, text: text.slice(start) }); }
      }
    }
    function walk(root, acc, texts) {
      if (!root || typeof root.querySelectorAll !== 'function') return;
      let nodes = [];
      nodes = ignoreError(() => Array.from(root.querySelectorAll('a,area,button,input,textarea,select,h1,h2,h3,h4,p,li,label,[role],[data-agy-ref]')), []);
      for (const el of nodes) acc.push(el);
      collectTextHolders(root, texts);
      let hosts = [];
      hosts = ignoreError(() => Array.from(root.querySelectorAll('*')), []);
      for (const host of hosts) if (host.shadowRoot) walk(host.shadowRoot, acc, texts);
    }
    function clean(value) {
      return String(value || '').replace(/\\s+/g, ' ').trim();
    }
    function attrOf(el, name) {
      return (el && typeof el.getAttribute === 'function' && el.getAttribute(name)) || '';
    }
    function listable(el) {
      if (!ignoreError(() => el.matches(${JSON.stringify(INTERACTIVE_QUERY)}), false)) return false;
      const box = elementRectOf(el);
      return box.width > 0 && box.height > 0;
    }
    function computedNameOf(el, embeddedValues = true) {
      if (!listable(el)) return '';
      return ignoreError(() => accessibleName(el, attrOf(el, 'aria-label'), embeddedValues), '');
    }
    function isSensitive(el) {
      if (!el) return false;
      if (isSensitiveValueControl(el) || hasInheritedSensitiveAncestor(el)) return true;
      const flags = sensitiveValueFlags(el, computedNameOf(el, false));
      return isSensitiveValue(flags) || attrOf(el, 'type').toLowerCase() === 'password';
    }
    const sensitiveDescendantCache = new WeakMap();
    function hasSensitiveDescendant(root) {
      if (!root || typeof root !== 'object') return false;
      if (sensitiveDescendantCache.has(root)) return sensitiveDescendantCache.get(root);
      let found = false;
      const stack = Array.from(childNodesOf(root) || []);
      while (stack.length) {
        const node = stack.pop();
        if (!node || node.nodeType !== 1) continue;
        if (isSensitiveValueControl(node)) {
          found = true;
          break;
        }
        for (const child of childNodesOf(node) || []) stack.push(child);
      }
      sensitiveDescendantCache.set(root, found);
      return found;
    }
    function safeContainerText(node) {
      if (!node) return '';
      if (node.nodeType === 3) return node.textContent || '';
      if (node.nodeType !== 1 || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/i.test(node.tagName || '') || isSensitiveValueControl(node)) return '';
      return Array.from(childNodesOf(node) || [], safeContainerText).join(' ');
    }
    function fieldsOf(el, { maskSensitive = false, includeValue = true } = {}) {
      if (!el) return [];
      const val = String(el.value || '');
      const base = [
        attrOf(el, 'aria-label'),
        attrOf(el, 'placeholder'),
        attrOf(el, 'title'),
        attrOf(el, 'alt'),
        computedNameOf(el),
      ];
      if (isSensitive(el)) {
        if (!includeValue) return base;
        const rawText = clean(el.innerText || el.textContent || '');
        return [...base, maskSensitive ? maskSensitiveText(val || rawText) : (val || rawText)];
      }
      if (hasSensitiveDescendant(el)) {
        const safeText = maskSensitivePlainText(clean(safeContainerText(el)));
        return [...base, safeText, val];
      }
      return [
        ...base,
        maskSensitivePlainText(el.innerText || ''),
        maskSensitivePlainText(el.textContent || ''),
        val,
      ];
    }
    function blobOf(el) {
      return fieldsOf(el, { includeValue: false }).join(' ').replace(/\\s+/g, ' ').toLowerCase();
    }
    const blockedBy = (${createInteractionScope.toString()})();
    ${refOfSource()}
    function parentOrHost(node) {
      if (node.parentElement) return node.parentElement;
      const root = node.getRootNode && node.getRootNode();
      return root && root.host ? root.host : null;
    }
    function closestControlOrSelf(el) {
      for (let node = el; node; node = parentOrHost(node)) {
        if (refOf(node)) return node;
      }
      for (let node = el; node; node = parentOrHost(node)) {
        if (listable(node)) return node;
      }
      return el;
    }
    const acc = [];
    const texts = [];
    walk(document, acc, texts);
    const matches = [];
    for (const el of acc) {
      if (blobOf(el).includes(needle)) matches.push(el);
    }
    const matched = new Set(matches);
    const labels = new Map();
    for (const { holder, slot, text } of texts) {
      const slotted = slot ? closestControlOrSelf(slot) : null;
      const target = slotted && slotted !== slot ? slotted : closestControlOrSelf(holder);
      if (matched.has(target) || !textHolderVisible(holder)) continue;
      matched.add(target);
      matches.push(target);
      labels.set(target, text);
    }
    if (!matches.length) return { ok: false, reason: 'not_found' };
    const actionable = matches.filter((el) => listable(el));
    const scoped = actionable.length ? actionable : matches;
    function isExactMatch(el) {
      return [labels.get(el), ...fieldsOf(el, { includeValue: false })].some((field) => clean(field).toLowerCase() === needle);
    }
    const exact = scoped.filter(isExactMatch);
    const preferred = exact.length ? exact : scoped;
    const withRef = preferred.filter((el) => refOf(el));
    const pool = withRef.length ? withRef : preferred;
    const containers = new Set();
    for (const el of pool) {
      for (let node = parentOrHost(el); node && !containers.has(node); node = parentOrHost(node)) containers.add(node);
    }
    const leaves = pool.filter((el) => !containers.has(el));
    const el = leaves[0] || pool[0];
    const host = imageMapHostOf(el);
    ignoreError(() => { (host || el).scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); });
    const interactive = listable(el);
    const blocked = interactive && (host ? (blockedBy(host) !== '' || blockedBy(el) === 'inert') : blockedBy(el) !== '');
    const listed = interactive && !blocked;
    if (listed) el.setAttribute('data-agy-found', '1');
    const candidates = [
      labels.get(el),
      ...fieldsOf(el, { maskSensitive: true }),
    ].map(clean).filter(Boolean);
    const label = candidates.find((item) => item.toLowerCase().includes(needle)) || candidates[0] || '';
    return { ok: true, listed, blocked, text: clipText(label, 80) };
  })()`;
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

function withTimeBudget(task, ms) {
  if (!ms) return task;
  let timer = null;
  return Promise.race([
    task,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('frame_timeout')), ms);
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

export function formatConsoleRow(row) {
  const level = String(row?.level || 'log').replace(/[\r\n]+/g, ' ');
  const text = String(row?.text || '').replace(/[\r\n]+/g, ' ');
  return `${level}: ${text}`;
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

function formatConsoleStack(stackTrace, budget = CONSOLE_LINE_LIMIT) {
  const frames = stackTrace?.callFrames;
  if (!Array.isArray(frames) || frames.length === 0) return '';
  const shown = [];
  let used = 0;
  const maxFrames = Math.min(frames.length, CONSOLE_STACK_LIMIT);
  for (let i = 0; i < maxFrames; i += 1) {
    const frame = frames[i];
    const fn = clipText(String(frame?.functionName || '(anonymous)').replace(/[\r\n]+/g, ' '), CONSOLE_STACK_FN_LIMIT);
    const url = frame?.url ? clipText(redactNetUrl(frame.url), CONSOLE_STACK_URL_LIMIT) : '<anonymous>';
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

export function buildReadTextScript(ref, storedSecretValues = []) {
  if (ref) {
    const cleanRef = sanitizeRef(ref);
    return `(() => {
      ${labelHelpersSource(storedSecretValues)}
      ${findRefSource(cleanRef)}
      const el = findRef();
      if (!el) return { ok: false, reason: 'not_found' };
      const tag = String(el.tagName || '').toUpperCase();
      const flags = sensitiveValueFlags(el, accessibleName(el, el.getAttribute('aria-label') || ''));
      const sensitive = isSensitiveValue(flags) || hasInheritedSensitiveAncestor(el);
      const needsTraversal = Boolean(el.shadowRoot) || Array.from(el.querySelectorAll?.('*') || [])
        .some((node) => node.shadowRoot || isSensitiveValueControl(node));
      function shadowAwareText(node, parentShown = true) {
        if (node.nodeType === 3) return parentShown ? (node.textContent || '') : '';
        if (node.nodeType !== 1 || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/i.test(node.tagName || '')) return '';
        if (node !== el && (/^(SELECT|DATALIST|OPTION|INPUT)$/i.test(node.tagName || '') || isSensitiveValueControl(node))) return '';
        const style = getComputedStyle(node);
        if (style.display === 'none' || style.contentVisibility === 'hidden') return '';
        const shown = style.visibility === 'visible';
        if (node.tagName === 'BR') return shown ? '\\n' : '';
        const block = shown && !['inline', 'contents', 'inline-block'].includes(style.display);
        let children = node.childNodes;
        if (node.shadowRoot) {
          children = node.shadowRoot.childNodes;
        } else if (node.tagName === 'SLOT' && typeof node.assignedNodes === 'function') {
          const assigned = node.assignedNodes({ flatten: true });
          if (assigned.length) children = assigned;
        }
        if (node.tagName === 'DETAILS' && !node.open) {
          const summary = Array.from(node.children).find((child) => child.tagName === 'SUMMARY');
          children = summary ? [summary] : [];
        }
        return (block ? '\\n' : '') + Array.from(children, (child) => shadowAwareText(child, shown)).join('') + (block ? '\\n' : '');
      }
      function selectText(selectEl, keepRaw = false) {
        if (!selectEl.selectedOptions) {
          const val = selectEl.value == null ? '' : String(selectEl.value);
          return keepRaw ? val : maskSelectValue(val);
        }
        return Array.from(selectEl.selectedOptions, (opt) => {
          const label = String(opt.label || opt.text || opt.textContent || '').trim();
          const val = opt.value == null ? '' : String(opt.value);
          if (keepRaw) {
            if (label && val && val !== label) return label + ' (value=' + val + ')';
            return label || val;
          }
          const maskedLabel = maskSelectOptionLabel(label);
          if (maskedLabel !== label) return maskedLabel;
          const maskedVal = maskSelectValue(val);
          if (label && val && val !== label) return label + ' (value=' + maskedVal + ')';
          return label || maskedVal;
        }).filter(Boolean).join(', ');
      }
      const text = String(tag === 'SELECT'
        ? selectText(el, sensitive)
        : (tag === 'INPUT' || tag === 'TEXTAREA')
          ? (el.value == null ? '' : el.value)
          : (needsTraversal
            ? shadowAwareText(el).split('\\n').map((line) => line.replace(/\\s+/g, ' ').trim()).filter(Boolean).join('\\n')
            : (el.innerText || el.textContent || '')));
      if (sensitive) {
        return { ok: true, text: text ? ('(filled, ' + text.length + ' chars)') : '', source: 'ref ${cleanRef}' };
      }
      const masked = (tag === 'INPUT' || tag === 'TEXTAREA') ? text : maskSensitivePlainText(text);
      return { ok: true, text: masked, source: 'ref ${cleanRef}' };
    })()`;
  }
  return `(() => {
    ${composePageTextSource({ storedSecretValues })}
    return { ok: true, text: composePageText(document), source: 'page' };
  })()`;
}

function tableCursor(cursor) {
  if (!cursor) return { start: 0, digest: '' };
  const parsed = /^(\d+)\.([0-9a-f]{8})$/.exec(String(cursor).trim());
  if (!parsed) return { invalid: true };
  return { start: Number(parsed[1]), digest: parsed[2] };
}

export function buildExtractTableScript(ref, options = {}) {
  const cleanRef = ref ? sanitizeRef(ref) : 0;
  const startRow = clampInt(options.start, 0, 1000000000, 0);
  const outputCap = clampInt(options.maxOutputCells, 1, 200000, 200000);
  const cellCap = clampInt(options.maxCellChars, 1, 20000, 20000);
  const rowCap = clampInt(options.maxRows, 1, 1000, 1000);
  const pageBudget = clampInt(options.maxLength, 200, 20000, 8000);
  const locate = ref
    ? `${findRefSource(cleanRef)}
      const hit = findRef();
      if (!hit) return { ok: false, reason: 'not_found' };
      const el = hit.closest ? hit.closest(TABLE_SELECTOR) : null;
      if (!el || !tableEligible(el)) return { ok: false, reason: 'no_table' };
      const source = 'ref ${cleanRef}';`
    : `const el = collectTables(document).find(pickable) || null;
      if (!el) return { ok: false, reason: 'no_table', hasActiveModal: activeModals.length > 0 };
      const source = 'page';`;
  return `(() => {
    const TABLE_SELECTOR = 'table, [role=table], [role=grid], [role=treegrid]';
    const MAX_COLUMNS = 1000;
    const MAX_OUTPUT_CELLS = ${outputCap};
    const MAX_CELL_CHARS = ${cellCap};
    const START = ${startRow};
    const ROW_CAP = ${rowCap};
    const PAGE_BUDGET = ${pageBudget};
    ${pageModalHelpersSource()}
    ${textHelpersSource()}
    ${stripPrivateUse.toString()}
    const styleOf = styleFor(document);
    const activeModals = activeModalsIn(document, styleOf);
    const isPresentational = (node) => ['presentation', 'none'].includes(node.getAttribute('role'));
    const isHiddenNode = (node) => hiddenStyle(styleOf(node)) || (typeof node.checkVisibility === 'function' && !node.checkVisibility());
    const tableEligible = (node) => {
      if (isPresentational(node) || isHiddenNode(node) || styleOf(node).visibility === 'hidden') return false;
      if (!reachableNode(document, node, styleOf)) return false;
      return activeModals.length === 0 || activeModals.some((modal) => insideNode(node, modal));
    };
    const isTableElement = (node) => node.tagName === 'TABLE' || /^(table|grid|treegrid)$/.test(node.getAttribute?.('role') || '');
    const collectTables = (root, out = []) => {
      if (!root || typeof root.querySelectorAll !== 'function') return out;
      if (root.shadowRoot) collectTables(root.shadowRoot, out);
      for (const node of root.querySelectorAll('*')) {
        if (typeof node.matches === 'function' ? node.matches(TABLE_SELECTOR) : isTableElement(node)) out.push(node);
        if (node.shadowRoot) collectTables(node.shadowRoot, out);
      }
      return out;
    };
    const containsEligibleTable = (node) => collectTables(node).some((child) => child !== node && tableEligible(child));
    const ownsHeader = (node) => typeof node.querySelectorAll === 'function'
      && Array.from(node.querySelectorAll('th, [role=columnheader]')).some((cell) => cell.closest && cell.closest(TABLE_SELECTOR) === node);
    const pickable = (node) => tableEligible(node) && !(containsEligibleTable(node) && !ownsHeader(node));
    ${locate}
    let bounded = false;
    let columnsBounded = false;
    const cellText = (node, rendered) => {
      const plain = node.textContent;
      const source = rendered
        ? (node.innerText || plain || '')
        : (plain != null ? plain : (node.innerText || ''));
      const text = stripPrivateUse(String(source)).replace(/\\s+/g, ' ').trim();
      if (text.length <= MAX_CELL_CHARS) return { text, clipped: false };
      return { text: clipText(text, MAX_CELL_CHARS), clipped: true };
    };
    const isCell = (node) => node.tagName === 'TD' || node.tagName === 'TH' || /^(columnheader|rowheader|gridcell|cell)$/.test(node.getAttribute('role') || '');
    const isHeaderCell = (node) => node.tagName === 'TH' || node.getAttribute('role') === 'columnheader';
    const cellsOf = (row) => (row.tagName === 'TR' ? Array.from(row.cells) : Array.from(row.children).filter(isCell));
    const spanCount = (cell, prop, attr) => {
      const propValue = cell[prop];
      const ariaValue = cell.getAttribute(attr);
      const htmlValue = prop === 'rowSpan' ? cell.getAttribute('rowspan') : null;
      if (prop === 'rowSpan' && (propValue === 0 || ariaValue === '0' || htmlValue === '0')) return 0;
      return Math.max(1, Math.floor(Number(propValue) || Number(ariaValue) || Number(htmlValue) || 1));
    };
    const rowGroupOf = (row) => {
      const group = row.closest ? row.closest('thead, tbody, tfoot, [role=rowgroup]') : null;
      return group || row.parentElement || el;
    };
    const rowIndexOf = (row) => {
      const index = Number(row.getAttribute('aria-rowindex'));
      return Number.isInteger(index) && index >= 1 ? index : null;
    };
    const rowNodes = el.tagName === 'TABLE'
      ? Array.from(el.rows)
      : Array.from(el.querySelectorAll('[role=row]')).filter((row) => row.parentElement && row.parentElement.closest(TABLE_SELECTOR) === el);
    const domPosition = new Map(rowNodes.map((row, i) => [row, i + 1]));
    const visible = rowNodes.filter((row) => !isPresentational(row) && !isHiddenNode(row));
    const declared = Number(el.getAttribute('aria-rowcount'));
    const declaredRows = Number.isInteger(declared) && declared >= 1 ? declared : null;
    const indices = visible.map(rowIndexOf);
    let renderedOnly = declaredRows != null && declaredRows > rowNodes.length;
    visible.forEach((row, r) => {
      const index = indices[r];
      if (index == null) return;
      if (index !== r + 1 && index !== domPosition.get(row)) renderedOnly = true;
    });
    const cover = [];
    let width = 0;
    let hash = 2166136261;
    const mix = (value) => {
      const src = String(value ?? '');
      hash ^= 31;
      hash = Math.imul(hash, 16777619);
      for (let i = 0; i < src.length; i += 1) {
        hash ^= src.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
      }
    };
    const occupied = (col) => Boolean(cover[col] && cover[col].remaining > 0);
    const headerSnaps = [];
    const headerAria = [];
    const bodySnaps = [];
    let headerOpen = true;
    let bodyCount = 0;
    const windowEnd = START + ROW_CAP;
    visible.forEach((row, r) => {
      const cells = cellsOf(row).filter((cell) => !hiddenStyle(styleOf(cell)));
      const isHeader = cells.length > 0 && cells.every(isHeaderCell);
      const asHeader = headerOpen && isHeader;
      const bodyIndex = bodyCount;
      const showSpan = (rowSpan) => asHeader || (bodyIndex < windowEnd && bodyIndex + rowSpan > START);
      let col = 0;
      for (const cell of cells) {
        const colIndex = Number(cell.getAttribute('aria-colindex'));
        if (Number.isInteger(colIndex) && colIndex > 0) {
          if (colIndex > MAX_COLUMNS) {
            columnsBounded = true;
            continue;
          }
          col = colIndex - 1;
        }
        while (occupied(col)) col += 1;
        if (col >= MAX_COLUMNS) {
          columnsBounded = true;
          continue;
        }
        let rawColSpan = spanCount(cell, 'colSpan', 'aria-colspan');
        let rawRowSpan = spanCount(cell, 'rowSpan', 'aria-rowspan');
        if (rawRowSpan === 0) {
          const group = rowGroupOf(row);
          let end = r + 1;
          while (end < visible.length && rowGroupOf(visible[end]) === group) end += 1;
          rawRowSpan = Math.max(1, end - r);
        }
        const colSpan = Math.min(rawColSpan, MAX_COLUMNS - col);
        const rowSpan = Math.min(rawRowSpan, visible.length - r);
        if (colSpan < rawColSpan) columnsBounded = true;
        if (colSpan < 1 || rowSpan < 1) continue;
        const keyed = cellText(cell, false);
        const shown = showSpan(rawRowSpan) ? cellText(cell, true) : null;
        const entry = { id: r + ':' + col, text: shown ? shown.text : keyed.text, clipped: Boolean(shown && shown.clipped) };
        mix(entry.id);
        mix(keyed.text);
        for (let dc = 0; dc < colSpan; dc += 1) cover[col + dc] = { remaining: rowSpan, entry };
        if (col + colSpan > width) width = col + colSpan;
        col += colSpan;
      }
      if (cover.length > width) width = cover.length;
      const snap = [];
      let any = false;
      for (let c = 0; c < cover.length; c += 1) {
        if (!occupied(c)) continue;
        snap[c] = cover[c].entry;
        any = true;
      }
      for (let c = 0; c < cover.length; c += 1) {
        if (!cover[c]) continue;
        cover[c].remaining -= 1;
        if (cover[c].remaining <= 0) cover[c] = null;
      }
      mix(indices[r] == null ? '' : indices[r]);
      if (!any) return;
      if (asHeader) {
        headerSnaps.push(snap);
        headerAria.push(indices[r]);
        return;
      }
      headerOpen = false;
      bodyCount += 1;
      if (bodyIndex < START || bodySnaps.length >= ROW_CAP) return;
      bodySnaps.push({ cells: snap, aria: indices[r] });
    });
    if (bodyCount === 0 && headerSnaps.length > 1) {
      const demoted = headerSnaps.splice(1);
      const demotedAria = headerAria.splice(1);
      bodyCount = demoted.length;
      for (let i = 0; i < demoted.length; i += 1) {
        if (i < START || bodySnaps.length >= ROW_CAP) continue;
        bodySnaps.push({ cells: demoted[i], aria: demotedAria[i] });
      }
    }
    mix(declaredRows == null ? '' : declaredRows);
    mix(renderedOnly ? 1 : 0);
    mix(bodyCount);
    mix(width);
    const digest = (hash >>> 0).toString(16).padStart(8, '0');
    const rowLimit = Math.max(1, Math.floor(MAX_OUTPUT_CELLS / Math.max(width, 1)));
    let headerShown = Math.min(headerSnaps.length, rowLimit);
    let bodyBudget = rowLimit - headerShown;
    if (bodyCount > START && bodyBudget < 1 && headerShown > 0) {
      headerShown -= 1;
      bodyBudget = 1;
    }
    bodyBudget = Math.min(bodyBudget, ROW_CAP);
    if (headerSnaps.length > headerShown) {
      headerSnaps.length = headerShown;
      bounded = true;
    }
    if (bodySnaps.length > bodyBudget) bodySnaps.length = bodyBudget;
    const rowSize = (snap) => {
      let size = 0;
      for (let c = 0; c < width; c += 1) size += ((snap[c] && snap[c].text) ? snap[c].text.length : 0) + 1;
      return size;
    };
    if (bodySnaps.length > 0) {
      let used = headerSnaps.reduce((sum, snap) => sum + rowSize(snap), 0);
      let keepBody = 1;
      used += rowSize(bodySnaps[0].cells);
      for (let i = 1; i < bodySnaps.length; i += 1) {
        const size = rowSize(bodySnaps[i].cells);
        if (used + size > PAGE_BUDGET) break;
        used += size;
        keepBody += 1;
      }
      bodySnaps.length = keepBody;
    }
    const snapClipped = (snap) => {
      for (let c = 0; c < snap.length; c += 1) if (snap[c] && snap[c].clipped) return true;
      return false;
    };
    if (headerSnaps.some(snapClipped) || bodySnaps.some((snap) => snapClipped(snap.cells))) bounded = true;
    const textAt = (snap, c) => (snap[c] ? snap[c].text : '');
    const headers = headerShown > 0
      ? Array.from({ length: width }, (_, c) => {
        const seen = new Set();
        const parts = [];
        for (const snap of headerSnaps) {
          const entry = snap[c];
          if (!entry || seen.has(entry.id)) continue;
          seen.add(entry.id);
          if (entry.text) parts.push(entry.text);
        }
        return parts.join(' / ');
      })
      : null;
    const body = bodySnaps.map((snap) => Array.from({ length: width }, (_, c) => textAt(snap.cells, c)));
    const table = { headers, rows: body };
    if (bounded) table.bounded = true;
    if (columnsBounded) table.columnsBounded = true;
    if (declaredRows != null || indices.some((index) => index != null)) {
      table.coverage = { declaredRows, rowIndices: bodySnaps.map((snap) => snap.aria), renderedOnly };
    }
    return { ok: true, source, table, paging: { offset: START, total: bodyCount, digest } };
  })()`;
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
  const renderedOnly = Boolean(coverage?.renderedOnly);
  const pageIndices = coverage ? coverage.rowIndices.slice(sliced.offset, sliced.offset + sliced.count).filter((index) => index != null) : [];
  const rowindex = pageIndices.length
    ? ` rowindex=${pageIndices.reduce((min, index) => Math.min(min, index), Infinity)}-${pageIndices.reduce((max, index) => Math.max(max, index), 0)}`
    : '';
  const declaredText = declared != null ? ` declared_rows=${declared}` : '';
  const coverageText = renderedOnly ? ' coverage=rendered_only warning=rendered_rows_only' : '';
  const tail = truncated ? `cursor=${end}.${paging.digest}` : (renderedOnly ? 'rendered_only' : 'end');
  const cellClip = sliced.clipped || raw.table?.bounded ? ' clipped=cells' : '';
  const columnClip = raw.table?.columnsBounded ? ' clipped=columns' : '';
  const hasHeaders = Array.isArray(raw.table?.headers);
  const headersToken = hasHeaders ? '' : ' headers=none';
  const clipped = Boolean(sliced.clipped || raw.table?.bounded || raw.table?.columnsBounded);
  const frameUrl = raw.frame ? redactFrameLabel(raw.frame.url) : '';
  const source = raw.frame ? (frameUrl ? `frame ${frameUrl}` : 'frame') : raw.source;
  return {
    ok: true,
    detail: `source=${source} format=${kind} ${range}${declaredText}${rowindex}${coverageText}${cellClip}${columnClip}${headersToken} ${tail}\n${sliced.content}`,
    download: {
      format: kind,
      complete: !truncated && !renderedOnly && !clipped,
      hasHeaders,
      body: sliced.content,
    },
  };
}

export function buildWaitProbeScript({ ref, text, url, state } = {}) {
  const cleanRef = ref ? String(sanitizeRef(ref)) : '';
  const payload = JSON.stringify({
    ref: cleanRef,
    text: clipText(String(text || ''), 200),
    url: clipText(String(url || ''), 300),
    state: state === 'hidden' ? 'hidden' : 'visible',
  });
  const finder = cleanRef ? findRefSource(cleanRef) : 'function findRef() { return null; }';
  return `(() => {
    const want = ${payload};
    ${finder}
    if (want.url && !String(location.href || '').includes(want.url)) {
      return { matched: false, detail: 'url waiting' };
    }
    ${composePageTextSource()}
    function normalizeText(value) {
      return String(value || '').replace(/\\s+/g, ' ').toLowerCase();
    }
    function safeBodyText(root) {
      if (!root) return '';
      if (!root.childNodes || typeof getComputedStyle !== 'function') return '';
      function walk(node, parentShown = true) {
        if (node.nodeType === 3) return parentShown ? (node.textContent || '') : '';
        if (node.nodeType !== 1 || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/i.test(node.tagName || '')) return '';
        const style = getComputedStyle(node);
        if (style.display === 'none' || style.contentVisibility === 'hidden') return '';
        if (isSensitiveValueControl(node)) {
          if (isEditableElement(node)) return '';
          const actionsOf = (parent) => Array.from(parent.childNodes, (child) => {
            if (child.nodeType !== 1) return '';
            if (isActionControl(child) && !hasInheritedSensitiveAncestor(child)) return '\\n' + walk(child, style.visibility === 'visible');
            return actionsOf(child);
          }).join('');
          return actionsOf(node);
        }
        if (hasInheritedSensitiveAncestor(node)) return '';
        const shown = style.visibility === 'visible';
        if (node.tagName === 'BR') return shown ? '\\n' : '';
        const block = shown && !['inline', 'contents', 'inline-block'].includes(style.display);
        let children = node.childNodes;
        if (node.shadowRoot) {
          children = node.shadowRoot.childNodes;
        } else if (node.tagName === 'SLOT' && typeof node.assignedNodes === 'function') {
          const assigned = node.assignedNodes({ flatten: true });
          if (assigned.length) children = assigned;
        }
        if (node.tagName === 'DETAILS' && !node.open) {
          const summary = Array.from(node.children).find((child) => child.tagName === 'SUMMARY');
          children = summary ? [summary] : [];
        }
        return (block ? '\\n' : '') + Array.from(children, (child) => walk(child, shown)).join('') + (block ? '\\n' : '');
      }
      return walk(root);
    }
    function textOk() {
      if (!want.text) return true;
      const needle = normalizeText(want.text);
      let bodyText = '';
      try { bodyText = maskSensitivePlainText(safeBodyText(document.body)); } catch (e) { bodyText = ''; }
      if (normalizeText(bodyText).includes(needle)) return true;
      let composed = '';
      try { composed = composePageText(document); } catch (e) { composed = ''; }
      return normalizeText(composed).includes(needle);
    }
    ${elementShownSource(1)}
    function refOk() {
      if (!want.ref) return true;
      return shown(findRef());
    }
    const present = textOk() && refOk();
    const matched = want.state === 'hidden' ? !present : present;
    const detail = matched
      ? (want.url && !want.text && !want.ref ? 'url contains ' + want.url : want.state)
      : 'waiting';
    return { matched, present, urlMatched: true, detail };
  })()`;
}

export function buildFileInputScript(ref) {
  const cleanRef = sanitizeRef(ref);
  return `(() => {
    ${findRefSource(cleanRef)}
    function isFileInput(node) {
      if (!node || String(node.tagName || '').toUpperCase() !== 'INPUT') return false;
      const type = String((node.getAttribute && node.getAttribute('type')) || node.type || '').toLowerCase();
      return type === 'file';
    }
    function deepFiles(root, out) {
      if (!root) return;
      if (isFileInput(root) && out.indexOf(root) === -1) out.push(root);
      if (root.shadowRoot) deepFiles(root.shadowRoot, out);
      if (typeof root.querySelectorAll !== 'function') return;
      let inputs = [];
      try { inputs = Array.from(root.querySelectorAll('input')); } catch (e) { inputs = []; }
      for (const node of inputs) {
        if (isFileInput(node) && out.indexOf(node) === -1) out.push(node);
      }
      let hosts = [];
      try { hosts = Array.from(root.querySelectorAll('*')); } catch (e) { hosts = []; }
      for (const host of hosts) {
        if (host.shadowRoot) deepFiles(host.shadowRoot, out);
      }
    }
    function idOf(root, id) {
      if (!root || !id || typeof root.getElementById !== 'function') return null;
      try { return root.getElementById(id); } catch (e) { return null; }
    }
    function fromControl(el) {
      if (!el) return null;
      if (isFileInput(el)) return el;
      if (el.control && isFileInput(el.control)) return el.control;
      const doc = el.ownerDocument || document;
      const root = (el.getRootNode && el.getRootNode()) || doc;
      const forId = el.htmlFor || (el.getAttribute && el.getAttribute('for')) || '';
      const viaFor = idOf(root, forId) || idOf(doc, forId);
      if (isFileInput(viaFor)) return viaFor;
      const controls = String((el.getAttribute && el.getAttribute('aria-controls')) || '').split(/\\s+/);
      for (const id of controls) {
        if (!id) continue;
        const node = idOf(root, id) || idOf(doc, id);
        if (isFileInput(node)) return node;
      }
      const inside = [];
      deepFiles(el, inside);
      if (inside.length === 1) return inside[0];
      const label = el.closest && el.closest('label');
      if (label && label !== el) {
        const viaLabel = fromControl(label);
        if (viaLabel) return viaLabel;
      }
      const seen = [];
      deepFiles(doc, seen);
      deepFiles(root, seen);
      for (const input of seen) {
        const labels = input.labels ? Array.from(input.labels) : [];
        if (labels.indexOf(el) !== -1) return input;
      }
      return null;
    }
    return fromControl(findRef());
  })()`;
}

export function buildDropTargetScript(ref) {
  const cleanRef = sanitizeRef(ref);
  return `(() => {
    ${findRefSource(cleanRef)}
    return findRef();
  })()`;
}

export function buildFindSearchScript() {
  return `(() => {
    ${ignoreErrorSource()}
    ${labelHelpersSource()}
    function clean(value) {
      return String(value || '').replace(/\\s+/g, ' ').trim();
    }
    ${elementShownSource(2)}
    ${refOfSource()}
    function labelOf(el) {
      const aria = el.getAttribute && el.getAttribute('aria-label');
      const placeholder = el.getAttribute && el.getAttribute('placeholder');
      const name = el.getAttribute && el.getAttribute('name');
      return clipText(clean(accessibleName(el, aria, true) || placeholder || name || el.id || ''), 80);
    }
    function isField(el) {
      const tag = String(el.tagName || '').toUpperCase();
      if (tag !== 'INPUT' && tag !== 'TEXTAREA') return false;
      const type = ((el.getAttribute && el.getAttribute('type')) || '').toLowerCase();
      if (['hidden', 'password', 'checkbox', 'radio', 'file', 'submit', 'button'].includes(type)) return false;
      const role = ((el.getAttribute && el.getAttribute('role')) || '').toLowerCase();
      const blob = (type + ' ' + role + ' ' + labelOf(el) + ' ' + (el.id || '')).toLowerCase();
      if (type === 'search' || role === 'searchbox') return true;
      return /search|query|keyword|검색|찾기/.test(blob);
    }
    const fields = [];
    const toggles = [];
    const links = [];
    let template = '';
    let templateFrom = '';
    const SEARCH_SELECTOR = 'input, textarea, button, a[href], [role="searchbox"], [role="button"]';
    function collectNodes(root, out) {
      try {
        out.push(...Array.from(root.querySelectorAll(SEARCH_SELECTOR)));
      } catch (e) {}
      let hosts = [];
      try {
        hosts = Array.from(root.querySelectorAll('*'));
      } catch (e) {}
      for (const host of hosts) {
        if (host.shadowRoot) collectNodes(host.shadowRoot, out);
      }
      return out;
    }
    const nodes = collectNodes(document, []);
    for (const el of nodes) {
      const tag = String(el.tagName || '').toUpperCase();
      if (isField(el) && fields.length < 5) {
        const name = (el.getAttribute && el.getAttribute('name')) || 'q';
        fields.push({ ref: refOf(el), label: labelOf(el), hidden: !shown(el), name });
        if (!template && el.closest) {
          const form = el.closest('form');
          const method = form && form.getAttribute ? String(form.getAttribute('method') || 'get').toLowerCase() : '';
          if (form && method !== 'post') {
            const formTemplate = ignoreError(() => {
              const action = new URL((form.getAttribute && form.getAttribute('action')) || window.location.href, window.location.href);
              action.searchParams.set(name, '{query}');
              return action.toString().replace(/%7Bquery%7D/ig, '{query}');
            }, null);
            if (formTemplate) {
              template = formTemplate;
              templateFrom = 'form';
            }
          }
        }
        continue;
      }
      const text = clipText(clean((el.innerText || el.textContent || labelOf(el))), 60);
      const href = (el.getAttribute && el.getAttribute('href')) || '';
      if (tag === 'A' && href && /search|검색|찾기/i.test(text + ' ' + href) && links.length < 5) {
        links.push({ ref: refOf(el), text, href: clipText(String(href), 180) });
        continue;
      }
      const role = el.getAttribute && el.getAttribute('role');
      if ((tag === 'BUTTON' || role === 'button') && /search|검색|찾기/i.test(text) && toggles.length < 5) {
        toggles.push({ ref: refOf(el), text });
      }
    }
    if (!template) {
      const addressTemplate = ignoreError(() => {
        const current = new URL(window.location.href);
        const keys = ['q', 'query', 'search', 'keyword', 's', 'k'];
        const key = keys.find((name) => current.searchParams.has(name));
        if (!key) return null;
        current.searchParams.set(key, '{query}');
        return current.toString().replace(/%7Bquery%7D/ig, '{query}');
      }, null);
      if (addressTemplate) {
        template = addressTemplate;
        templateFrom = 'address';
      }
    }
    return {
      ok: true,
      searchable: fields.length > 0 || links.length > 0 || Boolean(template),
      template,
      templateFrom,
      fields,
      toggles,
      links,
    };
  })()`;
}

export function buildSiteToolScript(mode, name, args) {
  const payload = JSON.stringify({
    mode: mode === 'call' ? 'call' : 'list',
    name: String(name || ''),
    args: args && typeof args === 'object' ? args : {},
  });
  return `(async () => {
    ${ignoreErrorSource()}
    ${textHelpersSource()}
    const request = ${payload};
    function contexts() {
      const found = [];
      ignoreError(() => { if (document.modelContext) found.push({ api: 'document.modelContext', ctx: document.modelContext }); });
      ignoreError(() => { if (navigator.modelContext) found.push({ api: 'navigator.modelContext', ctx: navigator.modelContext }); });
      return found;
    }
    async function toolsOf(entry) {
      const ctx = entry.ctx || {};
      try {
        if (typeof ctx.getTools === 'function') {
          const listed = await ctx.getTools();
          return { list: Array.isArray(listed) ? listed : [], registered: true };
        }
        if (typeof ctx.listTools === 'function') {
          const listed = await ctx.listTools();
          return { list: Array.isArray(listed) ? listed : [] };
        }
        if (Array.isArray(ctx.tools)) return { list: ctx.tools };
        return { list: [] };
      } catch (err) {
        return { error: String(err && err.message ? err.message : err) };
      }
    }
    const entries = contexts();
    if (!entries.length) return { ok: false, reason: 'no_site_tools' };
    if (request.mode === 'list') {
      const results = await Promise.all(
        entries.map(async (entry) => {
          const got = await toolsOf(entry);
          const tools = [];
          for (const tool of got.list || []) {
            if (!tool || !tool.name) continue;
            tools.push({
              name: String(tool.name),
              description: clipText(String(tool.description || ''), 240),
              inputSchema: tool.inputSchema || tool.parameters || null,
            });
          }
          return { entry, tools, error: got.error };
        })
      );
      for (const res of results) {
        if (res.tools.length) return { ok: true, api: res.entry.api, tools: res.tools };
      }
      return { ok: false, reason: results.find((res) => res.error)?.error || 'no_site_tools' };
    }
    let lookupError = '';
    for (const entry of entries) {
      const got = await toolsOf(entry);
      if (got.error) {
        lookupError ||= got.error;
        continue;
      }
      const tool = (got.list || []).find((item) => item && item.name === request.name);
      if (!tool) continue;
      try {
        let value;
        if (got.registered && typeof entry.ctx.executeTool === 'function') value = await entry.ctx.executeTool(tool, request.args || {});
        else if (typeof tool.execute === 'function') value = await tool.execute(request.args || {});
        else if (typeof entry.ctx.callTool === 'function') value = await entry.ctx.callTool(request.name, request.args || {});
        else if (typeof entry.ctx.executeTool === 'function') value = await entry.ctx.executeTool(request.name, request.args || {});
        else return { ok: false, reason: 'not_callable' };
        const text = serializePageValue(value);
        return { ok: true, detail: ${pageTextCapInline('text', ACTION_RESULT_CAP)} };
      } catch (err) {
        return { ok: false, reason: clipText(String(err && err.message ? err.message : err), 300) };
      }
    }
    return { ok: false, reason: lookupError || 'tool_not_found' };
  })()`;
}

export function buildPageScript(code) {
  const source = JSON.stringify(String(code ?? ''));
  return `(async () => {
    ${textHelpersSource()}
    try {
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
      const fn = new AsyncFunction(${source});
      const value = await fn();
      const text = serializePageValue(value);
      return { ok: true, value: ${pageTextCapInline('text', ACTION_RESULT_CAP)} };
    } catch (err) {
      return { ok: false, reason: clipText(String(err && err.message ? err.message : err), 500) };
    }
  })()`;
}

export function buildClearRefsScript() {
  return `(() => {
    const clearAgyRefs = ${clearAgyRefs.toString()};
    clearAgyRefs(document, new Set());
  })()`;
}

function clearSecretMarker(el) {
  const marker = el.getAttribute(SECRET_INPUT_ATTRIBUTE);
  if (marker !== null) el.removeAttribute(SECRET_INPUT_ATTRIBUTE);
  return marker;
}

export function buildReadValueScript(ref, clearSecretOnEmpty = false) {
  const cleanRef = sanitizeRef(ref);
  return `(() => {
    ${findRefSource(cleanRef)}
    const el = findRef();
    const value = !el ? '' : el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' ? el.value || '' : el.textContent || '';
    ${clearSecretOnEmpty ? `
    const SECRET_INPUT_ATTRIBUTE = ${JSON.stringify(SECRET_INPUT_ATTRIBUTE)};
    ${clearSecretMarker.toString()}
    return { value, clearedMarker: el && value === '' ? clearSecretMarker(el) : null };
    ` : 'return value;'}
  })()`;
}

export function buildSettledReadValueScript(ref) {
  const cleanRef = sanitizeRef(ref);
  return `(async () => {
    ${findRefSource(cleanRef)}
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 200);
      requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); resolve(); }));
    });
    const el = findRef();
    if (!el) return '';
    if ('value' in el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) return el.value || '';
    return el.textContent || '';
  })()`;
}

export function buildTypedTextCheckScript(ref, text, previousValue, typed = true, secretInput = false, replacePlain = false, secretMarker = '', expectedIdentity = null, expectedTag = '', preTypeToken = '') {
  const cleanRef = sanitizeRef(ref);
  const textJson = JSON.stringify(text ?? '');
  const previousJson = JSON.stringify(previousValue ?? '');
  const typedJson = typed ? 'true' : 'false';
  const expectedIdentityJson = JSON.stringify(expectedIdentity || null);
  const expectedTagJson = JSON.stringify(expectedTag || '');
  const preTypeTokenJson = JSON.stringify(preTypeToken || '');
  return `(() => {
    ${findRefSource(cleanRef)}
    ${shownValueSource(secretInput)}
    ${expectedStoredValueSource()}
    ${clearSecretMarker.toString()}
    function deepActiveElement(doc) {
      let active = doc?.activeElement || null;
      while (active) {
        if (active.shadowRoot?.activeElement) {
          active = active.shadowRoot.activeElement;
          continue;
        }
        if ((active.tagName === 'IFRAME' || active.tagName === 'FRAME') && active.contentDocument) {
          const inner = ignoreError(() => deepActiveElement(active.contentDocument), null);
          if (inner) return inner;
        }
        break;
      }
      return active;
    }
    const text = ${textJson};
    const typed = ${typedJson};
    const expectedIdentity = ${expectedIdentityJson};
    const expectedTag = ${expectedTagJson};
    const preTypeToken = ${preTypeTokenJson};
    const preTypeStore = preTypeToken ? globalThis[Symbol.for('agy.preTypeEditables')] : null;
    const preTypeNodes = preTypeStore ? (preTypeStore.get(preTypeToken) || null) : null;
    if (preTypeStore) preTypeStore.delete(preTypeToken);
    function evaluateTarget(el) {
      if (!el) return { applied: false, editable: false, value: '', shown: '', truncated: false };
      if (el.isContentEditable) {
        const squash = (value) => String(value || '').replace(/\\s+/g, '');
        const inner = el.innerText || '';
        const applied = squash(inner) === squash(text);
        return { applied, editable: true, value: el.textContent || '', shown: shownValue(el, inner), truncated: false };
      }
      const value = String(('value' in el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') ? el.value : el.textContent) || '');
      const normalized = typed ? normalizeInputText(el, text) : text;
      const truncated = el.maxLength >= 0 && normalized.length > el.maxLength;
      const applied = matchesStoredValue(el, text, value, typed) && (!truncated || (value !== '' && value !== ${previousJson}));
      return { applied, editable: false, value, shown: shownValue(el, value), truncated };
    }
    function findReplacementByIdentity(root) {
      if (!root || !expectedIdentity || typeof root.querySelectorAll !== 'function') return null;
      const nodes = root.querySelectorAll(expectedIdentity.tag || '*');
      for (const node of nodes) {
        if (!node.hasAttribute('data-agy-ref') && matchesSecretFieldIdentity(node, expectedIdentity) && evaluateTarget(node).applied) return node;
      }
      const hosts = root.querySelectorAll('*');
      for (const node of hosts) {
        if (node.shadowRoot) {
          const inner = findReplacementByIdentity(node.shadowRoot);
          if (inner) return inner;
        }
      }
      const frames = root.querySelectorAll('iframe, frame');
      for (const frame of frames) {
        const inner = ignoreError(() => frame.contentDocument && findReplacementByIdentity(frame.contentDocument), null);
        if (inner) return inner;
      }
      return null;
    }
    function matchesReplacementHints(node) {
      if (!expectedIdentity) return true;
      if (expectedIdentity.ariaLabel && (node.getAttribute('aria-label') || '') !== expectedIdentity.ariaLabel) return false;
      if (expectedIdentity.placeholder && (node.getAttribute('placeholder') || '') !== expectedIdentity.placeholder) return false;
      if (expectedIdentity.type && (node.tagName === 'INPUT' ? String(node.type || '').toLowerCase() : '') !== expectedIdentity.type) return false;
      return true;
    }
    function collectNewEditables(root, newEditables) {
      if (!root || typeof root.querySelectorAll !== 'function' || newEditables.length > 1) return;
      const nodes = root.querySelectorAll(expectedTag);
      for (const node of nodes) {
        if (node.hasAttribute('data-agy-ref')) continue;
        if (preTypeNodes?.has(node)) continue;
        if (!(node.tagName === 'INPUT' || node.tagName === 'TEXTAREA' || node.isContentEditable)) continue;
        newEditables.push(node);
        if (newEditables.length > 1) return;
      }
      const hosts = root.querySelectorAll('*');
      for (const node of hosts) {
        if (node.shadowRoot) {
          collectNewEditables(node.shadowRoot, newEditables);
          if (newEditables.length > 1) return;
        }
      }
      const frames = root.querySelectorAll('iframe, frame');
      for (const frame of frames) {
        ignoreError(() => frame.contentDocument && collectNewEditables(frame.contentDocument, newEditables), null);
        if (newEditables.length > 1) return;
      }
    }
    function findUniqueReplacementByValue(root) {
      if (!expectedTag) return null;
      if (preTypeToken && !preTypeNodes) return null;
      const newEditables = [];
      collectNewEditables(root, newEditables);
      if (newEditables.length !== 1) return null;
      const candidate = newEditables[0];
      if (!matchesReplacementHints(candidate)) return null;
      return evaluateTarget(candidate).applied ? candidate : null;
    }
    const refEl = findRef();
    let el = refEl;
    if (!el) {
      const active = deepActiveElement(document);
      if (active && !active.hasAttribute('data-agy-ref') && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable) && evaluateTarget(active).applied) {
        el = active;
      } else {
        el = findReplacementByIdentity(document) ?? findUniqueReplacementByValue(document);
      }
    }
    if (!el) return { ok: false, applied: false, editable: false };
    const result = evaluateTarget(el);
    if (!refEl && result.applied) {
      el.setAttribute('data-agy-ref', ${JSON.stringify(cleanRef)});
    }
    const finish = (applied, value) => {
      if (${Boolean(secretMarker)} && value && (applied || (refEl && value !== ${previousJson}))) {
        el.setAttribute(${JSON.stringify(SECRET_INPUT_ATTRIBUTE)}, ${JSON.stringify(secretMarker)});
      }
      return {
        ...(${Boolean(secretInput)} && (refEl || applied) ? { storedSecretValues: [value], secretIdentity: secretFieldIdentity(el) } : {}),
        ...(applied && ${replacePlain} && value !== ${previousJson} ? { clearedMarker: clearSecretMarker(el) } : {}),
      };
    };
    if (result.editable) {
      return { ok: true, applied: result.applied, editable: true, ...finish(result.applied, result.value), ...(result.applied ? {} : { reason: 'value_rejected', value: result.shown }) };
    }
    return { ok: true, applied: result.applied, editable: false, ...finish(result.applied, result.value),
      ...(!result.applied ? { reason: 'value_rejected', value: result.shown } : result.truncated ? { detail: 'truncated by maxlength ' + el.maxLength + ': ' + JSON.stringify(result.shown) } : {}) };
  })()`;
}

export function buildHoverScript(ref) {
  const cleanRef = sanitizeRef(ref);
  return `(() => {
    ${areaLayoutHelpersSource()}
    ${findRefSource(cleanRef)}
    ${highlightSource('#8b5cf6', '', 600)}
    ${frameOffsetSource()}
    const el = findRef();
    if (!el) return { ok: false, reason: 'not_found' };
    const host = imageMapHostOf(el);
    const target = host || el;
    highlight(target);
    ignoreError(() => { target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); });
    const rect = (host && areaRectOf(el, host)) || el.getBoundingClientRect();
    const x = rect.x + rect.width / 2;
    const y = rect.y + rect.height / 2;
    el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: x, clientY: y }));
    el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true, clientX: x, clientY: y }));
    const frame = frameOffsetOf(el.ownerDocument);
    return {
      ok: true,
      x: Math.round(x * frame.scaleX + frame.x),
      y: Math.round(y * frame.scaleY + frame.y),
      frameOffsetApplied: frame.depth > 0,
    };
  })()`;
}

export function buildSmartScrollScript(deltaX, deltaY) {
  const x = Number.isFinite(Number(deltaX)) ? Math.trunc(Number(deltaX)) : 0;
  const y = Number.isFinite(Number(deltaY)) ? Math.trunc(Number(deltaY)) : 0;
  return `(() => {
    const dx = ${x};
    const dy = ${y};
    const px = window.innerWidth / 2;
    const py = window.innerHeight / 2;
    let start = document.elementFromPoint(px, py);
    for (let i = 0; start && start.shadowRoot && typeof start.shadowRoot.elementFromPoint === 'function' && i < 16; i++) {
      const inner = start.shadowRoot.elementFromPoint(px, py);
      if (!inner) break;
      start = inner;
    }
    const movable = (el) => {
      const style = window.getComputedStyle(el);
      const canY = (style.overflowY === 'auto' || style.overflowY === 'scroll' || style.overflowY === 'overlay') &&
        el.scrollHeight > el.clientHeight + 4 &&
        (dy > 0 ? el.scrollTop + el.clientHeight < el.scrollHeight - 1 : dy < 0 && el.scrollTop > 0);
      const canX = (style.overflowX === 'auto' || style.overflowX === 'scroll' || style.overflowX === 'overlay') &&
        el.scrollWidth > el.clientWidth + 4 &&
        (dx > 0 ? el.scrollLeft + el.clientWidth < el.scrollWidth - 1 : dx < 0 && el.scrollLeft > 0);
      return canY || canX;
    };
    const scroll = (target, kind) => {
      const position = () => kind === 'window' ? [window.scrollX, window.scrollY] : [target.scrollLeft, target.scrollTop];
      const [beforeX, beforeY] = position();
      target.scrollBy({ top: dy, left: dx, behavior: 'instant' });
      const [afterX, afterY] = position();
      return { ok: true, target: kind, moved: beforeX !== afterX || beforeY !== afterY };
    };
    let node = start;
    while (node && node !== document.body && node !== document.documentElement) {
      if (movable(node)) return scroll(node, 'container');
      node = node.assignedSlot || node.parentElement || node.getRootNode()?.host;
    }
    const page = document.scrollingElement || document.documentElement;
    const pageCanScroll = (dy > 0 ? window.scrollY + page.clientHeight < page.scrollHeight - 1 : dy < 0 && window.scrollY > 0) ||
      (dx > 0 ? window.scrollX + page.clientWidth < page.scrollWidth - 1 : dx < 0 && window.scrollX > 0);
    if (!pageCanScroll) {
      let best = null;
      let bestArea = 0;
      const stack = [document.documentElement];
      for (let i = 0; stack.length && i < 20000; i++) {
        const el = stack.pop();
        if (movable(el)) {
          const rect = el.getBoundingClientRect();
          const area = Math.max(0, Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0)) *
            Math.max(0, Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0));
          if (area > bestArea) { best = el; bestArea = area; }
        }
        const assigned = el.localName === 'slot' ? el.assignedElements({ flatten: true }) : [];
        const children = assigned.length ? assigned : el.shadowRoot ? el.shadowRoot.children : el.children;
        for (const child of children) stack.push(child);
      }
      if (best) return scroll(best, 'container');
    }
    return scroll(window, 'window');
  })()`;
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

export function findUploadAcceptMismatch(files, accept) {
  const tokens = String(accept || '')
    .split(',')
    .map((token) => token.trim().toLowerCase())
    .filter((token) => /^\.[^\s/]+$/.test(token) || /^[^\s/*]+\/(\*|[^\s/*]+)$/.test(token) || token === '*/*');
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

export function buildScrollRefScript(ref, deltaX, deltaY) {
  const cleanRef = sanitizeRef(ref);
  const x = Number.isFinite(Number(deltaX)) ? Math.trunc(Number(deltaX)) : 0;
  const y = Number.isFinite(Number(deltaY)) ? Math.trunc(Number(deltaY)) : 0;
  return `(() => {
    ${findRefSource(cleanRef)}
    const el = findRef();
    if (!el) return { ok: false, reason: 'not_found' };
    const dx = ${x};
    const dy = ${y};
    const scroll = (target, kind) => {
      const beforeX = kind === 'window' ? window.scrollX : target.scrollLeft;
      const beforeY = kind === 'window' ? window.scrollY : target.scrollTop;
      target.scrollBy({ top: dy, left: dx, behavior: 'instant' });
      const afterX = kind === 'window' ? window.scrollX : target.scrollLeft;
      const afterY = kind === 'window' ? window.scrollY : target.scrollTop;
      return { ok: true, target: kind, moved: beforeX !== afterX || beforeY !== afterY };
    };
    const isScrollableAxis = (node, style, axis) => {
      const overflow = axis === 'y' ? style.overflowY : style.overflowX;
      if (overflow !== 'auto' && overflow !== 'scroll' && overflow !== 'overlay') return false;
      return axis === 'y'
        ? node.scrollHeight > node.clientHeight + 4
        : node.scrollWidth > node.clientWidth + 4;
    };
    const canMoveAxis = (node, style, axis, delta) => {
      if (!delta || !isScrollableAxis(node, style, axis)) return false;
      if (axis === 'y') {
        return delta > 0 ? node.scrollTop + node.clientHeight < node.scrollHeight - 1 : node.scrollTop > 0;
      }
      return delta > 0 ? node.scrollLeft + node.clientWidth < node.scrollWidth - 1 : node.scrollLeft > 0;
    };
    const isModalBoundary = (node) => {
      if (!node) return false;
      if (node.tagName === 'DIALOG' && node.hasAttribute?.('open')) return true;
      if (node.getAttribute?.('aria-modal') === 'true') return true;
      try {
        return Boolean(node.matches?.('dialog:modal'));
      } catch {
        return false;
      }
    };
    let blockedScroller = null;
    let node = el;
    while (node && node !== document.documentElement) {
      const style = window.getComputedStyle(node);
      if (canMoveAxis(node, style, 'y', dy) || canMoveAxis(node, style, 'x', dx)) {
        return scroll(node, 'ref');
      }
      const isScroller = (dy && isScrollableAxis(node, style, 'y')) || (dx && isScrollableAxis(node, style, 'x'));
      if (isScroller && !blockedScroller) blockedScroller = node;
      if (isModalBoundary(node) || (style.position === 'fixed' && Boolean(blockedScroller))) {
        return scroll(blockedScroller || node, 'ref');
      }
      node = node.assignedSlot || node.parentElement || node.getRootNode()?.host;
    }
    return scroll(window, 'window');
  })()`;
}

function settleActivitySource() {
  return `const changes = new WeakMap();
    const inViewport = (node) => {
      const el = node && node.nodeType === 1 ? node : node && node.parentElement;
      if (!el || typeof el.getBoundingClientRect !== 'function') return false;
      const rect = el.getBoundingClientRect();
      const height = window.innerHeight || document.documentElement.clientHeight;
      const width = window.innerWidth || document.documentElement.clientWidth;
      return rect.bottom > 0 && rect.right > 0 && rect.top < height && rect.left < width;
    };
    const isActive = (records) => {
      const touched = new Map();
      for (const record of records) {
        touched.set(record.target, touched.get(record.target) || record.type === 'childList');
      }
      let active = false;
      touched.forEach((childList, node) => {
        const seen = (changes.get(node) || 0) + 1;
        changes.set(node, seen);
        if (seen <= ${SETTLE_REPEAT_LIMIT} && (childList || inViewport(node))) active = true;
      });
      return active;
    };`;
}

export function buildSettleScript(quietMs, timeoutMs) {
  const quiet = Number.isFinite(Number(quietMs)) ? Math.trunc(Number(quietMs)) : 350;
  const timeout = Number.isFinite(Number(timeoutMs)) ? Math.trunc(Number(timeoutMs)) : 2500;
  return `new Promise((resolve) => {
    ${ignoreErrorSource()}
    let timer;
    let deadline;
    const root = document.documentElement || document.body;
    ${settleActivitySource()}
    const armQuiet = () => {
      clearTimeout(timer);
      timer = setTimeout(() => finish('quiet'), ${quiet});
    };
    const obs = new MutationObserver((records) => {
      if (isActive(records)) armQuiet();
    });
    const onScroll = () => armQuiet();
    function finish(state) {
      clearTimeout(timer);
      clearTimeout(deadline);
      ignoreError(() => obs.disconnect());
      ignoreError(() => document.removeEventListener('scroll', onScroll, true));
      resolve(state);
    }
    if (root) obs.observe(root, { subtree: true, childList: true, attributes: true });
    document.addEventListener('scroll', onScroll, true);
    timer = setTimeout(() => finish('quiet'), ${quiet});
    deadline = setTimeout(() => finish('timeout'), ${timeout});
  })`;
}

function settleWatchStopSource() {
  return `(() => {
    const watch = window.__agySettleWatch;
    if (!watch) return false;
    watch.obs.disconnect();
    document.removeEventListener('scroll', watch.onScroll, true);
    delete window.__agySettleWatch;
    return true;
  })()`;
}

export function buildSettleWatchScript() {
  return `(() => {
    ${settleWatchStopSource()};
    const root = document.documentElement || document.body;
    ${settleActivitySource()}
    const watch = { at: performance.now(), obs: null, onScroll: null };
    watch.obs = new MutationObserver((records) => {
      if (isActive(records)) watch.at = performance.now();
    });
    watch.onScroll = () => { watch.at = performance.now(); };
    window.__agySettleWatch = watch;
    if (root) watch.obs.observe(root, { subtree: true, childList: true, attributes: true });
    document.addEventListener('scroll', watch.onScroll, true);
    return true;
  })()`;
}

export function buildSettleReadScript() {
  return `(() => {
    const watch = window.__agySettleWatch;
    return watch ? performance.now() - watch.at : -1;
  })()`;
}

export function buildSettleStopScript() {
  return settleWatchStopSource();
}

export function scrubSecretText(text, secretEntries = []) {
  if (typeof text !== 'string' || !text || !Array.isArray(secretEntries) || !secretEntries.length) return text;
  const values = [...new Set(
    secretEntries
      .map((entry) => (typeof entry === 'string' ? entry : entry?.value))
      .filter((val) => typeof val === 'string' && val.length > 0),
  )].sort((a, b) => b.length - a.length);
  if (!values.length) return text;
  const pattern = new RegExp(values.map((val) => val.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
  return text.replace(pattern, (match) => `(filled, ${match.length} chars)`);
}

export function scrubSnapshotOutput(snapshot, secretEntries = []) {
  if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(secretEntries) || !secretEntries.length) return snapshot;
  const scrub = (val) => scrubSecretText(val, secretEntries);
  const scrubContext = (context) => {
    if (typeof context === 'string') return scrub(context);
    if (context && typeof context === 'object' && typeof context.text === 'string') {
      return { ...context, text: scrub(context.text) };
    }
    return context;
  };
  const interactiveElements = Array.isArray(snapshot.interactiveElements)
    ? snapshot.interactiveElements.map((item) => {
      if (!item || typeof item !== 'object') return item;
      return {
        ...item,
        ...(typeof item.text === 'string' ? { text: scrub(item.text) } : {}),
        ...(typeof item.value === 'string' ? { value: scrub(item.value) } : {}),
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

export class CdpController {
  constructor() {
    this.secretVault = createSecretVault([]);
    this.session = null;
    this.commandTimeoutMs = 60000;
    this.uploadDirectoryWaitMs = UPLOAD_DIRECTORY_WAIT_MS;
    this.panelShotTimeoutMs = 4000;
    this.panelShotTimeouts = 0;
    this._boundEvent = null;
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
    this.retiredExecutionContexts = new Set();
    this.networkLogs = [];
    this.networkRowLoaders = new WeakMap();
    this.documentRequestSessions = new Map();
    this.mainDocumentLoaderId = null;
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

  pushConsole(level, text) {
    const line = clipText(String(text || '').replace(/[\r\n]+/g, ' '), CONSOLE_LINE_LIMIT);
    this.consoleLogs.push({ level: String(level || 'log').replace(/[\r\n]+/g, ' '), text: line });
    if (this.consoleLogs.length > 80) this.consoleLogs.shift();
  }

  pushNetwork(entry) {
    const row = {
      method: String(entry?.method || ''),
      url: String(entry?.url || ''),
      status: entry?.status ?? '',
    };
    this.networkLogs.push(row);
    if (this.networkLogs.length > 80) this.networkLogs.shift();
    return row;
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

  async isAttachedByThisExtension(tabId) {
    const extensionId = chrome.runtime?.id;
    if (!extensionId) return false;
    const targets = await ignoreErrorAsync(() => chrome.debugger.getTargets(), []);
    return targets.some((info) => info.tabId === tabId && info.attached && info.extensionId === extensionId);
  }

  async beginSession(tabId) {
    this.panelShotTimeouts = 0;
    if (typeof chrome === 'undefined' || !chrome.debugger) {
      throw new Error('chrome.debugger API not available');
    }
    const token = (this.sessionEpoch = (this.sessionEpoch || 0) + 1);
    if (this.session?.tabId === tabId) {
      this.session.token = token;
      return token;
    }

    await this.endSession();
    const target = { tabId };
    try {
      await this.invokeDebugger(() => chrome.debugger.attach(target, '1.3'), 'attach');
    } catch (err) {
      const msg = String(err?.message || err);
      if (!/already/i.test(msg)) throw err;
      if (!(await this.isAttachedByThisExtension(tabId))) {
        throw new Error(`다른 확장이나 도구가 이 탭을 제어하고 있어 디버거를 연결할 수 없습니다: ${msg}`);
      }
    }
    const session = { tabId, target, token };
    this.session = session;
    this.onSessionChange?.(tabId, true);
    this.resetSessionState();

    if (chrome.debugger.onEvent?.addListener) {
      this._boundEvent = (source, method, params) => {
        if (!source) return;
        const isMainTab = source.tabId === tabId;
        const isPopupTab = !isMainTab && Boolean(this.popupTabs?.has(source.tabId));
        if (!isMainTab && !isPopupTab) return;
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
          this.pendingDialogs.set(key, { target: dialogTarget, dialog });
          this.pendingDialogTarget = dialogTarget;
          for (const waiter of this._dialogWaiters) {
            ignoreError(() => { waiter(dialog); });
          }
          return;
        }
        if (method === 'Page.javascriptDialogClosed') {
          this.clearPendingDialog({ tabId: source.tabId, sessionId: source.sessionId || '' });
          return;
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
        if (!source.sessionId) {
          if (method === 'Runtime.executionContextCreated') {
            const context = params?.context;
            if (context?.id != null) {
              this.retiredExecutionContexts.delete(context.id);
              if (context.auxData?.frameId) this.frameExecutionContexts.add(context.id);
            }
            return;
          }
          if (method === 'Runtime.executionContextDestroyed') {
            const id = params?.executionContextId;
            if (this.frameExecutionContexts.delete(id)) this.retireExecutionContext(id);
            return;
          }
          if (method === 'Runtime.executionContextsCleared') {
            for (const id of this.frameExecutionContexts) this.retireExecutionContext(id);
            this.frameExecutionContexts.clear();
            return;
          }
        }
        if (method === 'Runtime.consoleAPICalled' || method === 'Runtime.exceptionThrown') {
          const childSession = source.sessionId ? this.childSessions.get(source.sessionId) : null;
          if (source.sessionId && childSession?.type !== 'service_worker' && childSession?.documentLoaderId !== this.mainDocumentLoaderId) return;
          const contextId = method === 'Runtime.consoleAPICalled'
            ? params?.executionContextId : params?.exceptionDetails?.executionContextId;
          if (!source.sessionId && this.retiredExecutionContexts.has(contextId)) return;
          if (method === 'Runtime.consoleAPICalled') {
            const type = params?.type || 'log';
            const rawText = formatConsoleArgs(params?.args).replace(/[\r\n]+/g, ' ');
            const includeStack = type === 'trace' || type === 'assert';
            if (includeStack && params?.stackTrace?.callFrames?.length) {
              const maxTextLen = CONSOLE_LINE_LIMIT - CONSOLE_MIN_STACK_BUDGET - 1;
              const text = rawText.length > maxTextLen ? clipText(rawText, maxTextLen) : rawText;
              const stackBudget = text ? CONSOLE_LINE_LIMIT - text.length - 1 : CONSOLE_LINE_LIMIT;
              const stack = formatConsoleStack(params.stackTrace, stackBudget);
              this.pushConsole(type, [text, stack].filter(Boolean).join(' '));
            } else {
              this.pushConsole(type, rawText);
            }
          } else {
            const details = params?.exceptionDetails || {};
            const exception = details.exception || {};
            this.pushConsole('error', exception.description || String(exception.value ?? '') || details.text || 'exception');
          }
          return;
        }
        if (method === 'Input.dragIntercepted') {
          this.dragIntercept = { sessionId: source.sessionId || '', data: params?.data };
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
          const status = params?.response?.status || '';
          const row = this.pendingRequests?.get(requestKey)?.row;
          if (row && this.networkLogs.includes(row)) row.status = status;
          else if (row || this.mainDocumentLoaderId === null || isWorker ||
            (!source.sessionId && params?.loaderId && params.loaderId === this.mainDocumentLoaderId)) {
            if (this.isDuplicateChildDocumentRequest(source.sessionId, isWorker, params)) return;
            const responseRow = this.pushNetwork({ method: '', url, status });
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
            else this.pushNetwork({ method: 'ERR', url: row?.url || '', status });
          }
          this.noteRequestDone(requestKey);
          return;
        }
        if (method === 'Network.webSocketCreated') {
          const requestKey = networkRequestKey(source.sessionId, params?.requestId);
          if (this.discardedRequestIds.has(requestKey)) return;
          const childSession = source.sessionId ? this.childSessions.get(source.sessionId) : null;
          const isWorker = isWorkerTargetType(childSession?.type);
          const row = this.pushNetwork({
            method: 'WS',
            url: redactNetUrl(params?.url || ''),
            status: '',
          });
          if (!source.sessionId && this.mainDocumentLoaderId) this.networkRowLoaders.set(row, this.mainDocumentLoaderId);
          this.noteRequestStart(requestKey, 'WebSocket', row, {
            worker: isWorker,
            sessionId: source.sessionId || '',
          });
          return;
        }
        if (method === 'Network.webSocketWillSendHandshakeRequest') {
          const requestKey = networkRequestKey(source.sessionId, params?.requestId);
          if (this.discardedRequestIds.has(requestKey)) return;
          const existing = this.pendingRequests?.get(requestKey)?.row;
          if (!existing) {
            const childSession = source.sessionId ? this.childSessions.get(source.sessionId) : null;
            const isWorker = isWorkerTargetType(childSession?.type);
            const row = this.pushNetwork({ method: 'WS', url: '', status: '' });
            if (!source.sessionId && this.mainDocumentLoaderId) this.networkRowLoaders.set(row, this.mainDocumentLoaderId);
            this.noteRequestStart(requestKey, 'WebSocket', row, {
              worker: isWorker,
              sessionId: source.sessionId || '',
            });
          }
          return;
        }
        if (method === 'Network.webSocketHandshakeResponseReceived') {
          const requestKey = networkRequestKey(source.sessionId, params?.requestId);
          if (this.discardedRequestIds.has(requestKey)) return;
          const status = params?.response?.status ?? '';
          const row = this.pendingRequests?.get(requestKey)?.row;
          if (row && this.networkLogs.includes(row)) {
            if (status !== '') row.status = status;
          } else if (row || this.mainDocumentLoaderId === null) {
            const responseRow = this.pushNetwork({ method: 'WS', url: row?.url || '', status });
            if (!source.sessionId && this.mainDocumentLoaderId) this.networkRowLoaders.set(responseRow, this.mainDocumentLoaderId);
          }
          return;
        }
        if (method === 'Network.webSocketFrameError') {
          const requestKey = networkRequestKey(source.sessionId, params?.requestId);
          if (this.discardedRequestIds.has(requestKey)) return;
          const row = this.pendingRequests?.get(requestKey)?.row;
          if (row && this.networkLogs.includes(row)) {
            const error = params?.errorMessage || 'failed';
            if (row.status === '' || row.status == null) row.status = error;
            else row.error = error;
          }
          return;
        }
        if (method === 'Network.webSocketClosed') {
          const requestKey = networkRequestKey(source.sessionId, params?.requestId);
          if (this.discardedRequestIds.delete(requestKey)) return;
          const row = this.pendingRequests?.get(requestKey)?.row;
          if (row && this.networkLogs.includes(row)) row.closed = true;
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
            return;
          }
          this.childSessions.set(sessionId, {
            sessionId,
            url: info.url || '',
            type: info.type,
            documentLoaderId: source.sessionId
              ? this.childSessions.get(source.sessionId)?.documentLoaderId
              : this.mainDocumentLoaderId,
            autoAttach: true,
          });
          const child = { tabId, sessionId };
          this.sendCommand(child, 'Runtime.enable').catch(logIgnored);
          this.sendCommand(child, 'Network.enable').catch(logIgnored);
          if (!isWorker) {
            this.sendCommand(child, 'Page.enable').catch(logIgnored);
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
        if (tab.openerTabId === tabId || this.popupTabs?.has(tab.openerTabId)) {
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
    await this.sendCommand(target, 'Runtime.enable').catch(logIgnored);
    await this.sendCommand(target, 'Network.enable').catch(logIgnored);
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
      this.pendingDialogs.set(key, { target, dialog: value });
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
    if (!this.popupTabs?.delete(popupTabId)) return;
    this.popupTabUrls?.delete(popupTabId);
    this.clearPendingDialog({ tabId: popupTabId });
  }

  async attachPopupTab(popupTabId, ownerTabId, session) {
    if (!Number.isInteger(popupTabId) || popupTabId === ownerTabId) return;
    if (!this.session || this.session !== session || this.session.tabId !== ownerTabId) return;
    if (this.popupTabs.has(popupTabId)) return;
    this.popupTabs.add(popupTabId);
    const target = { tabId: popupTabId };
    let abandoned = false;
    let attachedByUs = false;
    try {
      await this.invokeDebugger(async () => {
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
    } catch (err) {
      this.popupTabs.delete(popupTabId);
      this.popupTabUrls?.delete(popupTabId);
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
    if (session) await ignoreErrorAsync(() => this.clearRefs(session.target));
    if (this.session !== session) return;
    const popupTabIds = [...(this.popupTabs || [])];
    this.forgetDebuggerListeners();
    if (!session) return;
    this.clearAttachedSession();
    await Promise.all([
      ignoreErrorAsync(() => this.invokeDebugger(() => chrome.debugger.detach(session.target), 'detach')),
      ...popupTabIds.map((popupTabId) => ignoreErrorAsync(() => chrome.debugger.detach({ tabId: popupTabId }))),
    ]);
    this.onSessionChange?.(session.tabId, false);
  }

  async withDebugger(tabId, fn, options = {}) {
    if (typeof chrome === 'undefined' || !chrome.debugger) {
      throw new Error('chrome.debugger API not available');
    }
    const target = { tabId };
    let abandoned = false;
    try {
      await this.invokeDebugger(async () => {
        await chrome.debugger.attach(target, '1.3');
        if (abandoned) await ignoreErrorAsync(() => chrome.debugger.detach(target));
      }, 'attach', options);
    } catch (err) {
      abandoned = true;
      throw err;
    }
    try {
      return await fn(target);
    } finally {
      const detaching = Promise.resolve().then(() => chrome.debugger.detach(target));
      detaching.catch(() => {});
      await ignoreErrorAsync(() => this.invokeDebugger(() => detaching, 'detach', options));
    }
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

  dialogOpenedError(dialog, alreadyOpen) {
    const origin = this.dialogOriginLabel(dialog);
    const err = new Error(`dialog opened${origin}: ${dialog?.type || 'alert'} "${dialog?.message || ''}"`);
    err.isDialogOpened = true;
    err.alreadyOpen = alreadyOpen;
    err.dialog = dialog;
    return err;
  }

  targetCrashedError(method) {
    return new Error(method ? `탭 렌더러 충돌: ${method}` : '탭 렌더러 충돌');
  }

  sendCommand(target, method, params = {}, timeoutMs = this.commandTimeoutMs, { deadline, signal } = {}) {
    return new Promise((resolve, reject) => {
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
      const watchDialog = !DIALOG_EXEMPT_METHODS.has(method) && sameSessionTab;
      if (watchDialog && this.pendingDialog) {
        reject(this.dialogOpenedError(this.pendingDialog, true));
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
        onDialog = (dialog) => finish(reject, this.dialogOpenedError(dialog, false));
        this._dialogWaiters.add(onDialog);
      }
      try {
        chrome.debugger.sendCommand(target, method, params, (result) => {
          if (chrome.runtime.lastError) {
            finish(reject, new Error(chrome.runtime.lastError.message));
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
    const origin = this.dialogOriginLabel(err.dialog);
    const detail = `dialog opened${origin}: ${err.dialog?.type || 'alert'} "${err.dialog?.message || ''}"`;
    const extra = origin
      ? { tabId: err.dialog.tabId, ...(err.dialog.url ? { url: redactNetUrl(err.dialog.url) } : {}) }
      : {};
    if (err.alreadyOpen) {
      return { ok: false, reason: 'dialog_open', detail: `${detail} (action not performed; answer it with a dialog action)`, ...extra };
    }
    return { ok: true, dialog: true, detail, ...extra };
  }

  async evaluate(target, expression, { userGesture = false, contextId, timeoutMs = this.commandTimeoutMs, deadline, signal } = {}) {
    const params = {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture,
    };
    if (contextId) params.contextId = contextId;
    const result = await this.sendCommand(target, 'Runtime.evaluate', params, timeoutMs, { deadline, signal });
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

  async localFrameContext(target, frameId) {
    const targets = [target, ...Array.from(this.childSessions?.values() || [])
      .filter((child) => child.type === 'iframe' && child.sessionId !== target.sessionId)
      .map((child) => ({ tabId: target.tabId, sessionId: child.sessionId }))];
    for (const ownerTarget of targets) {
      let owner;
      try {
        owner = await this.sendCommand(ownerTarget, 'DOM.getFrameOwner', { frameId });
      } catch {
        continue;
      }
      if (!owner?.backendNodeId) continue;
      let objectId;
      try {
        const resolved = await this.sendCommand(ownerTarget, 'DOM.resolveNode', { backendNodeId: owner.backendNodeId });
        objectId = resolved?.object?.objectId;
        if (objectId) {
          const result = await this.sendCommand(ownerTarget, 'Runtime.callFunctionOn', {
            objectId,
            functionDeclaration: getFrameContextScript(),
            returnByValue: true,
          });
          if (!result?.exceptionDetails && result?.result?.value?.clip) return result.result.value;
        }
      } catch {
      } finally {
        if (objectId) await ignoreErrorAsync(() => this.sendCommand(ownerTarget, 'Runtime.releaseObject', { objectId }));
      }
      try {
        const box = await this.sendCommand(ownerTarget, 'DOM.getBoxModel', { backendNodeId: owner.backendNodeId });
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

  frameContext(target, frameId, frameParents, contexts) {
    if (!frameId || frameParents.get(frameId) === '') return Promise.resolve({ x: 0, y: 0 });
    if (contexts.has(frameId)) return contexts.get(frameId);
    const pending = (async () => {
      const local = await this.localFrameContext(target, frameId);
      const parentId = frameParents.get(frameId);
      const parent = parentId ? await this.frameContext(target, parentId, frameParents, contexts) : { x: 0, y: 0 };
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
      probeBlanks = false,
      skipBlankVisit = false,
      concurrency: requestedConcurrency,
      timeoutMs = 0,
      deadline,
      signal,
    } = options;
    const commandOptions = { deadline, signal };
    const concurrency = clampInt(requestedConcurrency, 1, MAX_CHILD_FRAMES, MAX_FRAME_CONCURRENCY);

    let tree = null;
    try {
      tree = await this.sendCommand(target, 'Page.getFrameTree', {}, this.commandTimeoutMs, commandOptions);
    } catch (err) {
      if (err?.isDeadlineExceeded || err?.isAborted) throw err;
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
      frame,
      frameUrl: frame.url || '',
    }));

    const sessionEntries = [];
    if (this.childSessions) {
      for (const child of this.childSessions.values()) {
        if (child.type === 'iframe') sessionEntries.push(child);
      }
    }
    for (const cand of rawCandidates) {
      const group = sessionEntries.filter((child) => child.url && this.frameUrlKey(child.url) === this.frameUrlKey(cand.frameUrl));
      if (group.length > 1 && group.filter((child) => child.url === cand.frameUrl).length !== 1) {
        cand.deferredToSessions = true;
      }
    }
    for (const child of sessionEntries) {
      rawCandidates.push({
        type: 'childSession',
        child,
        frameUrl: child.url || '',
      });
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

    const childScope = (sessionId) => ({ target: { tabId: target.tabId, sessionId }, contextId: undefined });

    const resolveScope = async (cand) => {
      if (cand.type === 'childSession') {
        const scope = childScope(cand.child.sessionId);
        const mainFrame = await this.childMainFrame(scope.target, commandOptions);
        if (!mainFrame && unknownChildUrl(cand)) throw new Error('frame URL unavailable');
        if (mainFrame?.url) cand.frameUrl = cand.child.url = mainFrame.url;
        ensureBlankOrder(cand);
        if (mainFrame?.id && !frameParents.has(mainFrame.id)) {
          const parentId = mainFrame.parentId || tree?.frameTree?.frame?.id;
          if (parentId) frameParents.set(mainFrame.id, parentId);
        }
        return {
          scope,
          meta: { frameId: '', ownerFrameId: mainFrame?.id || '', sessionId: cand.child.sessionId, url: cand.frameUrl, label: labelOf(cand) },
        };
      }
      try {
        const world = await this.sendCommand(target, 'Page.createIsolatedWorld', {
          frameId: cand.frame.id,
          worldName: 'agy-browser-use',
        }, this.commandTimeoutMs, commandOptions);
        const contextId = world?.executionContextId;
        if (!contextId) throw new Error('no frame context');
        return {
          scope: { target, contextId },
          meta: { frameId: cand.frame.id, sessionId: '', url: cand.frameUrl, label: labelOf(cand), frameParents },
        };
      } catch (err) {
        if (err?.isDeadlineExceeded || err?.isAborted) throw err;
        const child = cand.deferredToSessions ? null : this.findChildSession(cand.frameUrl, { except: seenSessions });
        if (!child) throw new Error('frame not readable');
        seenSessions.add(child.sessionId);
        return {
          scope: childScope(child.sessionId),
          meta: { frameId: cand.frame.id, sessionId: child.sessionId, url: cand.frameUrl, label: labelOf(cand) },
        };
      }
    };

    const unknownChildUrl = (cand) => cand.type === 'childSession' && (!cand.frameUrl || cand.frameUrl === 'about:blank');
    const coveredChild = (cand) => cand.type === 'childSession' && seenSessions.has(cand.child.sessionId);
    const matchesCandidate = (cand) => filter(cand.frameUrl) || (probeBlanks && isBlankCandidate(cand));

    const readCandidate = async (cand, { probeOnly = false } = {}) => {
      const read = async () => {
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
        const value = await visit(scope, meta);
        return { ok: true, value, scope, meta, isBlank };
      };
      try {
        return await withTimeBudget(read(), timeoutMs);
      } catch (err) {
        if (err?.isDeadlineExceeded || err?.isAborted) throw err;
        if (probeBlanks && skipBlankVisit && isBlankCandidate(cand)) {
          return { ok: false, uncertainBlank: true };
        }
        return { ok: false, unread: labelOf(cand), transient: err?.message !== 'frame not readable' };
      }
    };

    const seenSessions = new Set();
    const readingFrames = new Set();
    const sessionFrames = new Set();
    const outcomes = new Map();
    let nextIndex = 0;
    let realSuccessCount = 0;
    let blankSuccessCount = 0;
    let blankEvaluatedCount = 0;
    let stopped = false;

    const pickNext = () => {
      while (nextIndex < rawCandidates.length) {
        const index = nextIndex;
        nextIndex += 1;
        const cand = rawCandidates[index];
        if (!unknownChildUrl(cand) && !matchesCandidate(cand)) continue;
        if (coveredChild(cand)) continue;
        if (isBlankCandidate(cand) && matchesCandidate(cand)) {
          if (blankEvaluatedCount >= MAX_FRAME_PROBES) continue;
          blankEvaluatedCount += 1;
          if (cand.type === 'childSession') seenSessions.add(cand.child.sessionId);
          return { index, probeOnly: blankSuccessCount >= MAX_CHILD_FRAMES };
        }
        if (realSuccessCount >= MAX_CHILD_FRAMES) {
          continue;
        }
        if (cand.type === 'childSession') seenSessions.add(cand.child.sessionId);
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
    await Promise.all(Array.from({ length: Math.min(concurrency, rawCandidates.length) }, worker));

    const unread = [];
    const capSkipped = [];
    const results = [];
    let hasReadFailure = false;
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
        if (coveredChild(cand)) continue;
        if (isBlankCandidate(cand) && matchesCandidate(cand)) {
          uncertainBlankCount += 1;
          continue;
        }
        const label = labelOf(cand);
        unread.push(label);
        capSkipped.push(label);
      }
    }

    return { visited: results.length, unread, capSkipped, uncertainBlankCount, hasReadFailure, results, frameParents };
  }

  async childMainFrame(target, commandOptions = {}) {
    try {
      const tree = await this.sendCommand(target, 'Page.getFrameTree', {}, this.commandTimeoutMs, commandOptions);
      return tree?.frameTree?.frame || null;
    } catch (err) {
      if (err?.isDeadlineExceeded || err?.isAborted) throw err;
      return null;
    }
  }

  appendFrameText(snapshot, url, text) {
    const body = capTextOnce(String(text || ''), FRAME_TEXT_LIMIT).trim();
    if (!body) return;
    snapshot.visibleText = [snapshot.visibleText, frameTextBlock(url, body)].filter(Boolean).join('\n');
  }

  async discoverCustomRoles(scope) {
    let count;
    try {
      count = await this.evaluate(scope.target, customRoleCountExpression(), { contextId: scope.contextId });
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
      const evaluated = await this.sendCommand(scope.target, 'Runtime.evaluate', {
        expression: `(() => { ${customRolePagePrelude()} return (${collectCustomElements.toString()})(); })()`,
        returnByValue: false,
        objectGroup,
        ...(scope.contextId ? { contextId: scope.contextId } : {}),
      });
      if (evaluated?.exceptionDetails) throw evaluationError(evaluated.exceptionDetails, 'Custom element discovery failed');
      const objectId = evaluated?.result?.objectId;
      if (!objectId) return { signature: '', matches: [] };
      const properties = await this.sendCommand(scope.target, 'Runtime.getProperties', { objectId, ownProperties: true });
      const elements = (properties?.result || []).filter((property) => /^\d+$/.test(property.name) && property.value?.objectId);
      if (!elements.length) return { signature: '', matches: [] };
      const raw = [];
      const backendIds = [];
      await runLimited(elements, MAX_FRAME_CONCURRENCY, async (property) => {
        const index = Number(property.name);
        try {
          const tree = await this.sendCommand(scope.target, 'Accessibility.getPartialAXTree', {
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
      const filtered = await this.sendCommand(scope.target, 'Runtime.callFunctionOn', {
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
      await this.sendCommand(scope.target, 'Runtime.releaseObjectGroup', { objectGroup }).catch(logIgnored);
    }
  }

  async customRoleDocumentIds(scope) {
    const objectGroup = `agy-custom-element-docs-${crypto.randomUUID()}`;
    try {
      const root = await this.sendCommand(scope.target, 'DOM.getDocument', { depth: 0 });
      const ids = [];
      if (root?.root?.nodeId) ids.push(root.root.nodeId);
      const evaluated = await this.sendCommand(scope.target, 'Runtime.evaluate', {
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
      const properties = await this.sendCommand(scope.target, 'Runtime.getProperties', { objectId, ownProperties: true });
      const docs = (properties?.result || []).filter((property) => /^\d+$/.test(property.name) && property.value?.objectId);
      for (const property of docs) {
        const requested = await this.sendCommand(scope.target, 'DOM.requestNode', { objectId: property.value.objectId });
        if (requested?.nodeId) ids.push(requested.nodeId);
      }
      return ids;
    } finally {
      await this.sendCommand(scope.target, 'Runtime.releaseObjectGroup', { objectGroup }).catch(logIgnored);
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
        const tree = await this.sendCommand(scope.target, 'Accessibility.queryAXTree', {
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
        const described = await this.sendCommand(scope.target, 'DOM.describeNode', { backendNodeId: backendDOMNodeId });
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
      return await this.evaluate(scope.target, getSnapshotScript(options), { contextId: scope.contextId });
    }
    const objectGroup = `agy-custom-element-roles-${crypto.randomUUID()}`;
    try {
      const nodes = [];
      const roles = [];
      let incomplete = false;
      for (const item of active) {
        try {
          const resolved = await this.sendCommand(scope.target, 'DOM.resolveNode', {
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
        const value = await this.evaluate(scope.target, getSnapshotScript(options), { contextId: scope.contextId });
        if (value && incomplete) value.customRoleIncomplete = true;
        return value;
      }
      const holder = await this.sendCommand(scope.target, 'Runtime.evaluate', {
        expression: '[]',
        returnByValue: false,
        objectGroup,
        ...(scope.contextId ? { contextId: scope.contextId } : {}),
      });
      if (holder?.exceptionDetails) throw evaluationError(holder.exceptionDetails, 'Custom element snapshot failed');
      const result = await this.sendCommand(scope.target, 'Runtime.callFunctionOn', {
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
      await this.sendCommand(scope.target, 'Runtime.releaseObjectGroup', { objectGroup }).catch(logIgnored);
    }
  }

  async frameUrlForScope(scope) {
    return await ignoreErrorAsync(() => this.evaluate(scope.target, 'location.href', { contextId: scope.contextId }), '') || '';
  }

  async readDomSnapshot(scope, options, known = null) {
    const tabId = scope.target.tabId;
    const hasSecrets = Boolean(this.storedSecretsByTab.get(tabId)?.size);
    if (scope.contextId && hasSecrets) {
      const frameUrl = options?.frameUrl || scope.url || await this.frameUrlForScope(scope);
      const storedSecretValues = this.storedSecretValuesForTab(tabId, frameUrl);
      if (storedSecretValues.length) {
        options = { ...options, storedSecretValues };
      }
    }
    const found = known || await this.discoverCustomRoles(scope);
    const value = !found.matches?.length
      ? await this.evaluate(scope.target, getSnapshotScript(options), { contextId: scope.contextId })
      : await this.snapshotWithMatches(scope, options, found.matches);
    if (value && found.signature == null) value.customRoleIncomplete = true;
    if (!scope.contextId && hasSecrets && value) {
      const frameUrl = options?.frameUrl || scope.url || value.url || await this.frameUrlForScope(scope);
      const scrubSecretValues = this.storedSecretValuesForTab(tabId, frameUrl);
      if (scrubSecretValues.length) return scrubSnapshotOutput(value, scrubSecretValues);
    }
    return value;
  }

  async readSnapshotFrame(target, job) {
    const read = async () => {
      if (!job.offset) {
        const ownerFrameId = job.meta.frameId || job.meta.ownerFrameId;
        const context = await this.frameContext(target, ownerFrameId, job.frameParents, job.contexts);
        job.offset = context;
        if (context.clip) job.frameContext = { ...context, viewport: job.viewport };
      }
      job.inner = await this.readDomSnapshot(job.scope, {
        stableRefs: true,
        refBase: job.refBases[0],
        refBases: job.refBases,
        frameContext: job.frameContext,
        frameUrl: job.meta?.url || '',
      }, job.knownRoles) || {};
    };
    try {
      await withTimeBudget(read(), FRAME_READ_TIMEOUT_MS);
    } catch {
      job.failed = true;
    }
  }

  async collectChildFrames(target, snapshot, frameRoles) {
    const { visited, unread: rawUnread, uncertainBlankCount = 0, hasReadFailure, results, frameParents = new Map() } = await this.eachChildFrame(target, {
      filter: (frameUrl) => shouldReadChildFrame(frameUrl, snapshot.url, snapshot.crossOriginFrames),
      probeBlanks: true,
      skipBlankVisit: true,
      timeoutMs: FRAME_READ_TIMEOUT_MS,
    }, async (scope, meta) => ({
      scope,
      meta,
      refBases: [],
      knownRoles: frameRoles?.get(scope.contextId ?? scope.target.sessionId),
    }));
    const unread = rawUnread.map((label) => redactFrameLabel(label));

    const contexts = new Map();
    const jobs = results.map((item) => ({ ...item.value, frameParents, contexts, viewport: snapshot.viewport }));
    let pending = jobs;
    while (pending.length) {
      for (const job of pending) {
        const needed = job.inner?.refBlocksRequired || 1;
        while (job.refBases.length < needed) job.refBases.push(this.frameRefBase(target.tabId, job.meta, job.refBases.length));
      }
      await runLimited(pending, MAX_FRAME_CONCURRENCY, (job) => this.readSnapshotFrame(target, job));
      pending = jobs.filter((job) => !job.failed && job.inner?.refBlocksRequired);
    }

    for (const job of jobs) {
      if (job.inner?.customRoleIncomplete) snapshot.customRoleIncomplete = true;
      if (job.failed) {
        unread.push(redactFrameLabel(job.meta.label || job.meta.url || job.meta.frameId || job.meta.sessionId || 'frame'));
        continue;
      }
      if (job.offset?.clippingUnknown) {
        const label = redactFrameLabel(job.meta.label || job.meta.url || job.meta.frameId || job.meta.sessionId || 'frame');
        if (!unread.includes(label)) unread.push(label);
      }
      this.absorbFrameElements(snapshot, job.inner, job.offset, { frameId: job.meta.frameId, sessionId: job.meta.sessionId, frameContext: job.frameContext });
      this.appendFrameText(snapshot, job.meta.url, job.inner.visibleText);
    }

    if (hasReadFailure || jobs.some((job) => job.failed)) snapshot.frameReadIncomplete = true;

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
    if (uncertainBlankCount > 0) {
      notes.push(...unreadFrameNotes([], uncertainBlankCount));
    }
    if (notes.length) {
      snapshot.overflowNote = [snapshot.overflowNote, ...notes].filter(Boolean).join('\n');
    }
  }

  blockingDialogFields(target) {
    if (!this.dialogBlocksTarget(target)) return { blockingDialog: null, dialogMessage: '', dialogType: '' };
    const dialogType = this.pendingDialog.type || 'alert';
    const dialogMessage = this.pendingDialog.message || '';
    const originTabId = this.pendingDialog.tabId;
    const isPopup = originTabId != null && originTabId !== this.session?.tabId;
    const originUrl = isPopup && this.pendingDialog.url ? redactNetUrl(this.pendingDialog.url) : '';
    const blockingDialog = isPopup
      ? { type: dialogType, message: dialogMessage, tabId: originTabId, ...(originUrl ? { url: originUrl } : {}) }
      : { type: dialogType, message: dialogMessage };
    return { blockingDialog, dialogMessage, dialogType };
  }

  async dialogSnapshot(tabId, target) {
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
      visibleText: `[JavaScript dialog open${this.dialogOriginLabel(this.pendingDialog)} (${dialogFields.dialogType}): ${dialogFields.dialogMessage}]`,
      interactiveElements: [],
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

  async takeSnapshot(tabId) {
    return this.withSession(tabId, async (target) => {
      try {
        return await this.captureSnapshot(tabId, target);
      } catch (err) {
        if (err?.isDialogOpened) return this.dialogSnapshot(tabId, target);
        throw err;
      }
    });
  }

  async captureSnapshot(tabId, target) {
    if (this.dialogBlocksTarget(target)) {
      return this.dialogSnapshot(tabId, target);
    }

    const started = Date.now();
    const siteTools = await this.evaluate(target, buildSiteToolScript('list'), { timeoutMs: 2000 }).catch((error) => {
      console.debug('Site tool discovery failed:', error?.message || error);
      return null;
    });
    if (siteTools?.reason && siteTools.reason !== 'no_site_tools') {
      console.debug('Site tool discovery failed:', siteTools.reason);
    }
    const siteToolNames = siteTools?.ok ? siteTools.tools.map((tool) => tool.name).slice(0, 12) : [];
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
      const frameFp = [...(this.childSessions?.values() || [])]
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
          filter: (frameUrl) => shouldReadChildFrame(frameUrl, page.url, externalFrameUrls),
        }, async (scope, meta) => {
          const inner = await this.evaluate(scope.target, script, { contextId: scope.contextId });
          if (!inner?.fingerprint) complete = false;
          let childSignature = '';
          if (inner?.roleCandidateCount) {
            const childRoles = await this.discoverCustomRoles(scope);
            if (childRoles.signature == null) complete = false;
            else frameRoles.set(scope.contextId ?? scope.target.sessionId, childRoles);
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
      fingerprint = complete ? JSON.stringify([tabId, pageFp, frameFp, keys, discovery?.signature || '']) : '';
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
      snapshot.overflowNote = [snapshot.overflowNote, PDF_VIEWER_NOTE].filter(Boolean).join('\n');
    } else {
      await this.collectChildFrames(target, snapshot, frameRoles).catch((err) => {
        logIgnored(err);
        snapshot.frameReadIncomplete = true;
      });
    }
    if (Array.isArray(snapshot.crossOriginFrames)) {
      snapshot.crossOriginFrames = snapshot.crossOriginFrames.map((hint) => redactFrameLabel(hint));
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
    if (fingerprint && !this.dialogBlocksTarget(target)) {
      this.cachedFingerprint = fingerprint;
      this.cachedSnapshot = snapshot;
    } else {
      this.cachedFingerprint = '';
      this.cachedSnapshot = null;
    }

    return snapshot;
  }

  async scopeFor(target, { sessionId, frameId, allowMainWorld = true, deadline, signal } = {}) {
    if (sessionId) return { target: { tabId: target.tabId, sessionId }, contextId: undefined, local: true };
    try {
      const targetFrameId = frameId || (await this.sendCommand(target, 'Page.getFrameTree', {}, this.commandTimeoutMs, { deadline, signal }))?.frameTree?.frame?.id;
      if (!targetFrameId) throw new Error('missing frame id');
      const world = await this.sendCommand(target, 'Page.createIsolatedWorld', { frameId: targetFrameId, worldName: 'agy-browser-use' }, this.commandTimeoutMs, { deadline, signal });
      if (!world?.executionContextId) throw new Error('missing isolated world context');
      return { target, contextId: world.executionContextId, local: false };
    } catch (err) {
      if (err?.isDialogOpened || err?.isDeadlineExceeded || err?.isAborted || !allowMainWorld) throw err;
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

  async evaluateScoped(target, scopeOptions, expression, scoped, options = {}) {
    const build = typeof expression === 'function' ? expression : () => expression;
    try {
      return await this.evaluate(scoped.target, await build(scoped), { ...options, contextId: scoped.contextId });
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
      const fresh = await this.scopeFor(target, { ...scopeOptions, deadline: options.deadline, signal: options.signal });
      Object.assign(scoped, fresh);
      return this.evaluate(fresh.target, await build(fresh), { ...options, contextId: fresh.contextId });
    }
  }

  async resolveRefPoint(target, { ref, frameId, sessionId, scroll = true, rejectDisabled = false }) {
    if (!ref) return { ok: false, reason: 'missing_ref' };
    const scopedResult = await this.scopeStrict(target, { sessionId, frameId });
    if (!scopedResult.ok) return scopedResult;
    const scoped = scopedResult.scoped;
    let hit;
    try {
      hit = await this.evaluate(
        scoped.target,
        buildResolveAndClickScript(ref, { scroll, rejectDisabled }),
        { userGesture: true, contextId: scoped.contextId },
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

  async dispatchClick(target, x, y, { button = 'left', clickCount = 1, modifiers } = {}) {
    if (!isClickCoordinate(x) || !isClickCoordinate(y)) {
      return { ok: false, reason: 'bad_point' };
    }
    const px = Math.round(Number(x));
    const py = Math.round(Number(y));
    const name = button === 'right' ? 'right' : button === 'middle' ? 'middle' : 'left';
    const buttons = name === 'right' ? 2 : name === 'middle' ? 4 : 1;
    const bits = modifierBits(modifiers);
    if (!(await this.isPageHidden(target))) {
      await this.sendCommand(target, 'Input.dispatchMouseEvent', hoverMoveBeforeClick(px, py, bits));
    }
    if (name === 'left' && Number(clickCount) === 2) {
      await this.sendCommand(target, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: px, y: py, button: 'left', clickCount: 1, buttons: 1, modifiers: bits });
      await this.sendCommand(target, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: px, y: py, button: 'left', clickCount: 1, buttons: 0, modifiers: bits });
      await this.sendCommand(target, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: px, y: py, button: 'left', clickCount: 2, buttons: 1, modifiers: bits });
      await this.sendCommand(target, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: px, y: py, button: 'left', clickCount: 2, buttons: 0, modifiers: bits });
      return { ok: true, x: px, y: py, button: 'left', clickCount: 2, modifiers: bits };
    }
    await this.sendCommand(target, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: px, y: py, button: name, clickCount: 1, buttons, modifiers: bits });
    await this.sendCommand(target, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: px, y: py, button: name, clickCount: 1, buttons: 0, modifiers: bits });
    return { ok: true, x: px, y: py, button: name, clickCount: 1, modifiers: bits };
  }

  async isPageHidden(target) {
    const state = await this.evaluate(target, 'document.visibilityState').catch(() => '');
    return state === 'hidden';
  }

  async dispatchDrag(target, x1, y1, x2, y2) {
    const steps = 8;
    const hidden = await this.isPageHidden(target);
    const startX = Math.round(Number(x1) || 0);
    const startY = Math.round(Number(y1) || 0);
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

  async dispatchClickInView(tabId, target, x, y, options = {}) {
    const point = this.modelPointToCss(tabId, x, y);
    if (!point) return { ok: false, reason: 'bad_point' };
    const px = point.cssX;
    const py = point.cssY;
    let viewport = null;
    try {
      viewport = await this.evaluate(target, '({ width: innerWidth, height: innerHeight })');
    } catch (err) {
      if (err?.isDialogOpened) throw err;
    }
    if (!Number.isFinite(viewport?.width) || viewport.width <= 0 || !Number.isFinite(viewport?.height) || viewport.height <= 0) {
      return { ok: false, reason: 'viewport_unavailable' };
    }
    if (px < 0 || py < 0 || px >= viewport.width || py >= viewport.height) {
      return { ok: false, reason: 'out_of_view' };
    }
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

  async click(tabId, { ref, frameId, sessionId, x, y, button, clickCount, modifiers }) {
    return this.withSession(tabId, async (target) => {
      if (!ref && x != null && y != null) {
        return this.dispatchClickInView(tabId, target, x, y, { button, clickCount, modifiers });
      }
      const point = await this.resolveRefPoint(target, { ref, frameId, sessionId, rejectDisabled: true });
      if (!point.ok) return point;
      return this.dispatchClick(point.inputTarget || target, point.x, point.y, { button, clickCount, modifiers });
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
        x1 = startPoint.cssX;
        y1 = startPoint.cssY;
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
        if ((end.inputTarget?.sessionId || '') !== (inputTarget?.sessionId || '')) {
          return { ok: false, reason: 'cross_frame_drag' };
        }
        x2 = end.x;
        y2 = end.y;
        if (params.ref) {
          const settled = await this.resolveRefPoint(target, { ...params, scroll: false });
          if (!settled.ok) {
            return settled.reason === 'out_of_view' ? { ok: false, reason: 'source_scrolled_out_of_view' } : settled;
          }
          x1 = settled.x;
          y1 = settled.y;
        }
      } else {
        endPoint = this.modelPointToCss(tabId, params.toX, params.toY);
        if (!endPoint) return { ok: false, reason: 'bad_point' };
        x2 = endPoint.cssX;
        y2 = endPoint.cssY;
      }
      if (![x1, y1, x2, y2].every((value) => Number.isFinite(value))) {
        return { ok: false, reason: 'bad_point' };
      }
      const result = await this.dispatchDrag(inputTarget, x1, y1, x2, y2);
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

  async guardLateDirectoryEnumeration(target, objectId, clean) {
    const names = clean.map(uploadPathBasename).filter(Boolean);
    await this.sendCommand(target, 'Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: `function(names) {
        const key = Symbol.for('${UPLOAD_DIRECTORY_GUARD_KEY}');
        const input = this;
        const expected = new Set(names);
        const disarm = () => {
          input.removeEventListener('change', listener, true);
          clearTimeout(timer);
          if (input[key] === disarm) delete input[key];
        };
        const listener = (event) => {
          if (event.target !== input || !input.files || input.files.length === 0) return;
          const roots = Array.from(input.files, (file) => String(file.webkitRelativePath || '').split('/')[0] || file.name || '');
          disarm();
          if (roots.every((root) => expected.has(root))) input.value = '';
        };
        const timer = setTimeout(disarm, ${UPLOAD_DIRECTORY_GUARD_MS});
        input.addEventListener('change', listener, true);
        input[key] = disarm;
      }`,
      arguments: [{ value: names }],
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
      const scopedResult = await this.scopeStrict(target, { sessionId, frameId });
      if (!scopedResult.ok) return scopedResult;
      const scoped = scopedResult.scoped;
      let objectId = '';
      let targetObjectId = '';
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
        const tracking = await this.sendCommand(scoped.target, 'Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: `function() {
            const previousGuard = this[Symbol.for('${UPLOAD_DIRECTORY_GUARD_KEY}')];
            if (typeof previousGuard === 'function') previousGuard();
            const tracker = { input: this, changed: false };
            tracker.listener = (event) => { if (event.target === this) tracker.changed = true; };
            this.addEventListener('change', tracker.listener, true);
            return tracker;
          }`,
          returnByValue: false,
        });
        trackerId = tracking?.result?.objectId || '';
        if (!trackerId) return { ok: false, reason: 'upload_not_applied' };
        try {
          await this.sendCommand(scoped.target, 'DOM.setFileInputFiles', { nodeId: node.nodeId, files: clean });
        } catch (err) {
          if (err?.isDialogOpened) throw err;
          return { ok: false, reason: 'not_file_input' };
        }
        const applied = await this.sendCommand(scoped.target, 'Runtime.callFunctionOn', {
          objectId: trackerId,
          functionDeclaration: `async function() {
            const input = this.input;
            if (input.webkitdirectory) {
              const deadline = Date.now() + ${this.uploadDirectoryWaitMs};
              while (!this.changed && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, ${UPLOAD_DIRECTORY_POLL_MS}));
              }
            }
            const changed = this.changed;
            const attached = Array.from(input.files || []);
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
            return {
              count: attached.length,
              allReadable,
              fileNames: attached.map((file) => String(file.name || '')),
              relativeRoots: attached.map((file) => String(file.webkitRelativePath || '').split('/')[0] || file.name || ''),
              changed,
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
        if (info.webkitdirectory && result?.fileNames?.length && findUploadAcceptMismatch(result.fileNames, info.accept)) {
          await this.clearFileInput(scoped.target, { nodeId: node.nodeId, objectId });
          return { ok: false, reason: 'file_type_not_accepted' };
        }
        if (!isUploadApplied(result, clean, info.webkitdirectory)) {
          if (info.webkitdirectory && !result?.changed) await this.guardLateDirectoryEnumeration(scoped.target, objectId, clean);
          await this.clearFileInput(scoped.target, { nodeId: node.nodeId, objectId });
          return { ok: false, reason: 'upload_not_applied' };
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
            functionDeclaration: 'function() { this.input.removeEventListener("change", this.listener, true); }',
          }).catch(logIgnored);
          await this.sendCommand(scoped.target, 'Runtime.releaseObject', { objectId: trackerId }).catch(logIgnored);
        }
        if (objectId) await this.sendCommand(scoped.target, 'Runtime.releaseObject', { objectId }).catch(logIgnored);
        if (targetObjectId) await this.sendCommand(scoped.target, 'Runtime.releaseObject', { objectId: targetObjectId }).catch(logIgnored);
      }
    });
  }

  async clickAt(tabId, { x, y }) {
    return this.withSession(tabId, async (target) => this.dispatchClickInView(tabId, target, x, y));
  }

  async inspectPoint(tabId, { x, y }) {
    const point = this.modelPointToCss(tabId, x, y);
    if (!point) return null;
    const nx = point.cssX;
    const ny = point.cssY;
    try {
      return await this.withSession(tabId, async (target) => {
        const res = await this.evaluate(target, `(() => {
          ${labelHelpersSource()}
          const hostHit = document.elementFromPoint(${nx}, ${ny});
          if (!hostHit) return null;
          let hit = hostHit;
          while (hit.shadowRoot) {
            const inner = hit.shadowRoot.elementFromPoint(${nx}, ${ny});
            if (!inner || inner === hit) break;
            hit = inner;
          }
          const el = hostHit.closest?.(${JSON.stringify(INTERACTIVE_QUERY)}) || hostHit;
          const named = hit.closest?.(${JSON.stringify(INTERACTIVE_QUERY)}) || hit;
          const tag = String(el.tagName || '').toLowerCase();
          if (tag === 'iframe' || tag === 'frame') return null;
          const ariaLabel = asText(named.getAttribute?.('aria-label') || '');
          const computed = accessibleName(named, ariaLabel);
          return {
            tag,
            role: (el.getAttribute?.('role') || '').toLowerCase(),
            ariaLabel: computed || ariaLabel,
            text: asText(named.innerText || named.textContent || named.value || ''),
            name: named.getAttribute?.('name') || '',
            placeholder: asText(named.getAttribute?.('placeholder') || ''),
            href: el.getAttribute?.('href') || '',
            resolvedHref: resolvedHrefOf(el),
            resolvedFormAction: resolvedFormActionOf(named),
          };
        })()`);
        return res && typeof res === 'object' ? res : null;
      });
    } catch {
      return null;
    }
  }

  async focusedKeyDestination(tabId, { key }) {
    try {
      return await this.withSession(tabId, async (target) => {
        const res = await this.evaluate(target, `(() => {
          ${labelHelpersSource()}
          let el = document.activeElement;
          while (el) {
            while (el.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
            if (!/^(?:iframe|frame)$/i.test(el.tagName)) break;
            const doc = el.contentDocument;
            if (!doc) return null;
            el = doc.activeElement;
          }
          if (!el) return '';
          const formAction = resolvedFormActionOf(el);
          if (${key === 'Space'}) return formAction;
          if (el.matches('a[href], area[href]')) return resolvedHrefOf(el);
          return formAction || enterFormActionOf(el);
        })()`);
        return typeof res === 'string' ? res : null;
      });
    } catch {
      return null;
    }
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

  async formInput(tabId, { ref, text, option, checked, frameId, sessionId }) {
    return this.withSession(tabId, async (target) => {
      if (!ref) return { ok: false, reason: 'missing_ref' };
      const scopedResult = await this.scopeStrict(target, { sessionId, frameId });
      if (!scopedResult.ok) return scopedResult;
      const scoped = scopedResult.scoped;
      ({ text, option } = await this.resolveSecretInput(scoped, { text, option }));
      let result;
      try {
        result = await this.evaluate(scoped.target, buildFormInputScript(ref, text, option, checked), { userGesture: true, contextId: scoped.contextId });
      } catch (err) {
        if (err?.isDialogOpened) throw err;
        if (isContextLostError(err)) {
          return { ok: false, reason: 'context_destroyed' };
        }
        throw err;
      }
      if (result?.editable) {
        if (typeof text !== 'string') return { ok: false, reason: 'needs_text' };
        return this.typeInScope(scoped, { ref, text });
      }
      if (result?.ok) return { ok: true, detail: result.detail ?? (result.value != null ? `value=${result.value}` : `checked=${result.checked}`) };
      return { ok: false, reason: result?.reason || 'not_editable', ...(result?.detail ? { detail: result.detail } : {}) };
    });
  }

  async readFrameTexts(target) {
    const hasSecrets = Boolean(this.storedSecretsByTab.get(target.tabId)?.size);
    const blocks = [];
    const { unread, uncertainBlankCount = 0, results = [] } = await this.eachChildFrame(target, { filter: readableFrameUrl, timeoutMs: FRAME_READ_TIMEOUT_MS }, async (scope, meta) => {
      const useSecrets = hasSecrets && Boolean(scope.contextId);
      const frameUrl = useSecrets ? (meta.url || await this.frameUrlForScope(scope)) : '';
      const storedSecretValues = useSecrets ? this.storedSecretValuesForTab(target.tabId, frameUrl) : [];
      const read = await this.evaluate(scope.target, buildReadTextScript(undefined, storedSecretValues), { contextId: scope.contextId });
      let body = String(read?.text || '').trim();
      if (hasSecrets && !scope.contextId && body) {
        const scrubUrl = meta.url || await this.frameUrlForScope(scope);
        body = scrubSecretText(body, this.storedSecretValuesForTab(target.tabId, scrubUrl));
      }
      return body ? frameTextBlock(meta.url, body) : '';
    });
    for (const item of results) {
      if (item.value) blocks.push(item.value);
    }
    blocks.push(...unreadFrameNotes(unread, uncertainBlankCount));
    return blocks.join('\n');
  }

  async readText(tabId, { ref, cursor, maxLength, frameId, sessionId } = {}) {
    return this.withSession(tabId, async (target) => {
      const hasSecrets = Boolean(this.storedSecretsByTab.get(tabId)?.size);
      let baseExpression;
      try {
        baseExpression = buildReadTextScript(ref);
      } catch {
        return { ok: false, reason: 'bad_ref' };
      }
      const scopeOptions = ref ? { sessionId, frameId } : {};
      let scoped;
      try {
        scoped = await this.scopeFor(target, scopeOptions);
      } catch (err) {
        if (err?.isDialogOpened) throw err;
        return { ok: false, reason: 'not_found' };
      }
      const buildExpression = async (scope) => {
        if (!hasSecrets || !scope.contextId) return baseExpression;
        const frameUrl = await this.frameUrlForScope(scope);
        return buildReadTextScript(ref, this.storedSecretValuesForTab(tabId, frameUrl));
      };
      const raw = await this.evaluateScoped(target, scopeOptions, buildExpression, scoped);
      if (!raw?.ok) return { ok: false, reason: raw?.reason || 'not_found' };
      let text = String(raw.text ?? '');
      if (hasSecrets && !scoped.contextId && text) {
        const frameUrl = await this.frameUrlForScope(scoped);
        text = scrubSecretText(text, this.storedSecretValuesForTab(tabId, frameUrl));
      }
      if (ref && (frameId || sessionId)) {
        text = redactSensitiveBodyText(text);
      }
      if (!ref) {
        text = [text, await this.readFrameTexts(target)].filter(Boolean).join('\n');
      }
      const sliced = sliceRead(text, { cursor, maxLength });
      if (sliced.invalid) return { ok: false, reason: 'invalid_cursor' };
      if (sliced.stale) {
        return { ok: true, detail: 'stale: the page changed the text already read. Call read again with no cursor.' };
      }
      const tail = sliced.truncated ? `cursor=${sliced.cursor}` : 'end';
      return {
        ok: true,
        detail: `source=${raw.source} offset=${sliced.offset} length=${sliced.length} ${tail}\n${sliced.content}`,
        download: {
          complete: !sliced.truncated,
          text: sliced.content,
        },
      };
    });
  }

  async isFrameInActiveModal(target, frameId, frameParents) {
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
        owner = await this.sendCommand(target, 'DOM.getFrameOwner', { frameId: id });
      } catch {
        return false;
      }
      if (!owner?.backendNodeId) return false;
      let objectId;
      try {
        const resolved = await this.sendCommand(target, 'DOM.resolveNode', { backendNodeId: owner.backendNodeId });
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
        });
        if (result?.exceptionDetails || !result?.result?.value) return false;
      } catch {
        return false;
      } finally {
        if (objectId) await ignoreErrorAsync(() => this.sendCommand(target, 'Runtime.releaseObject', { objectId }));
      }
    }
    return true;
  }

  async extractTable(tabId, { ref, cursor, maxRows, maxLength, format, frameId, sessionId } = {}) {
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
      const scopeOptions = ref ? { sessionId, frameId } : {};
      let scoped;
      try {
        scoped = await this.scopeFor(target, scopeOptions);
      } catch (err) {
        if (err?.isDialogOpened) throw err;
        return { ok: false, reason: 'not_found' };
      }
      let raw = await this.evaluateScoped(target, scopeOptions, expression, scoped);
      if (!ref && !raw?.ok && raw?.reason === 'no_table') {
        if (!raw?.hasActiveModal) {
          const childRaw = await this.findInChildFrames(target, expression);
          if (childRaw?.ok) raw = childRaw;
        } else {
          const childRaw = await this.findInChildFrames(target, async (_scope, meta) => {
            if (meta.sessionId || !meta.frameId) return null;
            return (await this.isFrameInActiveModal(target, meta.frameId, meta.frameParents)) ? expression : null;
          });
          if (childRaw?.ok) raw = childRaw;
        }
      }
      return formatExtractedTable(raw, { format: kind, maxRows: pageRows, maxLength: pageLength, cursor });
    });
  }

  async textInChildFrames(target, text, commandOptions = {}) {
    const expression = buildWaitProbeScript({ text, state: 'visible' });
    const { unread = [], uncertainBlankCount = 0, results = [] } = await this.eachChildFrame(target, { filter: readableFrameUrl, timeoutMs: FRAME_READ_TIMEOUT_MS, ...commandOptions }, async (scope) => {
      const probe = await this.evaluate(scope.target, expression, { contextId: scope.contextId, ...commandOptions });
      return Boolean(probe?.present);
    });
    return {
      present: results.some((item) => Boolean(item.value)),
      unread,
      uncertainBlankCount,
    };
  }

  async waitFor(tabId, { ref, text, url, state, timeoutMs, frameId, sessionId, signal } = {}) {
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
      let expression;
      try {
        expression = buildWaitProbeScript({ ref, text, url, state });
      } catch {
        return { ok: false, reason: 'bad_ref' };
      }
      const scopeOptions = { ...(ref ? { sessionId, frameId } : {}), ...commandOptions };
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
        while (true) {
          if (signal?.aborted) return { ok: false, reason: 'aborted' };
          if (Date.now() >= deadline) return { ok: false, reason: 'timeout' };
          const probe = await Promise.race([
            this.evaluateScoped(target, scopeOptions, expression, scoped, commandOptions),
            aborted,
          ]);
          if (signal?.aborted) return { ok: false, reason: 'aborted' };
          if (Date.now() >= deadline) return { ok: false, reason: 'timeout' };
          if (checkChildText && (!waitUrl || probe?.urlMatched)) {
            const childResult = probe?.present ? { present: false, unread: [] } : await this.textInChildFrames(target, text, commandOptions);
            if (signal?.aborted) return { ok: false, reason: 'aborted' };
            if (Date.now() >= deadline) return { ok: false, reason: 'timeout' };
            const present = Boolean(probe?.present || childResult.present);
            const matched = state === 'hidden' ? !present : present;
            if (matched) {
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

  async findSearch(tabId) {
    return this.withSession(tabId, async (target) => {
      const script = buildFindSearchScript();
      const scoped = await this.scopeFor(target);
      let result = await this.evaluateScoped(target, {}, script, scoped);
      if (!result?.fields?.length) {
        const childResult = await this.findInChildFrames(target, script, (candidate) => Boolean(candidate?.ok && candidate.fields?.length));
        if (childResult?.ok) result = childResult;
      }
      if (!result?.ok) return { ok: false, reason: result?.reason || 'search_failed' };
      return { ok: true, detail: formatSearchDetail(result) };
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

  async findInChildFrames(target, scriptOrBuilder, accept = (result) => Boolean(result?.ok)) {
    let found = null;
    const { unread = [], uncertainBlankCount = 0 } = await this.eachChildFrame(target, { filter: readableFrameUrl, concurrency: 1 }, async (scope, meta) => {
      const script = typeof scriptOrBuilder === 'function' ? await scriptOrBuilder(scope, meta) : scriptOrBuilder;
      if (!script) return false;
      const result = await this.evaluate(scope.target, script, { contextId: scope.contextId });
      if (!accept(result)) return false;
      found = { ...result, frame: { frameId: meta.frameId, sessionId: meta.sessionId, url: meta.url } };
      return true;
    });
    if (found) return found;
    if (!unread.length && !uncertainBlankCount) return null;
    const unreadFrames = unread.map((frameUrl) => redactFrameLabel(frameUrl));
    const notes = unreadFrameNotes(unread, uncertainBlankCount);
    return {
      ok: false,
      ...(unreadFrames.length ? { unreadFrames } : {}),
      ...(uncertainBlankCount > 0 ? { uncertainBlankCount } : {}),
      ...(notes.length ? { detail: notes.join('\n') } : {}),
    };
  }

  async find(tabId, { query }) {
    return this.withSession(tabId, async (target) => {
      const hasSecrets = Boolean(this.storedSecretsByTab.get(tabId)?.size);
      const scoped = await this.scopeFor(target);
      const buildScript = async (scope) => {
        if (!hasSecrets || !scope.contextId) return buildFindScript(query, []);
        const url = await this.frameUrlForScope(scope);
        return buildFindScript(query, this.storedSecretValuesForTab(tabId, url));
      };
      let result = await this.evaluateScoped(target, {}, buildScript, scoped);
      let matchedChildFrame = null;
      if (!result?.ok && result?.reason !== 'empty') {
        const frameScript = hasSecrets
          ? async (scope, meta) => {
            const url = meta.url || await this.frameUrlForScope(scope);
            matchedChildFrame = { scope, url };
            return buildFindScript(query, scope.contextId ? this.storedSecretValuesForTab(tabId, url) : []);
          }
          : buildFindScript(query, []);
        const childResult = await this.findInChildFrames(target, frameScript);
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
        if (matchedChildFrame && !matchedChildFrame.scope?.contextId) {
          text = scrubSecretText(text, this.storedSecretValuesForTab(tabId, matchedChildFrame.url));
        } else if (!matchedChildFrame && !scoped.contextId) {
          const url = await this.frameUrlForScope(scoped);
          text = scrubSecretText(text, this.storedSecretValuesForTab(tabId, url));
        }
      }
      if (result.blocked) return { ok: true, detail: `found "${text}" - blocked by inert content or an open modal dialog, so it is not listed in the next observation` };
      if (!result.listed) return { ok: true, detail: `found "${text}" - scrolled into view` };
      this.cachedSnapshot = null;
      return { ok: true, detail: `found "${text}" - listed in the next observation, tagged (found)` };
    });
  }

  async type(tabId, { ref, text, append = false, press_enter, frameId, sessionId }) {
    return this.withSession(tabId, async (target) => {
      if (!ref) return { ok: false, reason: 'missing_ref' };
      const scopedResult = await this.scopeStrict(target, { sessionId, frameId });
      if (!scopedResult.ok) return scopedResult;
      const scoped = scopedResult.scoped;
      ({ text } = await this.resolveSecretInput(scoped, { text }));
      return this.typeInScope(scoped, { ref, text, append, pressEnter: press_enter });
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

  async typeInScope(scoped, { ref, text, append = false, pressEnter = false }) {
    const preTypeToken = text ? crypto.randomUUID() : '';
    let focused;
    try {
      focused = await this.evaluate(scoped.target, buildFocusAndSelectScript(ref, append, preTypeToken), { userGesture: true, contextId: scoped.contextId });
    } catch (err) {
      if (err?.isDialogOpened) throw err;
      if (isContextLostError(err)) {
        return { ok: false, reason: 'context_destroyed' };
      }
      throw err;
    }
    if (focused && focused.ok === false) return focused;

    const expectedText = append === true ? (focused?.previousValue || '') + (text || '') : text;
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
        await dispatchKeyPress((params) => this.sendCommand(scoped.target, 'Input.dispatchKeyEvent', params), 'Backspace');
        const settled = await ignoreErrorAsync(() => this.evaluate(scoped.target, buildSettledReadValueScript(ref), { contextId: scoped.contextId }), null);
        deleted = settled === '';
      }
      const cleared = deleted ? { ok: true, value: '' } : focused?.richText || focused?.directValue
        ? await this.evaluate(scoped.target, buildCommitValueScript(ref, '', secretMarker), { userGesture: true, contextId: scoped.contextId })
        : { ok: !focused?.previousValue, value: focused?.previousValue || '' };
      if (!cleared?.ok || cleared.value !== '') return valueFailure(cleared, 'not_cleared');
      let current = null;
      try {
        current = await this.evaluate(scoped.target, buildReadValueScript(ref, replacePlain), { contextId: scoped.contextId });
      } catch {
        return { ok: false, reason: 'not_cleared' };
      }
      if ((replacePlain ? current?.value : current) !== '') return { ok: false, reason: 'not_cleared' };
      if (storedSecrets?.delete(current?.clearedMarker)) this.cachedSnapshot = null;
    } else if (text) {
      const typed = !focused?.directValue;
      if (!typed) {
        const committed = await this.evaluate(scoped.target, buildCommitValueScript(ref, expectedText, secretMarker), { userGesture: true, contextId: scoped.contextId });
        if (secretMarker) this.rememberStoredSecrets(storedSecrets, secretMarker, committed?.storedSecretValues, committed?.secretIdentity || focused?.secretIdentity, scoped.secretDomains, scoped.secretEntryHost, scoped.secretEntryOrigin);
        if (!committed?.ok) return valueFailure(committed, 'not_applied');
      } else {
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
      const check = await ignoreErrorAsync(() => this.evaluate(scoped.target, buildTypedTextCheckScript(ref, expectedText, focused?.previousValue, typed, scoped.secretInput, replacePlain, secretMarker, expectedIdentity, focused?.tagName, preTypeToken), { contextId: scoped.contextId }), null);
      if (secretMarker) this.rememberStoredSecrets(storedSecrets, secretMarker, check?.storedSecretValues, check?.secretIdentity || focused?.secretIdentity, scoped.secretDomains, scoped.secretEntryHost, scoped.secretEntryOrigin);
      if (storedSecrets?.delete(check?.clearedMarker)) this.cachedSnapshot = null;
      detail = check?.detail;
      if (!check?.applied) return valueFailure(check, 'not_applied');
    }

    if (append !== true && focused?.previousValue?.length) {
      detail = [detail, `replaced ${focused.previousValue.length} chars`].filter(Boolean).join('; ');
    }

    if (pressEnter) {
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

  async pressKey(tabId, { key, modifiers }) {
    const combo = splitKeyCombo(key);
    const names = [...modifierNames(combo.modifiers), ...modifierNames(modifiers)];
    if (!isKnownKeyName(combo.key)) return { ok: false, reason: 'unknown_key' };
    if (names.some((name) => !MODIFIER_BITS.has(name))) return { ok: false, reason: 'unknown_modifier' };
    return this.withSession(tabId, async (target) => {
      await dispatchKeyPress((params) => this.sendCommand(target, 'Input.dispatchKeyEvent', params), combo.key, modifierBits(names));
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
      if (hit?.ok && typeof hit.x === 'number') {
        const offset = !scoped.local && frameId && !hit.frameOffsetApplied ? await this.frameOffset(target, frameId) : { x: 0, y: 0 };
        const inputTarget = scoped.local ? scoped.target : target;
        if (!(await this.isPageHidden(inputTarget))) {
          await this.sendCommand(inputTarget, 'Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: hit.x + offset.x,
            y: hit.y + offset.y,
          });
        }
      }
      return hit?.ok ? hit : { ok: false, reason: hit?.reason || 'not_found' };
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
    const armed = await this.evaluate(target, buildSettleWatchScript()).then(() => true, () => false);
    const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    try {
      while (Date.now() - started < limit) {
        if (this.hasBlockingDialog()) return 'dialog';
        const now = Date.now();
        const inflight = this.blockingRequestCount({ since, now });
        const idle = armed ? await this.evaluate(target, buildSettleReadScript()).catch(() => -1) : -1;
        const domQuiet = !(idle >= 0) || idle >= quietMs;
        if (domQuiet && networkIsQuiet({ inflight, lastEventAt: this.lastNetAt, now, quietMs })) return 'quiet';
        await pause(hiddenSettleDelayMs(idle, quietMs));
      }
      return 'timeout';
    } finally {
      if (armed) await this.evaluate(target, buildSettleStopScript()).catch(logIgnored);
    }
  }
  hasBlockingDialog() {
    return Boolean(this.pendingDialog);
  }


  async acknowledgeDialog(tabId, accept, promptText) {
    if (!this.session || this.session.tabId !== tabId) {
      return { ok: false, reason: !this.session ? 'no_session' : 'tab_mismatch' };
    }
    const entry = this.currentPendingDialogEntry();
    const dialog = entry?.dialog || this.pendingDialog;
    const target = entry?.target || this.pendingDialogTarget || this.session.target;
    const params = { accept: accept !== false };
    if (dialog?.type === 'prompt' || promptText) params.promptText = String(promptText || '');
    try {
      await this.sendCommand(target, 'Page.handleJavaScriptDialog', params);
      this.clearPendingDialog({ tabId: target.tabId, sessionId: target.sessionId || '' });
      return { ok: true, detail: accept === false ? 'dismissed' : 'accepted' };
    } catch (err) {
      return { ok: false, reason: err?.message || 'dialog_failed' };
    }
  }

  async savePdf(tabId, { landscape, printBackground, filename, maxBytes } = {}) {
    return this.withSession(tabId, async (target) => {
      try {
        const printParams = {};
        if (landscape !== undefined) printParams.landscape = Boolean(landscape);
        if (printBackground !== undefined) printParams.printBackground = Boolean(printBackground);

        const result = await this.sendCommand(target, 'Page.printToPDF', printParams);
        const data = result?.data;
        if (!data || typeof data !== 'string') {
          return { ok: false, reason: 'pdf_failed' };
        }

        const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
        const byteLimit = clampInt(maxBytes, 1, MAX_PDF_BYTES, MAX_PDF_BYTES);
        if (Math.floor(data.length * 3 / 4) - padding > byteLimit) {
          return { ok: false, reason: 'size_limit_exceeded' };
        }
        const decoded = decodeBase64Pdf(data);

        const pages = countPdfPages(decoded.binaryString);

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

        const safeName = sanitizePdfFilename(filename, targetTitle);
        const blob = decoded.createBlob();
        if (!saveBlobToFile(blob, safeName)) return { ok: false, reason: 'download_failed' };

        const redactedUrl = redactNetUrl(targetUrl);
        const pageText = pages === 1 ? '1 page' : `${pages} pages`;
        const downloadEntry = {
          guid: `pdf-${Date.now()}`,
          filename: `${safeName} (${pageText})`,
          url: redactedUrl,
          state: 'unconfirmed',
          received: 0,
          total: decoded.byteLength,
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

  async saveDownload(tabId, { content, format, filename, maxBytes } = {}) {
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
