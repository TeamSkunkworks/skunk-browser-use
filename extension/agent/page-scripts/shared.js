import { ignoreErrorSource } from '../ignore-error.js';
export function sanitizeRef(ref) {
  if (ref === null || ref === undefined) {
    throw new Error('Element ref cannot be null or undefined');
  }
  const str = String(ref).trim();
  if (!/^\d+$/.test(str)) {
    throw new Error(`Invalid element ref: ${ref}`);
  }
  const n = Number(str);
  if (n < 1) {
    throw new Error(`Invalid element ref: ${ref}`);
  }
  return n;
}

export function findRefSource(refLiteral) {
  return `
    ${ignoreErrorSource()}
    const sel = '[data-agy-ref="${refLiteral}"]';
    function scanRoot(root) {
      if (!root || typeof root.querySelector !== 'function') return null;
      const direct = root.querySelector(sel);
      if (direct) return direct;
      const hosts = root.querySelectorAll('*');
      for (const node of hosts) {
        if (node.shadowRoot) {
          const inner = scanRoot(node.shadowRoot);
          if (inner) return inner;
        }
      }
      const frames = root.querySelectorAll('iframe, frame');
      for (const frame of frames) {
        const inner = ignoreError(() => frame.contentDocument && scanRoot(frame.contentDocument), null);
        if (inner) return inner;
      }
      return null;
    }
    function findRef() {
      return scanRoot(document);
    }
  `;
}

export function frameOffsetSource() {
  return `
    function frameOffsetOf(doc) {
      let x = 0;
      let y = 0;
      let scaleX = 1;
      let scaleY = 1;
      let depth = 0;
      const frames = [];
      let view = doc && doc.defaultView;
      while (view && view.frameElement && depth < 16) {
        const frame = view.frameElement;
        const parentDoc = frame.ownerDocument;
        const parentView = parentDoc && parentDoc.defaultView;
        if (!parentDoc || !parentView) break;
        const box = frame.getBoundingClientRect();
        const style = parentView.getComputedStyle(frame);
        const frameScaleX = frame.offsetWidth > 0 ? box.width / frame.offsetWidth : 1;
        const frameScaleY = frame.offsetHeight > 0 ? box.height / frame.offsetHeight : 1;
        const padX = ((frame.clientLeft || 0) + (parseFloat(style.paddingLeft) || 0)) * frameScaleX;
        const padY = ((frame.clientTop || 0) + (parseFloat(style.paddingTop) || 0)) * frameScaleY;
        const stepX = box.x + padX;
        const stepY = box.y + padY;
        x = stepX + x * frameScaleX;
        y = stepY + y * frameScaleY;
        scaleX *= frameScaleX;
        scaleY *= frameScaleY;
        frames.push({ frame, doc: parentDoc, x: stepX, y: stepY, scaleX: frameScaleX, scaleY: frameScaleY });
        view = parentView;
        depth += 1;
      }
      return { x, y, scaleX, scaleY, depth, frames };
    }
  `;
}

function deepFromPoint(doc, px, py) {
  if (!doc || typeof doc.elementFromPoint !== 'function') return null;
  let node = doc.elementFromPoint(px, py);
  for (let i = 0; node && node.shadowRoot && typeof node.shadowRoot.elementFromPoint === 'function' && i < 8; i++) {
    const inner = node.shadowRoot.elementFromPoint(px, py);
    if (!inner || inner === node) break;
    node = inner;
  }
  return node;
}

function hitOwns(top, el) {
  if (!top || !el) return false;
  if (top === el) return true;
  if (typeof el.contains === 'function' && el.contains(top)) return true;
  let node = top;
  for (let i = 0; node && i < 24; i++) {
    if (node === el) return true;
    if (node.parentElement) {
      node = node.parentElement;
      continue;
    }
    const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
    if (root && root.host && root.host !== node) {
      node = root.host;
      continue;
    }
    break;
  }
  return false;
}

export function hitTestSource() {
  return [deepFromPoint, hitOwns].map((fn) => fn.toString()).join('\n');
}

function outsideViewport(view, point) {
  return point.x < 0 || point.y < 0 || point.x >= view.innerWidth || point.y >= view.innerHeight;
}

