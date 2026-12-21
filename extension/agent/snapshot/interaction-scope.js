export function createInteractionScope() {
  const modalCache = new WeakMap();

  function parentOf(el) {
    return el.assignedSlot || el.parentElement || el.getRootNode?.().host || null;
  }

  function ancestors(el) {
    const nodes = [];
    for (let node = el; node; node = parentOf(node)) nodes.push(node);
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
    return rect.width > 0 && rect.height > 0 &&
      node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
      !ancestors(node).some((el) => el.hasAttribute?.('inert'));
  }

  function modalsOf(doc) {
    if (modalCache.has(doc)) return modalCache.get(doc);
    const native = [];
    const aria = [];
    const overlays = [];
    function visit(root) {
      for (const node of root.querySelectorAll('*')) {
        if (node.matches?.('dialog:modal')) native.push(node);
        else if (node.matches?.('[aria-modal="true"]') && (node.tagName === 'DIALOG' || ['dialog', 'alertdialog'].includes(node.getAttribute('role')))) {
          if (isVisibleOverlay(node)) aria.push(node);
        } else if (isPopoverOpen(node) || (node.tagName === 'DIALOG' && node.hasAttribute?.('open'))) {
          if (isVisibleOverlay(node)) overlays.push(node);
        }
        if (node.shadowRoot) visit(node.shadowRoot);
      }
    }
    visit(doc);
    const result = { native, aria, overlays, all: [...native, ...aria, ...overlays] };
    modalCache.set(doc, result);
    return result;
  }

  function topmostAt(doc, x, y) {
    let hit = doc.elementFromPoint(x, y);
    let inner = hit?.shadowRoot?.elementFromPoint(x, y);
    while (inner && inner !== hit) {
      hit = inner;
      inner = hit.shadowRoot?.elementFromPoint(x, y);
    }
    return hit;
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
    const hit = topmostAt(doc, x, y);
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
      const nativeIndex = chain.findIndex((ancestor) => ancestor.matches?.('dialog:modal'));
      const inertChain = nativeIndex < 0 ? chain : chain.slice(0, nativeIndex + 1);
      if (inertChain.some((ancestor) => ancestor.hasAttribute?.('inert'))) return 'inert';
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
