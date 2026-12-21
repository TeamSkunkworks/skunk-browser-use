import { pageModalHelpersSource } from '../snapshot/dom-snapshot.js';
import { findRefSource, sanitizeRef } from './shared.js';

const horizontalScrollSource = `
    const canMoveHorizontally = (left, extent, direction) => direction === 'rtl'
      ? (dx < 0 ? left > 1 - extent : dx > 0 && left < 0)
      : (dx > 0 ? left < extent - 1 : dx < 0 && left > 0);
`;

export function buildSmartScrollScript(deltaX, deltaY) {
  const x = Number.isFinite(Number(deltaX)) ? Math.trunc(Number(deltaX)) : 0;
  const y = Number.isFinite(Number(deltaY)) ? Math.trunc(Number(deltaY)) : 0;
  return `(() => {
    const dx = ${x};
    const dy = ${y};
    ${horizontalScrollSource}
    ${pageModalHelpersSource()}
    const modals = activeModalsIn(document);
    const modalOpen = modals.length > 0;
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
        canMoveHorizontally(el.scrollLeft, el.scrollWidth - el.clientWidth, style.direction);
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
    while (node && node !== document.body && node !== document.documentElement
      && (!modalOpen || modals.some((modal) => insideNode(node, modal)))) {
      if (movable(node)) return scroll(node, 'container');
      node = node.assignedSlot || node.parentElement || node.getRootNode()?.host;
    }
    const page = document.scrollingElement || document.documentElement;
    const pageCanScroll = !modalOpen && (
      (dy > 0 ? window.scrollY + page.clientHeight < page.scrollHeight - 1 : dy < 0 && window.scrollY > 0) ||
      (dx !== 0 && canMoveHorizontally(window.scrollX, page.scrollWidth - page.clientWidth, window.getComputedStyle(document.documentElement).direction))
    );
    if (!pageCanScroll) {
      let best = null;
      let bestArea = 0;
      const stack = modalOpen ? modals : [document.documentElement];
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
    return modalOpen ? { ok: true, target: 'container', moved: false } : scroll(window, 'window');
  })()`;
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
    ${horizontalScrollSource}
    const doc = el.ownerDocument;
    const view = doc.defaultView;
    const page = doc.scrollingElement;
    const scroll = (target, kind) => {
      const beforeX = kind === 'window' ? view.scrollX : target.scrollLeft;
      const beforeY = kind === 'window' ? view.scrollY : target.scrollTop;
      target.scrollBy({ top: dy, left: dx, behavior: 'instant' });
      const afterX = kind === 'window' ? view.scrollX : target.scrollLeft;
      const afterY = kind === 'window' ? view.scrollY : target.scrollTop;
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
      return canMoveHorizontally(node.scrollLeft, node.scrollWidth - node.clientWidth, style.direction);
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
    while (node && node !== doc.documentElement && node !== page) {
      const style = view.getComputedStyle(node);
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
    return scroll(view, 'window');
  })()`;
}
