import { areaLayoutHelpersSource, controlDisabled } from '../snapshot/dom-snapshot.js';
import { parentNodeOf } from '../snapshot/snapshot-masking.js';
import { findRefSource, findUncoveredPointSource, frameOffsetSource, highlightSource, hitTestSource, sanitizeRef } from './shared.js';
export function buildResolveAndClickScript(ref, { scroll = true, rejectDisabled = false, settled = false, sessionFrameDepth } = {}) {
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
    ${findUncoveredPointSource()}
    ${parentNodeOf}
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
    ${sessionFrameDepth === undefined ? '' : `if (frame.depth !== ${sessionFrameDepth}) return { ok: false, reason: 'frame_coordinates_unavailable' };`}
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
        const ancestorHit = deepElementFromPoint(step.doc, px, py);
        if (!ancestorHit) return { ok: false, outOfView: true };
        if (!hitOwns(ancestorHit, step.frame)) return { ok: false, outOfView: false };
      }
      return { ok: true, outOfView: false };
    }
    const interactiveSelector = 'a[href], area[href], audio[controls], button, details, embed, iframe, img[usemap], input, label, object[usemap], select, summary, textarea, video[controls], [role="button"], [role="link"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="tab"], [role="checkbox"], [role="radio"], [role="switch"], [role="option"], [role="combobox"], [role="textbox"], [role="searchbox"], [role="slider"], [role="spinbutton"], [role="treeitem"], [onclick], [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], [tabindex]:not([tabindex^="-"]):not(h1,h2,h3,h4,h5,h6,p,blockquote,pre), [data-agy-ref]';
    function hasAttr(node, name) {
      return ignoreError(() => Boolean(node.hasAttribute ? node.hasAttribute(name) : node.getAttribute?.(name) != null), false);
    }
    function isInteractiveNode(node) {
      if (!node) return false;
      if (ignoreError(() => Boolean(node.matches?.(interactiveSelector)), false)) return true;
      const tag = (node.tagName || '').toUpperCase();
      if (['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY', 'DETAILS', 'LABEL', 'IFRAME', 'EMBED'].includes(tag)) return true;
      if ((tag === 'A' || tag === 'AREA') && hasAttr(node, 'href')) return true;
      if (hasAttr(node, 'data-agy-ref')) return true;
      const role = (ignoreError(() => node.getAttribute?.('role'), '') || '').trim().toLowerCase().split(/\\s+/)[0];
      return ['button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'checkbox', 'radio', 'switch', 'option', 'combobox', 'textbox', 'searchbox', 'slider', 'spinbutton', 'treeitem'].includes(role);
    }
    function hasNestedInteractive(hit, root, ignore) {
      let node = hit;
      for (let i = 0; node && node !== root && i < 64; i++) {
        if (node === ignore) break;
        if (isInteractiveNode(node)) return true;
        const next = parentNodeOf(node);
        if (!next || next === node) break;
        node = next;
      }
      return false;
    }
    function hitsTargetAt(point) {
      const p = localHitPoint(point);
      const hit = deepElementFromPoint(el.ownerDocument, p.x, p.y);
      const localOk = host ? hit === el : hitOwns(hit, el) || slottedHitOwns(hit, el, p);
      if (!localOk) return { localHit: hit, localOk: false, ok: false, outOfView: false, interactive: false };
      if (!host && hasNestedInteractive(hit, el, (el.tagName || '').toUpperCase() === 'LABEL' ? el.control : null)) {
        return { localHit: hit, localOk: false, ok: false, outOfView: false, interactive: true };
      }
      const ancestor = ancestorsClearAt(p);
      if (!ancestor.ok) return { localHit: hit, localOk: true, ok: false, outOfView: ancestor.outOfView, interactive: false };
      return { localHit: hit, localOk: true, ok: true, outOfView: false, interactive: false };
    }
    function labelHitAt(point, label) {
      const p = localHitPoint(point);
      const hit = deepElementFromPoint(el.ownerDocument, p.x, p.y);
      if (!hitOwns(hit, label)) return { ok: false, outOfView: false };
      if (hasNestedInteractive(hit, label, el)) {
        return { ok: false, outOfView: false, interactive: true };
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
            const { point } = findUncoveredPoint(box, labelAim, false, (point) => labelHitAt(point, label), view, pointOutsideViews);
            if (point) return { ok: true, point };
          }
          if (hit.outOfView && !${scroll}) return { ok: false, reason: 'out_of_view' };
          return { ok: false, reason: 'covered' };
        }
      }
      return { ok: true, point: labelAim };
    }
    const { localHit, localOk, ok: hitTarget, outOfView: hitOutOfView, interactive: hitInteractive } = hitsTargetAt(aim);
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
          hitInteractive
          || tag === 'BUTTON'
          || (tag === 'A' && el.hasAttribute('href'))
          || tag === 'SUMMARY'
          || (tag === 'INPUT' && ['button', 'submit', 'reset', 'checkbox', 'radio'].includes(type))
          || ['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option'].includes(role)
        ));
        const uncoveredResult = allowUncovered
          ? findUncoveredPoint(rect, aim, hitOutOfView, hitsTargetAt, view, pointOutsideViews)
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

