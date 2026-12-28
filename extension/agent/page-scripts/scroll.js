import { pageModalHelpersSource } from '../snapshot/dom-snapshot.js';
import { domMethod, hasAriaModal, nativeModalNode, openDialogNode } from '../snapshot/dom-traversal.js';
import { parentNodeOf } from '../snapshot/snapshot-masking.js';
import { findRefSource, sanitizeRef } from './shared.js';

function sanitizeDelta(delta) {
  const value = Number(delta);
  return Number.isFinite(value) ? Math.trunc(value) : 0;
}

function scrollHelpersSource() {
  return `
    const canMoveHorizontally = (left, extent, direction) => direction === 'rtl'
      ? (dx < 0 ? left > 1 - extent : dx > 0 && left < 0)
      : (dx > 0 ? left < extent - 1 : dx < 0 && left > 0);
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
    const scroll = (target, kind) => {
      const position = () => kind === 'window' ? [target.scrollX, target.scrollY] : [target.scrollLeft, target.scrollTop];
      const [beforeX, beforeY] = position();
      target.scrollBy({ top: dy, left: dx, behavior: 'instant' });
      const [afterX, afterY] = position();
      return { ok: true, target: kind, moved: beforeX !== afterX || beforeY !== afterY };
    };
  `;
}

export function buildSmartScrollScript(deltaX, deltaY) {
  const x = sanitizeDelta(deltaX);
  const y = sanitizeDelta(deltaY);
  return `(() => {
    const dx = ${x};
    const dy = ${y};
    ${scrollHelpersSource()}
    ${pageModalHelpersSource()}
    const modals = activeModalsIn(document);
    const modalOpen = modals.length > 0;
    const px = window.innerWidth / 2;
    const py = window.innerHeight / 2;
    const start = deepElementFromPoint(document, px, py);
    const movable = (el) => {
      const style = window.getComputedStyle(el);
      return canMoveAxis(el, style, 'y', dy) || canMoveAxis(el, style, 'x', dx);
    };
    let node = start;
    while (node && node !== document.body && node !== document.documentElement
      && (!modalOpen || modals.some((modal) => insideNode(node, modal)))) {
      if (movable(node)) return scroll(node, 'container');
      node = parentNodeOf(node);
    }
    let pageCanScroll = false;
    if (!modalOpen && (dx !== 0 || dy !== 0)) {
      const rootStyle = window.getComputedStyle(document.documentElement);
      const viewportStyle = rootStyle.overflowX === 'visible' && rootStyle.overflowY === 'visible' && document.body
        ? window.getComputedStyle(document.body)
        : rootStyle;
      const pageAxisScrollable = (axis) => {
        const overflow = axis === 'y' ? viewportStyle.overflowY : viewportStyle.overflowX;
        return overflow !== 'hidden' && overflow !== 'clip';
      };
      const page = document.scrollingElement || document.documentElement;
      pageCanScroll = (
        (dy !== 0 && pageAxisScrollable('y') && (dy > 0 ? window.scrollY + page.clientHeight < page.scrollHeight - 1 : window.scrollY > 0)) ||
        (dx !== 0 && pageAxisScrollable('x') && canMoveHorizontally(window.scrollX, page.scrollWidth - page.clientWidth, rootStyle.direction))
      );
    }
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
        for (const child of childNodesOf(el)) {
          if (child.nodeType === 1) stack.push(child);
        }
      }
      if (best) return scroll(best, 'container');
    }
    return modalOpen ? { ok: true, target: 'container', moved: false } : scroll(window, 'window');
  })()`;
}

export function buildScrollRefScript(ref, deltaX, deltaY) {
  const cleanRef = sanitizeRef(ref);
  const x = sanitizeDelta(deltaX);
  const y = sanitizeDelta(deltaY);
  return `(() => {
    ${findRefSource(cleanRef)}
    const el = findRef();
    if (!el) return { ok: false, reason: 'not_found' };
    const dx = ${x};
    const dy = ${y};
    const doc = el.ownerDocument;
    const view = doc.defaultView;
    const page = doc.scrollingElement;
    ${scrollHelpersSource()}
    ${domMethod}
    ${hasAriaModal}
    ${nativeModalNode}
    ${openDialogNode}
    ${parentNodeOf}
    const isModalBoundary = (node) => openDialogNode(node) || hasAriaModal(node) || nativeModalNode(node);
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
      node = parentNodeOf(node);
    }
    return scroll(view, 'window');
  })()`;
}
