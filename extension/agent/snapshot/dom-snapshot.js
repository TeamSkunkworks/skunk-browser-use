import { interactionScopeSource } from './interaction-scope.js';
import { clipText, textHelpersSource } from '../page-tools.js';
import { deepActiveElement, domMethod, domRoots, frameDocument, isFrameElement } from './dom-traversal.js';
import { composeFrameTexts, frameOwnerShown, FRAME_TEXT_LIMIT, frameTextHelpersSource, SRCDOC_FRAME_LABEL } from './snapshot-frames.js';
import {
  accessibleName, asText, computedStyleOf, flatTextOf, hasLayoutBox, hiddenElement, insideClosedDetails, isDesignModeEditor,
  isSensitiveValue, isValueControl, labelScope, maskingHelpersSource, maskSelectOptionLabel, maskSelectValue, maskSensitivePlainText,
  maskSensitiveText, parentNodeOf, redactSensitiveBodyText, sensitiveTextAncestorFlags, sensitiveValueFlags, stripPrivateUse,
} from './snapshot-masking.js';
import { composePageText, pageTextHelpersSource, zeroAreaClip } from './snapshot-page-text.js';
import { captchaDetectionHelpersSource, captchaKindFromUrlText, detectCaptchaWidgets } from '../captcha/captcha-detection.js';

export {
  formatUnreadFrameLabels, FRAME_TEXT_LIMIT, frameLabelHelpersSource, frameTextBlock, isNonEmptyFrameDoc,
  MAX_FRAME_PROBES, MAX_FRAME_TEXTS, redactFrameLabel, SRCDOC_FRAME_LABEL, uncheckedBlankFramesNote, unreadFramesNote,
} from './snapshot-frames.js';
export {
  maskSensitivePlainText, maskSensitiveText, redactSensitiveBodyText, SECRET_INPUT_ATTRIBUTE, secretFieldIdentity,
  sensitiveFieldFlags, sensitiveValueFlags,
} from './snapshot-masking.js';
export { composePageText, pageModalHelpersSource } from './snapshot-page-text.js';

const PAGE_TEXT_LIMIT = 4000;
const LIVE_TEXT_LIMIT = 1000;
export const CONTEXT_ROW_TEXT_LIMIT = 300;
export const PDF_VIEWER_NOTE = "This tab shows a PDF in Chrome's viewer, and its text cannot be read from the page. Do not click viewer controls (print, download, save to Drive) unless the goal asks for them.";
const BACKGROUND_TAB_NOTE = 'This tab is in the background, so Chrome has paused its rendering. Lazy-loaded content (infinite lists, lazy images and sections) does not load while it stays hidden, so scrolling will not add new items here.';
export const CLIPPED_ELEMENTS_NOTE = 'Some interactive elements are clipped by an ancestor. Scroll the containing area, or click a listed ref to scroll a scrollable area into view. Otherwise reveal the clipping ancestor; page scrolling alone may not reveal it.';
export const COLLAPSED_ELEMENTS_NOTE = 'Some interactive elements are inside collapsed panels. Expand the panel before using their refs.';

export const INTERACTIVE_QUERY = [
  'button',
  'a[href]',
  'area[href]',
  'input',
  'select',
  'textarea',
  'summary',
  'progress',
  'meter',
  '[role="button"]',
  '[role="link"]',
  '[role="menuitem"]',
  '[role="treeitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  ...['gridcell', 'row', 'columnheader', 'rowheader', 'cell'].flatMap((role) =>
    ['aria-selected', 'aria-expanded', 'aria-sort'].map((attribute) => `[role="${role}"][${attribute}]`),
  ),
  '[role="tab"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="searchbox"]',
  '[role="textbox"]',
  '[role="combobox"]',
  '[role="slider"]',
  '[role="spinbutton"]',
  '[role="progressbar"]',
  '[role="meter"]',
  '[role="option"]',
  '[onclick]',
  '[tabindex]:not([tabindex^="-"]):not(h1,h2,h3,h4,h5,h6,p,blockquote,pre)',
  '[contenteditable="true"]',
  '[contenteditable=""]',
  '[contenteditable="plaintext-only"]',
].join(',');

const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';
export const CUSTOM_INTERACTIVE_ROLES = [
  'button', 'link', 'menuitem', 'treeitem', 'menuitemcheckbox', 'menuitemradio',
  'tab', 'checkbox', 'radio', 'switch', 'searchbox', 'textbox', 'combobox', 'slider',
  'spinbutton', 'progressbar', 'meter', 'option',
];
export const CUSTOM_GRID_ROLES = ['gridcell', 'row', 'columnheader'];
const CUSTOM_GRID_ATTRIBUTES = ['aria-selected', 'aria-expanded', 'aria-sort'];

function customElementState(el) {
  if (!el || el.namespaceURI !== HTML_NAMESPACE) return '';
  if (typeof el.localName !== 'string' || !el.localName.includes('-')) return '';
  if (typeof el.hasAttribute !== 'function' || el.hasAttribute('role')) return '';
  try {
    if (typeof el.matches === 'function' && el.matches(':defined')) return 'defined';
  } catch {
    return '';
  }
  return 'undefined';
}

function isCustomRoleCandidate(el) {
  return customElementState(el) === 'defined';
}

function acceptedCustomRole(role, hasAttribute) {
  const name = String(role || '').toLowerCase();
  if (!name) return '';
  if (CUSTOM_GRID_ROLES.includes(name)) {
    return CUSTOM_GRID_ATTRIBUTES.some((attribute) => hasAttribute(attribute)) ? name : '';
  }
  return CUSTOM_INTERACTIVE_ROLES.includes(name) ? name : '';
}

export function describedCustomRole(node, axRole) {
  const localName = String(node?.localName || '');
  if (!localName.includes('-') || String(node?.nodeName || '') !== localName.toUpperCase()) return '';
  const names = new Set();
  const attributes = node?.attributes || [];
  for (let index = 0; index < attributes.length; index += 2) names.add(attributes[index]);
  if (names.has('role')) return '';
  return acceptedCustomRole(axRole, (attribute) => names.has(attribute));
}

export function collectCustomElements(root = document) {
  const elements = [];
  const roots = [root];
  for (let index = 0; index < roots.length; index += 1) {
    for (const el of roots[index].querySelectorAll('*')) {
      if (isCustomRoleCandidate(el)) elements.push(el);
      if (el.shadowRoot) roots.push(el.shadowRoot);
      if (isFrameElement(el)) {
        const frame = frameDocument(el);
        if (frame) roots.push(frame);
      }
    }
  }
  return elements;
}

function interactiveCustomRole(el, roles) {
  if (!isCustomRoleCandidate(el)) return '';
  return acceptedCustomRole(roles.get(el), (attribute) => el.hasAttribute(attribute));
}

export function customRolePagePrelude() {
  return `${frameDocument}
${isFrameElement}
const HTML_NAMESPACE = ${JSON.stringify(HTML_NAMESPACE)};
const CUSTOM_INTERACTIVE_ROLES = ${JSON.stringify(CUSTOM_INTERACTIVE_ROLES)};
const CUSTOM_GRID_ROLES = ${JSON.stringify(CUSTOM_GRID_ROLES)};
const CUSTOM_GRID_ATTRIBUTES = ${JSON.stringify(CUSTOM_GRID_ATTRIBUTES)};
const customElementState = ${customElementState.toString()};
const isCustomRoleCandidate = ${isCustomRoleCandidate.toString()};
const acceptedCustomRole = ${acceptedCustomRole.toString()};
const interactiveCustomRole = ${interactiveCustomRole.toString()};`;
}

export function customRoleCountExpression() {
  return `(() => { ${customRolePagePrelude()} return (${collectCustomElements.toString()})().length; })()`;
}

