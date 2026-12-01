import { areaLayoutHelpersSource, controlDisabled } from '../dom-snapshot.js';
import { findRefSource, frameOffsetSource, highlightSource, hitTestSource, sanitizeRef } from './shared.js';
export function buildResolveAndClickScript(ref, { scroll = true, rejectDisabled = false, settled = false } = {}) {
  const cleanRef = sanitizeRef(ref);
  const disabledGuard = rejectDisabled
    ? `${controlDisabled.toString()}
    if (controlDisabled(el)) return { ok: false, reason: 'disabled' };`
    : '';
  return `(() => {
    ${areaLayoutHelpersSource()}
    ${findRefSource(cleanRef)}
    ${highlightSource('#8b5cf6', '0 0 12px rgba(139, 92, 246, 0.7)', 700)}
    ${frameOffsetSource()}
    let el = findRef();
    if (!el) return { ok: false, reason: 'not_found' };
    ${disabledGuard}
    const host = imageMapHostOf(el);
    const target = host || el;
    if (${scroll && !settled}) ignoreError(() => { target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); });
    if (!${settled}) highlight(target);
    const rect = (host && areaRectOf(el, host)) || el.getBoundingClientRect();
    const view = el.ownerDocument.defaultView;
    function boxVisible(node, box) {
      if (!box || box.width <= 0 || box.height <= 0) return false;
      const style = ignoreError(() => view.getComputedStyle(node), null);
      return style?.display !== 'none' && style?.visibility !== 'hidden';
    }
    const targetVisible = boxVisible(target, rect);
    const frame = frameOffsetOf(el.ownerDocument);
    let aim = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    function pointOutOfView(px, py, docView) {
      if (px < 0 || py < 0) return true;
      if (docView && typeof docView.innerWidth === 'number' && typeof docView.innerHeight === 'number') {
        return px >= docView.innerWidth || py >= docView.innerHeight;
      }
      return false;
    }
    function pointOutsideViews(point) {
      if (pointOutOfView(point.x, point.y, view)) return true;
      let px = point.x;
      let py = point.y;
      for (const step of frame.frames) {
        px = step.x + px * step.scaleX;
        py = step.y + py * step.scaleY;
        if (pointOutOfView(px, py, step.doc && step.doc.defaultView)) return true;
      }
      return false;
    }
    function outOfView(point) {
      if (${scroll}) return false;
      return pointOutsideViews(point);
    }
    if (targetVisible && outOfView(aim)) return { ok: false, reason: 'out_of_view' };
    ${hitTestSource()}
    function slottedHitOwns(top, el, point) {
      const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
      if (!root || !root.host || typeof root.elementsFromPoint !== 'function') return false;
      if (!hitOwns(top, root.host)) return false;
      return hitOwns(root.elementsFromPoint(point.x, point.y)[0], el);
    }
    function findLabels(input, predicate) {
      const labels = input.labels ? Array.from(input.labels) : [];
      return labels.filter((label) => boxVisible(label, label.getBoundingClientRect()) && (!predicate || predicate(label)));
    }
    function clickPointOf(point) {
      return {
        x: Math.round(point.x * frame.scaleX + frame.x),
        y: Math.round(point.y * frame.scaleY + frame.y),
        frameOffsetApplied: frame.depth > 0,
      };
    }
    function aimPoint() {
      return clickPointOf(aim);
    }
    function localHitPoint(point) {
      const top = clickPointOf(point);
      return {
        x: frame.scaleX ? (top.x - frame.x) / frame.scaleX : point.x,
        y: frame.scaleY ? (top.y - frame.y) / frame.scaleY : point.y,
      };
    }
    const coverable = el.ownerDocument === document || Boolean(el.ownerDocument && el.ownerDocument.elementFromPoint);
    function ancestorsClearAt(p) {
      let px = p.x;
      let py = p.y;
      for (const step of frame.frames) {
        px = step.x + px * step.scaleX;
        py = step.y + py * step.scaleY;
        if (!step.doc || typeof step.doc.elementFromPoint !== 'function') continue;
        if (pointOutOfView(px, py, step.doc.defaultView)) return { ok: false, outOfView: true };
        const ancestorHit = deepFromPoint(step.doc, px, py);
        if (!ancestorHit) return { ok: false, outOfView: true };
        if (!hitOwns(ancestorHit, step.frame)) return { ok: false, outOfView: false };
      }
      return { ok: true, outOfView: false };
    }
    function hitsTargetAt(point) {
      const p = localHitPoint(point);
      const hit = deepFromPoint(el.ownerDocument, p.x, p.y);
      const localOk = host ? hit === el : hitOwns(hit, el) || slottedHitOwns(hit, el, p);
      if (!localOk) return { localHit: hit, localOk: false, ok: false, outOfView: false };
      const ancestor = ancestorsClearAt(p);
      if (!ancestor.ok) return { localHit: hit, localOk: true, ok: false, outOfView: ancestor.outOfView };
      return { localHit: hit, localOk: true, ok: true, outOfView: false };
    }
    function findUncoveredPoint(rect, center, centerOutOfView, testPoint) {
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
        if (list.length === 0) list.push(Math.round(start + len / 2));
      }
      collect(left, w, xs);
      collect(topY, h, ys);
      let anyInView = !centerOutOfView && !pointOutsideViews(center);
      const seen = new Set();
      function tryPoint(x, y) {
        if (x === center.x && y === center.y) return null;
        const key = x + ',' + y;
        if (seen.has(key)) return null;
        seen.add(key);
        const pt = { x, y };
        const hitResult = testPoint(pt);
        if (hitResult.ok) return { point: pt, outOfView: false };
        if (!hitResult.outOfView && !pointOutsideViews(pt)) anyInView = true;
        return null;
      }
      for (const y of ys) {
        for (const x of xs) {
          const found = tryPoint(x, y);
          if (found) return found;
        }
      }
      const maxScanProbes = 240;
      let scanProbes = 0;
      function scanPoint(x, y) {
        if ((x === center.x && y === center.y) || seen.has(x + ',' + y)) return null;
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
    function labelHitAt(point, label) {
      const p = localHitPoint(point);
      const hit = deepFromPoint(el.ownerDocument, p.x, p.y);
      if (!hitOwns(hit, label)) return { ok: false, outOfView: false };
      for (let node = hit; node && node !== label; node = node.assignedSlot || node.parentElement || node.getRootNode?.()?.host) {
        if (node === el) break;
        if (node.matches?.('a[href], area[href], audio[controls], button, details, embed, iframe, img[usemap], input, label, object[usemap], select, summary, textarea, video[controls]')) {
          return { ok: false, outOfView: false, interactive: true };
        }
      }
      return ancestorsClearAt(p);
    }
    function resolveLabelAim(label) {
      if (!targetVisible && ${scroll && !settled}) {
        ignoreError(() => { label.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); });
      }
      const box = label.getBoundingClientRect();
      if (!boxVisible(label, box)) return { ok: false, reason: 'not_visible' };
      const labelAim = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      if (outOfView(labelAim)) return { ok: false, reason: 'out_of_view' };
      if (coverable) {
        const hit = labelHitAt(labelAim, label);
        if (!hit.ok) {
          if (hit.interactive) {
            const { point } = findUncoveredPoint(box, labelAim, false, (point) => labelHitAt(point, label));
            if (point) return { ok: true, point };
          }
          if (hit.outOfView && !${scroll}) return { ok: false, reason: 'out_of_view' };
          return { ok: false, reason: 'covered' };
        }
      }
      return { ok: true, point: labelAim };
    }
    const { localHit, localOk, ok: hitTarget, outOfView: hitOutOfView } = hitsTargetAt(aim);
    if (!hitTarget && (!targetVisible || coverable)) {
      if (targetVisible && hitOutOfView && !${scroll}) return { ok: false, reason: 'out_of_view' };
      const tag = (el.tagName || '').toUpperCase();
      const type = (el.getAttribute('type') || '').toLowerCase();
      const role = (el.getAttribute('role') || '').trim().toLowerCase().split(/\\s+/)[0];
      const positionDependent = Boolean(host)
        || tag === 'CANVAS'
        || tag === 'SELECT'
        || tag === 'TEXTAREA'
        || tag === 'AREA'
        || (tag === 'INPUT' && type === 'range');
      const skipLabelRoute = tag === 'SELECT' || (tag === 'INPUT' && type === 'range');
      const useLabel = !targetVisible || !skipLabelRoute;
      const labelCandidates = useLabel
        ? (targetVisible
          ? (coverable ? findLabels(el, (candidate) => localOk || hitOwns(localHit, candidate)) : [])
          : findLabels(el))
        : [];
      let labelResult = null;
      for (const candidate of labelCandidates) {
        labelResult = resolveLabelAim(candidate);
        if (labelResult.ok || labelResult.reason !== 'covered') break;
      }
      if (labelResult && labelResult.ok) {
        aim = labelResult.point;
      } else {
        if (!targetVisible) return labelResult || { ok: false, reason: 'not_visible' };
        if (labelResult && labelResult.reason !== 'covered') return labelResult;
        const allowUncovered = host || (!positionDependent && (
          tag === 'BUTTON'
          || (tag === 'A' && el.hasAttribute('href'))
          || tag === 'SUMMARY'
          || (tag === 'INPUT' && ['button', 'submit', 'reset', 'checkbox', 'radio'].includes(type))
          || ['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option'].includes(role)
        ));
        const uncoveredResult = allowUncovered
          ? findUncoveredPoint(rect, aim, hitOutOfView, hitsTargetAt)
          : { point: null, outOfView: hitOutOfView || pointOutsideViews(aim) };
        if (uncoveredResult.point) {
          aim = uncoveredResult.point;
        } else {
          if (uncoveredResult.outOfView) return { ok: false, reason: 'out_of_view' };
          const toggle = tag === 'INPUT' && (type === 'checkbox' || type === 'radio');
          const unlabeled = toggle && !(el.labels && el.labels.length);
          return { ok: false, reason: unlabeled ? 'covered_by_label_missing' : 'covered', ...aimPoint() };
        }
      }
    }
    if (!${settled}) ignoreError(() => el.focus({ preventScroll: ${!scroll} }));
    return { ok: true, ...aimPoint() };
  })()`;
}

