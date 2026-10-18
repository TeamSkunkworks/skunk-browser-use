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

  function modalsOf(doc) {
    if (modalCache.has(doc)) return modalCache.get(doc);
    const native = [];
    const aria = [];
    function visit(root) {
      for (const node of root.querySelectorAll('*')) {
        if (node.matches?.('dialog:modal')) native.push(node);
        else if (node.matches?.('[aria-modal="true"]') && (node.tagName === 'DIALOG' || ['dialog', 'alertdialog'].includes(node.getAttribute('role')))) {
          const rect = node.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0 && node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && !ancestors(node).some((el) => el.hasAttribute?.('inert'))) aria.push(node);
        }
        if (node.shadowRoot) visit(node.shadowRoot);
      }
    }
    visit(doc);
    const modals = native.length ? { nodes: native, trusted: true } : { nodes: aria, trusted: false };
    modalCache.set(doc, modals);
    return modals;
  }

  function topmostAt(doc, x, y) {
    let hit = doc.elementFromPoint(x, y);
    let inner = hit?.shadowRoot?.elementFromPoint(x, y);
    while (inner) {
      hit = inner;
      inner = hit.shadowRoot?.elementFromPoint(x, y);
    }
    return hit;
  }

  function isTopmostAtCenter(el) {
    const box = el.getBoundingClientRect();
    const hit = topmostAt(el.ownerDocument, box.left + box.width / 2, box.top + box.height / 2);
    return !!hit && ancestors(hit).includes(el);
  }

  return function blockedBy(el) {
    let node = el;
    while (node) {
      const chain = ancestors(node);
      const doc = node.ownerDocument || document;
      const { nodes: modals, trusted } = modalsOf(doc);
      const nativeIndex = chain.findIndex((ancestor) => ancestor.matches?.('dialog:modal'));
      const inertChain = nativeIndex < 0 ? chain : chain.slice(0, nativeIndex + 1);
      if (inertChain.some((ancestor) => ancestor.hasAttribute?.('inert'))) return 'inert';
      if (modals.length && !modals.some((modal) => chain.includes(modal)) && (trusted || !isTopmostAtCenter(node))) return 'modal';
      try { node = doc.defaultView?.frameElement; } catch (e) { node = null; }
    }
    return '';
  };
}
