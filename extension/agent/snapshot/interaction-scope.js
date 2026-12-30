import { ariaModalNode, deepElementFromPoint, domMethod, domRoots, hasAriaModal, inertNode, nativeModalNode, openDialogNode } from './dom-traversal.js';
import { parentNodeOf } from './snapshot-masking.js';

export function interactionScopeSource() {
  const helpers = [ariaModalNode, deepElementFromPoint, domMethod, domRoots, hasAriaModal, inertNode, nativeModalNode, openDialogNode, parentNodeOf];
  return `(() => { ${helpers.join('\n')} return ${createInteractionScope}; })()`;
}

export function createInteractionScope(options = {}) {
  const modalCache = new WeakMap();
  const rootsForDoc = typeof options?.rootsOf === 'function' ? options.rootsOf : null;

  function ancestors(el) {
    const nodes = [];
    for (let node = el; node; node = parentNodeOf(node)) nodes.push(node);
    return nodes;
  }

  function isPopoverOpen(node) {
    try {
      return Boolean(domMethod(node, 'matches')?.call(node, ':popover-open'));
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
      return [];
    }
  }

  function viewportSize(doc, fallback = Infinity) {
    const view = doc.defaultView;
    const isQuirks = doc.compatMode === 'BackCompat';
    const rootWidth = isQuirks ? undefined : doc.documentElement?.clientWidth;
    const rootHeight = isQuirks ? undefined : doc.documentElement?.clientHeight;
    return {
      width: [rootWidth, view?.visualViewport?.width, view?.innerWidth].find((value) => value > 0) ?? fallback,
      height: [rootHeight, view?.visualViewport?.height, view?.innerHeight].find((value) => value > 0) ?? fallback,
    };
  }

  function selectActiveNativeModals(doc, nativeModals) {
    if (nativeModals.length <= 1 || typeof doc?.elementFromPoint !== 'function') {
      return nativeModals;
    }
    const nativeSet = new Set(nativeModals);
    const modalAt = (x, y) => {
      const hit = deepElementFromPoint(doc, x, y);
      for (let cur = hit; cur; cur = parentNodeOf(cur)) {
        if (nativeSet.has(cur)) return cur;
      }
      return null;
    };
    const view = doc.defaultView;
    const { width, height } = viewportSize(doc, 0);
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
    const needsBackdropOverride = Boolean(view) && typeof view.getComputedStyle === 'function' && nativeModals.some((modal) => {
      if (view.getComputedStyle(modal)?.pointerEvents === 'none') return true;
      const backdrop = view.getComputedStyle(modal, '::backdrop');
      if (!backdrop) return false;
      const backdropWidth = Number.parseFloat(backdrop.width);
      const backdropHeight = Number.parseFloat(backdrop.height);
      return backdrop.pointerEvents === 'none' || backdrop.display === 'none' ||
        (backdrop.visibility != null && backdrop.visibility !== 'visible') ||
        (backdrop.position && backdrop.position !== 'fixed') ||
        (backdrop.transform && backdrop.transform !== 'none') ||
        (backdrop.clipPath && backdrop.clipPath !== 'none') ||
        (backdrop.clip && backdrop.clip !== 'auto') ||
        [backdrop.marginTop, backdrop.marginRight, backdrop.marginBottom, backdrop.marginLeft].some((margin) => Number.parseFloat(margin) > 0) ||
        (Number.isFinite(backdropWidth) && backdropWidth < width) ||
        (Number.isFinite(backdropHeight) && backdropHeight < height) ||
        [backdrop.top, backdrop.right, backdrop.bottom, backdrop.left].some((inset) =>
          inset === 'auto' || Number.parseFloat(inset) > 0);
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
    const activeNative = selectActiveNativeModals(doc, native);
    const result = { native: activeNative, aria, overlays, all: [...activeNative, ...aria, ...overlays] };
    modalCache.set(doc, result);
    return result;
  }

  function isTopmostAtVisibleCenter(el, modals, modalChain = null, blockingModals = []) {
    const box = el.getBoundingClientRect();
    const doc = el.ownerDocument;
    const { width, height } = viewportSize(doc);
    const outsideX = box.right <= 0 || box.left >= width;
    const outsideY = box.bottom <= 0 || box.top >= height;
    if (outsideX || outsideY) {
      if (modalChain) {
        const blocking = blockingModals.filter((modal) => !modalChain.includes(modal) &&
          typeof modal.getBoundingClientRect === 'function');
        if (!blocking.length) return true;
        const container = modalChain.find((node) => modals.includes(node) && typeof node.getBoundingClientRect === 'function');
        const containerRect = container?.getBoundingClientRect();
        const containerVisible = containerRect &&
          containerRect.right > 0 && containerRect.bottom > 0 &&
          containerRect.left < width && containerRect.top < height;
        if (containerVisible) {
          const cx = (Math.max(containerRect.left, 0) + Math.min(containerRect.right, width)) / 2;
          const cy = (Math.max(containerRect.top, 0) + Math.min(containerRect.bottom, height)) / 2;
          const hit = deepElementFromPoint(doc, cx, cy);
          if (hit) {
            const chain = ancestors(hit);
            return !blocking.some((modal) => chain.includes(modal));
          }
        }
        return !blocking.some((modal) => {
          const rect = modal.getBoundingClientRect();
          if (!(rect.left <= 0 && rect.top <= 0 && rect.right >= width && rect.bottom >= height)) return false;
          if (typeof doc.elementFromPoint === 'function') {
            const mx = (Math.max(rect.left, 0) + Math.min(rect.right, width)) / 2;
            const my = (Math.max(rect.top, 0) + Math.min(rect.bottom, height)) / 2;
            const hit = deepElementFromPoint(doc, mx, my);
            if (hit) return ancestors(hit).includes(modal);
          }
          return true;
        });
      }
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
          ? all.length > 1 && !isTopmostAtVisibleCenter(node, all, chain, native.length ? native : aria)
          : aria.length
            ? !isTopmostAtVisibleCenter(node, aria)
            : !isTopmostAtVisibleCenter(node, overlays, chain)) return 'modal';
      }
      try { node = doc.defaultView?.frameElement; } catch { node = null; }
    }
    return '';
  };
}
