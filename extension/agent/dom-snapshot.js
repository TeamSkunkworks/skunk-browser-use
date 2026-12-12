import { createInteractionScope } from './interaction-scope.js';
import { capTextWithin, clipText, redactNetUrl, snapCut, textHelpersSource } from './page-tools.js';
import { SECRET_VALUE_MIN_LENGTH } from '../secret-values.js';

export const PAGE_TEXT_LIMIT = 4000;
export const LIVE_TEXT_LIMIT = 1000;
export const FRAME_TEXT_LIMIT = 1000;
export const MAX_FRAME_TEXTS = 8;
export const MAX_FRAME_PROBES = MAX_FRAME_TEXTS * 4;
export const UNREAD_FRAME_LABEL_LIMIT = 5;
export const SRCDOC_FRAME_LABEL = 'about:srcdoc';
export const CONTEXT_ROW_TEXT_LIMIT = 300;
export const PDF_VIEWER_NOTE = "This tab shows a PDF in Chrome's viewer, and its text cannot be read from the page. Do not click viewer controls (print, download, save to Drive) unless the goal asks for them.";
export const BACKGROUND_TAB_NOTE = 'This tab is in the background, so Chrome has paused its rendering. Lazy-loaded content (infinite lists, lazy images and sections) does not load while it stays hidden, so scrolling will not add new items here.';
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

export const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';
export const CUSTOM_INTERACTIVE_ROLES = [
  'button', 'link', 'menuitem', 'treeitem', 'menuitemcheckbox', 'menuitemradio',
  'tab', 'checkbox', 'radio', 'switch', 'searchbox', 'textbox', 'combobox', 'slider',
  'spinbutton', 'progressbar', 'meter', 'option',
];
export const CUSTOM_GRID_ROLES = ['gridcell', 'row', 'columnheader'];
export const CUSTOM_GRID_ATTRIBUTES = ['aria-selected', 'aria-expanded', 'aria-sort'];

