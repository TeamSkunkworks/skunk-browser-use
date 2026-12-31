import { bytesFromBase64, jpegPixelSize } from '../media/gif-frames.js';
import { MODEL_SCREEN_JPEG_QUALITY, MODEL_SCREEN_MAX_SIDE, modelScreenFrameFits } from '../media/screen-capture.js';
import { FRAME_READ_TIMEOUT_MS, childTarget, isFrameTargetType } from './cdp-session-manager.js';
import { CLIPPED_ELEMENTS_NOTE, COLLAPSED_ELEMENTS_NOTE, INTERACTIVE_QUERY, getFrameContextScript, labelHelpersSource, pageModalHelpersSource, viewportGapOf } from '../snapshot/dom-snapshot.js';
import { ignoreErrorAsync } from '../../shared/ignore-error.js';
import { buildFrameHostShownScript } from '../page-scripts/control.js';
import { captchaKindOfUrl } from '../captcha/captcha-detection.js';

const PANEL_SHOT_MAX_SIDE = 1024;

const PANEL_SHOT_MAX_LENGTH = 250000;

function decodedJpegSize(data) {
  if (typeof data !== 'string' || !data) return null;
  try {
    return jpegPixelSize(bytesFromBase64(data));
  } catch {
    return null;
  }
}

export function isClickCoordinate(value) {
  return (typeof value === 'number' || (typeof value === 'string' && value.trim() !== ''))
    && Number.isFinite(Number(value));
}

export const MAX_CHILD_FRAMES = 8;

const FRAME_REF_BLOCK = 1000;

export function flattenFrameTree(frameTree) {
  const out = [];
  function walk(node) {
    if (!node?.frame) return;
    out.push(node.frame);
    for (const child of node.childFrames || []) walk(child);
  }
  walk(frameTree);
  return out;
}

export async function capturePanelShot(controller, tabId) {
  if (controller.panelShotTimeouts >= 2) return '';
  return controller.withSession(tabId, async (target) => {
    try {
      const visibility = await controller.sendCommand(target, 'Runtime.evaluate', {
        expression: 'document.visibilityState',
        returnByValue: true,
      }, controller.panelShotTimeoutMs);
      if (visibility?.result?.value === 'hidden') return '';
      const meta = await captureViewportMeta(controller, target, PANEL_SHOT_MAX_SIDE);
      if (!meta) return '';
      const clip = meta.clip;
      for (const quality of [40, 25]) {
        const shot = await controller.sendCommand(target, 'Page.captureScreenshot', {
          format: 'jpeg',
          quality,
          captureBeyondViewport: false,
          clip,
        }, controller.panelShotTimeoutMs);
        const data = shot?.data || '';
        if (data.length <= PANEL_SHOT_MAX_LENGTH) {
          controller.panelShotTimeouts = 0;
          return data;
        }
      }
      controller.panelShotTimeouts = 0;
      console.warn(`Panel screenshot exceeded the ${PANEL_SHOT_MAX_LENGTH}-character limit at JPEG quality 25.`);
      return '';
    } catch (error) {
      if (error.isCommandTimeout) controller.panelShotTimeouts += 1;
      return '';
    }
  });
}

async function captureViewportMeta(controller, target, maxSide) {
  const [metrics, dprResult] = await Promise.all([
    controller.sendCommand(target, 'Page.getLayoutMetrics', {}, controller.panelShotTimeoutMs),
    controller.sendCommand(target, 'Runtime.evaluate', {
      expression: 'window.devicePixelRatio',
      returnByValue: true,
    }, controller.panelShotTimeoutMs).catch(() => null),
  ]);
  const view = metrics?.cssVisualViewport || {};
  const width = Math.round(view.clientWidth || 0);
  const height = Math.round(view.clientHeight || 0);
  if (width <= 0 || height <= 0) return null;
  const evaluatedDpr = Number(dprResult?.result?.value);
  const layoutDpr = metrics?.visualViewport?.clientWidth > 0
    ? metrics.visualViewport.clientWidth / view.clientWidth
    : 1;
  const dpr = Number.isFinite(evaluatedDpr) && evaluatedDpr > 0
    ? evaluatedDpr
    : (Number.isFinite(layoutDpr) && layoutDpr > 0 ? layoutDpr : 1);
  const scale = Math.min(1, maxSide / (Math.max(width, height) * dpr));
  const imageScale = dpr * scale;
  return {
    clip: { x: view.pageX || 0, y: view.pageY || 0, width, height, scale },
    imageScale,
    imageWidth: Math.round(width * imageScale),
    imageHeight: Math.round(height * imageScale),
    viewportWidth: width,
    viewportHeight: height,
  };
}