function dropPointState(doc, target, chain, point) {
  if (outsideViewport(doc.defaultView, point)) return 'out_of_view';
  if (!hitOwns(deepFromPoint(doc, point.x, point.y), target)) return 'covered';
  let x = point.x;
  let y = point.y;
  for (const step of chain) {
    x = step.x + x * step.scaleX;
    y = step.y + y * step.scaleY;
    if (outsideViewport(step.doc.defaultView, { x, y })) return 'out_of_view';
    if (!hitOwns(deepFromPoint(step.doc, x, y), step.frame)) return 'covered';
  }
  return 'ok';
}

function dropAreas(target, view) {
  const box = target.getBoundingClientRect();
  if (box.width > 0 && box.height > 0) return [{ el: target, box }];
  const areas = [];
  for (const el of target.querySelectorAll('*')) {
    if (areas.length >= 20) break;
    const elBox = el.getBoundingClientRect();
    if (elBox.width <= 0 || elBox.height <= 0) continue;
    if (view.getComputedStyle(el).visibility === 'hidden') continue;
    areas.push({ el, box: elBox });
  }
  return areas;
}

function findDropPoint(target, frameOffsetOf) {
  const doc = target.ownerDocument;
  const view = doc.defaultView;
  const style = view.getComputedStyle(target);
  if (style.display === 'none' || style.visibility === 'hidden') return { reason: 'not_visible' };
  let areas = dropAreas(target, view);
  if (areas.length === 0) return { reason: 'not_visible' };
  const first = areas[0].box;
  const center = { x: first.left + first.width / 2, y: first.top + first.height / 2 };
  if (dropPointState(doc, target, frameOffsetOf(doc).frames, center) !== 'ok') {
    try { areas[0].el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
    areas = dropAreas(target, view);
  }
  const chain = frameOffsetOf(doc).frames;
  let sawCovered = false;
  for (const { box } of areas) {
    const left = Math.max(box.left, 0);
    const top = Math.max(box.top, 0);
    const right = Math.min(box.left + box.width, view.innerWidth);
    const bottom = Math.min(box.top + box.height, view.innerHeight);
    if (right <= left || bottom <= top) continue;
    for (const fy of [0.5, 0.25, 0.75, 0.1, 0.9]) {
      for (const fx of [0.5, 0.25, 0.75, 0.1, 0.9]) {
        const point = { x: left + (right - left) * fx, y: top + (bottom - top) * fy };
        const state = dropPointState(doc, target, chain, point);
        if (state === 'ok') return point;
        if (state === 'covered') sawCovered = true;
      }
    }
  }
  return { reason: sawCovered ? 'covered' : 'out_of_view' };
}

export function dropAimSource() {
  return [outsideViewport, dropAreas, dropPointState, findDropPoint].map((fn) => fn.toString()).join('\n');
}

export function highlightSource(outlineColor = '#8b5cf6', boxShadow = '0 0 10px rgba(139, 92, 246, 0.6)', durationMs = 600) {
  const boxCss = boxShadow ? `el.style.boxShadow = ${JSON.stringify(boxShadow)};` : '';
  return `
    function highlight(el) {
      if (!el) return;
      const key = Symbol.for('agy.highlight');
      const saved = el[key] || (el[key] = { outline: el.style.outline, boxShadow: el.style.boxShadow });
      clearTimeout(saved.timer);
      el.style.outline = '3px solid ${outlineColor}';
      ${boxCss}
      saved.timer = setTimeout(() => {
        el.style.outline = saved.outline;
        el.style.boxShadow = saved.boxShadow;
        delete el[key];
      }, ${durationMs});
    }
  `;
}

export function elementShownSource(minSize = 1) {
  return `
    ${ignoreErrorSource()}
    function shown(el) {
      if (!el || !el.getBoundingClientRect) return false;
      const rect = el.getBoundingClientRect();
      if ((rect.width || 0) < ${minSize} || (rect.height || 0) < ${minSize}) return false;
      const style = ignoreError(() => window.getComputedStyle(el), null);
      if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
      return true;
    }
  `;
}

export function refOfSource() {
  return `
    function refOf(el) {
      const raw = el && el.getAttribute ? el.getAttribute('data-agy-ref') : '';
      return raw && /^\\d+$/.test(String(raw)) ? Number(raw) : 0;
    }
  `;
}
