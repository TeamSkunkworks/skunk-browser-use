import { findRefSource, sanitizeRef } from './shared.js';
export function buildFileInputScript(ref) {
  const cleanRef = sanitizeRef(ref);
  return `(() => {
    ${findRefSource(cleanRef)}
    function isFileInput(node) {
      if (!node || String(node.tagName || '').toUpperCase() !== 'INPUT') return false;
      const type = String((node.getAttribute && node.getAttribute('type')) || node.type || '').toLowerCase();
      return type === 'file';
    }
    function deepFiles(root, out) {
      if (isFileInput(root)) out.add(root);
      for (const scope of domRoots(root)) {
        for (const node of ignoreError(() => scope.querySelectorAll('input'), [])) {
          if (isFileInput(node)) out.add(node);
        }
      }
    }
    function idOf(root, id) {
      if (!root || !id || typeof root.getElementById !== 'function') return null;
      try { return root.getElementById(id); } catch (e) { return null; }
    }
    function fromControl(el) {
      if (!el) return null;
      if (isFileInput(el)) return el;
      if (el.control && isFileInput(el.control)) return el.control;
      const doc = el.ownerDocument || document;
      const root = (el.getRootNode && el.getRootNode()) || doc;
      const forId = el.htmlFor || (el.getAttribute && el.getAttribute('for')) || '';
      const viaFor = idOf(root, forId) || idOf(doc, forId);
      if (isFileInput(viaFor)) return viaFor;
      const controls = String((el.getAttribute && el.getAttribute('aria-controls')) || '').split(/\\s+/);
      for (const id of controls) {
        if (!id) continue;
        const node = idOf(root, id) || idOf(doc, id);
        if (isFileInput(node)) return node;
      }
      const inside = new Set();
      deepFiles(el, inside);
      if (inside.size === 1) return inside.values().next().value;
      const label = el.closest && el.closest('label');
      if (label && label !== el) {
        const viaLabel = fromControl(label);
        if (viaLabel) return viaLabel;
      }
      const seen = new Set();
      deepFiles(doc, seen);
      deepFiles(root, seen);
      for (const input of seen) {
        const labels = input.labels ? Array.from(input.labels) : [];
        if (labels.indexOf(el) !== -1) return input;
      }
      return null;
    }
    return fromControl(findRef());
  })()`;
}

export function buildDropTargetScript(ref) {
  const cleanRef = sanitizeRef(ref);
  return `(() => {
    ${findRefSource(cleanRef)}
    return findRef();
  })()`;
}
