import { capTextWithin, snapCut } from '../page-tools.js';
import { childNodesOf, closedDetailsSummary, hasInheritedSensitiveAncestor, hiddenStyle, insideClosedDetails, isActionControl, isEditableElement, isSensitiveValueControl, maskSensitivePlainText, parentNodeOf, redactSensitiveBodyText, skippedTag, visibleChildNodesOf } from './snapshot-masking.js';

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

export function zeroAreaClip(style) {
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

function insideNode(node, container) {
  for (let cur = node; cur; cur = parentNodeOf(cur)) {
    if (cur === container) return true;
  }
  return false;
}

function renderedNode(el) {
  if (!el || el.nodeType !== 1) return false;
  if (typeof el.checkVisibility === 'function' && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
  if (typeof el.getBoundingClientRect !== 'function') return true;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function hiddenTextStyle(style) {
  return hiddenStyle(style) || style.opacity === '0';
}

function reachableNode(doc, node, styleOf = styleFor(doc)) {
  if (insideClosedDetails(node)) return false;
  const hiddenAt = (el) => hiddenTextStyle(styleOf(el));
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
  if (nativeModals.length) {
    if (nativeModals.length === 1 || typeof doc?.elementFromPoint !== 'function') {
      return nativeModals;
    }
    const nativeSet = new Set(nativeModals);
    const modalAt = (x, y) => {
      let hit = doc.elementFromPoint(x, y);
      let inner = hit?.shadowRoot?.elementFromPoint?.(x, y);
      while (inner && inner !== hit) {
        hit = inner;
        inner = hit.shadowRoot?.elementFromPoint?.(x, y);
      }
      for (let cur = hit; cur; cur = parentNodeOf(cur)) {
        if (nativeSet.has(cur)) return cur;
      }
      return null;
    };
    const view = doc.defaultView;
    const width = doc.documentElement?.clientWidth ?? view?.visualViewport?.width ?? view?.innerWidth ?? 0;
    const height = doc.documentElement?.clientHeight ?? view?.visualViewport?.height ?? view?.innerHeight ?? 0;
    const hitPoints = [];
    for (const modal of nativeModals) {
      if (typeof modal.getBoundingClientRect !== 'function') continue;
      const rect = modal.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0)) continue;
      const x = width > 0 ? Math.min(Math.max(rect.left + rect.width / 2, 0), width - 1) : rect.left + rect.width / 2;
      const y = height > 0 ? Math.min(Math.max(rect.top + rect.height / 2, 0), height - 1) : rect.top + rect.height / 2;
      hitPoints.push([x, y, modal]);
    }
    const fallbackPoints = width > 0 && height > 0 ? [[0, 0], [width - 1, height - 1], [width / 2, height / 2]] : [];
    const probeTopModal = () => {
      for (const [x, y, modal] of hitPoints) {
        const hitModal = modalAt(x, y);
        if (hitModal && hitModal !== modal) return hitModal;
      }
      for (const [x, y] of fallbackPoints) {
        const hitModal = modalAt(x, y);
        if (hitModal) return hitModal;
      }
      return null;
    };
    const needsBackdropOverride = Boolean(view) && nativeModals.some((modal) => {
      if (styleOf(modal).pointerEvents === 'none') return true;
      if (typeof view.getComputedStyle !== 'function') return false;
      const backdrop = view.getComputedStyle(modal, '::backdrop');
      return backdrop?.pointerEvents === 'none' || backdrop?.display === 'none' || backdrop?.visibility !== 'visible';
    });
    if (needsBackdropOverride) {
      const Ctor = view?.CSSStyleSheet || globalThis.CSSStyleSheet;
      if (typeof Ctor === 'function') {
        const saved = [];
        try {
          const sheet = new Ctor();
          sheet.replaceSync('dialog:modal { pointer-events: all !important; } dialog:modal::backdrop { pointer-events: all !important; display: block !important; visibility: visible !important; position: fixed !important; inset: 0 !important; width: 100vw !important; height: 100vh !important; min-width: 100vw !important; min-height: 100vh !important; max-width: none !important; max-height: none !important; margin: 0 !important; transform: none !important; clip-path: none !important; clip: auto !important; }');
          const roots = new Set([doc]);
          for (const modal of nativeModals) {
            const root = typeof modal.getRootNode === 'function' ? modal.getRootNode() : null;
            if (root) roots.add(root);
          }
          for (const root of roots) {
            if (!root.adoptedStyleSheets || typeof root.adoptedStyleSheets.length !== 'number') return nativeModals;
            const prev = Array.from(root.adoptedStyleSheets);
            saved.push([root, prev]);
            root.adoptedStyleSheets = [...prev, sheet];
          }
          const hitModal = modalAt(0, 0) || probeTopModal();
          if (hitModal) return [hitModal];
        } catch {} finally {
          for (const [root, prev] of saved) {
            try { root.adoptedStyleSheets = prev; } catch {}
          }
        }
      }
      return nativeModals;
    }
    const hitModal = probeTopModal();
    if (hitModal) return [hitModal];
    return nativeModals;
  }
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

const modalOnlyHelpers = [inertNode, nativeModalNode, styleFor, insideNode, renderedNode, hiddenTextStyle, reachableNode, modalDialogNode, backdropModalNode, selectActiveModalNodes, activeModalsIn];
const pageModalHelpers = [hiddenStyle, parentNodeOf, childNodesOf, closedDetailsSummary, insideClosedDetails, ...modalOnlyHelpers];

export function pageModalHelpersSource({ includeTraversalHelpers = true } = {}) {
  return (includeTraversalHelpers ? pageModalHelpers : modalOnlyHelpers).map((fn) => fn.toString()).join('\n');
}

export function composePageText(doc, { limit = Infinity, liveLimit = Infinity, modals: providedModals = null } = {}) {
  const liveQuery = '[role="alert"], [role="status"], [role="alertdialog"], [role="dialog"], [aria-live]:not([aria-live="off"]), dialog[open]';
  const mainQuery = 'main, article, [role="main"]';
  const seen = new Set();
  const styles = new Map();
  const styled = Boolean(doc.body?.childNodes && doc.defaultView);

  const styleOf = styleFor(doc, styles);

  const isHidden = (node) => hiddenTextStyle(styleOf(node));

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

  const hasProvidedModals = Array.isArray(providedModals);

  function locate() {
    if (!styled) {
      let regions = [];
      let main = null;
      let modals = [];
      try { regions = Array.from(doc.querySelectorAll(liveQuery)).filter((node) => !isInert(node)); } catch {}
      try { main = doc.querySelector(mainQuery); } catch {}
      if (main && isInert(main)) main = null;
      if (!hasProvidedModals) {
        try { modals = Array.from(doc.querySelectorAll('dialog, [aria-modal="true"]')).filter(isModalDialog); } catch { modals = regions.filter(isModalDialog); }
      }
      return { regions, main, modals: hasProvidedModals ? providedModals : selectActiveModals(modals) };
    }
    if (!hasShadowRoot(doc.body)) {
      let regions = [];
      let main = null;
      try {
        regions = Array.from(doc.querySelectorAll(liveQuery)).filter(isReachable);
        main = Array.from(doc.querySelectorAll(mainQuery)).find(isReachable) || null;
      } catch {}
      return { regions, main, modals: hasProvidedModals ? providedModals : activeModalsIn(doc, styleOf) };
    }
    const regions = [];
    const modals = [];
    let main = null;
    function visit(node, inertAncestor = false) {
      if (node.nodeType !== 1 || isHidden(node)) return;
      const inert = (inertAncestor || isInert(node)) && !isNativeModal(node);
      if (!inert) {
        if (!hasProvidedModals && isModalDialog(node)) modals.push(node);
        if (node.matches(liveQuery)) regions.push(node);
        if (!main && node.matches(mainQuery)) main = node;
      }
      for (const child of childrenOf(node)) visit(child, inert);
    }
    try { visit(doc.body); } catch {}
    return { regions, main, modals: hasProvidedModals ? providedModals : selectActiveModals(modals) };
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
      const line = maskSensitivePlainText(redactSensitiveBodyText(text));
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
        if (!inertAncestor) {
          const preformatted = preformattedText(node);
          const text = stripPrivateUse(node.textContent);
          push(preformatted ? text : text.replace(/\r?\n/g, ' '), preformatted);
        }
        return;
      }
      if (node.nodeType !== 1 || (skippedTag(node) && node.tagName !== 'TEXTAREA')) return;
      const inert = (inertAncestor || isInert(node)) && !isNativeModal(node);
      const style = styleOf(node);
      if (hiddenTextStyle(style) || zeroAreaClip(style)) return;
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

export function pageTextHelpersSource() {
  return [...modalOnlyHelpers, zeroAreaClip, composePageText].map((fn) => fn.toString()).join('\n');
}