export function clearModelShot(controller, tabId) {
  controller.modelShots.delete(tabId);
}

export function getModelShotInfo(controller, tabId) {
  return controller.modelShots.get(tabId) || null;
}

export function modelPointToCss(controller, tabId, x, y) {
  if (!isClickCoordinate(x) || !isClickCoordinate(y)) return null;
  const nx = Number(x);
  const ny = Number(y);
  const shot = controller.modelShots.get(tabId);
  const scale = Number.isFinite(shot?.scale) && shot.scale > 0 ? shot.scale : 1;
  return {
    requestedX: nx,
    requestedY: ny,
    cssX: Math.round(nx / scale),
    cssY: Math.round(ny / scale),
    rawX: nx / scale,
    rawY: ny / scale,
    scale,
  };
}

export async function captureModelShot(controller, tabId) {
  controller.clearModelShot(tabId);
  return controller.withSession(tabId, async (target) => {
    try {
      const meta = await captureViewportMeta(controller, target, MODEL_SCREEN_MAX_SIDE);
      if (!meta) return '';
      const capture = async (scale) => {
        const shot = await controller.sendCommand(target, 'Page.captureScreenshot', {
          format: 'jpeg',
          quality: MODEL_SCREEN_JPEG_QUALITY,
          captureBeyondViewport: false,
          clip: { ...meta.clip, scale },
        }, controller.panelShotTimeoutMs);
        return shot?.data || '';
      };
      let data = await capture(meta.imageScale);
      let size = decodedJpegSize(data);
      if (size && Math.max(size.width, size.height) > MODEL_SCREEN_MAX_SIDE) {
        const adjustedScale = meta.imageScale * (MODEL_SCREEN_MAX_SIDE / Math.max(size.width, size.height));
        const retried = await capture(adjustedScale);
        if (retried) {
          data = retried;
          size = decodedJpegSize(data);
        }
      }
      if (data && modelScreenFrameFits(data)) {
        const imageWidth = size ? size.width : meta.imageWidth;
        const imageHeight = size ? size.height : meta.imageHeight;
        const actualScale = size
          ? (size.width >= size.height ? size.width / meta.viewportWidth : size.height / meta.viewportHeight)
          : meta.imageScale;
        controller.modelShots.set(tabId, {
          scale: actualScale,
          imageWidth,
          imageHeight,
          viewportWidth: meta.viewportWidth,
          viewportHeight: meta.viewportHeight,
        });
      }
      return data;
    } catch {
      return '';
    }
  });
}

export async function frameOffset(controller, target, frameId) {
  try {
    const owner = await controller.sendCommand(target, 'DOM.getFrameOwner', { frameId });
    if (!owner?.backendNodeId) return { x: 0, y: 0 };
    const box = await controller.sendCommand(target, 'DOM.getBoxModel', { backendNodeId: owner.backendNodeId });
    const quad = box?.model?.content || box?.model?.border;
    if (!quad || quad.length < 2) return { x: 0, y: 0 };
    return { x: Math.round(quad[0]), y: Math.round(quad[1]) };
  } catch {
    return { x: 0, y: 0 };
  }
}