export function escapeObservationText(text) {
  return String(text).replace(/[\\"]/g, '\\$&');
}

function quoteObservationText(text) {
  return `"${escapeObservationText(text)}"`;
}

export function composePageTextSource({ includeLabelHelpers = true, storedSecretValues = [] } = {}) {
  const source = pageTextHelpersSource();
  return includeLabelHelpers ? `${labelHelpersSource(storedSecretValues)}\n${source}` : source;
}

function collapseObservationLineBreaks(value) {
  return String(value ?? '').replace(/[\v\f\r\n\u0085\u2028\u2029]+/g, ' ');
}

function flatObservationField(value) {
  return collapseObservationLineBreaks(value).replace(/\s+/g, ' ');
}

function rawHrefOf(el) {
  const href = el.getAttribute?.('href')
    ?? el.getAttributeNS?.('http://www.w3.org/1999/xlink', 'href');
  if (el.matches?.('a') && el.namespaceURI === 'http://www.w3.org/2000/svg') {
    if (el.href && el.href.animVal !== el.href.baseVal) return el.href.animVal;
  }
  return href;
}

function resolvedHrefOf(el) {
  const href = rawHrefOf(el);
  if (href === null || href === undefined) return '';
  try {
    return new URL(href, el.baseURI).href;
  } catch {
    return '';
  }
}

function isSubmitControl(el) {
  const tag = String(el?.tagName || '').toLowerCase();
  const type = String(el?.type || '').toLowerCase();
  return (tag === 'button' && type === 'submit') || (tag === 'input' && (type === 'submit' || type === 'image'));
}

function formSubmitActionOf(submitter, form, base) {
  const action = domMethod(submitter, 'hasAttribute')?.call(submitter, 'formaction')
    ? domMethod(submitter, 'getAttribute')?.call(submitter, 'formaction')
    : domMethod(form, 'getAttribute')?.call(form, 'action');
  try {
    return new URL(action || base.ownerDocument.URL, base.baseURI).href;
  } catch {
    return null;
  }
}

function resolvedFormActionOf(el) {
  if (!isSubmitControl(el) || !el.form) return '';
  return formSubmitActionOf(el, el.form, el);
}

function isAllowedNavigationTarget(target) {
  return ['', '_self', '_top', '_parent'].includes(String(target ?? '').toLowerCase());
}

function baseTargetOf(node) {
  return node?.ownerDocument?.querySelector?.('base[target]')?.getAttribute?.('target') ?? '';
}

function linkTargetOf(el) {
  return el?.getAttribute?.('target') ?? baseTargetOf(el);
}

function formTargetOf(submitter, form) {
  return domMethod(submitter, 'getAttribute')?.call(submitter, 'formtarget')
    ?? domMethod(form, 'getAttribute')?.call(form, 'target')
    ?? baseTargetOf(submitter || form);
}

function enterFormTargetOf(el) {
  if (String(el?.tagName || '').toLowerCase() !== 'input' || !el.form) return '';
  const form = el.form;
  const root = domMethod(form, 'getRootNode')?.call(form) || form.ownerDocument;
  for (const candidate of root?.querySelectorAll('button, input[type="submit" i], input[type="image" i]') || []) {
    if (candidate.form !== form || !isSubmitControl(candidate)) continue;
    return domMethod(candidate, 'matches')?.call(candidate, ':disabled') ? '' : formTargetOf(candidate, form);
  }
  return formTargetOf(null, form);
}

function enterFormActionOf(el, cache) {
  if (String(el?.tagName || '').toLowerCase() !== 'input' || !el.form) return '';
  const form = el.form;
  if (cache && cache.has(form)) return cache.get(form);
  const root = domMethod(form, 'getRootNode')?.call(form) || form.ownerDocument;
  let action;
  for (const candidate of root?.querySelectorAll('button, input[type="submit" i], input[type="image" i]') || []) {
    if (candidate.form !== form || !isSubmitControl(candidate)) continue;
    action = domMethod(candidate, 'matches')?.call(candidate, ':disabled') ? '' : formSubmitActionOf(candidate, form, candidate);
    break;
  }
  if (action === undefined) action = formSubmitActionOf(null, form, form);
  if (cache) cache.set(form, action);
  return action;
}


function imageMapHostOf(el) {
  if (!el || String(el.tagName || '').toUpperCase() !== 'AREA') return null;
  const map = typeof el.closest === 'function' ? el.closest('map') : null;
  if (!map) return null;
  const mapName = typeof map.getAttribute === 'function' ? map.getAttribute('name') : '';
  const names = new Set([mapName || map.name, map.id].map((value) => String(value || '').trim().toLowerCase()).filter(Boolean));
  if (!names.size) return null;
  const root = (typeof map.getRootNode === 'function' ? map.getRootNode() : null) || map.ownerDocument || document;
  if (!root || typeof root.querySelectorAll !== 'function') return null;
  let fallback = null;
  for (const img of root.querySelectorAll('img[usemap]')) {
    const usemap = String((typeof img.getAttribute === 'function' ? img.getAttribute('usemap') : img.useMap) || '').trim();
    if (!usemap.startsWith('#')) continue;
    if (!names.has(usemap.slice(1).trim().toLowerCase())) continue;
    if (!fallback) fallback = img;
    const box = typeof img.getBoundingClientRect === 'function' ? img.getBoundingClientRect() : null;
    const visible = typeof img.checkVisibility !== 'function' || img.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    if (box && box.width > 0 && box.height > 0 && visible) return img;
  }
  return fallback;
}

function areaRectOf(el, img = imageMapHostOf(el)) {
  if (!img || typeof img.getBoundingClientRect !== 'function') return null;
  const imgRect = img.getBoundingClientRect();
  const imgLeft = imgRect.left != null ? imgRect.left : (imgRect.x || 0);
  const imgTop = imgRect.top != null ? imgRect.top : (imgRect.y || 0);
  const imgWidth = imgRect.width || 0;
  const imgHeight = imgRect.height || 0;
  if (!(imgWidth > 0 && imgHeight > 0)) {
    return { x: imgLeft, y: imgTop, width: 0, height: 0, top: imgTop, left: imgLeft, right: imgLeft, bottom: imgTop };
  }
  const getAttr = (name) => (typeof el.getAttribute === 'function' ? el.getAttribute(name) : el[name]);
  const shape = String(getAttr('shape') || 'rect').trim().toLowerCase();
  const rawCoords = String(getAttr('coords') || '').trim();
  const nums = rawCoords ? rawCoords.split(/[\s,;]+/).filter(Boolean).map(Number).filter(Number.isFinite) : [];
  let x1 = 0;
  let y1 = 0;
  let x2 = 0;
  let y2 = 0;
  if (shape === 'default') {
    x2 = imgWidth;
    y2 = imgHeight;
  } else if (shape === 'circle' || shape === 'circ') {
    if (nums.length >= 3 && nums[2] > 0) {
      x1 = nums[0] - nums[2];
      y1 = nums[1] - nums[2];
      x2 = nums[0] + nums[2];
      y2 = nums[1] + nums[2];
    }
  } else if (shape === 'poly' || shape === 'polygon') {
    const pairs = nums.length - (nums.length % 2);
    if (pairs >= 4) {
      x1 = Infinity;
      y1 = Infinity;
      x2 = -Infinity;
      y2 = -Infinity;
      for (let i = 0; i < pairs; i += 2) {
        if (nums[i] < x1) x1 = nums[i];
        if (nums[i] > x2) x2 = nums[i];
        if (nums[i + 1] < y1) y1 = nums[i + 1];
        if (nums[i + 1] > y2) y2 = nums[i + 1];
      }
    }
  } else if (nums.length >= 4) {
    x1 = Math.min(nums[0], nums[2]);
    y1 = Math.min(nums[1], nums[3]);
    x2 = Math.max(nums[0], nums[2]);
    y2 = Math.max(nums[1], nums[3]);
  } else if (!rawCoords) {
    x2 = imgWidth;
    y2 = imgHeight;
  }
  const left = imgLeft + Math.max(0, Math.min(imgWidth, x1));
  const top = imgTop + Math.max(0, Math.min(imgHeight, y1));
  const right = imgLeft + Math.max(0, Math.min(imgWidth, x2));
  const bottom = imgTop + Math.max(0, Math.min(imgHeight, y2));
  const width = Math.max(0, right - left);
  const height = Math.max(0, bottom - top);
  return { x: left, y: top, width, height, top, left, right, bottom };
}

function elementRectOf(el) {
  if (String(el?.tagName || '').toUpperCase() === 'AREA') {
    const rect = areaRectOf(el);
    if (rect) return rect;
  }
  return el.getBoundingClientRect();
}

export function areaLayoutHelpersSource() {
  return [imageMapHostOf, areaRectOf, elementRectOf].map((fn) => fn.toString()).join('\n');
}

export function labelHelpersSource(secretValues = []) {
  const fns = [
    domMethod, collapseObservationLineBreaks, rawHrefOf, resolvedHrefOf, resolvedFormActionOf, isSubmitControl, formSubmitActionOf,
    isAllowedNavigationTarget, baseTargetOf, linkTargetOf, formTargetOf, enterFormTargetOf, enterFormActionOf,
    imageMapHostOf, areaRectOf, elementRectOf,
  ];
  return [textHelpersSource(), maskingHelpersSource(secretValues), fns.map((fn) => fn.toString()).join('\n')].join('\n');
}

export function formatObservationLine(item) {
  const ref = item?.ref ? `[${item.ref}] ` : '';
  const role = collapseObservationLineBreaks(item?.role || item?.tag || 'element');
  const rawName = item?.ariaLabel || item?.placeholder || item?.text || item?.name || '';
  const name = clipText(flatObservationField(maskSensitivePlainText(redactSensitiveBodyText(rawName))), 80);
  const parts = [`${ref}${role} ${quoteObservationText(name)}`];
  if (item?.context?.text) parts.push(`${item.context.kind} ${JSON.stringify(collapseObservationLineBreaks(item.context.text))}`);
  const rawValue = item?.value;
  const isSensitive = isSensitiveValue(item?.flags) || item?.type === 'password';
  const isToggle = item?.type === 'checkbox' || item?.type === 'radio';
  const isRange = ['slider', 'spinbutton', 'progressbar', 'meter'].includes(role);
  if (rawValue && !(isToggle && rawValue === 'on')) {
    const shown = isSensitive ? maskSensitiveText(String(rawValue)) : clipText(flatObservationField(maskSensitivePlainText(redactSensitiveBodyText(String(rawValue)))), 80);
    if (shown && (shown !== name || item?.tag === 'select' || isRange)) parts.push(`value=${quoteObservationText(shown)}`);
  }
  if (item?.showHref && item.href) parts.push(`href=${quoteObservationText(clipText(flatObservationField(maskSensitivePlainText(redactSensitiveBodyText(item.href))), 120))}`);
  if (item?.min !== undefined) parts.push(`min=${quoteObservationText(clipText(flatObservationField(item.min), 80))}`);
  if (item?.max !== undefined) parts.push(`max=${quoteObservationText(clipText(flatObservationField(item.max), 80))}`);
  if (item?.type === 'file') parts.push('file-input');
  if (item?.state) parts.push(collapseObservationLineBreaks(item.state));
  if (item?.region) parts.push(`region=${collapseObservationLineBreaks(item.region)}`);
  if (!item?.ref && item?.rect && Number.isFinite(item.rect.x)) {
    parts.push(`bounds=${item.rect.x},${item.rect.y},${item.rect.width},${item.rect.height}`);
  }
  if (Number.isInteger(item?.maxLength) && item.maxLength >= 0) parts.push(`maxlength=${item.maxLength}`);
  if (item?.options?.length) parts.push(`options=${item.options.slice(0, 8).map((option) => collapseObservationLineBreaks(option)).join('|')}`);
  if (item?.optionCount > (item?.options?.length || 0)) parts.push(`(+${item.optionCount - (item.options?.length || 0)} more)`);
  if (item?.found) parts.push('(found)');
  if (item?.hidden) parts.push('(hidden)');
  else if (item?.inViewport === false) parts.push(`(${collapseObservationLineBreaks(item.direction || 'below')})`);
  return parts.join(' ');
}

function observationKeyOf(item) {
  return JSON.stringify([
    item.role || item.tag || 'element',
    clipText(String(item.ariaLabel || item.placeholder || item.text || item.name || '').replace(/\s+/g, ' '), 80),
  ]);
}

const OBSERVATION_ENTRY_KEYS = new Set(['ref', 'region', 'line']);

const deeplyFrozenTrees = new WeakSet();

function freezeSnapshotNode(value, seen) {
  if (!value || typeof value !== 'object' || deeplyFrozenTrees.has(value) || seen.has(value)) return value;
  seen.add(value);
  if (!Object.isFrozen(value)) Object.freeze(value);
  for (const entry of Object.values(value)) freezeSnapshotNode(entry, seen);
  deeplyFrozenTrees.add(value);
  return value;
}

export function freezeSnapshotTree(value) {
  if (!value || typeof value !== 'object' || deeplyFrozenTrees.has(value)) return value;
  return freezeSnapshotNode(value, new Set());
}

export function isObservationEntry(item) {
  return Boolean(item)
    && typeof item === 'object'
    && Object.hasOwn(item, 'ref')
    && typeof item.line === 'string'
    && typeof item.region === 'string'
    && Object.keys(item).every((key) => OBSERVATION_ENTRY_KEYS.has(key));
}

export function observationEntries(items) {
  const ordered = (Array.isArray(items) ? items : [])
    .filter((item) => item && typeof item === 'object')
    .sort((a, b) => Number(a.inViewport === false) - Number(b.inViewport === false));
  const counts = new Map();
  for (const item of ordered) {
    if (!isObservationEntry(item)) counts.set(observationKeyOf(item), (counts.get(observationKeyOf(item)) || 0) + 1);
  }
  return ordered.map((item) => (isObservationEntry(item)
    ? {
      ref: item.ref,
      region: collapseObservationLineBreaks(item.region),
      line: item.line,
    }
    : {
      ref: item.ref,
      region: collapseObservationLineBreaks(item.region || ''),
      line: formatObservationLine({ ...item, region: '', context: counts.get(observationKeyOf(item)) > 1 ? item.context : undefined, showHref: counts.get(observationKeyOf(item)) > 1 }),
    }));
}

export function formatObservationLines(items) {
  return formatObservationEntries(observationEntries(items));
}

export function formatObservationEntries(entries) {
  const lines = [];
  let current = '';
  for (const entry of entries) {
    if (entry.region !== current) {
      lines.push(entry.region ? `[${entry.region}]` : '[no region]');
      current = entry.region;
    }
    lines.push(entry.line);
  }
  return lines.join('\n');
}

export function viewportGapOf(rect, view) {
  const top = rect.top != null ? rect.top : (rect.y || 0);
  const left = rect.left != null ? rect.left : (rect.x || 0);
  const height = rect.height || 0;
  const width = rect.width || 0;
  const bottom = rect.bottom != null ? rect.bottom : top + height;
  const right = rect.right != null ? rect.right : left + width;
  if (bottom <= 0) return { direction: 'above', distance: -bottom };
  if (top >= view.height) return { direction: 'below', distance: top - view.height };
  if (right <= 0) return { direction: 'left', distance: -right };
  if (left >= view.width) return { direction: 'right', distance: left - view.width };
  return { direction: '', distance: 0 };
}

export function clearAgyRefs(root, keep, roots) {
  for (const scope of (roots?.length ? roots : domRoots(root, frameDocument))) {
    if (!keep && scope.defaultView) {
      try { delete scope.defaultView[Symbol.for('agy.refCounter')]; } catch {}
    }
    try {
      for (const el of scope.querySelectorAll('[data-agy-ref],[data-agy-found]')) {
        if (!keep || !keep.has(el)) el.removeAttribute('data-agy-ref');
        el.removeAttribute('data-agy-found');
      }
    } catch {}
  }
}

export function controlCheckedState(el) {
  const ariaChecked = el.getAttribute('aria-checked');
  if (el.indeterminate || ariaChecked === 'mixed') return 'mixed';
  return el.checked || ariaChecked === 'true' ? 'checked' : '';
}

export function controlDisabled(el) {
  if (!el) return false;
  try {
    if (typeof el.matches === 'function' && el.matches(':disabled')) return true;
  } catch {}
  if (Boolean(el.disabled)) return true;
  const seen = new Set();
  for (let node = el; node && !seen.has(node);) {
    seen.add(node);
    let value = null;
    try {
      value = typeof node.getAttribute === 'function' ? node.getAttribute('aria-disabled') : null;
    } catch {}
    if (value === 'true') return true;
    if (value === 'false') return false;
    try {
      node = node.assignedSlot
        || node.parentElement
        || (node.parentNode && typeof node.parentNode.getAttribute === 'function' ? node.parentNode : null)
        || node.getRootNode?.()?.host
        || node.parentNode?.host
        || null;
    } catch {
      break;
    }
  }
  try {
    if (typeof el.closest === 'function') {
      const nearest = el.closest('[aria-disabled]');
      if (nearest) return typeof nearest.getAttribute === 'function' && nearest.getAttribute('aria-disabled') === 'true';
      return Boolean(el.closest('[aria-disabled="true"]'));
    }
  } catch {}
  return false;
}

export function iconAltTextOf(el, ancestorClipOf) {
  if (typeof el.querySelectorAll !== 'function') return '';
  const clippedOut = (img, rect) => {
    const clip = ancestorClipOf(img);
    if (clip.collapsed) return true;
    const left = Math.max(rect.left, clip.left);
    const right = Math.min(rect.right, clip.right);
    const top = Math.max(rect.top, clip.top);
    const bottom = Math.min(rect.bottom, clip.bottom);
    return right <= left || bottom <= top;
  };
  const hiddenImage = (img) => {
    for (let node = img; node; node = node.parentElement) {
      if (typeof node.getAttribute === 'function' && node.getAttribute('aria-hidden') === 'true') return true;
      if (node === el) break;
    }
    if (typeof img.getBoundingClientRect === 'function') {
      const rect = img.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) return true;
      if (ancestorClipOf && clippedOut(img, rect)) return true;
    }
    const view = img.ownerDocument?.defaultView;
    const style = typeof view?.getComputedStyle === 'function' ? view.getComputedStyle(img) : null;
    return Boolean(style && ['hidden', 'collapse'].includes(style.visibility));
  };
  const alts = [];
  for (const img of el.querySelectorAll('img[alt], input[type="image" i][alt]')) {
    if (alts.length >= 5) break;
    if (hiddenImage(img)) continue;
    const alt = String(img.getAttribute('alt') || '').replace(/\s+/g, ' ').trim();
    if (alt) alts.push(Array.from(alt).slice(0, 80).join(''));
  }
  return alts.join(' | ');
}

function createAncestorClipping(styleOf) {
  const unboundedClip = { left: -Infinity, right: Infinity, top: -Infinity, bottom: Infinity, collapsed: false };
  let clipCache = new WeakMap();
  const ownClipCache = new WeakMap();
  const collapsedPanels = new WeakSet();

  function registerCollapsedPanels(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    let changed = false;
    for (const control of root.querySelectorAll('[aria-expanded="false"][aria-controls]')) {
      for (const id of (control.getAttribute('aria-controls') || '').trim().split(/\s+/)) {
        const panel = root.getElementById?.(id);
        if (panel && !collapsedPanels.has(panel)) {
          collapsedPanels.add(panel);
          ownClipCache.delete(panel);
          changed = true;
        }
      }
    }
    if (changed) clipCache = new WeakMap();
  }

  function clipBoxOf(el, clipX, clipY, contentBox = false) {
    const rect = el.getBoundingClientRect();
    const offsetWidth = el.offsetWidth;
    const offsetHeight = el.offsetHeight;
    const scaleX = offsetWidth > 0 ? rect.width / offsetWidth : 1;
    const scaleY = offsetHeight > 0 ? rect.height / offsetHeight : 1;
    const style = contentBox ? styleOf(el) : null;
    const paddingLeft = contentBox ? (parseFloat(style?.paddingLeft) || 0) * scaleX : 0;
    const paddingRight = contentBox ? (parseFloat(style?.paddingRight) || 0) * scaleX : 0;
    const paddingTop = contentBox ? (parseFloat(style?.paddingTop) || 0) * scaleY : 0;
    const paddingBottom = contentBox ? (parseFloat(style?.paddingBottom) || 0) * scaleY : 0;
    const left = (rect.left ?? rect.x ?? 0) + (el.clientLeft || 0) * scaleX + paddingLeft;
    const top = (rect.top ?? rect.y ?? 0) + (el.clientTop || 0) * scaleY + paddingTop;
    const svg = el.namespaceURI === 'http://www.w3.org/2000/svg';
    const width = (svg && !el.clientWidth ? rect.width : (el.clientWidth ?? rect.width) * scaleX) - paddingLeft - paddingRight;
    const height = (svg && !el.clientHeight ? rect.height : (el.clientHeight ?? rect.height) * scaleY) - paddingTop - paddingBottom;
    return {
      left: clipX ? left : -Infinity,
      right: clipX ? left + width : Infinity,
      top: clipY ? top : -Infinity,
      bottom: clipY ? top + height : Infinity,
      scaleX,
      scaleY,
      collapsed: (clipX && width <= 0) || (clipY && height <= 0) || collapsedPanels.has(el),
    };
  }

  function scaleBound(value, scale, offset) {
    return Number.isFinite(value) ? value * scale + offset : value;
  }

  function intersectClips(a, b, offsetX = 0, offsetY = 0, scaleX = 1, scaleY = 1) {
    return {
      left: Math.max(a.left, scaleBound(b.left, scaleX, offsetX)),
      right: Math.min(a.right, scaleBound(b.right, scaleX, offsetX)),
      top: Math.max(a.top, scaleBound(b.top, scaleY, offsetY)),
      bottom: Math.min(a.bottom, scaleBound(b.bottom, scaleY, offsetY)),
      collapsed: a.collapsed || b.collapsed,
    };
  }

  function establishesContainingBlock(el, style, fixed) {
    if (!style || style.display === 'none' || style.display === 'contents') return false;
    if (!fixed && style.position && style.position !== 'static') return true;
    const transformable = !/^(inline|table-column|table-column-group)$/.test(style.display);
    if (transformable && [style.transform, style.perspective, style.translate, style.rotate, style.scale]
      .some((value) => value && value !== 'none')) return true;
    if (el !== el.ownerDocument?.documentElement
        && [style.filter, style.backdropFilter].some((value) => value && value !== 'none')) return true;
    if (/(^|\s)(layout|paint|strict|content)(\s|$)/.test(style.contain || '')
        || style.contentVisibility === 'auto') return true;
    return (style.willChange || '').split(',').some((value) => {
      const property = value.trim();
      return (transformable && /^(transform|perspective|translate|rotate|scale)$/.test(property))
        || (el !== el.ownerDocument?.documentElement && /^(filter|backdrop-filter)$/.test(property))
        || property === 'contain';
    });
  }

  function viewportOverflowOf(el, style) {
    const doc = el.ownerDocument;
    if (el === doc?.scrollingElement || el === doc?.documentElement) return true;
    if (el !== doc?.body || doc.documentElement?.tagName !== 'HTML' || el.tagName !== 'BODY') return false;
    const rootStyle = styleOf(doc.documentElement);
    return rootStyle
      && (rootStyle.overflowX || rootStyle.overflow || 'visible') === 'visible'
      && (rootStyle.overflowY || rootStyle.overflow || 'visible') === 'visible'
      && !/(^|\s)(size|inline-size|layout|paint|strict|content)(\s|$)/.test(rootStyle.contain || '')
      && !/(^|\s)(size|inline-size|layout|paint|strict|content)(\s|$)/.test(style.contain || '');
  }

  function ownClipOf(el) {
    if (!el || typeof el !== 'object') return unboundedClip;
    if (ownClipCache.has(el)) return ownClipCache.get(el);
    const style = styleOf(el);
    let clip = unboundedClip;
    if (style && style.display !== 'none' && style.display !== 'contents' && style.display !== 'inline'
        && !viewportOverflowOf(el, style)) {
      if (zeroAreaClip(style)) {
        const box = clipBoxOf(el, true, true);
        clip = { ...box, right: box.left, bottom: box.top };
      } else {
        const paint = /(^|\s)(paint|strict|content)(\s|$)/.test(style.contain || '');
        const clipX = paint || /^(hidden|clip|auto|scroll)$/.test(style.overflowX || style.overflow);
        const clipY = paint || /^(hidden|clip|auto|scroll)$/.test(style.overflowY || style.overflow);
        if (clipX || clipY) clip = clipBoxOf(el, clipX, clipY);
      }
    }
    ownClipCache.set(el, clip);
    return clip;
  }

  function ancestorClipOf(el) {
    if (!el) return unboundedClip;
    if (clipCache.has(el)) return clipCache.get(el);
    const style = styleOf(el);
    let parent = parentNodeOf(el);
    if (style?.position === 'absolute' || style?.position === 'fixed') {
      const fixed = style.position === 'fixed';
      while (parent && !establishesContainingBlock(parent, styleOf(parent), fixed)) {
        parent = parentNodeOf(parent);
      }
    }
    const clip = parent ? intersectClips(ancestorClipOf(parent), ownClipOf(parent)) : unboundedClip;
    clipCache.set(el, clip);
    return clip;
  }

  return { unboundedClip, registerCollapsedPanels, clipBoxOf, intersectClips, ancestorClipOf };
}

export function ancestorClippingHelpersSource() {
  return [parentNodeOf, zeroAreaClip, createAncestorClipping].map((fn) => fn.toString()).join('\n');
}

export function getFrameContextScript() {
  return `function () {
    ${ancestorClippingHelpersSource()}
    const styles = new WeakMap();
    const styleOf = (el) => {
      if (!styles.has(el)) styles.set(el, el.ownerDocument.defaultView.getComputedStyle(el));
      return styles.get(el);
    };
    const { registerCollapsedPanels, clipBoxOf, intersectClips, ancestorClipOf } = createAncestorClipping(styleOf);
    const roots = new Set();
    let opacityHidden = false;
    for (let el = this; el; el = parentNodeOf(el)) {
      const root = el.getRootNode();
      if (!roots.has(root)) {
        roots.add(root);
        registerCollapsedPanels(root);
      }
      if (!opacityHidden) {
        const elStyle = styleOf(el);
        const opacity = elStyle?.opacity === '' || elStyle?.opacity == null ? 1 : Number(elStyle.opacity);
        if (opacity === 0) opacityHidden = true;
      }
    }
    const ownStyle = styleOf(this);
    const ownRect = this.getBoundingClientRect();
    const view = this.ownerDocument?.defaultView;
    const scrollX = Number.isFinite(view?.scrollX) ? view.scrollX : 0;
    const scrollY = Number.isFinite(view?.scrollY) ? view.scrollY : 0;
    const rectRight = Number.isFinite(ownRect.right) ? ownRect.right : ownRect.left + ownRect.width;
    const rectBottom = Number.isFinite(ownRect.bottom) ? ownRect.bottom : ownRect.top + ownRect.height;
    const isFixed = ownStyle?.position === 'fixed';
    const offscreen = isFixed
      ? (rectRight <= 0 || rectBottom <= 0
        || (Number.isFinite(view?.innerWidth) && view.innerWidth > 0 && ownRect.left >= view.innerWidth)
        || (Number.isFinite(view?.innerHeight) && view.innerHeight > 0 && ownRect.top >= view.innerHeight))
      : (rectRight + scrollX <= 0 || rectBottom + scrollY <= 0);
    const hostHidden = !(ownRect.width > 0 && ownRect.height > 0)
      || ownStyle?.display === 'none'
      || ownStyle?.visibility === 'hidden'
      || ownStyle?.visibility === 'collapse'
      || opacityHidden
      || offscreen
      || (typeof this.checkVisibility === 'function' && !this.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
    const box = clipBoxOf(this, true, true, true);
    const context = { x: box.left, y: box.top, scaleX: box.scaleX, scaleY: box.scaleY, clip: intersectClips(ancestorClipOf(this), box) };
    if (hostHidden) context.hostHidden = true;
    return context;
  }`;
}

export function getSnapshotScript({ stableRefs = false, refBase = 0, refBases = [refBase], customRoleSource = 'new WeakMap()', frameContext = null, storedSecretValues = [] } = {}) {
  return `(function () {
  const createAncestorClipping = ${createAncestorClipping.toString()};
  ${labelHelpersSource(storedSecretValues)}
  ${captchaDetectionHelpersSource()}
  const createInteractionScope = ${interactionScopeSource()};
  ${composePageTextSource({ includeLabelHelpers: false })}
  ${frameTextHelpersSource()}
  const controlDisabled = ${controlDisabled.toString()};
  const controlCheckedState = ${controlCheckedState.toString()};
  const iconAltTextOf = ${iconAltTextOf.toString()};
  ${deepActiveElement}
  const clearAgyRefs = ${clearAgyRefs.toString()};
  const viewportGapOf = ${viewportGapOf.toString()};
  const observationKeyOf = ${observationKeyOf.toString()};
  ${customRolePagePrelude()}
  const PAGE_TEXT_LIMIT = ${PAGE_TEXT_LIMIT};
  const LIVE_TEXT_LIMIT = ${LIVE_TEXT_LIMIT};
  const CONTEXT_ROW_TEXT_LIMIT = ${CONTEXT_ROW_TEXT_LIMIT};
  const BACKGROUND_TAB_NOTE = ${JSON.stringify(BACKGROUND_TAB_NOTE)};
  const CLIPPED_ELEMENTS_NOTE = ${JSON.stringify(CLIPPED_ELEMENTS_NOTE)};
  const COLLAPSED_ELEMENTS_NOTE = ${JSON.stringify(COLLAPSED_ELEMENTS_NOTE)};
  return (${function inPageSnapshot({ STABLE_REFS, REF_BASE, REF_BASES, FRAME_CONTEXT, interactiveQuery, customElementRoles, createInteractionScope }) {
    function viewportSize() {
      return FRAME_CONTEXT?.viewport || { width: window.innerWidth || 1280, height: window.innerHeight || 800 };
    }

    const styleCache = new WeakMap();
    const styleOf = (el) => {
      if (!el || typeof el !== 'object') return null;
      if (styleCache.has(el)) return styleCache.get(el);
      const style = computedStyleOf(el);
      styleCache.set(el, style);
      return style;
    };
    const { unboundedClip, registerCollapsedPanels, clipBoxOf, intersectClips, ancestorClipOf } = createAncestorClipping(styleOf);

    const rootNodes = new WeakMap();
    const docRootsCache = new WeakMap();
    const allSnapshotRoots = [];
    const seenSnapshotRoots = new Set();

    function recordSnapshotRoot(root) {
      if (!root || seenSnapshotRoots.has(root)) return;
      seenSnapshotRoots.add(root);
      allSnapshotRoots.push(root);
    }

    function discoverDocRoots(doc) {
      if (!doc) return [];
      if (docRootsCache.has(doc)) return docRootsCache.get(doc);
      const roots = [];
      const seen = new Set();
      function scan(root) {
        if (!root || seen.has(root)) return;
        seen.add(root);
        roots.push(root);
        recordSnapshotRoot(root);
        registerCollapsedPanels(root);
        const ownShadow = root.shadowRoot;
        if (ownShadow) scan(ownShadow);
        if (typeof root.querySelectorAll !== 'function') return;
        let hosts = rootNodes.get(root);
        if (!hosts) {
          try {
            hosts = root.querySelectorAll('*');
          } catch {
            hosts = [];
          }
          rootNodes.set(root, hosts);
        }
        for (const host of hosts) {
          if (host && host.shadowRoot) scan(host.shadowRoot);
        }
      }
      scan(doc);
      docRootsCache.set(doc, roots);
      return roots;
    }

    function visibilityGapOf(el, rect, offsetX, offsetY, outerClip, scaleX = 1, scaleY = 1) {
      if (zeroAreaClip(styleOf(el))) return { direction: 'clipped', distance: 0 };
      const clip = intersectClips(outerClip, ancestorClipOf(el), offsetX, offsetY, scaleX, scaleY);
      const left = Math.max(rect.left, clip.left);
      const right = Math.min(rect.right, clip.right);
      const top = Math.max(rect.top, clip.top);
      const bottom = Math.min(rect.bottom, clip.bottom);
      if (right <= left || bottom <= top) {
        return {
          direction: clip.collapsed ? 'collapsed' : 'clipped',
          distance: Math.max(clip.left - rect.right, rect.left - clip.right, clip.top - rect.bottom, rect.top - clip.bottom, 0),
        };
      }
      return viewportGapOf({ left, right, top, bottom }, viewportSize());
    }

    const blockedBy = createInteractionScope({ rootsOf: discoverDocRoots });
    const activeElements = new WeakMap();
    const formActionCache = new WeakMap();

    function activeElementOf(doc) {
      if (!doc) return null;
      if (activeElements.has(doc)) return activeElements.get(doc);
      let active = null;
      try {
        active = deepActiveElement(doc);
      } catch {}
      activeElements.set(doc, active);
      return active;
    }
    const MAX_VISIBLE = 80;
    const MAX_OFFSCREEN = 20;
    const MAX_HIDDEN_FILE = 20;

    function landmarkOf(el) {
      try {
        if (!el || typeof el.closest !== 'function') return '';
        const selector = 'dialog, [role="dialog"], [role="alertdialog"], nav, main, article, aside, form, header, footer, [role="navigation"], [role="main"], [role="search"], [role="complementary"], [role="form"], [role="banner"], [role="contentinfo"]';
        const node = el.closest(selector) || imageMapHostOf(el)?.closest?.(selector);
        if (!node) return '';
        const tag = String(node.tagName || '').toLowerCase();
        const role = node.getAttribute ? (node.getAttribute('role') || '') : '';
        const label = node.getAttribute ? clipText(String(node.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim(), 40) : '';
        const kind = role || tag;
        return label ? `${kind} "${label}"` : kind;
      } catch {
        return '';
      }
    }

    function impliedRole(el, tag, type, role) {
      if (role) return role;
      if (tag === 'textarea') return 'textbox';
      if (tag === 'select') return el.multiple || Number(el.size) > 1 ? 'listbox' : 'combobox';
      if (tag === 'button' || tag === 'summary') return 'button';
      if (tag === 'a' || tag === 'area') return 'link';
      if (tag === 'option') return 'option';
      if (tag === 'progress') return 'progressbar';
      if (tag === 'meter') return 'meter';
      if (tag === 'input') {
        if (type === 'search') return 'searchbox';
        if (type === 'checkbox') return 'checkbox';
        if (type === 'radio') return 'radio';
        if (type === 'range') return 'slider';
        if (type === 'number') return 'spinbutton';
        if (type === 'button' || type === 'submit' || type === 'reset' || type === 'image' || type === 'file') return 'button';
        return 'textbox';
      }
      const editable = el.getAttribute('contenteditable');
      if (editable === '' || editable === 'true' || editable === 'plaintext-only' || isDesignModeEditor(el)) return 'textbox';
      return role;
    }

    function controlState(el) {
      const bits = [];
      if (controlDisabled(el)) bits.push('disabled');
      const checked = controlCheckedState(el);
      if (checked) bits.push(checked);
      const ariaExpanded = el.getAttribute('aria-expanded');
      if (ariaExpanded === 'true') bits.push('expanded');
      else if (ariaExpanded === 'false') bits.push('collapsed');
      else if (el.tagName === 'SUMMARY' && el.parentElement && el.parentElement.tagName === 'DETAILS') {
        bits.push(el.parentElement.open ? 'expanded' : 'collapsed');
      }
      if (activeElementOf(el.ownerDocument || document) === el) bits.push('focused');
      const pressed = el.getAttribute('aria-pressed');
      if (pressed === 'true') bits.push('pressed');
      else if (pressed === 'false' || pressed === 'mixed') bits.push(`pressed=${pressed}`);
      if (el.selected || el.getAttribute('aria-selected') === 'true') bits.push('selected');
      if (el.readOnly || el.getAttribute('aria-readonly') === 'true') bits.push('readonly');
      if (el.required || el.getAttribute('aria-required') === 'true') bits.push('required');
      const sort = el.getAttribute('aria-sort');
      if (sort && sort !== 'none') bits.push(`sort=${sort}`);
      const current = el.getAttribute('aria-current');
      if (current && current !== 'false') bits.push(current === 'true' ? 'current' : `current=${current}`);
      const invalid = el.getAttribute('aria-invalid');
      if (invalid && invalid !== 'false') bits.push('invalid');
      return bits.join(',');
    }


    function describe(el, rect, direction) {
      const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute('type') || '').toLowerCase();
      const explicitRole = (el.getAttribute('role') || interactiveCustomRole(el, customElementRoles)).toLowerCase();
      const role = impliedRole(el, tag, type, explicitRole);
      const rawHref = el.getAttribute('href');
      const href = rawHref || '';
      const hasHref = rawHref !== null;
      const name = el.getAttribute('name') || '';
      const id = el.id || '';
      const placeholder = asText(el.getAttribute('placeholder') || '');
      const title = asText(el.getAttribute('title') || '');
      const alt = asText(el.getAttribute('alt') || '');
      let ariaLabel = asText(el.getAttribute('aria-label') || '');
      const computedName = accessibleName(el, ariaLabel, true);
      if (computedName) ariaLabel = computedName;

      const ownFlags = sensitiveValueFlags(el, ariaLabel);
      const ancestorFlags = sensitiveTextAncestorFlags(el, true);
      const flags = {
        isPassword: Boolean(ownFlags.isPassword || ancestorFlags?.isPassword),
        isPayment: Boolean(ownFlags.isPayment || ancestorFlags?.isPayment),
        isIdentity: Boolean(ownFlags.isIdentity || ancestorFlags?.isIdentity),
        ...(ownFlags.isSecret || ancestorFlags?.isSecret ? { isSecret: true } : {}),
      };
      const sensitive = isSensitiveValue(flags);

      let text = '';
      if (tag === 'input' || tag === 'textarea') {
        const raw = type === 'checkbox' || type === 'radio' ? '' : el.value || '';
        text = flags.isSecret ? raw : asText(raw);
      } else if (tag !== 'select') {
        text = ownFlags.isSecret ? el.textContent || '' : asText(flatTextOf(el).trim());
        if (!isValueControl(el)) text = clipText(text, 80);
      }

      if (sensitive && text) {
        text = '(filled, ' + text.length + ' chars)';
      } else if (tag === 'input' || tag === 'textarea' || isValueControl(el)) {
        text = maskSensitivePlainText(redactSensitiveBodyText(text));
        if (tag !== 'input' && tag !== 'textarea') text = clipText(text, 80);
      }

      let iconAlt = asText(iconAltTextOf(el, ancestorClipOf));
      if (flags.isSecret) iconAlt = '';
      else if (sensitive && iconAlt) iconAlt = '(filled, ' + iconAlt.length + ' chars)';

      let options;
      let optionCount;
      let selectedValue = '';
      if (tag === 'select' && el.options) {
        const all = Array.from(el.options);
        const selected = all.filter((opt) => opt.selected);
        const shown = selected.slice(0, 8);
        for (const opt of all) {
          if (shown.length >= 8) break;
          if (!shown.includes(opt)) shown.push(opt);
        }
        const optionText = (opt) => {
          if (sensitive) return maskSensitiveText(collapseObservationLineBreaks(asText(String(opt.label || opt.text || opt.value || ''))));
          const label = collapseObservationLineBreaks(asText(String(opt.label || opt.text || '')));
          return label ? maskSelectOptionLabel(label) : maskSelectValue(collapseObservationLineBreaks(asText(String(opt.value || ''))));
        };
        options = all.filter((opt) => shown.includes(opt)).map(optionText);
        optionCount = all.length;
        selectedValue = sensitive
          ? maskSensitiveText(selected.map((opt) => collapseObservationLineBreaks(String(opt.label || opt.text || opt.value || ''))).join('|'))
          : selected.map(optionText).join('|');
      }
      let value = tag === 'select' ? selectedValue : (tag === 'input' || tag === 'textarea' || isValueControl(el)) ? text : '';
      let min;
      let max;
      if (['slider', 'spinbutton', 'progressbar', 'meter'].includes(role)) {
        const nativeRange = tag === 'input' && type === 'range';
        const nativeMeter = tag === 'meter';
        const nativeProgress = tag === 'progress';
        const nativeBounded = nativeRange || nativeMeter || nativeProgress;
        const defaultMin = role === 'spinbutton' ? undefined : '0';
        const defaultMax = role === 'spinbutton' ? undefined : '100';
        const nativeMin = nativeRange ? el.min || '0' : nativeMeter ? String(el.min) : '0';
        const nativeMax = nativeRange ? el.max || '100' : String(el.max);
        const nativeNumber = tag === 'input' && type === 'number';
        min = nativeBounded ? nativeMin : ((nativeNumber && el.min) || (el.getAttribute('aria-valuemin') ?? defaultMin));
        max = nativeBounded ? nativeMax : ((nativeNumber && el.max) || (el.getAttribute('aria-valuemax') ?? defaultMax));
        const nativeValue = (tag === 'input' || nativeMeter || (nativeProgress && el.hasAttribute('value'))) ? String(el.value) : '';
        value = asText(el.getAttribute('aria-valuetext') || nativeValue || el.getAttribute('aria-valuenow') || '');
        if (sensitive && value) value = '(filled, ' + value.length + ' chars)';
        else value = maskSensitivePlainText(redactSensitiveBodyText(value));
      }

      return {
        el,
        tag,
        type,
        role,
        text: flags.isSecret ? '' : text,
        placeholder,
        title,
        alt,
        iconAlt,
        maxLength: (tag === 'input' || tag === 'textarea') && el.maxLength >= 0 ? el.maxLength : undefined,
        ariaLabel,
        href,
        hasHref,
        sourceOrigin: String(el.ownerDocument?.defaultView?.location?.origin || ''),
        captchaKind: (role === 'checkbox' || (tag === 'input' && type === 'checkbox'))
          ? captchaKindFromUrlText(el.ownerDocument?.defaultView?.location?.href || '')
          : '',
        resolvedHref: resolvedHrefOf(el),
        resolvedFormAction: resolvedFormActionOf(el),
        enterFormAction: enterFormActionOf(el, formActionCache),
        name,
        id,
        inViewport: !direction,
        direction,
        rect: {
          x: Math.round(rect.x || 0),
          y: Math.round(rect.y || 0),
          width: Math.round(rect.width || 0),
          height: Math.round(rect.height || 0),
          centerX: Math.round((rect.x || 0) + (rect.width || 0) / 2),
          centerY: Math.round((rect.y || 0) + (rect.height || 0) / 2),
        },
        flags,
        options,
        optionCount,
        region: landmarkOf(el),
        state: controlState(el),
        value,
        min,
        max,
      };
    }

    const contextValues = new WeakMap();
    const contextRowNodes = new WeakMap();

    function rowTextNodes(row) {
      if (contextRowNodes.has(row)) return contextRowNodes.get(row);
      const walker = row.ownerDocument.createTreeWalker(row, 4);
      const raw = [];
      let node;
      while (raw.length <= CONTEXT_ROW_TEXT_LIMIT && (node = walker.nextNode())) raw.push(node);
      const nodes = raw.length > CONTEXT_ROW_TEXT_LIMIT ? null : raw.filter((textNode) => {
        const parent = textNode.parentElement;
        if (!parent || parent.closest('input, textarea, select, [contenteditable], [role="textbox"], [role="searchbox"], script, style')) return false;
        return !(typeof parent.checkVisibility === 'function' && !parent.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
      });
      contextRowNodes.set(row, nodes);
      return nodes;
    }

    function contextWord(char) {
      return Boolean(char) && /[\p{L}\p{N}_]/u.test(char);
    }

    const ROW_CONTEXT_SELECTOR = 'tr, li, [role="row"], [role="listitem"], article';
    const GROUP_CONTEXT_SELECTOR = 'fieldset, [role="radiogroup"], [role="group"]';

    function contextDepth(container, selector) {
      let depth = 0;
      for (let node = container; node; node = node.parentElement) {
        if (node.nodeType === 1 && node.matches(selector)) depth += 1;
      }
      return depth;
    }

    function removeContextText(text, value) {
      let result = '';
      let cursor = 0;
      let index;
      while ((index = text.indexOf(value, cursor)) !== -1) {
        const before = text[index - 1] || '';
        const after = text[index + value.length] || '';
        const embedded = (contextWord(value[0]) && contextWord(before)) || (contextWord(value.at(-1)) && contextWord(after));
        result += text.slice(cursor, index) + (embedded ? value : '');
        cursor = index + value.length;
      }
      return result + text.slice(cursor);
    }

    function clipRowContextText(value, cap) {
      const clipped = clipText(value, cap);
      if (clipped.length === value.length) return clipped;
      if (!(contextWord(clipped.at(-1)) && contextWord(value[clipped.length]))) return clipped.trim();
      let end = clipped.length;
      while (end > 0 && contextWord(clipped[end - 1])) end -= 1;
      return clipped.slice(0, end).trim();
    }

    function placeContext(raw, text) {
      const parts = text.split(/ +/).filter(Boolean).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      if (!parts.length) return null;
      const match = new RegExp(parts.join('\\s*'), 'u').exec(raw);
      if (!match) return null;
      return { index: match.index, end: match.index + match[0].length };
    }

    function contextToken(raw, index, step) {
      let cursor = index;
      while (/\s/.test(raw[cursor] || '')) cursor += step;
      if (!contextWord(raw[cursor])) return '';
      const start = cursor;
      while (contextWord(raw[cursor + step])) cursor += step;
      const end = Math.max(start, cursor) + 1;
      return raw.slice(Math.min(start, cursor), end);
    }

    function cleanContextToken(token, secrets) {
      if (!token || token.length > 30) return '';
      if (secrets.some((secret) => secret && (token.includes(secret) || secret.includes(token)))) return '';
      return token;
    }

    function contextOf(el) {
      const group = el.closest('fieldset, [role="radiogroup"], [role="group"]');
      const legend = group?.tagName === 'FIELDSET' ? Array.from(group.children).find((child) => child.tagName === 'LEGEND') : null;
      const scope = labelScope(el);
      const labelledBy = (group?.getAttribute('aria-labelledby') || '').trim().split(/\s+/).filter(Boolean)
        .map((id) => scope.getElementById(id)).filter(Boolean)
        .map((node) => node.innerText || node.textContent || '').join(' ');
      const groupName = labelledBy || group?.getAttribute('aria-label') || (legend ? legend.innerText || '' : '');
      const row = el.closest('tr, li, [role="row"], [role="listitem"], article');
      const rowNodes = row ? rowTextNodes(row) : null;
      const rowText = rowNodes ? rowNodes.filter((node) => !el.contains(node)).map((node) => node.textContent).join(' ') : '';
      const source = groupName || rowText;
      let text = stripPrivateUse(source).replace(/\s+/g, ' ').trim();
      if (!text) return undefined;
      const container = groupName ? group : row;
      if (!contextValues.has(container)) {
        contextValues.set(container, Array.from(typeof container.querySelectorAll === 'function' ? container.querySelectorAll('input, textarea, select, [contenteditable], [role="textbox"], [role="searchbox"]') : [])
          .filter((control) => isValueControl(control) && !['checkbox', 'radio', 'hidden'].includes(control.type))
          .flatMap((control) => {
            const flags = sensitiveValueFlags(control, accessibleName(control, control.getAttribute('aria-label')));
            const regularSensitive = Boolean(flags.isPassword || flags.isPayment || flags.isIdentity);
            const values = control.tagName === 'SELECT'
              ? Array.from(control.selectedOptions, (option) => [option.value, option.label]).flat()
              : [control.value || control.textContent || ''];
            return values.map((value) => ({ value: stripPrivateUse(value).replace(/\s+/g, ' ').trim(), regularSensitive }));
          })
          .filter(({ value, regularSensitive }) => value && (regularSensitive || value.length >= 2))
          .sort((a, b) => b.value.length - a.value.length));
      }
      const masked = maskSensitivePlainText(redactSensitiveBodyText(text));
      const sourceRedacted = masked !== text;
      text = masked;
      for (const { value, regularSensitive } of contextValues.get(container)) {
        text = regularSensitive ? text.split(value).join('') : removeContextText(text, value);
      }
      const normalized = text.replace(/\s+/g, ' ').trim();
      const flat = maskSensitivePlainText(redactSensitiveBodyText(normalized));
      const redacted = sourceRedacted || flat !== normalized;
      if (groupName) {
        const groupText = clipText(flat, 850);
        if (!groupText) return undefined;
        const context = { kind: 'group', text: groupText, depth: contextDepth(group, GROUP_CONTEXT_SELECTOR) };
        if (redacted || groupText.length < flat.length) context.clipped = true;
        return context;
      }
      if (!flat) return undefined;
      const identityText = clipText(flat, 30);
      text = clipRowContextText(flat, 30);
      if (!text) return { kind: 'in', text: '', clipped: true, depth: contextDepth(row, ROW_CONTEXT_SELECTOR), idText: identityText };
      const raw = !redacted && rowNodes ? stripPrivateUse(rowNodes.map((node) => node.textContent || '').join('')).replace(/[\u200b\u00ad]/g, '') : '';
      const placed = raw && maskSensitivePlainText(redactSensitiveBodyText(raw)) === raw ? placeContext(raw, text) : null;
      const context = { kind: 'in', text, depth: contextDepth(row, ROW_CONTEXT_SELECTOR) };
      if (placed) {
        const secrets = contextValues.get(container).map((entry) => entry.value);
        const head = cleanContextToken(contextToken(raw, placed.index - 1, -1), secrets);
        const tail = cleanContextToken(contextToken(raw, placed.end, 1), secrets);
        if (head) context.head = head;
        if (tail) context.tail = tail;
      }
      if (redacted || (!context.tail && text.length < flat.length)) context.clipped = true;
      if (identityText !== text) context.idText = identityText;
      return context;
    }

    function frameLabel(frame) {
      try {
        if (frame && frame.src) return String(frame.src);
      } catch {}
      try {
        const attr = frame && frame.getAttribute && frame.getAttribute('src');
        if (attr) return String(attr);
      } catch {}
      try {
        if (frame && frame.hasAttribute && frame.hasAttribute('srcdoc')) return SRCDOC_FRAME_LABEL;
      } catch {}
      return 'cross-origin-frame';
    }

    function collectInteractiveElements() {
      const seen = new Set();
      const candidates = [];
      const crossOriginFrames = [];
      const documentSources = new Map();
      const rememberDocument = (doc) => {
        if (!doc || doc.nodeType !== 9) return;
        let url = '';
        let origin = '';
        try {
          url = String(doc.URL || '');
          origin = String(doc.defaultView?.location?.origin || '');
        } catch {}
        if (url || origin) documentSources.set(`${url}\u0000${origin}`, { url, origin });
      };
      let omittedBlocked = 0;

      function toggleTypeOf(el) {
        if (!el || String(el.tagName || '').toUpperCase() !== 'INPUT') return '';
        const type = String((typeof el.getAttribute === 'function' && el.getAttribute('type')) || el.type || '').toLowerCase();
        return type === 'checkbox' || type === 'radio' ? type : '';
      }

      function visibleLabelsOf(el) {
        if (!toggleTypeOf(el) || !el.labels) return [];
        let labels = [];
        try {
          labels = Array.from(el.labels);
        } catch {
          return [];
        }
        return labels.filter((label) => {
          if (!label || label.nodeType !== 1 || insideClosedDetails(label)) return false;
          try {
            const rect = label.getBoundingClientRect();
            return Boolean(rect && hasLayoutBox(label, rect));
          } catch {
            return false;
          }
        });
      }

      function consider(el, offsetX, offsetY, outerClip, scaleX = 1, scaleY = 1) {
        if (!el || el.nodeType !== 1 || seen.has(el) || insideClosedDetails(el)) return;
        seen.add(el);
        const areaHost = el.tagName === 'AREA' ? imageMapHostOf(el) : null;
        let layoutEl = areaHost || el;
        function scaledRectOf(raw) {
          const rawTop = raw.top != null ? raw.top : (raw.y || 0);
          const rawLeft = raw.left != null ? raw.left : (raw.x || 0);
          const rawRight = raw.right != null ? raw.right : rawLeft + (raw.width || 0);
          const rawBottom = raw.bottom != null ? raw.bottom : rawTop + (raw.height || 0);
          return {
            x: (raw.x || 0) * scaleX + offsetX,
            y: (raw.y || 0) * scaleY + offsetY,
            width: (raw.width || 0) * scaleX,
            height: (raw.height || 0) * scaleY,
            top: rawTop * scaleY + offsetY,
            left: rawLeft * scaleX + offsetX,
            bottom: rawBottom * scaleY + offsetY,
            right: rawRight * scaleX + offsetX,
          };
        }
        let rect;
        try {
          rect = scaledRectOf(areaHost ? areaRectOf(el, areaHost) : el.getBoundingClientRect());
        } catch {
          return;
        }
        const fileInput = el.tagName === 'INPUT' && el.type === 'file';
        const areaHidden = Boolean(areaHost && typeof el.hasAttribute === 'function' && el.hasAttribute('hidden'));
        let laidOut = !areaHidden && hasLayoutBox(layoutEl, rect);
        let proxyLabel = null;
        let sawBlockedLabel = false;
        if (!laidOut && !fileInput && !areaHost) {
          for (const candidateLabel of visibleLabelsOf(el)) {
            if (blockedBy(candidateLabel)) {
              sawBlockedLabel = true;
              continue;
            }
            let labelRect = null;
            try {
              labelRect = scaledRectOf(candidateLabel.getBoundingClientRect());
            } catch {
              continue;
            }
            if (!labelRect || !hasLayoutBox(candidateLabel, labelRect)) continue;
            proxyLabel = candidateLabel;
            layoutEl = proxyLabel;
            rect = labelRect;
            laidOut = true;
            break;
          }
        }
        if (!fileInput && !laidOut) {
          if (sawBlockedLabel) omittedBlocked += 1;
          return;
        }
        if (blockedBy(layoutEl) || ((areaHost || proxyLabel) && blockedBy(el) === 'inert')) {
          omittedBlocked += 1;
          return;
        }
        const hidden = fileInput && !laidOut;
        const gap = hidden ? { direction: '', distance: 0 } : visibilityGapOf(layoutEl, rect, offsetX, offsetY, outerClip, scaleX, scaleY);
        candidates.push({
          el,
          rect,
          direction: gap.direction,
          distance: gap.distance,
          hidden,
          order: candidates.length,
          found: el.getAttribute('data-agy-found') === '1',
        });
      }

      const thSortValues = [];

      function walkRoot(root, offsetX, offsetY, outerClip = unboundedClip, scaleX = 1, scaleY = 1) {
        if (!root || typeof root.querySelectorAll !== 'function') return;
        if (root.nodeType === 9) {
          rememberDocument(root);
          discoverDocRoots(root);
        } else if (!rootNodes.has(root)) {
          discoverDocRoots(root);
        }
        if (root.nodeType === 9 && root.designMode?.toLowerCase() === 'on') {
          consider(root.body || root.documentElement, offsetX || 0, offsetY || 0, outerClip, scaleX, scaleY);
        }
        let nodes = [];
        try {
          nodes = Array.from(root.querySelectorAll(interactiveQuery));
        } catch {
          nodes = [];
        }
        for (const el of nodes) {
          consider(el, offsetX || 0, offsetY || 0, outerClip, scaleX, scaleY);
        }
        let thNodes = [];
        try {
          thNodes = Array.from(root.querySelectorAll('th[aria-sort]'));
        } catch {
          thNodes = [];
        }
        for (const th of thNodes) {
          if (hiddenElement(th)) continue;
          const sort = String(th.getAttribute('aria-sort') || '').trim();
          if (sort) thSortValues.push(sort);
        }
        const hosts = rootNodes.get(root) || [];
        for (const host of hosts) {
          if (interactiveCustomRole(host, customElementRoles)) consider(host, offsetX || 0, offsetY || 0, outerClip, scaleX, scaleY);
          if (host && host.shadowRoot) walkRoot(host.shadowRoot, offsetX || 0, offsetY || 0, outerClip, scaleX, scaleY);
        }
        let frames = [];
        try {
          frames = Array.from(root.querySelectorAll('iframe, frame'));
        } catch {
          frames = [];
        }
        for (const frame of frames) {
          if (!isFrameElement(frame)) continue;
          if (!frameOwnerShown(frame)) {
            const hiddenInner = frameDocument(frame);
            if (hiddenInner) {
              for (const hiddenRoot of domRoots(hiddenInner, frameDocument)) recordSnapshotRoot(hiddenRoot);
            }
            continue;
          }
          try {
            const inner = frameDocument(frame);
            if (inner) {
              const box = clipBoxOf(frame, true, true, true);
              const inherited = intersectClips(outerClip, ancestorClipOf(frame), offsetX || 0, offsetY || 0, scaleX, scaleY);
              const frameClip = intersectClips(inherited, box, offsetX || 0, offsetY || 0, scaleX, scaleY);
              walkRoot(
                inner,
                (offsetX || 0) + box.left * scaleX,
                (offsetY || 0) + box.top * scaleY,
                frameClip,
                scaleX * box.scaleX,
                scaleY * box.scaleY,
              );
            } else if (!frame.ownerDocument || !blockedBy(frame)) {
              crossOriginFrames.push(frameLabel(frame));
            }
          } catch {
            if (!frame.ownerDocument || !blockedBy(frame)) crossOriginFrames.push(frameLabel(frame));
          }
        }
      }

      walkRoot(
        document,
        FRAME_CONTEXT?.x || 0,
        FRAME_CONTEXT?.y || 0,
        FRAME_CONTEXT?.clip || unboundedClip,
        FRAME_CONTEXT?.scaleX ?? 1,
        FRAME_CONTEXT?.scaleY ?? 1,
      );

      const view = viewportSize();
      const byOrder = (a, b) => a.order - b.order;
      const centerGap = (item) => Math.abs(item.rect.y + item.rect.height / 2 - view.height / 2)
        + Math.abs(item.rect.x + item.rect.width / 2 - view.width / 2);
      const visibleAll = candidates
        .filter((item) => !item.hidden && !item.direction)
        .sort((a, b) => centerGap(a) - centerGap(b) || byOrder(a, b));
      const offscreenAll = candidates
        .filter((item) => !item.hidden && item.direction)
        .sort((a, b) => a.distance - b.distance || byOrder(a, b));
      const hiddenAll = candidates.filter((item) => item.hidden).sort(byOrder);
      const visibleShown = visibleAll.filter((item, index) => item.found || index < MAX_VISIBLE).sort(byOrder);
      const offscreenShown = offscreenAll.filter((item, index) => item.found || index < MAX_OFFSCREEN).sort(byOrder);
      const hiddenShown = hiddenAll.filter((item, index) => item.found || index < MAX_HIDDEN_FILE);
      const offscreenCounts = { above: 0, below: 0, left: 0, right: 0, clipped: 0, collapsed: 0 };
      for (const item of offscreenAll) offscreenCounts[item.direction] += 1;

      return {
        collected: visibleShown.concat(offscreenShown, hiddenShown),
        crossOriginFrames,
        documentSources: [...documentSources.values()],
        omittedBlocked,
        omittedVisible: visibleAll.length - visibleShown.length,
        omittedHiddenFile: hiddenAll.length - hiddenShown.length,
        offscreenCounts,
        thSortStates: thSortValues.join(','),
      };
    }

    function allocateRefs(list) {
      if (!STABLE_REFS) {
        return { refs: list.map((_, index) => index + 1), next: 0 };
      }
      const counterKey = Symbol.for('agy.refCounter');
      let next = Math.max(Number(window[counterKey]) || 0, REF_BASE);
      const validRef = (ref) => REF_BASE
        ? REF_BASES.some((base) => ref > base && ref < base + 1000)
        : ref > 0 && Math.floor(ref / 1000) % 2 === 0 && ref % 1000 !== 0;
      const claimed = new Set();
      const refs = list.map((candidate) => {
        const raw = candidate.el.getAttribute('data-agy-ref') || '';
        const known = /^\d+$/.test(raw) ? Number(raw) : 0;
        if (validRef(known) && known <= next && !claimed.has(known)) {
          claimed.add(known);
          return known;
        }
        return 0;
      });
      const assigned = [];
      for (const ref of refs) {
        if (ref) {
          assigned.push(ref);
          continue;
        }
        if (REF_BASE) {
          const base = REF_BASES.find((base) => next < base + 999);
          if (base === undefined) return null;
          next = Math.max(next + 1, base + 1);
        } else {
          next += 1;
          if (!validRef(next)) next = Math.ceil(next / 2000) * 2000 + 1;
        }
        assigned.push(next);
      }
      return { refs: assigned, next };
    }

    function commitRefs(list, allocation, roots) {
      if (!STABLE_REFS) {
        clearAgyRefs(document, undefined, roots);
        list.forEach((candidate, index) => {
          try { candidate.el.setAttribute('data-agy-ref', String(allocation.refs[index])); } catch {}
        });
        return;
      }
      clearAgyRefs(document, new Set(list.map((candidate) => candidate.el)), roots);
      allocation.refs.forEach((ref, index) => {
        try { list[index].el.setAttribute('data-agy-ref', String(ref)); } catch {}
      });
      try {
        Object.defineProperty(window, Symbol.for('agy.refCounter'), { value: allocation.next, writable: true, configurable: true });
      } catch {}
    }

    const { collected, crossOriginFrames, documentSources, omittedVisible, omittedHiddenFile, omittedBlocked, offscreenCounts, thSortStates } = collectInteractiveElements();
    const allocation = allocateRefs(collected);
    if (!allocation) return { refBlocksRequired: REF_BASES.length + 1 };
    const { refs } = allocation;
    const interactiveList = [];
    for (let index = 0; index < collected.length; index += 1) {
      const candidate = collected[index];
      const item = describe(candidate.el, candidate.rect, candidate.direction);
      const ref = refs[index];
      interactiveList.push({
        ref,
        tag: item.tag,
        type: item.type,
        maxLength: item.maxLength,
        role: item.role,
        text: item.text,
        placeholder: item.placeholder,
        title: item.title,
        alt: item.alt,
        iconAlt: item.iconAlt,
        ariaLabel: item.ariaLabel,
        href: item.href,
        hasHref: item.hasHref,
        sourceOrigin: item.sourceOrigin,
        ...(item.captchaKind ? { captchaKind: item.captchaKind } : {}),
        resolvedHref: item.resolvedHref,
        resolvedFormAction: item.resolvedFormAction,
        enterFormAction: item.enterFormAction,
        name: item.name,
        id: item.id,
        inViewport: item.inViewport,
        direction: item.direction,
        rect: item.rect,
        flags: item.flags,
        options: item.options,
        optionCount: item.optionCount,
        region: item.region || '',
        state: item.state || '',
        value: item.value || '',
        min: item.min,
        max: item.max,
        found: candidate.found,
        ...(candidate.hidden ? { hidden: true } : {}),
      });
    }

    const keys = interactiveList.map((item) => observationKeyOf(item));
    const keyCounts = new Map();
    for (const key of keys) keyCounts.set(key, (keyCounts.get(key) || 0) + 1);
    keys.forEach((key, index) => {
      if (keyCounts.get(key) > 1) interactiveList[index].context = contextOf(collected[index].el);
    });

    const visibleText = asText([
      composePageText(document, { limit: PAGE_TEXT_LIMIT, liveLimit: LIVE_TEXT_LIMIT, roots: discoverDocRoots(document) }),
      ...composeFrameTexts(document, { limit: FRAME_TEXT_LIMIT, liveLimit: FRAME_TEXT_LIMIT, blockedBy }),
    ].filter(Boolean).join('\n'));

    let captchaWidgets = [];
    try { captchaWidgets = detectCaptchaWidgets(); } catch {}

    const offscreenNotes = [
      ['above', 'above the fold. Scroll up to reach them.'],
      ['below', 'below the fold. Scroll down to reach them.'],
      ['left', 'left of the viewport. Scroll left to reach them.'],
      ['right', 'right of the viewport. Scroll right to reach them.'],
    ];
    const notes = [];
    if (omittedBlocked > 0) {
      notes.push(omittedBlocked + ' controls blocked by inert content or an open modal dialog are not listed. Close the open modal dialog or act inside it if one is open.');
    }
    if (omittedVisible > 0) {
      notes.push(omittedVisible + ' visible interactive elements were omitted from this observation. Use find with the element\'s text to reach it.');
    }
    if (omittedHiddenFile > 0) {
      notes.push(omittedHiddenFile + ' hidden file inputs were omitted from this observation. Use find with the file input\'s name or its associated label text to reach it.');
    }
    for (const [direction, phrase] of offscreenNotes) {
      if (offscreenCounts[direction] > 0) notes.push(offscreenCounts[direction] + ' interactive elements are ' + phrase);
    }
    if (offscreenCounts.clipped > 0) notes.push(CLIPPED_ELEMENTS_NOTE);
    if (offscreenCounts.collapsed > 0) notes.push(COLLAPSED_ELEMENTS_NOTE);
    if (document.visibilityState === 'hidden') notes.push(BACKGROUND_TAB_NOTE);

    const viewport = viewportSize();
    const scrollTop = Math.round((document.scrollingElement && document.scrollingElement.scrollTop) || window.scrollY || 0);
    commitRefs(collected, allocation, allSnapshotRoots);

    return {
      url: window.location.href,
      title: document.title || '',
      visibleText,
      interactiveElements: interactiveList,
      documentSources,
      documentSourcesComplete: crossOriginFrames.length === 0,
      ...(thSortStates ? { thSortStates } : {}),
      viewport,
      overflowNote: notes.join('\n'),
      scrollTop,
      crossOriginFrames,
      captchaWidgets,
      pdfViewer: document.contentType === 'application/pdf',
      timestamp: Date.now(),
    };
  }})({
    STABLE_REFS: ${stableRefs ? 'true' : 'false'},
    REF_BASE: ${Math.max(0, Math.floor(Number(refBase)) || 0)},
    REF_BASES: ${JSON.stringify(refBases)},
    FRAME_CONTEXT: ${JSON.stringify(frameContext)},
    interactiveQuery: ${JSON.stringify(INTERACTIVE_QUERY)},
    customElementRoles: (${customRoleSource}),
    createInteractionScope,
  });
})()`;
}