export function buildHoverScript(ref, { sessionFrameDepth, searchImageMap = false } = {}) {
  const cleanRef = sanitizeRef(ref);
  return `(() => {
    ${areaLayoutHelpersSource()}
    ${findRefSource(cleanRef)}
    ${searchImageMap ? findUncoveredPointSource() : highlightSource('#8b5cf6', '', 600)}
    ${frameOffsetSource()}
    ${hitTestSource()}
    const el = findRef();
    if (!el) return { ok: false, reason: 'not_found' };
    const host = imageMapHostOf(el);
    ${searchImageMap ? '' : `const target = host || el;
    highlight(target);
    ignoreError(() => { target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); });`}
    const rect = (host && areaRectOf(el, host)) || el.getBoundingClientRect();
    const frame = frameOffsetOf(el.ownerDocument);
    ${sessionFrameDepth === undefined ? '' : `if (frame.depth !== ${sessionFrameDepth}) return { ok: false, reason: 'frame_coordinates_unavailable' };`}
    const center = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    function hoverPointOf(point) {
      return {
        x: Math.round(point.x * frame.scaleX + frame.x),
        y: Math.round(point.y * frame.scaleY + frame.y),
        frameOffsetApplied: frame.depth > 0,
      };
    }
    function localHitPoint(point, outer) {
      return {
        x: frame.scaleX ? (outer.x - frame.x) / frame.scaleX : point.x,
        y: frame.scaleY ? (outer.y - frame.y) / frame.scaleY : point.y,
      };
    }
    let outer = hoverPointOf(center);
    if (document.visibilityState === 'hidden') {
      const { x: clientX, y: clientY } = localHitPoint(center, outer);
      el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX, clientY }));
      el.dispatchEvent(new MouseEvent('mouseenter', { clientX, clientY }));
      return { ok: true, ...outer, synthetic: true };
    }
    if (rect.width <= 0 || rect.height <= 0) return { ok: false, reason: 'not_visible' };
    if (!frame.scaleX || !frame.scaleY) return { ok: false, reason: 'covered' };
    function hitsTargetAt(point, projected = hoverPointOf(point)) {
      let { x, y } = localHitPoint(point, projected);
      const hit = deepElementFromPoint(el.ownerDocument, x, y);
      if (!(host ? hit === el : hitOwns(hit, el))) return { ok: false };
      for (const step of frame.frames) {
        x = step.x + x * step.scaleX;
        y = step.y + y * step.scaleY;
        if (!hitOwns(deepElementFromPoint(step.doc, x, y), step.frame)) return { ok: false };
      }
      return { ok: true };
    }
    if (!hitsTargetAt(center, outer).ok) {
      ${searchImageMap ? `const point = host && findUncoveredPoint(rect, center, false, hitsTargetAt, el.ownerDocument.defaultView).point;
      if (!point) return { ok: false, reason: 'covered' };
      outer = hoverPointOf(point);` : `return host ? { ok: false, reason: 'covered', searchImageMap: true } : { ok: false, reason: 'covered' };`}
    }
    const outerView = (frame.frames.at(-1)?.doc || el.ownerDocument).defaultView;
    const result = { ok: true, ...outer };
    if (outerView && outerView !== outerView.top) {
      result.outerFrameDepth = document === el.ownerDocument ? frame.depth : frameOffsetOf(document).depth;
    }
    return result;
  })()`;
}