export async function localFrameContext(controller, target, frameId, commandOptions = {}) {
  const targets = [target, ...Array.from(controller.frameSessionsFor(target)?.values() || [])
    .filter((child) => child.type === 'iframe' && child.sessionId !== target.sessionId)
    .map((child) => childTarget(target, child.sessionId))];
  for (const ownerTarget of targets) {
    let owner;
    try {
      owner = await controller.sendCommand(ownerTarget, 'DOM.getFrameOwner', { frameId }, undefined, commandOptions);
    } catch {
      continue;
    }
    if (!owner?.backendNodeId) continue;
    let objectId;
    try {
      const resolved = await controller.sendCommand(ownerTarget, 'DOM.resolveNode', { backendNodeId: owner.backendNodeId }, undefined, commandOptions);
      objectId = resolved?.object?.objectId;
      if (objectId) {
        const result = await controller.sendCommand(ownerTarget, 'Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: getFrameContextScript(),
          returnByValue: true,
        }, undefined, commandOptions);
        const frameContext = result?.result?.value;
        if (frameContext?.clip) return frameContext;
      }
    } catch {
    } finally {
      if (objectId) await ignoreErrorAsync(() => controller.sendCommand(ownerTarget, 'Runtime.releaseObject', { objectId }, undefined, commandOptions));
    }
    try {
      const box = await controller.sendCommand(ownerTarget, 'DOM.getBoxModel', { backendNodeId: owner.backendNodeId }, undefined, commandOptions);
      const quad = box?.model?.content || box?.model?.border;
      if (quad?.length === 8 && quad.every(Number.isFinite)) {
        return {
          x: Math.round(quad[0]),
          y: Math.round(quad[1]),
          clip: {
            left: Math.min(quad[0], quad[2], quad[4], quad[6]),
            right: Math.max(quad[0], quad[2], quad[4], quad[6]),
            top: Math.min(quad[1], quad[3], quad[5], quad[7]),
            bottom: Math.max(quad[1], quad[3], quad[5], quad[7]),
            collapsed: (quad[0] === quad[2] && quad[2] === quad[4] && quad[4] === quad[6])
              || (quad[1] === quad[3] && quad[3] === quad[5] && quad[5] === quad[7]),
          },
          clippingUnknown: true,
        };
      }
    } catch {
    }
  }
  return { x: 0, y: 0, clippingUnknown: true };
}

export function frameContext(controller, target, frameId, frameParents, contexts, commandOptions = {}) {
  if (!frameId || frameParents.get(frameId) === '') return Promise.resolve({ x: 0, y: 0 });
  if (contexts.has(frameId)) return contexts.get(frameId);
  const pending = (async () => {
    const local = await controller.localFrameContext(target, frameId, commandOptions);
    const parentId = frameParents.get(frameId);
    const parent = parentId ? await controller.frameContext(target, parentId, frameParents, contexts, commandOptions) : { x: 0, y: 0 };
    const parentScaleX = parent.scaleX ?? 1;
    const parentScaleY = parent.scaleY ?? 1;
    const scaleX = parentScaleX * (local.scaleX ?? 1);
    const scaleY = parentScaleY * (local.scaleY ?? 1);
    const context = {
      x: parent.x + local.x * parentScaleX,
      y: parent.y + local.y * parentScaleY,
    };
    if (scaleX !== 1) context.scaleX = scaleX;
    if (scaleY !== 1) context.scaleY = scaleY;
    if (local.clippingUnknown || parent.clippingUnknown) context.clippingUnknown = true;
    if (local.hostHidden || parent.hostHidden) context.hostHidden = true;
    if (local.clip) {
      const scaleBound = (value, scale, offset) => (Number.isFinite(value) ? value * scale + offset : value);
      context.clip = {
        left: Math.max(parent.clip?.left ?? -Infinity, scaleBound(local.clip.left, parentScaleX, parent.x)),
        right: Math.min(parent.clip?.right ?? Infinity, scaleBound(local.clip.right, parentScaleX, parent.x)),
        top: Math.max(parent.clip?.top ?? -Infinity, scaleBound(local.clip.top, parentScaleY, parent.y)),
        bottom: Math.min(parent.clip?.bottom ?? Infinity, scaleBound(local.clip.bottom, parentScaleY, parent.y)),
        collapsed: Boolean(parent.clip?.collapsed || local.clip.collapsed),
      };
    } else if (parent.clip) {
      context.clip = parent.clip;
    }
    return context;
  })();
  contexts.set(frameId, pending);
  return pending;
}