export function buildHoverScript(ref) {
  const cleanRef = sanitizeRef(ref);
  return `(() => {
    ${areaLayoutHelpersSource()}
    ${findRefSource(cleanRef)}
    ${highlightSource('#8b5cf6', '', 600)}
    ${frameOffsetSource()}
    ${hitTestSource()}
    const el = findRef();
    if (!el) return { ok: false, reason: 'not_found' };
    const host = imageMapHostOf(el);
    const target = host || el;
    highlight(target);
    ignoreError(() => { target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); });
    const rect = (host && areaRectOf(el, host)) || el.getBoundingClientRect();
    const frame = frameOffsetOf(el.ownerDocument);
    const x = Math.round((rect.x + rect.width / 2) * frame.scaleX + frame.x);
    const y = Math.round((rect.y + rect.height / 2) * frame.scaleY + frame.y);
    const localX = (x - frame.x) / frame.scaleX;
    const localY = (y - frame.y) / frame.scaleY;
    if (document.visibilityState === 'hidden') {
      el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: localX, clientY: localY }));
      el.dispatchEvent(new MouseEvent('mouseenter', { clientX: localX, clientY: localY }));
      return { ok: true, x, y, frameOffsetApplied: frame.depth > 0, synthetic: true };
    }
    if (rect.width <= 0 || rect.height <= 0) return { ok: false, reason: 'not_visible' };
    const outerDoc = frame.frames.at(-1)?.doc || el.ownerDocument;
    const outerView = outerDoc.defaultView;
    if (!outerView || outerView !== outerView.top) return { ok: false, reason: 'covered' };
    if (!hitOwns(deepFromPoint(el.ownerDocument, localX, localY), target)) {
      return { ok: false, reason: 'covered' };
    }
    let px = localX;
    let py = localY;
    for (const step of frame.frames) {
      px = step.x + px * step.scaleX;
      py = step.y + py * step.scaleY;
      if (!hitOwns(deepFromPoint(step.doc, px, py), step.frame)) {
        return { ok: false, reason: 'covered' };
      }
    }
    return { ok: true, x, y, frameOffsetApplied: frame.depth > 0 };
  })()`;
}
