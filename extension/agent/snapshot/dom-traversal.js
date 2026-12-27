export function domMethod(node, name) {
  const method = node?.[name];
  if (typeof method === 'function') return method;
  const inherited = node && Object.getPrototypeOf(node)?.[name];
  return typeof inherited === 'function' ? inherited : undefined;
}

export function nativeModalNode(node) {
  try {
    return Boolean(domMethod(node, 'matches')?.call(node, 'dialog:modal'));
  } catch {
    return false;
  }
}

export function hasAriaModal(node) {
  const matches = domMethod(node, 'matches');
  return matches
    ? matches.call(node, '[aria-modal="true"]')
    : domMethod(node, 'getAttribute')?.call(node, 'aria-modal') === 'true';
}

export function ariaModalNode(node) {
  if (!hasAriaModal(node)) return false;
  const role = domMethod(node, 'getAttribute')?.call(node, 'role');
  return node.tagName === 'DIALOG' || role === 'dialog' || role === 'alertdialog';
}

export function openDialogNode(node) {
  return node?.tagName === 'DIALOG' && domMethod(node, 'hasAttribute')?.call(node, 'open');
}

export function inertNode(node) {
  const hasAttribute = domMethod(node, 'hasAttribute');
  return hasAttribute
    ? Boolean(hasAttribute.call(node, 'inert'))
    : node?.inert === true;
}

export function deepElementFromPoint(root, x, y) {
  if (typeof root?.elementFromPoint !== 'function') return null;
  let hit = root.elementFromPoint(x, y);
  while (hit) {
    const inner = hit.shadowRoot?.elementFromPoint?.(x, y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  return hit;
}

export function isFrameElement(node) {
  const name = node?.localName || node?.tagName?.toLowerCase();
  return name === 'iframe' || name === 'frame';
}

export function frameDocument(frame) {
  try { return frame.contentDocument; } catch { return null; }
}

export function deepActiveElement(root, readFrame) {
  let active = root?.activeElement || null;
  while (active) {
    const inner = active.shadowRoot?.activeElement || readFrame?.(active)?.activeElement;
    if (!inner) break;
    active = inner;
  }
  return active;
}

export function* domRoots(root, readFrame, seen = new Set()) {
  if (!root || seen.has(root)) return;
  seen.add(root);
  yield root;
  const ownShadow = root.shadowRoot;
  if (ownShadow) yield* domRoots(ownShadow, readFrame, seen);
  if (typeof root.querySelectorAll !== 'function') return;
  let hosts = [];
  try { hosts = root.querySelectorAll('*'); } catch {}
  for (const node of hosts) {
    const shadow = node?.shadowRoot;
    if (shadow) yield* domRoots(shadow, readFrame, seen);
  }
  if (readFrame) {
    let frames = [];
    try { frames = root.querySelectorAll('iframe, frame'); } catch {}
    for (const frame of frames) {
      let inner;
      try { inner = readFrame(frame); } catch {}
      if (inner) yield* domRoots(inner, readFrame, seen);
    }
  }
}
