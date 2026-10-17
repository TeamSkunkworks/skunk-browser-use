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
    const modals = native.length ? native : aria;
    modalCache.set(doc, modals);
    return modals;
  }

  return function blockedBy(el) {
    let node = el;
    while (node) {
      const chain = ancestors(node);
      const modals = modalsOf(node.ownerDocument || document);
      const nativeIndex = chain.findIndex((ancestor) => ancestor.matches?.('dialog:modal'));
      const inertChain = nativeIndex < 0 ? chain : chain.slice(0, nativeIndex + 1);
      if (inertChain.some((ancestor) => ancestor.hasAttribute?.('inert'))) return 'inert';
      if (modals.length && !modals.some((modal) => chain.includes(modal))) return 'modal';
      try { node = (node.ownerDocument || document).defaultView?.frameElement; } catch (e) { node = null; }
    }
    return '';
  };
}