export function frameRefBase(controller, tabId, meta, blockIndex = 0) {
  if (!controller.frameRefSlots) controller.frameRefSlots = new Map();
  const key = `${tabId}:${meta.frameId || meta.sessionId || meta.url || ''}${blockIndex ? `:block:${blockIndex}` : ''}`;
  if (!controller.frameRefSlots.has(key)) {
    controller.frameRefSeq = (controller.frameRefSeq || 0) + 1;
    controller.frameRefSlots.set(key, controller.frameRefSeq);
  }
  return (controller.frameRefSlots.get(key) * 2 - 1) * FRAME_REF_BLOCK;
}

export function absorbFrameElements(snapshot, inner, offset, meta) {
  const offsetX = offset?.x || 0;
  const offsetY = offset?.y || 0;
  const scaleX = offset?.scaleX ?? 1;
  const scaleY = offset?.scaleY ?? 1;
  for (const el of inner?.interactiveElements || []) {
    if (meta.frameId) el.frameId = meta.frameId;
    if (meta.sessionId) el.sessionId = meta.sessionId;
    if (meta.origin && !el.sourceOrigin) el.sourceOrigin = meta.origin;
    if (el.rect && !meta.frameContext) {
      const x = (el.rect.x || 0) * scaleX + offsetX;
      const y = (el.rect.y || 0) * scaleY + offsetY;
      const width = (el.rect.width || 0) * scaleX;
      const height = (el.rect.height || 0) * scaleY;
      el.rect = {
        ...el.rect,
        x,
        y,
        width,
        height,
        centerX: el.rect.centerX != null ? el.rect.centerX * scaleX + offsetX : x + width / 2,
        centerY: el.rect.centerY != null ? el.rect.centerY * scaleY + offsetY : y + height / 2,
      };
      if (!el.hidden && el.direction !== 'clipped' && el.direction !== 'collapsed') {
        const gap = viewportGapOf(el.rect, snapshot.viewport);
        el.inViewport = !gap.direction;
        el.direction = gap.direction;
      }
    }
    snapshot.interactiveElements.push(el);
    const note = el.direction === 'clipped' ? CLIPPED_ELEMENTS_NOTE : el.direction === 'collapsed' ? COLLAPSED_ELEMENTS_NOTE : '';
    if (note && !snapshot.overflowNote?.includes(note)) {
      snapshot.overflowNote = [snapshot.overflowNote, note].filter(Boolean).join('\n');
    }
  }
  if (inner?.thSortStates) {
    snapshot.thSortStates = [snapshot.thSortStates, inner.thSortStates].filter(Boolean).join(';');
  }
}