export function customElementState(el) {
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

export function isCustomRoleCandidate(el) {
  return customElementState(el) === 'defined';
}

export function acceptedCustomRole(role, hasAttribute) {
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
      if (el.localName === 'iframe' || el.localName === 'frame') {
        try {
          if (el.contentDocument) roots.push(el.contentDocument);
        } catch {}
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
  return `const HTML_NAMESPACE = ${JSON.stringify(HTML_NAMESPACE)};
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

function inertNode(node) {
  return Boolean(node?.inert) || Boolean(node?.hasAttribute?.('inert'));
}

function nativeModalNode(node) {
  try {
    return Boolean(node?.matches?.('dialog:modal'));
  } catch {
    return false;
  }
}

function hiddenStyle(style) {
  return style.display === 'none' || style.contentVisibility === 'hidden';
}

function zeroAreaClip(style) {
  const path = /^inset\(([^)]*)\)$/.exec(String(style?.clipPath || '').trim().replace(/\s*round\b.*$/, ''));
  if (path) {
    const sides = path[1].trim().split(/\s+/).map((side) => (side.endsWith('%') ? parseFloat(side) : NaN));
    if (sides.every(Number.isFinite)) {
      const [top, right = top, bottom = top, left = right] = sides;
      if (top + bottom >= 100 || left + right >= 100) return true;
    }
  }
  const rect = /^rect\(([^)]*)\)$/.exec(String(style?.clip || '').trim());
  if (rect && /^(absolute|fixed)$/.test(style.position)) {
    const [top, right, bottom, left] = rect[1].split(/[\s,]+/).map(parseFloat);
    if (right - left <= 0 || bottom - top <= 0) return true;
  }
  return false;
}

export function escapeObservationText(text) {
  return String(text).replace(/[\\"]/g, '\\$&');
}

function quoteObservationText(text) {
  return `"${escapeObservationText(text)}"`;
}

function styleFor(doc, cache = new Map()) {
  return (node) => {
    let style = cache.get(node);
    if (!style) {
      style = doc.defaultView.getComputedStyle(node);
      cache.set(node, style);
    }
    return style;
  };
}

function parentNodeOf(node) {
  return node.assignedSlot || node.parentElement || node.getRootNode?.().host || null;
}

function insideNode(node, container) {
  for (let cur = node; cur; cur = parentNodeOf(cur)) {
    if (cur === container) return true;
  }
  return false;
}

function childNodesOf(node) {
  if (node?.shadowRoot) return node.shadowRoot.childNodes;
  if (node?.tagName === 'SLOT' && typeof node.assignedNodes === 'function') {
    const assigned = node.assignedNodes({ flatten: true });
    if (assigned.length) return assigned;
  }
  return node?.childNodes || node?.children || [];
}

function closedDetailsSummary(node) {
  return Array.prototype.find.call(node.children || [], (child) => child.tagName === 'SUMMARY');
}

function visibleChildNodesOf(node) {
  if (node.tagName !== 'DETAILS' || node.open) return childNodesOf(node);
  const summary = closedDetailsSummary(node);
  return summary ? [summary] : [];
}

function insideClosedDetails(node) {
  for (let child = node, parent; (parent = parentNodeOf(child)); child = parent) {
    if (parent.tagName === 'DETAILS' && !parent.open && closedDetailsSummary(parent) !== child) return true;
  }
  return false;
}

function hasLayoutBox(el, rect) {
  if (!(rect.width > 0 && rect.height > 0)) return false;
  const formControl = /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName);
  if (typeof el.checkVisibility === 'function') {
    if (!el.checkVisibility({ checkOpacity: !formControl, checkVisibilityCSS: true })) return false;
    const parent = parentNodeOf(el);
    return !formControl || !parent?.checkVisibility || parent.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  }
  const style = computedStyleOf(el);
  return !style || (!hiddenStyle(style) && !['hidden', 'collapse'].includes(style.visibility) && (formControl || style.opacity !== '0'));
}

function renderedNode(el) {
  if (!el || el.nodeType !== 1) return false;
  if (typeof el.checkVisibility === 'function' && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
  if (typeof el.getBoundingClientRect !== 'function') return true;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function reachableNode(doc, node, styleOf = styleFor(doc)) {
  if (insideClosedDetails(node)) return false;
  const hiddenAt = (el) => hiddenStyle(styleOf(el));
  let inert = true;
  let el = node;
  while (el && el !== doc.body) {
    if (hiddenAt(el) || (inert && inertNode(el))) return false;
    if (nativeModalNode(el)) inert = false;
    el = parentNodeOf(el);
  }
  return Boolean(el) && !hiddenAt(el) && (!inert || !inertNode(el));
}

function modalDialogNode(node) {
  if (!node || node.nodeType !== 1 || inertNode(node)) return false;
  if (nativeModalNode(node)) return renderedNode(node);
  if (!node.matches?.('[aria-modal="true"]')) return false;
  if (node.tagName !== 'DIALOG' && !['dialog', 'alertdialog'].includes(node.getAttribute?.('role'))) return false;
  return renderedNode(node);
}

function backdropModalNode(doc, node, styleOf = styleFor(doc)) {
  if (!modalDialogNode(node)) return false;
  if (nativeModalNode(node)) return true;
  const view = doc.defaultView;
  const width = doc.documentElement?.clientWidth ?? view?.visualViewport?.width ?? view?.innerWidth ?? 0;
  const height = doc.documentElement?.clientHeight ?? view?.visualViewport?.height ?? view?.innerHeight ?? 0;
  function coversViewport(target) {
    if (!target || target.nodeType !== 1 || !renderedNode(target)) return false;
    if (view && styleOf(target).pointerEvents === 'none') return false;
    if (typeof target.getBoundingClientRect !== 'function') return true;
    const rect = target.getBoundingClientRect();
    if (!(width > 0 && height > 0)) return rect.width > 0 && rect.height > 0;
    const left = rect.left ?? rect.x ?? 0;
    const top = rect.top ?? rect.y ?? 0;
    const right = rect.right ?? (left + (rect.width || 0));
    const bottom = rect.bottom ?? (top + (rect.height || 0));
    return left <= 0 && top <= 0 && right >= width && bottom >= height;
  }
  if (coversViewport(node)) return true;
  if (!view || styleOf(node).pointerEvents !== 'none') return false;
  function hasBlockingBackdrop(el) {
    for (const child of childNodesOf(el)) {
      if (child.nodeType !== 1 || hiddenStyle(styleOf(child)) || inertNode(child)) continue;
      if (coversViewport(child) || hasBlockingBackdrop(child)) return true;
    }
    return false;
  }
  return hasBlockingBackdrop(node);
}

function selectActiveModalNodes(doc, modals, styleOf = styleFor(doc)) {
  const nativeModals = modals.filter(nativeModalNode);
  if (nativeModals.length) return nativeModals;
  return modals.some((modal) => backdropModalNode(doc, modal, styleOf)) ? modals : [];
}

function activeModalsIn(doc, styleOf = styleFor(doc)) {
  const modals = [];
  function collect(root) {
    for (const node of root.querySelectorAll('dialog, [aria-modal="true"]')) {
      if (modalDialogNode(node) && reachableNode(doc, node, styleOf)) modals.push(node);
    }
    for (const node of root.querySelectorAll('*')) {
      if (node.shadowRoot) collect(node.shadowRoot);
    }
  }
  try { collect(doc); } catch {}
  return selectActiveModalNodes(doc, modals, styleOf);
}

const modalOnlyHelpers = [inertNode, nativeModalNode, styleFor, insideNode, renderedNode, reachableNode, modalDialogNode, backdropModalNode, selectActiveModalNodes, activeModalsIn];
const pageModalHelpers = [hiddenStyle, parentNodeOf, childNodesOf, closedDetailsSummary, insideClosedDetails, ...modalOnlyHelpers];

export function pageModalHelpersSource() {
  return pageModalHelpers.map((fn) => fn.toString()).join('\n');
}

export function composePageTextSource({ includeLabelHelpers = true, storedSecretValues = [] } = {}) {
  return [
    includeLabelHelpers ? labelHelpersSource(storedSecretValues) : '',
    modalOnlyHelpers.map((fn) => fn.toString()).join('\n'),
    zeroAreaClip.toString(),
    `  const composePageText = ${composePageText.toString()};`,
  ].filter(Boolean).join('\n');
}

export function composePageText(doc, { limit = Infinity, liveLimit = Infinity } = {}) {
  const liveQuery = '[role="alert"], [role="status"], [role="alertdialog"], [role="dialog"], [aria-live]:not([aria-live="off"]), dialog[open]';
  const mainQuery = 'main, article, [role="main"]';
  const seen = new Set();
  const styles = new Map();
  const styled = Boolean(doc.body?.childNodes && doc.defaultView);

  const styleOf = styleFor(doc, styles);

  const isHidden = (node) => hiddenStyle(styleOf(node));

  function isBlockLevel(node) {
    return !['inline', 'contents', 'inline-block'].includes(styleOf(node).display);
  }

  const childrenOf = visibleChildNodesOf;
  const isInert = inertNode;
  const isInsideNode = insideNode;
  const isNativeModal = nativeModalNode;
  const isReachable = (node) => reachableNode(doc, node, styleOf);
  const isModalDialog = modalDialogNode;
  const isRendered = renderedNode;
  const selectActiveModals = (modals) => selectActiveModalNodes(doc, modals, styleOf);

  function hasShadowRoot(node) {
    if (node.shadowRoot) return true;
    const children = node.childNodes || [];
    for (let i = 0; i < children.length; i += 1) {
      if (children[i].nodeType === 1 && hasShadowRoot(children[i])) return true;
    }
    return false;
  }

  function locate() {
    if (!styled) {
      let regions = [];
      let main = null;
      let modals = [];
      try { regions = Array.from(doc.querySelectorAll(liveQuery)).filter((node) => !isInert(node)); } catch {}
      try { main = doc.querySelector(mainQuery); } catch {}
      if (main && isInert(main)) main = null;
      try { modals = Array.from(doc.querySelectorAll('dialog, [aria-modal="true"]')).filter(isModalDialog); } catch { modals = regions.filter(isModalDialog); }
      return { regions, main, modals: selectActiveModals(modals) };
    }
    if (!hasShadowRoot(doc.body)) {
      let regions = [];
      let main = null;
      try {
        regions = Array.from(doc.querySelectorAll(liveQuery)).filter(isReachable);
        main = Array.from(doc.querySelectorAll(mainQuery)).find(isReachable) || null;
      } catch {}
      return { regions, main, modals: activeModalsIn(doc, styleOf) };
    }
    const regions = [];
    const modals = [];
    let main = null;
    function visit(node, inertAncestor = false) {
      if (node.nodeType !== 1 || isHidden(node)) return;
      const inert = (inertAncestor || isInert(node)) && !isNativeModal(node);
      if (!inert) {
        if (isModalDialog(node)) modals.push(node);
        if (node.matches(liveQuery)) regions.push(node);
        if (!main && node.matches(mainQuery)) main = node;
      }
      for (const child of childrenOf(node)) visit(child, inert);
    }
    try { visit(doc.body); } catch {}
    return { regions, main, modals: selectActiveModals(modals) };
  }

  function stripPrivateUse(str) {
    return String(str ?? '').replace(/[\uE000-\uF8FF]/g, '');
  }

  function preformattedText(node) {
    for (let el = node.parentElement; el; el = el.parentElement) {
      if (el.tagName === 'PRE' || /^pre(-wrap)?$/.test(styleOf(el)?.whiteSpace || '')) return true;
    }
    return false;
  }

  function linesOf(el, skip = null, onLine = null) {
    if (!el || hasInheritedSensitiveAncestor(el)) return [];
    const lines = [];
    let buffer = '';
    let keepSpace = false;
    let stopped = false;
    function flush() {
      const text = keepSpace ? buffer.replace(/\s+$/, '') : buffer.replace(/\s+/g, ' ').trim();
      const line = maskSensitivePlainText(text);
      buffer = '';
      keepSpace = false;
      if (!line) return;
      if (onLine) {
        if (onLine(line) === false) stopped = true;
      } else {
        lines.push(line);
      }
    }
    function push(chunk, preformatted = false) {
      const parts = chunk.split('\n');
      for (let i = 0; i < parts.length && !stopped; i += 1) {
        if (i > 0) flush();
        buffer += parts[i];
        if (preformatted) keepSpace = true;
      }
    }
    function visit(node, inertAncestor = false) {
      if (stopped || node === skip) return;
      if (node.nodeType === 3) {
        if (!inertAncestor) push(stripPrivateUse(node.textContent), preformattedText(node));
        return;
      }
      if (node.nodeType !== 1 || (skippedTag(node) && node.tagName !== 'TEXTAREA')) return;
      const inert = (inertAncestor || isInert(node)) && !isNativeModal(node);
      const style = styleOf(node);
      if (style.display === 'none' || style.contentVisibility === 'hidden' || style.opacity === '0' || zeroAreaClip(style)) return;
      if (isSensitiveValueControl(node)) {
        if (isEditableElement(node)) return;
        const visitActions = (parent) => {
          for (const child of childrenOf(parent)) {
            if (stopped) return;
            if (child.nodeType !== 1) continue;
            if (isActionControl(child) && !hasInheritedSensitiveAncestor(child)) {
              push('\n');
              visit(child, inert);
            } else {
              visitActions(child);
            }
          }
        };
        visitActions(node);
        return;
      }
      if (!inert && (style.display === 'table-row' || node.getAttribute?.('role') === 'row')) {
        const cells = Array.from(childrenOf(node)).filter((child) => {
          if (child.nodeType !== 1 || isInert(child)) return false;
          const cellStyle = styleOf(child);
          if (cellStyle.display === 'none' || cellStyle.contentVisibility === 'hidden') return false;
          return cellStyle.display === 'table-cell' || /^(TD|TH)$/.test(child.tagName)
            || ['cell', 'gridcell', 'columnheader', 'rowheader'].includes(child.getAttribute?.('role'));
        });
        if (cells.length) {
          push(`\n${cells.map((cell) => linesOf(cell).join(' ')).join(' | ')}\n`);
          return;
        }
      }
      const block = !inert && isBlockLevel(node);
      if (block || (!inert && node.tagName === 'BR')) push('\n');
      for (const child of childrenOf(node)) {
        if (stopped) return;
        if (child.nodeType === 3 && style.visibility !== 'visible') continue;
        visit(child, inert);
      }
      if (block) push('\n');
    }
    if (el.childNodes && doc.defaultView) {
      visit(el);
      if (!stopped) flush();
    } else if (!isInert(el) && !(skippedTag(el) && el.tagName !== 'TEXTAREA') && !isSensitiveValueControl(el)) {
      push(stripPrivateUse(typeof el.innerText === 'string' ? el.innerText : String(el.textContent || '')));
      if (!stopped) flush();
    }
    return lines;
  }

  function unseen(el, skip = null, budget = Infinity) {
    const fresh = [];
    const taken = [];
    let used = 0;
    linesOf(el, skip, (line) => {
      taken.push(line);
      if (seen.has(line)) return true;
      fresh.push(line);
      used += line.length + 1;
      return used <= budget;
    });
    taken.forEach((line) => seen.add(line));
    return fresh;
  }

  const joinedLength = (lines) => lines.reduce((sum, line) => sum + line.length + 1, 0);

  const live = [];
  let remaining = liveLimit;
  function collectLive(region) {
    const taken = [];
    linesOf(region, null, (line) => {
      if (remaining <= 0) return false;
      if (seen.has(line)) return true;
      const cut = snapCut(line, 0, remaining);
      const piece = line.slice(0, cut);
      if (!piece) return false;
      live.push(piece);
      remaining -= piece.length + 1;
      if (piece.length === line.length) taken.push(line);
      return remaining > 0;
    });
    taken.forEach((line) => seen.add(line));
  }

  const { regions, main, modals } = locate();
  if (modals.length) {
    const modalSet = new Set(modals);
    const inActiveModal = (node) => modals.some((modal) => isInsideNode(node, modal));
    for (const region of regions) {
      if (remaining <= 0) break;
      if (modalSet.has(region) || !inActiveModal(region) || !isRendered(region)) continue;
      collectLive(region);
    }
    const modalLines = [];
    let modalBudget = limit + 1 - joinedLength(live);
    for (const modal of modals) {
      const fresh = unseen(modal, null, modalBudget);
      modalLines.push(...fresh);
      modalBudget -= joinedLength(fresh);
    }
    return capTextWithin(live.concat(modalLines).join('\n'), limit, true);
  }

  for (const region of regions) {
    if (remaining <= 0) break;
    if (!isRendered(region)) continue;
    collectLive(region);
  }

  const mainLines = unseen(main, null, limit + 1 - joinedLength(live));
  const bodyLines = unseen(doc.body, styled && main && isBlockLevel(main) ? main : null, limit + 1 - joinedLength(live) - joinedLength(mainLines));
  return capTextWithin(live.concat(mainLines, bodyLines).join('\n'), limit, true);
}

export function redactSensitiveBodyText(text) {
  if (typeof text !== 'string' || !text) return '';

  const luhnValid = (digits) => {
    if (!/^\d{13,19}$/.test(digits) || /^(\d)\1+$/.test(digits)) return false;
    let sum = 0;
    let alt = false;
    for (let i = digits.length - 1; i >= 0; i -= 1) {
      let n = Number(digits[i]);
      if (alt) {
        n *= 2;
        if (n > 9) n -= 9;
      }
      sum += n;
      alt = !alt;
    }
    return sum % 10 === 0;
  };

  const isAlreadyMasked = (val) => /^\(filled, \d+ chars\)$/.test(val) || /^[*•●·∙]{3,}$/.test(val);

  const isSecretLikeToken = (val) => {
    if (!val || val.length < 3 || isAlreadyMasked(val)) return false;
    if (/\d/.test(val)) return true;
    if (/^[A-Z0-9_-]{4,}$/.test(val) && (val.match(/[A-Z]/g) || []).length >= 2) return true;
    if (/[a-z][A-Z]/.test(val)) return true;
    if (/[!@#$%^&*_+=~`|\\/<>]/.test(val)) return true;
    return false;
  };

  const nonSecretWords = /^(?:required|optional|none|null|undefined|n\/a|na|hidden|masked|redacted|empty|unknown|invalid|valid|incorrect|correct|enabled|disabled|active|inactive|true|false|yes|no|필수|선택|없음)$/i;
  const isCardOrFormattedId = (val) => /^\d[\d -]{6,}\d$/.test(val);

  let out = text;

  out = out.replace(
    /\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{16,})\b/gi,
    (_, scheme, token) => `${scheme} ${maskSensitiveText(token)}`,
  );

  out = out.replace(
    /\b((?:sk|pk)_(?:live|test)_[A-Za-z0-9]{12,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|xox[baprs]-[0-9A-Za-z-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g,
    (token) => maskSensitiveText(token),
  );

  out = out.replace(
    /(?<![\dA-Za-z_-])(\d{4}(?:[ -]\d{4}){2,3}(?:[ -]\d{1,4})?|\d{13,19})(?![\dA-Za-z_-])/g,
    (match) => (luhnValid(match.replace(/[ -]/g, '')) ? maskSensitiveText(match) : match),
  );

  const labelPattern = [
    'password', 'passwd', 'pwd', 'passcode', 'passphrase', 'passwort', 'kennwort',
    'mot\\s+de\\s+passe', 'contraseña',
    'api[\\s_-]*key', 'access[\\s_-]*key', 'secret[\\s_-]*key', 'private[\\s_-]*key', 'client[\\s_-]*secret',
    'access[\\s_-]*token', 'auth[\\s_-]*token', 'refresh[\\s_-]*token', 'api[\\s_-]*token',
    'secret', 'one[\\s_-]*time[\\s_-]*code', 'otp', 'pin', 'cvc', 'cvv', 'security[\\s_-]*code',
    'card[\\s_-]*(?:number|no|num)', 'credit[\\s_-]*card', 'debit[\\s_-]*card',
    'account[\\s_-]*(?:number|no|num)', 'ssn', 'social[\\s_-]*security[\\s_-]*number',
    'passport[\\s_-]*(?:number|no|num)',
    '비밀번호', '패스워드', '비번', '암호(?!화|문|\\s*(?:방식|알고리즘))',
    '인증\\s*(?:번호|코드)', '보안\\s*(?:코드|문자)', '카드\\s*번호', '계좌\\s*번호',
    '주민등록번호', '여권\\s*번호', 'パスワード', '密码', '密碼',
  ].join('|');

  const valuePattern = '\\(filled, \\d+ chars\\)|\\d[\\d -]{6,}\\d|[^\\s,;|)\\]}"\'\\r\\n]+';

  const separatedRe = new RegExp(
    `(^|[\\s,;|(\\[{"'])(${labelPattern})(\\s*[:=：]\\s*)(${valuePattern})`,
    'gim',
  );

  out = out.replace(separatedRe, (full, prefix, label, sep, value, offset, whole) => {
    if (isAlreadyMasked(value)) return full;
    if (isCardOrFormattedId(value)) return `${prefix}${label}${sep}${maskSensitiveText(value)}`;
    if (value.length < 3 || nonSecretWords.test(value)) return full;
    const rest = whole.slice(offset + full.length).split(/\r?\n/)[0];
    const hasTrailingProse = /^\s+[a-z가-힣]/i.test(rest) && !/^\s*(?:[,;|]|$)/.test(rest);
    if (hasTrailingProse && !isSecretLikeToken(value)) return full;
    return `${prefix}${label}${sep}${maskSensitiveText(value)}`;
  });

  const spacedRe = new RegExp(
    `(^|[\\s,;|(\\[{"'])(${labelPattern})(\\s+)(${valuePattern})`,
    'gim',
  );

  out = out.replace(spacedRe, (full, prefix, label, space, value) => {
    if (isAlreadyMasked(value)) return full;
    if (isCardOrFormattedId(value) || isSecretLikeToken(value)) {
      return `${prefix}${label}${space}${maskSensitiveText(value)}`;
    }
    return full;
  });

  return out;
}

export function redactFrameLabel(label) {
  const text = String(label || '');
  if (/^about:blank(?: #\d+)?$/.test(text) || text === SRCDOC_FRAME_LABEL) return text;
  if (/^about:/i.test(text)) return clipText(text.split(/[?#]/)[0], 180);
  return redactNetUrl(text) || 'frame';
}

export function frameLabelHelpersSource() {
  return [redactNetUrl, redactFrameLabel].map((fn) => fn.toString()).join('\n');
}

export function frameTextBlock(url, text) {
  return `[frame ${redactFrameLabel(url)}]\n${redactSensitiveBodyText(text)}`;
}

export function formatUnreadFrameLabels(labels) {
  const shown = labels.slice(0, UNREAD_FRAME_LABEL_LIMIT);
  const hidden = labels.length - shown.length;
  return hidden > 0 ? `${shown.join(', ')} 외 ${hidden}개` : shown.join(', ');
}

export function unreadFramesNote(labels) {
  return `[읽지 못한 프레임: ${formatUnreadFrameLabels(labels)}]`;
}

export function uncheckedBlankFramesNote(count) {
  return `[about:blank 프레임 ${count}개 확인 못 함]`;
}

export function isNonEmptyFrameDoc(doc) {
  const root = doc?.body || doc?.documentElement;
  if (!root) return false;
  if (String(root.innerText ?? root.textContent ?? '').trim()) return true;
  return Boolean(root.querySelector('input, textarea, select, button, a, img, svg, canvas, video, audio, iframe, frame, object, embed, [role], [tabindex], [contenteditable]'));
}

export function composeFrameTexts(doc, { limit = Infinity, liveLimit = Infinity, max = Infinity, maxProbes = Infinity } = {}) {
  const blocks = [];
  const skipped = [];
  let blankOrder = 0;
  let probes = 0;
  let uncheckedBlank = 0;
  function visit(root) {
    let nodes = [];
    try { nodes = Array.from(root.querySelectorAll('*')); } catch {}
    for (const node of nodes) {
      if (node.shadowRoot) visit(node.shadowRoot);
      const tag = String(node.tagName || '').toUpperCase();
      if (tag !== 'IFRAME' && tag !== 'FRAME') continue;
      let inner = null;
      try { inner = node.contentDocument; } catch { inner = null; }
      if (!inner) continue;
      const blank = inner.URL === 'about:blank';
      if (blank) blankOrder += 1;
      const box = node.getBoundingClientRect();
      if (!(box.width >= 1 && box.height >= 1)) continue;
      if (blocks.length < max) {
        const text = composePageText(inner, { limit, liveLimit });
        if (text) blocks.push(frameTextBlock(inner.URL, text));
      } else if (!blank) {
        skipped.push(redactFrameLabel(inner.URL));
      } else if (probes < maxProbes) {
        probes += 1;
        if (isNonEmptyFrameDoc(inner)) skipped.push(`about:blank #${blankOrder}`);
      } else {
        uncheckedBlank += 1;
      }
      visit(inner);
    }
  }
  visit(doc);
  if (skipped.length) blocks.push(unreadFramesNote(skipped));
  if (uncheckedBlank) blocks.push(uncheckedBlankFramesNote(uncheckedBlank));
  return blocks;
}

export function maskSensitiveText(text) {
  if (typeof text !== 'string' || !text) return '';
  if (/^\(filled, \d+ chars\)$/.test(text)) return text;
  return `(filled, ${text.length} chars)`;
}

const DATE_PART_RE = /^(?:\d{4}([-/.])(?:1[0-2]|0?[1-9])\1(?:[12]\d|3[01]|0?[1-9])(?!\d)|(?:1[0-2]|0?[1-9])([-/.])(?:[12]\d|3[01]|0?[1-9])\2\d{4}(?!\d)|(?:[12]\d|3[01]|0?[1-9])([-/.])(?:1[0-2]|0?[1-9])\3\d{4}(?!\d))/;
const TIME_PART_RE = /^(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?!\d)/;
const TIMEZONE_PART_RE = /^(?:(?:\s*(?:[Zz](?![A-Za-z0-9])|[+-](?:[01]\d|2[0-3]):?[0-5]\d(?!\d)))|(?:\s+(?!to(?:\s|$))[A-Za-z]{2,6}(?![A-Za-z0-9]))|(?:\s*\([A-Za-z_]+(?:\/[A-Za-z_-]+)+\)))/;
const RANGE_SEP_RE = /^(?:\s*[-~@]\s*|\s+to\s+)/i;

function consumeDateTimeWithTz(str) {
  let rest = null;
  const dateMatch = DATE_PART_RE.exec(str);
  if (dateMatch) {
    rest = str.slice(dateMatch[0].length);
    if (!/^[Tt ]/.test(rest)) return rest;
    const timeMatch = TIME_PART_RE.exec(rest.slice(1));
    if (!timeMatch) return rest;
    rest = rest.slice(1 + timeMatch[0].length);
  } else {
    const timeMatch = TIME_PART_RE.exec(str);
    if (!timeMatch) return null;
    rest = str.slice(timeMatch[0].length);
  }
  const tzMatch = TIMEZONE_PART_RE.exec(rest);
  if (tzMatch) {
    rest = rest.slice(tzMatch[0].length);
  }
  return rest;
}

function isExemptDateTimeValue(normalized) {
  let rest = consumeDateTimeWithTz(normalized);
  if (rest === null) return false;
  if (rest) {
    const sepMatch = RANGE_SEP_RE.exec(rest);
    if (sepMatch) {
      const afterSecond = consumeDateTimeWithTz(rest.slice(sepMatch[0].length));
      if (afterSecond === null) return false;
      rest = afterSecond;
    }
  }
  if (rest) {
    const parenDate = /^\s*\(([^)]+)\)$/.exec(rest);
    if (!parenDate) return false;
    const inner = parenDate[1].trim();
    const innerMatch = DATE_PART_RE.exec(inner);
    if (!innerMatch || innerMatch[0].length !== inner.length) return false;
    rest = '';
  }
  return rest === '';
}

export function hasLongDigitRun(value) {
  const normalized = String(value || '')
    .normalize('NFKC')
    .replace(/[\p{Mn}\p{Me}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '')
    .replace(/(?![0-9])\p{Nd}/gu, (ch) => {
      let cp = ch.codePointAt(0);
      let offset = 0;
      while (cp > 0 && /^\p{Nd}$/u.test(String.fromCodePoint(cp - 1))) {
        cp -= 1;
        offset += 1;
      }
      return String(offset % 10);
    })
    .replace(/\s+/g, ' ')
    .replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, '-')
    .trim();
  if (isExemptDateTimeValue(normalized)) return false;
  const digitRuns = normalized.match(/\d+(?:[^\p{L}\d]+\d+)*/gu) || [];
  return digitRuns.some((run) => run.replace(/\D+/g, '').length >= 10);
}

export function maskSelectValue(value) {
  const raw = String(value || '');
  if (!raw) return '';
  if (hasSensitivePlainTextKeyword(raw) || hasLongDigitRun(raw)) {
    return maskSensitiveText(raw);
  }
  return raw;
}

export function maskSelectOptionLabel(label) {
  const plainMasked = maskSensitivePlainText(label);
  return hasLongDigitRun(plainMasked) ? maskSensitiveText(plainMasked) : plainMasked;
}

const SENSITIVE_LATIN_KEYWORDS = String.raw`social[\s_-]+security[\s_-]+number|one[\s_-]*time[\s_-]*code|(?:credit|debit)[\s_-]*card|card[\s_-]*(?:number|no|num|exp(?:iry|iration)?|cvc|cvv|code)|security[\s_-]*code|account[\s_-]*(?:number|no|num)|driver[\s_-]*license|passport(?:[\s_-]*(?:number|no|num))?|exp(?:iry|iration|ire)?[\s_-]*(?:date|month|year)?|mot[\s_-]+de[\s_-]+passe|contraseña|passwort|kennwort|password|passwd|passcode|pwd|otp|pin|cvc|cvv|iban|rrn|ssn`;
const SENSITIVE_KOREAN_VALUE_KEYWORDS = String.raw`비밀번호|패스워드|비번|인증[ \t]*번호|카드[ \t]*번호|계좌[ \t]*번호|주민(?:[ \t]*등록)?[ \t]*번호|외국인[ \t]*등록[ \t]*번호|운전[ \t]*면허[ \t]*번호|여권[ \t]*번호`;
const SENSITIVE_CJK_KEYWORDS = String.raw`密码|密碼|パスワード`;
const SENSITIVE_PLAIN_TEXT_KEYWORDS = String.raw`(?:${SENSITIVE_LATIN_KEYWORDS}|비밀번호|패스워드|비번|암호|인증[ \t]*(?:번호|코드|문자)|보안[ \t]*(?:문자|코드)|(?:신용|체크|법인)[ \t]*카드|카드[ \t]*번호|만료[ \t]*일|유효[ \t]*기간|계좌(?:[ \t]*번호)?|주민(?:등록)?(?:[ \t]*번호)?|외국인[ \t]*등록(?:[ \t]*번호)?|운전[ \t]*면허(?:[ \t]*번호)?|여권(?:[ \t]*번호)?|${SENSITIVE_CJK_KEYWORDS})`;

function hasSensitivePlainTextKeyword(text) {
  if (typeof text !== 'string' || !text) return false;
  const pattern = new RegExp(
    `(?<![a-z])(?:${SENSITIVE_LATIN_KEYWORDS})(?![a-z])|${SENSITIVE_KOREAN_VALUE_KEYWORDS}|${SENSITIVE_CJK_KEYWORDS}`,
    'i',
  );
  return pattern.test(text);
}

export function maskSensitivePlainText(text) {
  if (typeof text !== 'string' || !text) return '';
  const pattern = new RegExp(
    `(^|[\\s([{"'“‘])(${SENSITIVE_PLAIN_TEXT_KEYWORDS})([ \\t]*[:=：][ \\t]*|[ \\t]+)(\\(filled,[ \\t]*\\d+[ \\t]*chars\\)|\\d{3,}(?:[ \\t-]+\\d+)*|\\d{1,2}\\/\\d{2,4}|\\S+)`,
    'gi',
  );
  return text.replace(pattern, (full, prefix, label, sep, value) => {
    if (/^\(filled,\s*\d+\s*chars\)$/i.test(value)) return full;
    const flags = sensitiveFieldFlags({ label });
    if (!flags.isPassword && !flags.isPayment && !flags.isIdentity) return full;
    const isGroupedDigits = /^\d+(?:[ \t-]+\d+)+$/.test(value) || /^\d{1,2}\/\d{2,4}$/.test(value);
    if (isGroupedDigits) {
      const digitCount = (value.match(/\d/g) || []).length;
      return digitCount >= 3 ? `${prefix}${label}${sep}${maskSensitiveText(value)}` : full;
    }
    if (value.length < 3) return full;
    if (!/[0-9!@#$%^&*_+\-=\\|/<>~]|[A-Z].*[A-Z]|^[a-z].*[A-Z]/.test(value)) return full;
    return `${prefix}${label}${sep}${maskSensitiveText(value)}`;
  });
}

export function stripPrivateUse(str) {
  return String(str ?? '').replace(/[\uE000-\uF8FF]/g, '');
}

function asText(str) {
  if (!str || typeof str !== 'string') return '';
  return stripPrivateUse(str);
}

function collapseObservationLineBreaks(value) {
  return String(value ?? '').replace(/[\v\f\r\n\u0085\u2028\u2029]+/g, ' ');
}

function flatObservationField(value) {
  return collapseObservationLineBreaks(value).replace(/\s+/g, ' ');
}

function skippedTag(node) {
  return /^(SELECT|DATALIST|OPTION|TEXTAREA|INPUT|SCRIPT|STYLE|NOSCRIPT)$/i.test(node?.tagName || '');
}

function svgTitle(node) {
  return node?.localName === 'title' && node?.namespaceURI === 'http://www.w3.org/2000/svg';
}

function computedStyleOf(node) {
  const cache = computedStyleOf.cache || (computedStyleOf.cache = new WeakMap());
  if (cache.has(node)) return cache.get(node);
  let style = null;
  try {
    if (typeof getComputedStyle === 'function') style = getComputedStyle(node);
    else {
      const win = node?.ownerDocument?.defaultView || (typeof window !== 'undefined' ? window : null);
      if (win && typeof win.getComputedStyle === 'function') style = win.getComputedStyle(node);
    }
  } catch {}
  if (node && typeof node === 'object') cache.set(node, style);
  return style;
}

function pseudoTextOf(node, pseudo) {
  const cache = pseudoTextOf.cache || (pseudoTextOf.cache = new WeakMap());
  let entry = node && typeof node === 'object' ? cache.get(node) : null;
  if (entry && pseudo in entry) return entry[pseudo];
  let text = '';
  try {
    const win = node?.ownerDocument?.defaultView;
    const style = win?.getComputedStyle(node, pseudo);
    if (style && style.display !== 'none' && !['hidden', 'collapse'].includes(style.visibility)) {
      const match = /^(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')$/.exec(style.content);
      if (match) {
        text = asText((match[1] ?? match[2]).replace(/\\([0-9a-fA-F]{1,6})(?:\s)?|\\([^\r\n\f])/g, (_, hex, char) => {
          if (!hex) return char;
          const code = parseInt(hex, 16);
          return String.fromCodePoint(code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? 0xfffd : code);
        }));
      }
    }
  } catch {}
  if (node && typeof node === 'object') {
    if (!entry) cache.set(node, (entry = { __proto__: null }));
    entry[pseudo] = text;
  }
  return text;
}

function hiddenElement(node) {
  if (typeof node?.hasAttribute === 'function' && node.hasAttribute('hidden')) return true;
  if (typeof node?.getAttribute === 'function' && node.getAttribute('aria-hidden') === 'true') return true;
  if (svgTitle(node)) return false;
  const cs = computedStyleOf(node);
  return Boolean(cs && hiddenStyle(cs));
}

function skippedElement(node, mode = 'visible') {
  if (node?.nodeType !== 1) return false;
  return skippedTag(node) || (mode !== 'all' && hiddenElement(node));
}

function visibilityHidden(node) {
  const cs = computedStyleOf(node);
  return Boolean(cs && ['hidden', 'collapse'].includes(cs.visibility));
}

function isEmbeddedValueControl(node) {
  return /^(INPUT|TEXTAREA|SELECT)$/i.test(node?.tagName || '');
}

function flatTextOf(node, excludeNestedButtons = false, parentShown = true, mode = 'visible', embeddedValues = false, isRoot = true, skip = null) {
  if (!node || node === skip) return '';
  if (typeof node.nodeType !== 'number' || (!node.childNodes && !node.children)) return stripPrivateUse(node.textContent);
  if (node.nodeType === 3) return (parentShown || mode === 'all') ? stripPrivateUse(node.textContent) : '';
  if (node.nodeType !== 1) return '';
  if (embeddedValues && isEmbeddedValueControl(node)) {
    for (let ancestor = node; ancestor; ancestor = ancestor.parentElement || ancestor.getRootNode?.().host) {
      if (hiddenElement(ancestor) || visibilityHidden(ancestor)) return '';
    }
    const type = String(node.type || '').toLowerCase();
    if (['checkbox', 'radio', 'hidden', 'file', 'button', 'submit', 'reset', 'image'].includes(type)) return '';
    const value = node.tagName === 'SELECT'
      ? Array.from(node.selectedOptions || [], (option) => option.label || option.textContent || '').join(' ')
      : String(node.value || '');
    const label = accessibleName(node, node.getAttribute?.('aria-label'), false);
    const flags = sensitiveValueFlags(node, label);
    const text = isSensitiveValue(flags) ? maskSensitiveText(value) : value;
    return text ? ` ${stripPrivateUse(text)} ` : '';
  }
  if (!isRoot && isSensitiveValueControl(node)) return '';
  if (skippedTag(node)) return '';
  if (excludeNestedButtons && String(node.tagName || '').toUpperCase() === 'BUTTON') return '';
  const shown = !visibilityHidden(node);
  const children = visibleChildNodesOf(node);
  return Array.from(children, (child) => ((embeddedValues && isEmbeddedValueControl(child)) || !skippedElement(child, mode) ? flatTextOf(child, excludeNestedButtons, shown, mode, embeddedValues, false, skip) : '')).join('');
}

function nameContentOf(node, shown, useAlt, useText, useTitle) {
  const showPseudo = shown && useText;
  return [
    showPseudo ? pseudoTextOf(node, '::before') : '',
    ...Array.from(visibleChildNodesOf(node), (child) => nameTextOf(child, shown, useAlt, useText, useTitle)),
    showPseudo ? pseudoTextOf(node, '::after') : '',
  ].join('');
}

function nameTextOf(node, parentShown = true, useAlt = true, useText = true, useTitle = true) {
  if (node.nodeType === 3) return parentShown && useText ? stripPrivateUse(node.textContent) : '';
  if (node.nodeType !== 1 || hiddenElement(node) || isSensitiveValueControl(node)) return '';
  const shown = !visibilityHidden(node);
  const getAttr = (name) => (typeof node.getAttribute === 'function' ? node.getAttribute(name) : node[name]);
  const label = getAttr('aria-label') || (useAlt ? getAttr('alt') : '') || '';
  const own = shown ? stripPrivateUse(label).replace(/\s+/g, ' ').trim() : '';
  if (own) return ` ${own} `;
  const content = skippedTag(node) ? '' : nameContentOf(node, shown, useAlt, useText, useTitle);
  if (content.trim() || !shown || !useTitle) return content;
  const title = stripPrivateUse(getAttr('title') || '').replace(/\s+/g, ' ').trim();
  return title ? ` ${title} ` : '';
}

function nodeLabel(node, embeddedValues = false, skip = null) {
  if (!node || insideClosedDetails(node)) return '';
  if (node.nodeType === 1 && ((!isEmbeddedValueControl(node) && isSensitiveValueControl(node)) || sensitiveTextAncestorFlags(node))) return '';
  if (typeof node.cloneNode === 'function') {
    return clipText(asText(String(flatTextOf(node, node.tagName === 'LABEL', true, 'all', embeddedValues, true, skip)).replace(/\s+/g, ' ').trim()), 80);
  }
  const raw = typeof node.innerText === 'string' && node.innerText
    ? node.innerText
    : (node.textContent || '');
  return clipText(asText(String(raw).replace(/\s+/g, ' ').trim()), 80);
}

function labelScope(el) {
  const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
  if (root && typeof root.getElementById === 'function') return root;
  return el.ownerDocument || document;
}

function accessibleName(el, ariaLabel, embeddedValues = false) {
  const active = accessibleName.active || (accessibleName.active = new Set());
  if (active.has(el)) return '';
  active.add(el);
  try {
    return accessibleNameOf(el, ariaLabel, embeddedValues);
  } finally {
    active.delete(el);
  }
}

function accessibleNameOf(el, ariaLabel, embeddedValues = false) {
  const labelledBy = asText(el.getAttribute('aria-labelledby') || '').trim();
  const scope = labelScope(el);
  if (labelledBy && typeof scope.getElementById === 'function') {
    const parts = [];
    const ids = labelledBy.split(/\s+/);
    for (let i = 0; i < ids.length; i += 1) {
      let node = null;
      try { node = scope.getElementById(ids[i]); } catch { node = null; }
      const text = nodeLabel(node, embeddedValues);
      if (text) parts.push(text);
    }
    if (parts.length) return clipText(parts.join(' '), 80);
  }
  const explicit = asText(ariaLabel || '').replace(/\s+/g, ' ').trim();
  if (explicit) return clipText(explicit, 80);
  if (el.labels && el.labels.length) {
    const parts = [];
    for (let i = 0; i < el.labels.length; i += 1) {
      const text = nodeLabel(el.labels[i]);
      if (text) parts.push(text);
    }
    if (parts.length) return clipText(parts.join(' '), 80);
  }
  let wrapping = null;
  try { wrapping = typeof el.closest === 'function' ? el.closest('label') : null; } catch { wrapping = null; }
  const wrappingText = wrapping && (wrapping.control === el || (!wrapping.control && isEditableElement(el)))
    ? nodeLabel(wrapping, false, isEditableElement(el) ? el : null)
    : '';
  if (wrappingText) return wrappingText;
  const alt = asText(el.getAttribute('alt') || '').replace(/\s+/g, ' ').trim();
  if (alt) return clipText(alt, 80);
  const placeholder = asText(el.getAttribute('placeholder') || '').replace(/\s+/g, ' ').trim();
  if (placeholder) return clipText(placeholder, 80);
  const visibleText = flatTextOf(el).replace(/\s+/g, ' ').trim();
  const hasVisibleText = visibleText !== '';
  const shown = !visibilityHidden(el);
  const textual = !skippedTag(el) && !isValueControl(el);
  const content = nameContentOf(el, shown, !hasVisibleText, textual, !hasVisibleText).replace(/\s+/g, ' ').trim();
  if (hasVisibleText) return content === visibleText ? '' : clipText(content, 80);
  if (content) return clipText(content, 80);
  const title = asText(el.getAttribute('title') || el.title || '').replace(/\s+/g, ' ').trim();
  if (title) return clipText(title, 80);
  if (el.tagName === 'A' && el.querySelector('img')) {
    const figure = typeof el.closest === 'function' ? el.closest('figure') : null;
    const caption = nodeLabel(figure?.querySelector('figcaption'));
    if (caption) return clipText(caption, 80);
  }
  const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
  const host = root && root.host ? root.host : null;
  const hostName = host ? asText(host.getAttribute('aria-label') || host.getAttribute('label') || host.getAttribute('title') || '') : '';
  return clipText(hostName.replace(/\s+/g, ' ').trim(), 80);
}

export function sensitiveFieldFlags({ type = '', autocomplete = '', name = '', id = '', placeholder = '', label = '', inputmode = '', inputMode = '' } = {}) {
  const kind = String(type || '').toLowerCase();
  if (kind === 'checkbox' || kind === 'radio') return { isPassword: false, isPayment: false, isIdentity: false };
  const ac = String(autocomplete || '').toLowerCase();
  const im = String(inputmode || inputMode || '').toLowerCase();
  const hints = [name, id, placeholder, label].map((part) => String(part || '')).join(' ').toLowerCase();
  const isNumeric = im === 'numeric' || im === 'decimal';
  const isPassword = kind === 'password'
    || ac.includes('password')
    || ac.includes('one-time-code')
    || /passwort|kennwort|密码|密碼|mot[\s_-]+de[\s_-]+passe|contraseña|암호(?!화|문|\s*(?:방식|알고리즘))|패스워드|비번|パスワード/.test(hints)
    || /password|passwd|passcode|비밀번호|one[\s_-]*time[\s_-]*code|인증\s*(?:번호|코드|문자)|보안\s*문자|(?<![a-z])(?:pwd|otp)(?![a-z])|(?<![a-z])(?:auth|verify|verification)[\s_-]*code(?![a-z])|(?<![a-z])pin(?![a-z])(?![\s_-]*code)/.test(hints)
    || (isNumeric && /(?<![a-z])code(?![a-z])/.test(hints) && !/pin|postal|zip|area/.test(hints));
  const isPayment = ac.includes('cc-')
    || /(?<![a-z])(?:credit[\s_-]*card|card[\s_-]*number)(?![a-z])/.test(ac)
    || /(?<![a-z])(?:cc[\s_-]*(?:number|num)|iban)(?![a-z])/.test(hints)
    || /(?:신용|체크|법인)\s*카드|카드\s*번호|(?<![a-z])(?:credit|debit)[\s_-]*card(?![a-z])|(?<![a-z])card[\s_-]*(?:number|no(?![a-z])|num(?![a-z])|exp|cvc|cvv|code)|(?<![a-z])(?:cvc|cvv)(?![a-z])|(?<![a-z])security[\s_-]*code|보안\s*코드|만료\s*일|유효\s*기간|(?<![a-z])(?:expiry|expiration|expire[\s_-]*date)(?![a-z])|(?<![a-z])exp[\s_-]*(?:date|month|year|dt|m|y)(?![a-z])|계좌|(?<![a-z])account[\s_-]*(?:number|no(?![a-z])|num(?![a-z]))/.test(hints)
    || (isNumeric && /(?<![a-z])card(?![a-z])/.test(hints) && !/photo|post|news/.test(hints));
  const isIdentity = /주민|외국인\s*등록|운전\s*면허|여권\s*(?:번호)?|(?<![a-z])(?:rrn|ssn)(?![a-z])|(?<![a-z])passport[\s_-]*(?:number|no(?![a-z])|num(?![a-z]))?|(?<![a-z])driver[\s_-]*license/.test(hints)
    || /(?<![a-z])social[\s_-]+security[\s_-]+number(?![a-z])/.test(hints);
  return { isPassword, isPayment, isIdentity };
}

export function isDesignModeEditor(el) {
  const doc = el.ownerDocument;
  return doc?.designMode?.toLowerCase() === 'on' && el === (doc.body || doc.documentElement);
}

export function isValueControl(el) {
  const tag = String(el.tagName || '').toLowerCase();
  const getAttr = (name) => (typeof el?.getAttribute === 'function' ? el.getAttribute(name) : el?.[name]);
  if (tag === 'textarea' || tag === 'select') return true;
  if (tag === 'input') return !['button', 'submit', 'reset', 'image'].includes(String(getAttr('type') || '').toLowerCase());
  const editable = getAttr('contenteditable');
  if (editable === '' || editable === 'true' || editable === 'plaintext-only' || isDesignModeEditor(el)) return true;
  return ['textbox', 'searchbox'].includes(String(getAttr('role') || '').toLowerCase());
}

function ownSensitiveValueFlags(el, label) {
  const role = String(el.getAttribute?.('role') || '').toLowerCase();
  const tag = String(el.tagName || '').toLowerCase();
  if (!isValueControl(el) && tag !== 'meter' && tag !== 'progress' && !['slider', 'spinbutton', 'progressbar', 'meter'].includes(role)) {
    return { isPassword: false, isPayment: false, isIdentity: false };
  }
  const inputmode = (typeof el.getAttribute === 'function' ? el.getAttribute('inputmode') : '') || el.inputMode || el.inputmode || '';
  return sensitiveFieldFlags({
    type: (typeof el.getAttribute === 'function' ? el.getAttribute('type') : el.type) || '',
    autocomplete: (typeof el.getAttribute === 'function' ? el.getAttribute('autocomplete') : el.autocomplete) || '',
    name: (typeof el.getAttribute === 'function' ? el.getAttribute('name') : el.name) || '',
    id: el.id || '',
    placeholder: (typeof el.getAttribute === 'function' ? el.getAttribute('placeholder') : el.placeholder) || '',
    inputmode,
    label,
  });
}

function isSingleCharacterInput(el) {
  return String(el?.tagName || '').toLowerCase() === 'input'
    && el.getAttribute?.('maxlength') === '1'
    && ['', 'text', 'tel', 'number', 'password'].includes(String(el.getAttribute('type') || '').toLowerCase());
}

function isSensitiveInputGroup(el) {
  const isSeed = (candidate) => candidate !== el
    && isSingleCharacterInput(candidate)
    && ownSensitiveValueFlags(candidate, accessibleName(candidate, candidate.getAttribute('aria-label'), false)).isPassword;
  for (const direction of ['previousElementSibling', 'nextElementSibling']) {
    for (let sibling = el[direction]; isSingleCharacterInput(sibling); sibling = sibling[direction]) {
      if (isSeed(sibling)) return true;
    }
  }
  const groupSelector = 'fieldset, [role="group"], label';
  const group = el.closest?.(groupSelector);
  if (group) {
    for (const candidate of group.querySelectorAll('input[maxlength="1"]')) {
      if (candidate.closest(groupSelector) === group && isSeed(candidate)) return true;
    }
  }
  const labelIds = (el.getAttribute('aria-labelledby') || '').trim().split(/\s+/).filter(Boolean);
  if (labelIds.length) {
    const root = el.getRootNode?.() || el.ownerDocument;
    for (const candidate of root?.querySelectorAll('input[maxlength="1"][aria-labelledby]') || []) {
      const candidateIds = candidate.getAttribute('aria-labelledby').trim().split(/\s+/);
      if (labelIds.some((id) => candidateIds.includes(id)) && isSeed(candidate)) return true;
    }
  }
  return false;
}

export const SECRET_INPUT_ATTRIBUTE = 'data-agy-secret-input';
const storedSecretValues = null;

export function secretFieldIdentity(el) {
  if (!el || el.nodeType !== 1 || typeof el.getAttribute !== 'function') return null;
  const tag = String(el.tagName || '').toLowerCase();
  const id = el.id || el.getAttribute('id') || '';
  const name = el.getAttribute('name') || '';
  const ariaLabel = el.getAttribute('aria-label') || '';
  const placeholder = el.getAttribute('placeholder') || '';
  if (!id && !name && !ariaLabel && !placeholder) return null;
  return { tag, id, name, ariaLabel, placeholder };
}

export function matchesSecretFieldIdentity(el, entry) {
  if (!el || el.nodeType !== 1 || !entry) return false;
  const tag = String(el.tagName || '').toLowerCase();
  if (entry.tag && entry.tag !== tag) return false;
  const id = el.id || el.getAttribute?.('id') || '';
  const name = el.getAttribute?.('name') || '';
  if (entry.id || entry.name) {
    if ((entry.id && id && entry.id !== id) || (entry.name && name && entry.name !== name)) return false;
    return Boolean((entry.id && entry.id === id) || (entry.name && entry.name === name));
  }
  const ariaLabel = el.getAttribute?.('aria-label') || '';
  const placeholder = el.getAttribute?.('placeholder') || '';
  if (entry.ariaLabel || entry.placeholder) {
    if (id || name) return false;
    if ((entry.ariaLabel && ariaLabel && entry.ariaLabel !== ariaLabel) || (entry.placeholder && placeholder && entry.placeholder !== placeholder)) return false;
    return Boolean((entry.ariaLabel && entry.ariaLabel === ariaLabel) || (entry.placeholder && placeholder && entry.placeholder === placeholder));
  }
  return false;
}

function matchesStoredSecret(el, value) {
  if (!storedSecretValues || typeof value !== 'string' || !value) return false;
  const id = el.id || el.getAttribute?.('id') || '';
  const name = el.getAttribute?.('name') || '';
  const ariaLabel = el.getAttribute?.('aria-label') || '';
  const placeholder = el.getAttribute?.('placeholder') || '';
  for (const entry of storedSecretValues) {
    if (typeof entry === 'string') {
      if (value.length >= 4 && entry === value) return true;
      continue;
    }
    if (!entry || entry.value !== value) continue;
    if (entry.id || entry.name || entry.ariaLabel || entry.placeholder) {
      if (matchesSecretFieldIdentity(el, entry)) return true;
      continue;
    }
    if (!id && !name && !ariaLabel && !placeholder && value.length >= SECRET_VALUE_MIN_LENGTH) return true;
  }
  return false;
}

export function sensitiveValueFlags(el, label) {
  const flags = ownSensitiveValueFlags(el, label);
  if (!flags.isPassword && isSingleCharacterInput(el) && isSensitiveInputGroup(el)) flags.isPassword = true;
  if (el.hasAttribute?.(SECRET_INPUT_ATTRIBUTE) ||
      matchesStoredSecret(el, isEmbeddedValueControl(el) ? el.value : el.isContentEditable ? el.textContent : undefined)) {
    flags.isSecret = true;
  }
  return flags;
}

function isSensitiveValue(flags) {
  return Boolean(flags?.isPassword || flags?.isPayment || flags?.isIdentity || flags?.isSecret);
}

function isActionControl(el) {
  if (!el || el.nodeType !== 1) return false;
  const tag = String(el.tagName || '').toLowerCase();
  const type = String((typeof el.getAttribute === 'function' ? el.getAttribute('type') : el.type) || '').toLowerCase();
  const role = String((typeof el.getAttribute === 'function' ? el.getAttribute('role') : el.role) || '').toLowerCase();
  if (['button', 'summary'].includes(tag)) return true;
  if (tag === 'input' && ['button', 'submit', 'reset', 'image', 'file'].includes(type)) return true;
  return ['button', 'menuitem', 'tab', 'switch'].includes(role);
}

function sensitiveControlFlags(el) {
  if (!el || el.nodeType !== 1) return null;
  const tag = String(el.tagName || '').toLowerCase();
  const role = String((typeof el.getAttribute === 'function' ? el.getAttribute('role') : el.role) || '').toLowerCase();
  if (!isValueControl(el) && tag !== 'meter' && tag !== 'progress' && !['slider', 'spinbutton', 'progressbar', 'meter'].includes(role)) {
    return null;
  }
  const ariaLabel = typeof el.getAttribute === 'function' ? (el.getAttribute('aria-label') || '') : '';
  const flags = sensitiveValueFlags(el, accessibleName(el, ariaLabel));
  return isSensitiveValue(flags) ? flags : null;
}

function isSensitiveValueControl(el) {
  return Boolean(sensitiveControlFlags(el));
}

function isEditableElement(el) {
  if (!el || el.nodeType !== 1) return false;
  const editable = typeof el.getAttribute === 'function' ? el.getAttribute('contenteditable') : el.contenteditable;
  return editable === '' || editable === 'true' || editable === 'plaintext-only' || isDesignModeEditor(el);
}

function sensitiveTextAncestorFlags(node, respectActionControl = false) {
  const action = respectActionControl && isActionControl(node);
  for (let cur = parentNodeOf(node); cur; cur = parentNodeOf(cur)) {
    if (cur.nodeType !== 1) continue;
    const flags = sensitiveControlFlags(cur);
    if (flags && (!action || isEditableElement(cur))) return flags;
  }
  return null;
}

function hasInheritedSensitiveAncestor(node) {
  return Boolean(sensitiveTextAncestorFlags(node, true));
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
  const action = submitter?.hasAttribute('formaction') ? submitter.getAttribute('formaction') : form.getAttribute('action');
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
  return submitter?.getAttribute?.('formtarget') ?? form?.getAttribute?.('target') ?? baseTargetOf(submitter || form);
}

function enterFormTargetOf(el) {
  if (String(el?.tagName || '').toLowerCase() !== 'input' || !el.form) return '';
  const form = el.form;
  const root = form.getRootNode();
  for (const candidate of root.querySelectorAll('button, input[type="submit" i], input[type="image" i]')) {
    if (candidate.form !== form || !isSubmitControl(candidate)) continue;
    return candidate.matches(':disabled') ? '' : formTargetOf(candidate, form);
  }
  return formTargetOf(null, form);
}

function enterFormActionOf(el) {
  if (String(el?.tagName || '').toLowerCase() !== 'input' || !el.form) return '';
  const form = el.form;
  const root = form.getRootNode();
  for (const candidate of root.querySelectorAll('button, input[type="submit" i], input[type="image" i]')) {
    if (candidate.form !== form || !isSubmitControl(candidate)) continue;
    return candidate.matches(':disabled') ? '' : formSubmitActionOf(candidate, form, candidate);
  }
  return formSubmitActionOf(null, form, form);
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
  const fns = [stripPrivateUse, asText, collapseObservationLineBreaks, skippedTag, svgTitle, computedStyleOf, pseudoTextOf, hiddenStyle, parentNodeOf, childNodesOf, hiddenElement, skippedElement, visibilityHidden, isEmbeddedValueControl, flatTextOf, nameContentOf, nameTextOf, nodeLabel, labelScope, accessibleName, accessibleNameOf, sensitiveFieldFlags, isDesignModeEditor, isEditableElement, isValueControl, isActionControl, ownSensitiveValueFlags, isSingleCharacterInput, isSensitiveInputGroup, secretFieldIdentity, matchesSecretFieldIdentity, matchesStoredSecret, sensitiveValueFlags, isSensitiveValue, sensitiveControlFlags, isSensitiveValueControl, sensitiveTextAncestorFlags, hasInheritedSensitiveAncestor, hasSensitivePlainTextKeyword, maskSensitiveText, maskSensitivePlainText, consumeDateTimeWithTz, isExemptDateTimeValue, hasLongDigitRun, maskSelectValue, maskSelectOptionLabel, rawHrefOf, resolvedHrefOf, resolvedFormActionOf, isSubmitControl, formSubmitActionOf, isAllowedNavigationTarget, baseTargetOf, linkTargetOf, formTargetOf, enterFormTargetOf, enterFormActionOf, imageMapHostOf, areaRectOf, elementRectOf];
  return [
    textHelpersSource(),
    `const SECRET_INPUT_ATTRIBUTE = ${JSON.stringify(SECRET_INPUT_ATTRIBUTE)};`,
    `const SENSITIVE_LATIN_KEYWORDS = ${JSON.stringify(SENSITIVE_LATIN_KEYWORDS)};`,
    `const SENSITIVE_KOREAN_VALUE_KEYWORDS = ${JSON.stringify(SENSITIVE_KOREAN_VALUE_KEYWORDS)};`,
    `const SENSITIVE_CJK_KEYWORDS = ${JSON.stringify(SENSITIVE_CJK_KEYWORDS)};`,
    `const SENSITIVE_PLAIN_TEXT_KEYWORDS = ${JSON.stringify(SENSITIVE_PLAIN_TEXT_KEYWORDS)};`,
    `const SECRET_VALUE_MIN_LENGTH = ${JSON.stringify(SECRET_VALUE_MIN_LENGTH)};`,
    `const DATE_PART_RE = ${DATE_PART_RE};`,
    `const TIME_PART_RE = ${TIME_PART_RE};`,
    `const TIMEZONE_PART_RE = ${TIMEZONE_PART_RE};`,
    `const RANGE_SEP_RE = ${RANGE_SEP_RE};`,
    `const storedSecretValues = ${secretValues.length ? JSON.stringify(secretValues) : 'null'};`,
    [closedDetailsSummary, visibleChildNodesOf, insideClosedDetails, hasLayoutBox].map((fn) => fn.toString()).join('\n'),
    fns.map((fn) => fn.toString()).join('\n'),
  ].join('\n');
}

export function formatObservationLine(item) {
  const ref = item?.ref ? `[${item.ref}] ` : '';
  const role = collapseObservationLineBreaks(item?.role || item?.tag || 'element');
  const name = clipText(flatObservationField(item?.ariaLabel || item?.placeholder || item?.text || item?.name || ''), 80);
  const parts = [`${ref}${role} ${quoteObservationText(name)}`];
  if (item?.context?.text) parts.push(`${item.context.kind} ${JSON.stringify(collapseObservationLineBreaks(item.context.text))}`);
  const rawValue = item?.value;
  const isSensitive = isSensitiveValue(item?.flags) || item?.type === 'password';
  const isToggle = item?.type === 'checkbox' || item?.type === 'radio';
  const isRange = ['slider', 'spinbutton', 'progressbar', 'meter'].includes(role);
  if (rawValue && (rawValue !== name || item?.tag === 'select' || isRange) && !(isToggle && rawValue === 'on')) {
    const shown = isSensitive ? maskSensitiveText(String(rawValue)) : clipText(flatObservationField(rawValue), 80);
    if (shown) parts.push(`value=${quoteObservationText(shown)}`);
  }
  if (item?.showHref && item.href) parts.push(`href=${quoteObservationText(clipText(flatObservationField(item.href), 120))}`);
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

export function observationEntries(items) {
  const ordered = (Array.isArray(items) ? items : [])
    .filter((item) => item && typeof item === 'object')
    .sort((a, b) => Number(a.inViewport === false) - Number(b.inViewport === false));
  const counts = new Map();
  for (const item of ordered) counts.set(observationKeyOf(item), (counts.get(observationKeyOf(item)) || 0) + 1);
  return ordered.map((item) => ({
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

export function clearAgyRefs(root, seen, keep) {
  if (!root || seen.has(root) || typeof root.querySelectorAll !== 'function') return;
  seen.add(root);
  if (!keep && root.defaultView) {
    try { delete root.defaultView[Symbol.for('agy.refCounter')]; } catch {}
  }
  try {
    root.querySelectorAll('[data-agy-ref],[data-agy-found]').forEach((el) => {
      if (!keep || !keep.has(el)) el.removeAttribute('data-agy-ref');
      el.removeAttribute('data-agy-found');
    });
  } catch {}
  let hosts = [];
  try { hosts = Array.from(root.querySelectorAll('*')); } catch {}
  for (const host of hosts) {
    if (host && host.shadowRoot) clearAgyRefs(host.shadowRoot, seen, keep);
  }
  let frames = [];
  try { frames = Array.from(root.querySelectorAll('iframe, frame')); } catch {}
  for (const frame of frames) {
    try {
      if (frame && frame.contentDocument) clearAgyRefs(frame.contentDocument, seen, keep);
    } catch {}
  }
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
  const clipCache = new WeakMap();
  const collapsedPanels = new WeakSet();

  function registerCollapsedPanels(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    for (const control of root.querySelectorAll('[aria-expanded="false"][aria-controls]')) {
      for (const id of (control.getAttribute('aria-controls') || '').trim().split(/\s+/)) {
        const panel = root.getElementById?.(id);
        if (panel) collapsedPanels.add(panel);
      }
    }
  }

  function clipBoxOf(el, clipX, clipY, contentBox = false) {
    const rect = el.getBoundingClientRect();
    const scaleX = el.offsetWidth > 0 ? rect.width / el.offsetWidth : 1;
    const scaleY = el.offsetHeight > 0 ? rect.height / el.offsetHeight : 1;
    const style = contentBox ? styleOf(el) : null;
    const paddingLeft = contentBox ? (parseFloat(style?.paddingLeft) || 0) * scaleX : 0;
    const paddingRight = contentBox ? (parseFloat(style?.paddingRight) || 0) * scaleX : 0;
    const paddingTop = contentBox ? (parseFloat(style?.paddingTop) || 0) * scaleY : 0;
    const paddingBottom = contentBox ? (parseFloat(style?.paddingBottom) || 0) * scaleY : 0;
    const left = (rect.left ?? rect.x ?? 0) + (el.clientLeft || 0) * scaleX + paddingLeft;
    const top = (rect.top ?? rect.y ?? 0) + (el.clientTop || 0) * scaleY + paddingTop;
    const width = (el.clientWidth ?? rect.width) * scaleX - paddingLeft - paddingRight;
    const height = (el.clientHeight ?? rect.height) * scaleY - paddingTop - paddingBottom;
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
    const style = styleOf(el);
    if (!style || style.display === 'none' || style.display === 'contents' || style.display === 'inline'
        || viewportOverflowOf(el, style)) return unboundedClip;
    if (zeroAreaClip(style)) {
      const box = clipBoxOf(el, true, true);
      return { ...box, right: box.left, bottom: box.top };
    }
    const paint = /(^|\s)(paint|strict|content)(\s|$)/.test(style.contain || '');
    const clipX = paint || /^(hidden|clip|auto|scroll)$/.test(style.overflowX || style.overflow);
    const clipY = paint || /^(hidden|clip|auto|scroll)$/.test(style.overflowY || style.overflow);
    return clipX || clipY ? clipBoxOf(el, clipX, clipY) : unboundedClip;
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
    for (let el = this; el; el = parentNodeOf(el)) {
      const root = el.getRootNode();
      if (!roots.has(root)) {
        roots.add(root);
        registerCollapsedPanels(root);
      }
    }
    const box = clipBoxOf(this, true, true, true);
    return { x: box.left, y: box.top, scaleX: box.scaleX, scaleY: box.scaleY, clip: intersectClips(ancestorClipOf(this), box) };
  }`;
}

export function getSnapshotScript({ stableRefs = false, refBase = 0, refBases = [refBase], customRoleSource = 'new WeakMap()', frameContext = null, storedSecretValues = [] } = {}) {
  return `(function () {
  const STABLE_REFS = ${stableRefs ? 'true' : 'false'};
  const REF_BASE = ${Math.max(0, Math.floor(Number(refBase)) || 0)};
  const REF_BASES = ${JSON.stringify(refBases)};
  const FRAME_CONTEXT = ${JSON.stringify(frameContext)};
  const createAncestorClipping = ${createAncestorClipping.toString()};
  ${labelHelpersSource(storedSecretValues)}
  const createInteractionScope = ${createInteractionScope.toString()};
  ${composePageTextSource({ includeLabelHelpers: false })}
  const redactSensitiveBodyText = ${redactSensitiveBodyText.toString()};
  ${frameLabelHelpersSource()}
  const frameTextBlock = ${frameTextBlock.toString()};
  const formatUnreadFrameLabels = ${formatUnreadFrameLabels.toString()};
  const unreadFramesNote = ${unreadFramesNote.toString()};
  const uncheckedBlankFramesNote = ${uncheckedBlankFramesNote.toString()};
  const isNonEmptyFrameDoc = ${isNonEmptyFrameDoc.toString()};
  const composeFrameTexts = ${composeFrameTexts.toString()};
  const controlDisabled = ${controlDisabled.toString()};
  const iconAltTextOf = ${iconAltTextOf.toString()};
  const clearAgyRefs = ${clearAgyRefs.toString()};
  const viewportGapOf = ${viewportGapOf.toString()};
  const observationKeyOf = ${observationKeyOf.toString()};
  const interactiveQuery = ${JSON.stringify(INTERACTIVE_QUERY)};
  ${customRolePagePrelude()}
  const customElementRoles = ${customRoleSource};
  const PAGE_TEXT_LIMIT = ${PAGE_TEXT_LIMIT};
  const LIVE_TEXT_LIMIT = ${LIVE_TEXT_LIMIT};
  const FRAME_TEXT_LIMIT = ${FRAME_TEXT_LIMIT};
  const MAX_FRAME_TEXTS = ${MAX_FRAME_TEXTS};
  const MAX_FRAME_PROBES = ${MAX_FRAME_PROBES};
  const UNREAD_FRAME_LABEL_LIMIT = ${UNREAD_FRAME_LABEL_LIMIT};
  const SRCDOC_FRAME_LABEL = ${JSON.stringify(SRCDOC_FRAME_LABEL)};
  const CONTEXT_ROW_TEXT_LIMIT = ${CONTEXT_ROW_TEXT_LIMIT};
  const BACKGROUND_TAB_NOTE = ${JSON.stringify(BACKGROUND_TAB_NOTE)};
  const CLIPPED_ELEMENTS_NOTE = ${JSON.stringify(CLIPPED_ELEMENTS_NOTE)};
  const COLLAPSED_ELEMENTS_NOTE = ${JSON.stringify(COLLAPSED_ELEMENTS_NOTE)};
  return (${function inPageSnapshot() {
    function viewportSize() {
      return FRAME_CONTEXT?.viewport || { width: window.innerWidth || 1280, height: window.innerHeight || 800 };
    }

    const { unboundedClip, registerCollapsedPanels, clipBoxOf, intersectClips, ancestorClipOf } = createAncestorClipping(computedStyleOf);

    function visibilityGapOf(el, rect, offsetX, offsetY, outerClip, scaleX = 1, scaleY = 1) {
      if (zeroAreaClip(computedStyleOf(el))) return { direction: 'clipped', distance: 0 };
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

    const blockedBy = createInteractionScope();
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
      const ariaChecked = el.getAttribute('aria-checked');
      if (el.checked || ariaChecked === 'true') bits.push('checked');
      else if (ariaChecked === 'mixed') bits.push('mixed');
      const ariaExpanded = el.getAttribute('aria-expanded');
      if (ariaExpanded === 'true') bits.push('expanded');
      else if (ariaExpanded === 'false') bits.push('collapsed');
      else if (el.tagName === 'SUMMARY' && el.parentElement && el.parentElement.tagName === 'DETAILS') {
        bits.push(el.parentElement.open ? 'expanded' : 'collapsed');
      }
      try {
        let active = (el.ownerDocument || document).activeElement;
        while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
        if (active === el) bits.push('focused');
      } catch {}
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
        text = ownFlags.isSecret ? el.textContent || '' : asText(clipText(flatTextOf(el).trim(), 80));
      }

      if (sensitive && text) {
        text = '(filled, ' + text.length + ' chars)';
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
        resolvedHref: resolvedHrefOf(el),
        resolvedFormAction: resolvedFormActionOf(el),
        enterFormAction: enterFormActionOf(el),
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
          .map((control) => {
            const value = stripPrivateUse(control.value || control.textContent || '').replace(/\s+/g, ' ').trim();
            const flags = sensitiveValueFlags(control, accessibleName(control, control.getAttribute('aria-label')));
            const regularSensitive = Boolean(flags?.isPassword || flags?.isPayment || flags?.isIdentity);
            return { value, regularSensitive };
          })
          .filter(({ value, regularSensitive }) => value && (regularSensitive || value.length >= 2))
          .sort((a, b) => b.value.length - a.value.length));
      }
      for (const { value, regularSensitive } of contextValues.get(container)) {
        text = regularSensitive ? text.split(value).join('') : removeContextText(text, value);
      }
      const flat = text.replace(/\s+/g, ' ').trim();
      if (groupName) {
        const groupText = clipText(flat, 850);
        if (!groupText) return undefined;
        const context = { kind: 'group', text: groupText, depth: contextDepth(group, GROUP_CONTEXT_SELECTOR) };
        if (groupText.length < flat.length) context.clipped = true;
        return context;
      }
      if (!flat) return undefined;
      const identityText = clipText(flat, 30);
      text = clipRowContextText(flat, 30);
      if (!text) return { kind: 'in', text: '', clipped: true, depth: contextDepth(row, ROW_CONTEXT_SELECTOR), idText: identityText };
      const rawNodes = row ? rowTextNodes(row) : null;
      const raw = rawNodes ? stripPrivateUse(rawNodes.map((node) => node.textContent || '').join('')).replace(/[\u200b\u00ad]/g, '') : '';
      const secrets = (contextValues.get(container) || []).map((entry) => entry.value);
      const placed = placeContext(raw, text);
      const context = { kind: 'in', text, depth: contextDepth(row, ROW_CONTEXT_SELECTOR) };
      const head = placed ? cleanContextToken(contextToken(raw, placed.index - 1, -1), secrets) : '';
      const tail = placed ? cleanContextToken(contextToken(raw, placed.end, 1), secrets) : '';
      if (head) context.head = head;
      if (tail) context.tail = tail;
      if (!tail && text.length < flat.length) context.clipped = true;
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

      const rootNodes = new WeakMap();
      const thSortValues = [];

      function registerCollapsedTree(root) {
        if (!root || rootNodes.has(root) || typeof root.querySelectorAll !== 'function') return;
        registerCollapsedPanels(root);
        let hosts = [];
        try {
          hosts = root.querySelectorAll('*');
        } catch {
          hosts = [];
        }
        rootNodes.set(root, hosts);
        for (const host of hosts) {
          if (host && host.shadowRoot) registerCollapsedTree(host.shadowRoot);
        }
      }

      function walkRoot(root, offsetX, offsetY, outerClip = unboundedClip, scaleX = 1, scaleY = 1) {
        if (!root || typeof root.querySelectorAll !== 'function') return;
        if (root.nodeType === 9) rememberDocument(root);
        registerCollapsedTree(root);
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
          const tag = String(frame?.tagName || '').toUpperCase();
          if ((tag !== 'IFRAME' && tag !== 'FRAME') || insideClosedDetails(frame)) continue;
          try {
            if (frame.contentDocument) {
              const box = clipBoxOf(frame, true, true, true);
              const inherited = intersectClips(outerClip, ancestorClipOf(frame), offsetX || 0, offsetY || 0, scaleX, scaleY);
              const frameClip = intersectClips(inherited, box, offsetX || 0, offsetY || 0, scaleX, scaleY);
              walkRoot(
                frame.contentDocument,
                (offsetX || 0) + box.left * scaleX,
                (offsetY || 0) + box.top * scaleY,
                frameClip,
                scaleX * box.scaleX,
                scaleY * box.scaleY,
              );
            } else {
              crossOriginFrames.push(frameLabel(frame));
            }
          } catch {
            crossOriginFrames.push(frameLabel(frame));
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

    function assignRefs(list) {
      if (!STABLE_REFS) {
        clearAgyRefs(document, new Set());
        return list.map((candidate, index) => {
          try { candidate.el.setAttribute('data-agy-ref', String(index + 1)); } catch {}
          return index + 1;
        });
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
      clearAgyRefs(document, new Set(), new Set(list.map((candidate) => candidate.el)));
      assigned.forEach((ref, index) => {
        try { list[index].el.setAttribute('data-agy-ref', String(ref)); } catch {}
      });
      try {
        Object.defineProperty(window, counterKey, { value: next, writable: true, configurable: true });
      } catch {}
      return assigned;
    }

    const { collected, crossOriginFrames, documentSources, omittedVisible, omittedHiddenFile, omittedBlocked, offscreenCounts, thSortStates } = collectInteractiveElements();
    const refs = assignRefs(collected);
    if (!refs) return { refBlocksRequired: REF_BASES.length + 1 };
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
      composePageText(document, { limit: PAGE_TEXT_LIMIT, liveLimit: LIVE_TEXT_LIMIT }),
      ...composeFrameTexts(document, { limit: FRAME_TEXT_LIMIT, liveLimit: FRAME_TEXT_LIMIT, max: MAX_FRAME_TEXTS, maxProbes: MAX_FRAME_PROBES }),
    ].filter(Boolean).join('\n'));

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

    return {
      url: window.location.href,
      title: document.title || '',
      visibleText,
      interactiveElements: interactiveList,
      documentSources,
      documentSourcesComplete: crossOriginFrames.length === 0,
      ...(thSortStates ? { thSortStates } : {}),
      viewport: viewportSize(),
      overflowNote: notes.join('\n'),
      scrollTop: Math.round((document.scrollingElement && document.scrollingElement.scrollTop) || window.scrollY || 0),
      crossOriginFrames,
      pdfViewer: document.contentType === 'application/pdf',
      timestamp: Date.now(),
    };
  }})();
})()`;
}
