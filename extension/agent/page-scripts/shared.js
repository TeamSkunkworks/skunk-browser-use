import { ignoreErrorSource } from '../../shared/ignore-error.js';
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

function findUncoveredPoint(rect, center, centerOutOfView, testPoint, view, pointOutsideViews) {
  const hasView = view && typeof view.innerWidth === 'number' && typeof view.innerHeight === 'number';
  const left = hasView ? Math.max(rect.x, 0) : rect.x;
  const right = hasView ? Math.min(rect.x + rect.width, view.innerWidth) : rect.x + rect.width;
  const topY = hasView ? Math.max(rect.y, 0) : rect.y;
  const bottomY = hasView ? Math.min(rect.y + rect.height, view.innerHeight) : rect.y + rect.height;
  const w = right - left;
  const h = bottomY - topY;
  if (w <= 0 || h <= 0) return { point: null, outOfView: true };
  const xs = [];
  const ys = [];
  function collect(start, len, list) {
    const edge = Math.min(1, len / 4);
    const pad = Math.min(3, len / 4);
    const raw = [
      start + len * 0.5,
      start + len * 0.25,
      start + len * 0.75,
      start + len * 0.1,
      start + len * 0.9,
      start + pad,
      start + len - pad,
      start + edge,
      start + len - edge,
      Math.ceil(start),
      Math.floor(start + len - 1e-6),
    ];
    for (const v of raw) {
      const rounded = Math.round(v);
      if (rounded >= start && rounded < start + len && !list.includes(rounded)) list.push(rounded);
    }
  }
  collect(left, w, xs);
  collect(topY, h, ys);
  const isOutside = typeof pointOutsideViews === 'function' ? pointOutsideViews : () => false;
  let anyInView = Boolean(center && !centerOutOfView && !isOutside(center));
  const seen = new Set();
  function tryPoint(x, y) {
    if (center && x === center.x && y === center.y) return null;
    const key = x + ',' + y;
    if (seen.has(key)) return null;
    seen.add(key);
    const pt = { x, y };
    const hitResult = testPoint(pt);
    if (hitResult.ok) return { point: pt, outOfView: false };
    if (!hitResult.outOfView && !isOutside(pt)) anyInView = true;
    return null;
  }
  for (const y of ys) {
    for (const x of xs) {
      const found = tryPoint(x, y);
      if (found) return found;
    }
  }
  for (const fy of [0.5, 0.25, 0.75, 0.1, 0.9]) {
    for (const fx of [0.5, 0.25, 0.75, 0.1, 0.9]) {
      const found = tryPoint(left + w * fx, topY + h * fy);
      if (found) return found;
    }
  }
  const maxScanProbes = 240;
  let scanProbes = 0;
  function scanPoint(x, y) {
    if ((center && x === center.x && y === center.y) || seen.has(x + ',' + y)) return null;
    scanProbes++;
    return tryPoint(x, y);
  }
  const stepY = Math.max(2, Math.ceil(h / 80));
  const stepX = Math.max(2, Math.ceil(w / 80));
  const scanXs = xs.slice(0, 3);
  const scanYs = ys.slice(0, 3);
  const scanStartX = Math.ceil(left);
  const scanStartY = Math.ceil(topY);
  const maxCols = Math.max(scanXs.length, scanYs.length);
  for (let i = 0; i < maxCols && scanProbes < maxScanProbes; i++) {
    if (i < scanXs.length) {
      const x = scanXs[i];
      for (let y = scanStartY; y < bottomY && scanProbes < maxScanProbes; y += stepY) {
        const found = scanPoint(x, y);
        if (found) return found;
      }
    }
    if (i < scanYs.length && scanProbes < maxScanProbes) {
      const y = scanYs[i];
      for (let x = scanStartX; x < right && scanProbes < maxScanProbes; x += stepX) {
        const found = scanPoint(x, y);
        if (found) return found;
      }
    }
  }
  return { point: null, outOfView: !anyInView };
}

export function findUncoveredPointSource() {
  return findUncoveredPoint.toString();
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