export async function inspectPoint(controller, tabId, { x, y }) {
  const point = controller.modelPointToCss(tabId, x, y);
  if (!point) return null;
  const nx = point.cssX;
  const ny = point.cssY;
  try {
    return await controller.withSession(tabId, async (target) => {
      const objectGroup = `agy-point-hit-${crypto.randomUUID()}`;
      let objectGroupTarget = target;
      try {
        const hit = await controller.sendCommand(target, 'DOM.getNodeForLocation', {
          x: Math.round(nx),
          y: Math.round(ny),
          includeUserAgentShadowDOM: true,
        });
        if (!hit?.backendNodeId) return null;
        const frameId = hit.frameId || '';
        const childSessions = [...(controller.frameSessionsFor(target)?.values() || [])].filter((entry) => isFrameTargetType(entry.type));
        let sessionId = childSessions.find((entry) => frameId && entry.frameId === frameId)?.sessionId || '';
        let scoped;
        try {
          scoped = await controller.scopeFor(target, { frameId, sessionId, allowMainWorld: false });
        } catch (err) {
          if (!frameId || sessionId || err?.isDialogOpened || err?.isCommandTimeout || err?.isDeadlineExceeded || err?.isAborted) throw err;
          const commandOptions = { deadline: Date.now() + FRAME_READ_TIMEOUT_MS };
          for (const child of childSessions) {
            const tree = await controller.childFrameTree(childTarget(target, child.sessionId), commandOptions, FRAME_READ_TIMEOUT_MS);
            if (!flattenFrameTree(tree).some((frame) => frame.id === frameId)) continue;
            sessionId = child.sessionId;
            break;
          }
          if (!sessionId) throw err;
          scoped = await controller.scopeFor(target, { frameId, sessionId, allowMainWorld: false, ...commandOptions });
        }
        objectGroupTarget = scoped.target;
        const described = await controller.sendCommand(scoped.target, 'DOM.describeNode', {
          backendNodeId: hit.backendNodeId,
          depth: 0,
          pierce: true,
        });
        if (described?.node?.shadowRootType === 'closed'
          || described?.node?.shadowRoots?.some((root) => root.shadowRootType === 'closed')) return null;
        const resolved = await controller.sendCommand(scoped.target, 'DOM.resolveNode', {
          backendNodeId: hit.backendNodeId,
          objectGroup,
          ...(scoped.contextId ? { executionContextId: scoped.contextId } : {}),
        });
        const objectId = resolved?.object?.objectId;
        if (!objectId) return null;
        const labelHelpers = labelHelpersSource();
        const activationTarget = await controller.sendCommand(scoped.target, 'Runtime.callFunctionOn', {
          objectId,
          objectGroup,
          functionDeclaration: `function() {
              ${labelHelpers}
              let hit = this;
              while (hit && hit.nodeType !== 1) hit = hit.parentNode || hit.host;
              if (!hit) return null;
              let interactive = null;
              let activation = null;
              for (let node = hit; node; node = parentNodeOf(node)) {
                const tagName = String(node.tagName || '').toLowerCase();
                const hasHref = rawHrefOf(node) != null;
                if (tagName === 'label' && isSubmitControl(node.control)) {
                  activation = node.control;
                  break;
                }
                if (node.matches?.('a[href], area[href], button')
                  || ((tagName === 'a' || tagName === 'area') && hasHref)
                  || isSubmitControl(node)) {
                  activation = node;
                  break;
                }
                if (!interactive && node.matches?.(${JSON.stringify(INTERACTIVE_QUERY)})) interactive = node;
              }
              return activation || interactive || hit;
            }`,
        });
        const activationObjectId = activationTarget?.result?.objectId;
        if (activationTarget?.exceptionDetails || !activationObjectId) return null;
        const activationNode = await controller.sendCommand(scoped.target, 'DOM.describeNode', { objectId: activationObjectId });
        const activationBackendNodeId = activationNode?.node?.backendNodeId;
        if (!activationBackendNodeId) return null;
        const inspected = await controller.sendCommand(scoped.target, 'Runtime.callFunctionOn', {
          objectId: activationObjectId,
          arguments: [{ objectId }],
          functionDeclaration: `function(hit) {
              ${labelHelpers}
              const el = this;
              const tag = String(el.tagName || '').toLowerCase();
              if (tag === 'iframe' || tag === 'frame') return null;
              const ariaLabel = asText(el.getAttribute?.('aria-label') || '');
              const computed = accessibleName(el, ariaLabel);
              let linkHref = rawHrefOf(el);
              let resolvedHref = resolvedHrefOf(el);
              let resolvedFormAction = resolvedFormActionOf(el);
              const sourceOrigin = el.ownerDocument?.defaultView?.location?.origin || '';
              if ((linkHref != null && !resolvedHref) || resolvedFormAction === null) return null;
              let opensNewTab = (linkHref != null && !isAllowedNavigationTarget(linkTargetOf(el)))
                || (isSubmitControl(el) && !isAllowedNavigationTarget(formTargetOf(el, el.form)));
              const seen = new Set();
              for (const origin of [hit, el]) {
                for (let node = origin; node && !seen.has(node); node = parentNodeOf(node)) {
                  seen.add(node);
                  const rawHref = ['a', 'area'].includes(String(node.tagName || '').toLowerCase()) ? rawHrefOf(node) : null;
                  if (rawHref != null) {
                    const destination = resolvedHrefOf(node);
                    if (!destination || (linkHref != null && resolvedHref !== destination)) return null;
                    linkHref = rawHref;
                    resolvedHref = destination;
                    if (!isAllowedNavigationTarget(linkTargetOf(node))) opensNewTab = true;
                  }
                  const control = node.matches?.('label') && node.namespaceURI === 'http://www.w3.org/1999/xhtml'
                    ? node.control : node;
                  if (control === undefined) return null;
                  const action = resolvedFormActionOf(control);
                  if (action === null || (action && resolvedFormAction && action !== resolvedFormAction)) return null;
                  if (action) resolvedFormAction = action;
                  if (isSubmitControl(control) && !isAllowedNavigationTarget(formTargetOf(control, control.form))) opensNewTab = true;
                }
              }
              const href = linkHref ?? '';
              const hasHref = linkHref != null;
              return {
                tag,
                type: String(el.getAttribute?.('type') || '').toLowerCase(),
                role: (el.getAttribute?.('role') || '').toLowerCase(),
                ariaLabel: computed || ariaLabel,
                text: asText(el.innerText || el.textContent || el.value || ''),
                name: el.getAttribute?.('name') || '',
                placeholder: asText(el.getAttribute?.('placeholder') || ''),
                href,
                hasHref,
                sourceOrigin,
                resolvedHref,
                resolvedFormAction,
                docUrl: String(el.ownerDocument?.defaultView?.location?.href || ''),
                ...(opensNewTab ? { opensNewTab: true } : {}),
              };
            }`,
          returnByValue: true,
        });
        const value = inspected?.result?.value;
        if (!value || typeof value !== 'object' || inspected?.exceptionDetails) return null;
        const { docUrl, ...element } = value;
        const isCheckbox = value.role === 'checkbox' || (value.tag === 'input' && value.type === 'checkbox');
        const captchaKind = isCheckbox ? captchaKindOfUrl(docUrl) : '';
        return {
          ...element,
          activationBackendNodeId,
          ...(frameId ? { frameId } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(captchaKind ? { captchaKind } : {}),
        };
      } finally {
        await ignoreErrorAsync(() => controller.sendCommand(objectGroupTarget, 'Runtime.releaseObjectGroup', { objectGroup }));
      }
    }, { observeFrames: true });
  } catch {
    return null;
  }
}

export async function isFrameInActiveModal(controller, target, frameId, frameParents, commandOptions = {}) {
  if (!frameId) return false;
  const chain = controller.frameHostChain(frameId, frameParents);
  const topFrameId = chain[chain.length - 1];
  for (const id of chain) {
    let owner;
    try {
      owner = await controller.sendCommand(target, 'DOM.getFrameOwner', { frameId: id }, undefined, commandOptions);
    } catch {
      return false;
    }
    if (!owner?.backendNodeId) return false;
    let objectId;
    try {
      const resolved = await controller.sendCommand(target, 'DOM.resolveNode', { backendNodeId: owner.backendNodeId }, undefined, commandOptions);
      objectId = resolved?.object?.objectId;
      if (!objectId) return false;
      const result = await controller.sendCommand(target, 'Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function (requireModal) {
            ${pageModalHelpersSource()}
            const doc = this.ownerDocument;
            if (!doc?.defaultView) return false;
            const styleOf = styleFor(doc);
            if (!reachableNode(doc, this, styleOf) || styleOf(this).visibility === 'hidden') return false;
            const activeModals = activeModalsIn(doc, styleOf);
            return (!requireModal && activeModals.length === 0) || activeModals.some((modal) => insideNode(this, modal));
          }`,
        arguments: [{ value: id === topFrameId }],
        returnByValue: true,
      }, undefined, commandOptions);
      if (result?.exceptionDetails || !result?.result?.value) return false;
    } catch {
      return false;
    } finally {
      if (objectId) await ignoreErrorAsync(() => controller.sendCommand(target, 'Runtime.releaseObject', { objectId }, undefined, commandOptions));
    }
  }
  return true;
}

export async function frameHostShown(controller, targets, frameId, commandOptions = {}) {
  if (!frameId) return null;
  for (const target of Array.isArray(targets) ? targets : [targets]) {
    if (!target) continue;
    const shown = await controller.frameHostShownOn(target, frameId, commandOptions);
    if (shown !== null) return shown;
  }
  return null;
}

export async function frameHostShownOn(controller, target, frameId, commandOptions = {}) {
  let objectId = '';
  try {
    const owner = await controller.sendCommand(target, 'DOM.getFrameOwner', { frameId }, undefined, commandOptions);
    if (!owner?.backendNodeId) return null;
    const resolved = await controller.sendCommand(target, 'DOM.resolveNode', { backendNodeId: owner.backendNodeId }, undefined, commandOptions);
    objectId = resolved?.object?.objectId || '';
    if (!objectId) return null;
    const result = await controller.sendCommand(target, 'Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: buildFrameHostShownScript(),
      returnByValue: true,
    }, undefined, commandOptions);
    if (result?.exceptionDetails || typeof result?.result?.value !== 'boolean') return null;
    return result.result.value;
  } catch (err) {
    if (err?.isAborted || err?.isDeadlineExceeded || err?.isCommandTimeout || err?.isDialogOpened) throw err;
    return null;
  } finally {
    if (objectId) await ignoreErrorAsync(() => controller.sendCommand(target, 'Runtime.releaseObject', { objectId }, undefined, commandOptions));
  }
}

export function cachedFrameHostShown(controller, targets, frameId, commandOptions, cache) {
  if (cache.has(frameId)) return cache.get(frameId);
  const pending = controller.frameHostShown(targets, frameId, commandOptions);
  cache.set(frameId, pending);
  return pending;
}

export function frameOwnerTargets(controller, target, cand) {
  const targets = [];
  const seen = new Set();
  const add = (ownerTarget) => {
    if (!ownerTarget || seen.has(ownerTarget.sessionId || '')) return;
    seen.add(ownerTarget.sessionId || '');
    targets.push(ownerTarget);
  };
  if (cand.type === 'childSession') add(childTarget(target, cand.child.sessionId));
  else add(cand.target);
  add(target);
  for (const child of controller.frameSessionsFor(target)?.values() || []) {
    if (child.type === 'iframe' && child.sessionId) add(childTarget(target, child.sessionId));
  }
  return targets;
}

export function frameHostChain(frameId, frameParents) {
  const ids = [];
  const seen = new Set();
  let current = frameId;
  while (current && !seen.has(current)) {
    seen.add(current);
    const parent = frameParents?.get(current);
    if (!parent) break;
    ids.push(current);
    current = parent;
  }
  if (!ids.length && frameId) ids.push(frameId);
  return ids;
}

export async function childFrameHostId(controller, target, cand, commandOptions) {
  if (cand.type !== 'childSession') return cand.frame?.id || '';
  if (cand.localTree?.frame?.id) return cand.localTree.frame.id;
  const tree = await controller.childFrameTree(childTarget(target, cand.child.sessionId), commandOptions, FRAME_READ_TIMEOUT_MS);
  if (tree?.frame?.id) {
    cand.localTree = tree;
    if (tree.frame.url) cand.frameUrl = cand.child.url = tree.frame.url;
    return tree.frame.id;
  }
  return cand.child?.frameId || '';
}

export async function childFrameHostVisible(controller, target, cand, frameParents, commandOptions, cache, rootId) {
  if (!rootId) return null;
  const frameId = await controller.childFrameHostId(target, cand, commandOptions);
  if (!frameId) return null;
  const ownerTargets = controller.frameOwnerTargets(target, cand);
  const parents = new Map(frameParents);
  const remember = (node, parentId) => {
    if (!node?.frame?.id) return;
    const { id } = node.frame;
    const parent = node.frame.parentId || parentId;
    if (parent) parents.set(id, parent);
    for (const child of node.childFrames || []) remember(child, id);
  };
  remember(cand.localTree);
  const localSessionId = cand.localTree?.frame?.id && cand.child?.sessionId;
  const remaining = ownerTargets.filter((owner) => owner.sessionId && owner.sessionId !== localSessionId).values();
  const seen = new Set();
  let current = frameId;
  let unknown = false;
  while (current && current !== rootId && !seen.has(current)) {
    seen.add(current);
    const shown = await controller.cachedFrameHostShown(ownerTargets, current, commandOptions, cache);
    if (shown === false) return false;
    if (shown !== true) unknown = true;
    while (!parents.get(current)) {
      const { value: owner, done } = remaining.next();
      if (done) return null;
      remember(await controller.childFrameTree(owner, commandOptions, FRAME_READ_TIMEOUT_MS));
    }
    current = parents.get(current);
  }
  return current === rootId && !unknown ? true : null;
}
