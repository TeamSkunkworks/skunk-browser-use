import { ariaModalNode, deepElementFromPoint, domRoots, hasAriaModal, inertNode, nativeModalNode, openDialogNode } from './dom-traversal.js';
import { parentNodeOf } from './snapshot-masking.js';

export function interactionScopeSource() {
  const helpers = [ariaModalNode, deepElementFromPoint, domRoots, hasAriaModal, inertNode, nativeModalNode, openDialogNode, parentNodeOf];
  return `(() => { ${helpers.join('\n')} return ${createInteractionScope}; })()`;
}

function createInteractionScope(options = {}) {
  const modalCache = new WeakMap();
  const rootsForDoc = typeof options?.rootsOf === 'function' ? options.rootsOf : null;

  function ancestors(el) {
    const nodes = [];
    for (let node = el; node; node = parentNodeOf(node)) nodes.push(node);
    return nodes;
  }

  function isPopoverOpen(node) {
    try {
      return Boolean(node.matches?.(':popover-open'));
    } catch {
      return false;
    }
  }

  function isVisibleOverlay(node) {
    const rect = node.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0) || !node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    for (let ancestor = node; ancestor; ancestor = parentNodeOf(ancestor)) {
      if (inertNode(ancestor)) return false;
    }
    return true;
  }

  function modalCandidatesIn(root) {
    if (typeof root?.querySelectorAll !== 'function') return [];
    try {
      return root.querySelectorAll('dialog, [aria-modal="true"], :popover-open');
    } catch {
      try {
        return root.querySelectorAll('dialog, [aria-modal="true"], [popover]');
      } catch {
        try {
          return root.querySelectorAll('*');
        } catch {
          return [];
        }
      }
    }
  }

  function modalsOf(doc) {
    if (modalCache.has(doc)) return modalCache.get(doc);
    const native = [];
    const aria = [];
    const overlays = [];
    const roots = rootsForDoc ? rootsForDoc(doc) : domRoots(doc);
    for (const root of roots) {
      for (const node of modalCandidatesIn(root)) {
        if (nativeModalNode(node)) native.push(node);
        else if (ariaModalNode(node)) {
          if (isVisibleOverlay(node)) aria.push(node);
        } else if (isPopoverOpen(node) || openDialogNode(node)) {
          if (isVisibleOverlay(node)) overlays.push(node);
        }
      }
    }
    const result = { native, aria, overlays, all: [...native, ...aria, ...overlays] };
    modalCache.set(doc, result);
    return result;
  }

  function isTopmostAtVisibleCenter(el, modals, modalChain = null) {
    const box = el.getBoundingClientRect();
    const doc = el.ownerDocument;
    const view = doc.defaultView;
    const width = view?.innerWidth ?? doc.documentElement?.clientWidth ?? Infinity;
    const height = view?.innerHeight ?? doc.documentElement?.clientHeight ?? Infinity;
    const outsideX = box.right <= 0 || box.left >= width;
    const outsideY = box.bottom <= 0 || box.top >= height;
    if (outsideX || outsideY) {
      if (modalChain) return true;
      return !modals.some((modal) => {
        const rect = modal.getBoundingClientRect();
        if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= width || rect.top >= height) return false;
        return (outsideX || (box.left < rect.right && box.right > rect.left)) &&
          (outsideY || (box.top < rect.bottom && box.bottom > rect.top));
      });
    }
    const x = (Math.max(box.left, 0) + Math.min(box.right, width)) / 2;
    const y = (Math.max(box.top, 0) + Math.min(box.bottom, height)) / 2;
    const hit = deepElementFromPoint(doc, x, y);
    if (!hit) return !!modalChain;
    const chain = ancestors(hit);
    if (modalChain) return !modals.some((modal) => chain.includes(modal) && !modalChain.includes(modal));
    if (chain.includes(el)) return true;
    return !!el.labels && Array.from(el.labels).some((label) => chain.includes(label));
  }

  return function blockedBy(el) {
    let node = el;
    while (node) {
      const chain = ancestors(node);
      const doc = node.ownerDocument || document;
      const { native, aria, overlays, all } = modalsOf(doc);
      for (const ancestor of chain) {
        if (inertNode(ancestor)) return 'inert';
        if (nativeModalNode(ancestor)) break;
      }
      if (native.length && !native.some((modal) => chain.includes(modal))) return 'modal';
      if (all.length) {
        const insideOverlay = all.some((modal) => chain.includes(modal));
        if (insideOverlay
          ? all.length > 1 && !isTopmostAtVisibleCenter(node, all, chain)
          : aria.length
            ? !isTopmostAtVisibleCenter(node, aria)
            : !isTopmostAtVisibleCenter(node, overlays, chain)) return 'modal';
      }
      try { node = doc.defaultView?.frameElement; } catch { node = null; }
    }
    return '';
  };
}
