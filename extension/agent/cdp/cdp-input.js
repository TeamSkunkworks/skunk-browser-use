import { buildHoverScript, buildResolveAndClickScript } from '../page-scripts/click.js';
import { isContextLostError } from './cdp-operation-utils.js';
import { MAX_CHILD_FRAMES, flattenFrameTree, isClickCoordinate } from './cdp-frame-geometry.js';
import { MODIFIER_BITS, dispatchKeyPress, isKnownKeyName, modifierBits, modifierNames, splitKeyCombo } from './cdp-key-utils.js';
import { childTarget, isFrameTargetType, logIgnored } from './cdp-session-manager.js';
import { ignoreErrorAsync } from '../../shared/ignore-error.js';
import { labelHelpersSource } from '../snapshot/dom-snapshot.js';
import { buildCommitValueScript, buildFocusAndSelectScript, buildFormInputScript, buildInputFocusCheckScript, buildReadValueScript, buildSettledReadValueScript, buildTypedTextCheckScript, normalizeInputTextForTag } from '../page-scripts/input.js';
import { isSecretAllowedForUrl } from '../../settings/secret-values.js';
import { buildScrollRefScript, buildSmartScrollScript } from '../page-scripts/scroll.js';
import { frameOffsetSource, hitTestSource } from '../page-scripts/shared.js';

function parseSecretOrigin(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return '';
  try {
    const { origin } = new URL(rawUrl);
    return origin && origin !== 'null' ? origin.toLowerCase() : '';
  } catch {
    return '';
  }
}

function valueFailure(result, fallbackReason) {
  const reason = result?.reason || fallbackReason;
  return { ok: false, reason, ...(reason === 'value_rejected' && result.value !== undefined ? { value: result.value } : {}) };
}

function hoverMoveBeforeClick(x, y, modifiers) {
  return { type: 'mouseMoved', x, y, modifiers };
}

function frameDepth(tree, frameId, depth = 0) {
  if (tree?.frame?.id === frameId) return depth;
  for (const child of tree?.childFrames || []) {
    const found = frameDepth(child, frameId, depth + 1);
    if (found !== undefined) return found;
  }
}

function handleContextLostError(err) {
  if (err?.isDialogOpened) throw err;
  if (isContextLostError(err)) {
    return { ok: false, reason: 'context_destroyed' };
  }
  throw err;
}

async function scopeStrictRef(controller, target, { ref, sessionId, frameId }) {
  if (!ref) return { ok: false, reason: 'missing_ref' };
  return controller.scopeStrict(target, { sessionId, frameId });
}

async function withScopedRefSession(controller, tabId, { ref, sessionId, frameId, sourceAllowed, expectedOrigin, verifySource = false }, work) {
  return controller.withSession(tabId, async (target) => {
    const scopedResult = await scopeStrictRef(controller, target, { ref, sessionId, frameId });
    if (!scopedResult.ok) return scopedResult;
    const { scoped } = scopedResult;
    if (!verifySource) return work(target, scoped);
    const verified = await controller.verifyScopedSource(scoped, { sourceAllowed, expectedOrigin });
    if (!verified.ok) return { ok: false, reason: verified.reason };
    return work(target, scoped, verified);
  });
}

async function resolveSessionFrameDepth(controller, target, { sessionId, frameId }) {
  if (!sessionId || !frameId) return { ok: true, sessionFrameDepth: undefined, frameTree: undefined };
  const { frameTree } = await controller.sendCommand(target, 'Page.getFrameTree') || {};
  const sessionFrameDepth = frameDepth(frameTree, frameId);
  if (sessionFrameDepth === undefined) return { ok: false, reason: 'frame_coordinates_unavailable' };
  return { ok: true, sessionFrameDepth, frameTree };
}

export async function resolveRefPoint(controller, target, { ref, frameId, sessionId, scroll = true, rejectDisabled = false, settled = false }) {
  const scopedResult = await scopeStrictRef(controller, target, { ref, sessionId, frameId });
  if (!scopedResult.ok) return scopedResult;
  const { scoped } = scopedResult;
  let sessionFrameDepth;
  let hit;
  try {
    const depthResult = await resolveSessionFrameDepth(controller, scoped.target, { sessionId, frameId });
    if (!depthResult.ok) return depthResult;
    ({ sessionFrameDepth } = depthResult);
    hit = await controller.evaluate(
      scoped.target,
      buildResolveAndClickScript(ref, { scroll, rejectDisabled, settled, sessionFrameDepth }),
      { userGesture: !settled, contextId: scoped.contextId },
    );
  } catch (err) {
    return handleContextLostError(err);
  }
  if (!hit?.ok || !Number.isFinite(hit.x) || !Number.isFinite(hit.y)) {
    return { ok: false, reason: hit?.reason || 'not_found' };
  }
  if (scoped.local || sessionFrameDepth !== undefined) {
    return { ok: true, x: hit.x, y: hit.y, inputTarget: scoped.target };
  }
  const offset = frameId && !hit.frameOffsetApplied ? await controller.frameOffset(target, frameId) : { x: 0, y: 0 };
  return { ok: true, x: hit.x + offset.x, y: hit.y + offset.y, inputTarget: target };
}

export async function dispatchClick(controller, target, x, y, { button = 'left', clickCount = 1, modifiers, resolvePoint, guardRelease } = {}) {
  if (!isClickCoordinate(x) || !isClickCoordinate(y)) {
    return { ok: false, reason: 'bad_point' };
  }
  let px = Math.round(Number(x));
  let py = Math.round(Number(y));
  const name = button === 'right' ? 'right' : button === 'middle' ? 'middle' : 'left';
  const buttons = name === 'right' ? 2 : name === 'middle' ? 4 : 1;
  const bits = modifierBits(modifiers);
  const hidden = await controller.isPageHidden(target);
  for (let attempt = 0; ; attempt++) {
    if (!hidden) {
      await controller.sendCommand(target, 'Input.dispatchMouseEvent', hoverMoveBeforeClick(px, py, bits));
    }
    if (!resolvePoint) break;
    const fresh = await resolvePoint({ x: px, y: py });
    if (!fresh.ok) return fresh;
    const nextX = Math.round(fresh.x);
    const nextY = Math.round(fresh.y);
    if (nextX === px && nextY === py) break;
    if (attempt === 1) return { ok: false, reason: 'covered' };
    px = nextX;
    py = nextY;
  }
  const count = name === 'left' && Number(clickCount) === 2 ? 2 : 1;
  const checkPoint = async () => {
    const fresh = await resolvePoint({ x: px, y: py });
    if (!fresh?.ok) return fresh || { ok: false, reason: 'covered' };
    return Math.round(fresh.x) === px && Math.round(fresh.y) === py
      ? null : { ok: false, reason: 'covered' };
  };
  for (let index = 1; index <= count; index++) {
    if (index > 1 && resolvePoint) {
      const blocked = await checkPoint();
      if (blocked) return blocked;
    }
    const params = { x: px, y: py, button: name, clickCount: index, modifiers: bits };
    await controller.sendCommand(target, 'Input.dispatchMouseEvent', { ...params, type: 'mousePressed', buttons });
    if (guardRelease) {
      let blocked;
      try {
        blocked = await checkPoint();
      } catch (error) {
        await controller.releaseBlockedMcpClick(target, params).catch(logIgnored);
        throw error;
      }
      if (blocked) {
        await controller.releaseBlockedMcpClick(target, params);
        return blocked;
      }
    }
    await controller.sendCommand(target, 'Input.dispatchMouseEvent', { ...params, type: 'mouseReleased', buttons: 0 });
  }
  return { ok: true, x: px, y: py, button: name, clickCount: count, modifiers: bits };
}

export async function dispatchDrag(controller, target, x1, y1, x2, y2, { resolveStart, resolveEnd } = {}) {
  const steps = 8;
  const hidden = await controller.isPageHidden(target);
  let startX = Math.round(Number(x1) || 0);
  let startY = Math.round(Number(y1) || 0);
  let endX = Math.round(Number(x2) || 0);
  let endY = Math.round(Number(y2) || 0);
  controller.dragIntercept = null;
  await controller.sendCommand(target, 'Input.setInterceptDrags', { enabled: true }).catch(logIgnored);
  let lastX = startX;
  let lastY = startY;
  const move = async (params) => {
    if (hidden) {
      await controller.sendCommand(target, 'Input.dispatchMouseEvent', params, 50).catch((error) => {
        if (!error.isCommandTimeout) throw error;
      });
    } else {
      await controller.sendCommand(target, 'Input.dispatchMouseEvent', params);
    }
    lastX = params.x;
    lastY = params.y;
  };
  const release = (x, y) => controller.sendCommand(target, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1, buttons: 0 });
  let buttonDown = false;
  let html5 = false;
  const cancel = async (isHtml5) => {
    if (isHtml5) await controller.sendCommand(target, 'Input.cancelDragging', {}).catch(logIgnored);
    if (buttonDown) {
      buttonDown = false;
      await release(lastX, lastY).catch(logIgnored);
    }
  };
  try {
    await move({ type: 'mouseMoved', x: startX, y: startY });
    if (resolveStart) {
      for (let attempt = 0; ; attempt += 1) {
        const fresh = await resolveStart({ x: startX, y: startY });
        if (!fresh?.ok) return fresh || { ok: false, reason: 'covered' };
        const nextX = Math.round(fresh.x);
        const nextY = Math.round(fresh.y);
        if (nextX === startX && nextY === startY) break;
        if (attempt === 1) return { ok: false, reason: 'covered' };
        startX = nextX;
        startY = nextY;
        await move({ type: 'mouseMoved', x: startX, y: startY });
      }
    }
    buttonDown = true;
    await controller.sendCommand(target, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: startX, y: startY, button: 'left', clickCount: 1, buttons: 1 });
    for (let i = 1; i <= steps; i += 1) {
      const x = Math.round(startX + ((endX - startX) * i) / steps);
      const y = Math.round(startY + ((endY - startY) * i) / steps);
      await move({ type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
    }
    for (let attempt = 0; hidden && !controller.dragIntercept && attempt < 20; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const intercept = controller.dragIntercept;
    html5 = intercept?.sessionId === (target.sessionId || '') && Boolean(intercept.data);
    if (resolveEnd) {
      for (let attempt = 0; ; attempt += 1) {
        const fresh = await resolveEnd({ x: endX, y: endY });
        if (!fresh?.ok) {
          await cancel(html5);
          return fresh || { ok: false, reason: 'covered' };
        }
        if (fresh.inputTarget && (fresh.inputTarget.sessionId || '') !== (target.sessionId || '')) {
          await cancel(html5);
          return { ok: false, reason: 'cross_frame_drag' };
        }
        const nextX = Math.round(fresh.x);
        const nextY = Math.round(fresh.y);
        if (nextX === endX && nextY === endY) break;
        if (attempt === 1) {
          await cancel(html5);
          return { ok: false, reason: 'covered' };
        }
        endX = nextX;
        endY = nextY;
        await move({ type: 'mouseMoved', x: endX, y: endY, button: 'left', buttons: 1 });
      }
    }
    if (html5) {
      for (const type of ['dragEnter', 'dragOver', 'drop']) {
        await controller.sendCommand(target, 'Input.dispatchDragEvent', { type, x: endX, y: endY, data: intercept.data });
      }
    }
    buttonDown = false;
    await release(endX, endY);
    const mode = html5 ? 'html5 drag dispatched' : 'mouse drag only';
    return { ok: true, detail: `dragged to ${endX},${endY} (${mode})` };
  } catch (error) {
    await cancel(html5);
    throw error;
  } finally {
    await controller.sendCommand(target, 'Input.setInterceptDrags', { enabled: false }).catch(logIgnored);
  }
}

async function readInputViewport(controller, target) {
  let viewport = null;
  try {
    viewport = await controller.evaluate(target, '({ width: innerWidth, height: innerHeight })');
  } catch (err) {
    if (err?.isDialogOpened) throw err;
  }
  return Number.isFinite(viewport?.width) && viewport.width > 0
    && Number.isFinite(viewport?.height) && viewport.height > 0 ? viewport : null;
}

function pointInViewport(x, y, { width, height }) {
  return x >= 0 && y >= 0 && Math.round(x) < width && Math.round(y) < height;
}

async function childInputOffset(controller, target, child, viewport) {
  try {
    const tree = await controller.sendCommand(child, 'Page.getFrameTree');
    const frameId = tree?.frameTree?.frame?.id;
    if (!frameId) return null;
    const owner = await controller.sendCommand(target, 'DOM.getFrameOwner', { frameId });
    if (!owner?.backendNodeId) return null;
    const box = await controller.sendCommand(target, 'DOM.getBoxModel', { backendNodeId: owner.backendNodeId });
    const quad = box?.model?.content;
    if (quad?.length !== 8 || !quad.every(Number.isFinite)) return null;
    const [x, y, right, top, farRight, bottom, left, farBottom] = quad;
    return right - x === viewport.width && bottom - y === viewport.height
      && top === y && farRight === right && left === x && farBottom === bottom ? { x, y } : null;
  } catch (err) {
    if (err?.isDialogOpened) throw err;
    return null;
  }
}

export async function dispatchClickInView(controller, tabId, target, x, y, options = {}) {
  const point = controller.modelPointToCss(tabId, x, y);
  if (!point) return { ok: false, reason: 'bad_point' };
  const viewport = await readInputViewport(controller, target);
  if (!viewport) return { ok: false, reason: 'viewport_unavailable' };
  if (!pointInViewport(point.rawX, point.rawY, viewport)) return { ok: false, reason: 'out_of_view' };
  const { cssX: px, cssY: py } = point;
  const result = await controller.dispatchClick(target, px, py, options);
  if (!result?.ok) return result;
  const detail = point.scale !== 1
    ? `image (${point.requestedX}, ${point.requestedY}) -> css (${px}, ${py})`
    : undefined;
  return {
    ...result,
    ...(detail ? { detail } : {}),
    requestedX: point.requestedX,
    requestedY: point.requestedY,
    cssX: px,
    cssY: py,
  };
}

export async function click(controller, tabId, { ref, frameId, sessionId, x, y, button, clickCount, modifiers, resolvePoint }) {
  return controller.withSession(tabId, async (target) => {
    if (!ref && x != null && y != null) {
      return controller.dispatchClickInView(tabId, target, x, y, { button, clickCount, modifiers, resolvePoint, guardRelease: Boolean(resolvePoint) });
    }
    const params = { ref, frameId, sessionId, rejectDisabled: true };
    const point = await controller.resolveRefPoint(target, params);
    if (!point.ok) return point;
    return controller.dispatchClick(point.inputTarget || target, point.x, point.y, {
      button, clickCount, modifiers,
      guardRelease: Boolean(resolvePoint),
      resolvePoint: async (currentPoint) => {
        const fresh = await controller.resolveRefPoint(target, { ...params, settled: true });
        if (!fresh.ok || !resolvePoint) return fresh;
        const validated = await resolvePoint(currentPoint);
        return validated?.ok ? fresh : validated;
      },
    });
  });
}

export async function doubleClick(controller, tabId, params) {
  return controller.click(tabId, { ...params, button: 'left', clickCount: 2 });
}

export async function rightClick(controller, tabId, params) {
  return controller.click(tabId, { ...params, button: 'right', clickCount: 1 });
}

export async function drag(controller, tabId, params) {
  return controller.withSession(tabId, async (target) => {
    let x1;
    let y1;
    let startPoint = null;
    let inputTarget = target;
    if (params.ref) {
      const start = await controller.resolveRefPoint(target, params);
      if (!start.ok) return start;
      x1 = start.x;
      y1 = start.y;
      inputTarget = start.inputTarget || target;
    } else {
      startPoint = controller.modelPointToCss(tabId, params.x, params.y);
      if (!startPoint) return { ok: false, reason: 'bad_point' };
      x1 = startPoint.rawX;
      y1 = startPoint.rawY;
    }
    let x2;
    let y2;
    let endPoint = null;
    if (params.toRef) {
      const end = await controller.resolveRefPoint(target, {
        ref: params.toRef,
        frameId: params.toFrameId,
        sessionId: params.toSessionId,
      });
      if (!end.ok) return end;
      if (params.ref && (end.inputTarget?.sessionId || '') !== (inputTarget.sessionId || '')) {
        return { ok: false, reason: 'cross_frame_drag' };
      }
      if (startPoint) inputTarget = end.inputTarget || target;
      x2 = end.x;
      y2 = end.y;
      if (params.ref) {
        const settled = await controller.resolveRefPoint(target, { ...params, scroll: false });
        if (!settled.ok) {
          return settled.reason === 'out_of_view' ? { ok: false, reason: 'source_scrolled_out_of_view' } : settled;
        }
        if ((settled.inputTarget?.sessionId || '') !== (inputTarget.sessionId || '')) {
          return { ok: false, reason: 'cross_frame_drag' };
        }
        x1 = settled.x;
        y1 = settled.y;
      }
    } else {
      endPoint = controller.modelPointToCss(tabId, params.toX, params.toY);
      if (!endPoint) return { ok: false, reason: 'bad_point' };
      x2 = endPoint.rawX;
      y2 = endPoint.rawY;
    }
    if (![x1, y1, x2, y2].every((value) => Number.isFinite(value))) {
      return { ok: false, reason: 'bad_point' };
    }
    const viewport = await readInputViewport(controller, target);
    if (!viewport) return { ok: false, reason: 'viewport_unavailable' };
    if ((startPoint && !pointInViewport(x1, y1, viewport))
      || (endPoint && !pointInViewport(x2, y2, viewport))) {
      return { ok: false, reason: 'out_of_view' };
    }
    let inputViewport = viewport;
    if (inputTarget.sessionId) {
      inputViewport = await readInputViewport(controller, inputTarget);
      if (!inputViewport) return { ok: false, reason: 'viewport_unavailable' };
      if (startPoint || endPoint) {
        const offset = await childInputOffset(controller, target, inputTarget, inputViewport);
        if (!offset) return { ok: false, reason: 'cross_frame_drag' };
        if (startPoint) {
          x1 -= offset.x;
          y1 -= offset.y;
        } else {
          x2 -= offset.x;
          y2 -= offset.y;
        }
        if (!pointInViewport(x1 + offset.x, y1 + offset.y, viewport)
          || !pointInViewport(x2 + offset.x, y2 + offset.y, viewport)) {
          return { ok: false, reason: 'out_of_view' };
        }
      }
    }
    if (!pointInViewport(x1, y1, inputViewport) || !pointInViewport(x2, y2, inputViewport)) {
      return { ok: false, reason: 'out_of_view' };
    }
    const dragOptions = {};
    if (params.ref) {
      dragOptions.resolveStart = () => controller.resolveRefPoint(target, {
        ref: params.ref,
        frameId: params.frameId,
        sessionId: params.sessionId,
        settled: true,
      });
    }
    if (params.toRef) {
      dragOptions.resolveEnd = () => controller.resolveRefPoint(target, {
        ref: params.toRef,
        frameId: params.toFrameId,
        sessionId: params.toSessionId,
        scroll: false,
        settled: true,
      });
    }
    const result = await controller.dispatchDrag(inputTarget, x1, y1, x2, y2, dragOptions);
    if (!result?.ok) return result;
    const coords = {};
    const conversions = [];
    if (startPoint) {
      coords.requestedX = startPoint.requestedX;
      coords.requestedY = startPoint.requestedY;
      coords.cssX = startPoint.cssX;
      coords.cssY = startPoint.cssY;
      if (startPoint.scale !== 1) {
        conversions.push(`image (${startPoint.requestedX}, ${startPoint.requestedY}) -> css (${startPoint.cssX}, ${startPoint.cssY})`);
      }
    }
    if (endPoint) {
      coords.requestedToX = endPoint.requestedX;
      coords.requestedToY = endPoint.requestedY;
      coords.toCssX = endPoint.cssX;
      coords.toCssY = endPoint.cssY;
      if (endPoint.scale !== 1) {
        conversions.push(`to image (${endPoint.requestedX}, ${endPoint.requestedY}) -> css (${endPoint.cssX}, ${endPoint.cssY})`);
      }
    }
    const detail = conversions.length > 0
      ? (result.detail ? `${result.detail} (${conversions.join(', ')})` : conversions.join(', '))
      : result.detail;
    return Object.keys(coords).length ? { ...result, ...(detail ? { detail } : {}), ...coords } : result;
  });
}

export async function clickAt(controller, tabId, { x, y, resolvePoint }) {
  return controller.withSession(tabId, async (target) => (
    controller.dispatchClickInView(tabId, target, x, y, { resolvePoint, guardRelease: Boolean(resolvePoint) })
  ));
}

export async function focusedElementScope(controller, target) {
  const frameSessions = controller.frameSessionsFor(target);
  let scopedTarget = target;
  let frameId = '';
  for (let depth = 0; depth < MAX_CHILD_FRAMES; depth++) {
    const tree = await controller.sendCommand(scopedTarget, 'Page.getFrameTree');
    const frameTree = tree?.frameTree;
    const currentFrameId = frameId || frameTree?.frame?.id;
    if (!currentFrameId) return null;
    const scoped = await controller.scopeFor(scopedTarget, { frameId: currentFrameId, allowMainWorld: false });
    const objectGroup = `agy-focused-element-${crypto.randomUUID()}`;
    let keepObjectGroup = false;
    try {
      const focused = await controller.sendCommand(scoped.target, 'Runtime.evaluate', {
        objectGroup,
        expression: `(() => {
            let el = document.activeElement;
            while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
            return el || null;
          })()`,
        returnByValue: false,
        ...(scoped.contextId ? { contextId: scoped.contextId } : {}),
      });
      const objectId = focused?.result?.objectId;
      if (focused?.exceptionDetails || !objectId) return null;
      const { node } = await controller.sendCommand(scoped.target, 'DOM.describeNode', { objectId, depth: 0, pierce: true });
      if (!node) return null;
      if (!/^(?:iframe|frame)$/i.test(node.nodeName || '')) {
        const source = await controller.evaluate(
          scoped.target,
          '({ url: String(location.href), origin: String(location.origin) })',
          { contextId: scoped.contextId },
        );
        if (!source || typeof source.url !== 'string' || typeof source.origin !== 'string') return null;
        keepObjectGroup = true;
        return {
          target: scoped.target,
          contextId: scoped.contextId,
          frameId: currentFrameId,
          objectId,
          objectGroup,
          node,
          source,
        };
      }
      if (!node.backendNodeId) return null;
      let focusedFrameId = '';
      for (const child of flattenFrameTree(frameTree).filter((frame) => frame.parentId === currentFrameId)) {
        const owner = await controller.sendCommand(scoped.target, 'DOM.getFrameOwner', { frameId: child.id }).catch(() => null);
        if (owner?.backendNodeId !== node.backendNodeId) continue;
        if (focusedFrameId) return null;
        focusedFrameId = child.id;
      }
      if (!focusedFrameId) return null;
      const childSession = [...(frameSessions?.values() || [])].find(
        (entry) => isFrameTargetType(entry.type) && entry.frameId === focusedFrameId,
      );
      scopedTarget = childSession ? childTarget(target, childSession.sessionId) : scopedTarget;
      frameId = focusedFrameId;
    } finally {
      if (!keepObjectGroup) {
        await ignoreErrorAsync(() => controller.sendCommand(scoped.target, 'Runtime.releaseObjectGroup', { objectGroup }));
      }
    }
  }
  return null;
}

export async function focusedKeyTarget(controller, tabId, { key }) {
  try {
    return await controller.withSession(tabId, async (target) => {
      const focused = await controller.focusedElementScope(target);
      if (!focused) return null;
      try {
        const source = focused.source && typeof focused.source.url === 'string'
          && typeof focused.source.origin === 'string'
          ? {
            ...focused.source,
            frameId: focused.frameId,
            ...(focused.target.sessionId ? { sessionId: focused.target.sessionId } : {}),
          }
          : null;
        const closedRoot = focused.node.shadowRoots?.find((root) => root.shadowRootType === 'closed');
        if (closedRoot) {
          const { object } = await controller.sendCommand(focused.target, 'DOM.resolveNode', {
            backendNodeId: closedRoot.backendNodeId,
            objectGroup: focused.objectGroup,
            ...(focused.contextId ? { executionContextId: focused.contextId } : {}),
          });
          if (!object?.objectId) return { source, destination: null };
          const innerFocus = await controller.sendCommand(focused.target, 'Runtime.callFunctionOn', {
            objectId: object.objectId,
            functionDeclaration: 'function () { return this.activeElement !== null; }',
            returnByValue: true,
          });
          if (innerFocus?.exceptionDetails || innerFocus?.result?.value !== false) {
            return { source, destination: null };
          }
        }
        if (!key) return { source, destination: null };

        const destination = await controller.sendCommand(focused.target, 'Runtime.callFunctionOn', {
          objectId: focused.objectId,
          functionDeclaration: `function () {
              ${labelHelpersSource()}
              const formAction = resolvedFormActionOf(this);
              const submitTarget = isSubmitControl(this) ? formTargetOf(this, this.form) : '';
              if (${key === 'Space'}) {
                const opensNewTab = isSubmitControl(this) && !isAllowedNavigationTarget(submitTarget);
                return opensNewTab ? { destination: formAction, opensNewTab: true } : formAction;
              }
              for (let node = this; node; node = parentNodeOf(node)) {
                if (!node.matches?.('a, area') || rawHrefOf(node) == null) continue;
                const destination = resolvedHrefOf(node);
                const submitDestination = formAction === '' ? enterFormActionOf(this) : formAction;
                const resolved = destination && (submitDestination === '' || submitDestination === destination) ? destination : null;
                const opensNewTab = !isAllowedNavigationTarget(linkTargetOf(node))
                  || (formAction === '' ? !isAllowedNavigationTarget(enterFormTargetOf(this)) : !isAllowedNavigationTarget(submitTarget));
                return opensNewTab ? { destination: resolved, opensNewTab: true } : resolved;
              }
              const enterTarget = formAction === '' ? enterFormTargetOf(this) : submitTarget;
              const resolved = formAction === '' ? enterFormActionOf(this) : formAction;
              return isAllowedNavigationTarget(enterTarget) ? resolved : { destination: resolved, opensNewTab: true };
            }`,
          returnByValue: true,
        });
        const value = destination?.result?.value;
        const rawDestination = value && typeof value === 'object' ? value.destination : value;
        const opensNewTab = Boolean(!destination?.exceptionDetails && value && typeof value === 'object' && value.opensNewTab);
        return {
          source,
          destination: !destination?.exceptionDetails && typeof rawDestination === 'string' ? rawDestination : null,
          ...(opensNewTab ? { opensNewTab: true } : {}),
        };
      } finally {
        await ignoreErrorAsync(() => controller.sendCommand(focused.target, 'Runtime.releaseObjectGroup', {
          objectGroup: focused.objectGroup,
        }));
      }
    }, { observeFrames: true });
  } catch {
    return null;
  }
}

export async function focusedDocumentSource(controller, tabId) {
  return (await controller.focusedKeyTarget(tabId, { key: '' }))?.source || null;
}

export async function focusedKeyDestination(controller, tabId, { key }) {
  return (await controller.focusedKeyTarget(tabId, { key }))?.destination ?? null;
}

export async function verifyScopedSource(controller, scoped, { sourceAllowed, expectedOrigin } = {}) {
  if (!sourceAllowed && !expectedOrigin) return { ok: true, url: '' };
  if (!scoped.contextId) return { ok: false, reason: 'mcp_host_not_allowed' };
  const source = await ignoreErrorAsync(
    () => controller.evaluate(
      scoped.target,
      '({ url: String(location.href), origin: String(location.origin), same: self.origin === location.origin })',
      { contextId: scoped.contextId },
    ),
    null,
  );
  if (!source?.same || !source.url) return { ok: false, reason: 'mcp_host_not_allowed' };
  if (sourceAllowed && !await sourceAllowed(source.url)) return { ok: false, reason: 'mcp_host_not_allowed' };
  if (expectedOrigin && source.origin !== expectedOrigin) return { ok: false, reason: 'mcp_host_not_allowed' };
  return { ok: true, url: source.url, origin: source.origin };
}

export function guardDocumentExpression(expression, verified) {
  if (!verified?.url) return expression;
  return `(() => location.href === ${JSON.stringify(verified.url)} && self.origin === location.origin
      ? (${expression})
      : { ok: false, reason: 'mcp_host_not_allowed' })()`;
}

export async function verifyScopedInputFocus(controller, rootTarget, scoped, verified, ref) {
  try {
    const { target, contextId } = scoped;
    const result = await controller.evaluate(target, controller.guardDocumentExpression(buildInputFocusCheckScript(ref), verified), { contextId });
    const changed = { ok: false, reason: 'input_focus_changed' };
    if (!result?.checkFrameFocus) return result ?? changed;

    const focused = await controller.focusedElementScope(rootTarget);
    if (!focused) return changed;
    const objectGroup = focused.objectGroup;
    try {
      if (focused.target.sessionId !== target.sessionId || !focused.node.backendNodeId) return changed;
      const requested = await controller.sendCommand(target, 'Runtime.evaluate', {
        expression: controller.guardDocumentExpression(buildInputFocusCheckScript(ref, true), verified),
        contextId,
        objectGroup,
        returnByValue: false,
      });
      const remote = requested?.result;
      if (requested?.exceptionDetails || !remote?.objectId) return changed;
      if (remote.subtype !== 'node') {
        if (verified?.url && remote.type === 'object' && !remote.subtype) {
          const properties = await controller.sendCommand(target, 'Runtime.getProperties', {
            objectId: remote.objectId,
            ownProperties: true,
          });
          const ok = properties?.result?.find(({ name }) => name === 'ok')?.value?.value;
          const reason = properties?.result?.find(({ name }) => name === 'reason')?.value?.value;
          if (ok === false && typeof reason === 'string') return { ok, reason };
        }
        return changed;
      }
      const { node } = await controller.sendCommand(target, 'DOM.describeNode', { objectId: remote.objectId });
      return node?.backendNodeId === focused.node.backendNodeId ? { ok: true } : changed;
    } finally {
      await ignoreErrorAsync(() => controller.sendCommand(focused.target, 'Runtime.releaseObjectGroup', { objectGroup }));
    }
  } catch (err) {
    if (isContextLostError(err)) return { ok: false, reason: 'context_destroyed' };
    throw err;
  }
}

export async function formInput(controller, tabId, { ref, text, option, checked, frameId, sessionId, sourceAllowed, expectedOrigin }) {
  return withScopedRefSession(controller, tabId, { ref, sessionId, frameId, sourceAllowed, expectedOrigin, verifySource: true }, async (target, scoped, verified) => {
    ({ text, option } = await controller.resolveSecretInput(scoped, { text, option }));
    let result;
    try {
      result = await controller.evaluate(
        scoped.target,
        controller.guardDocumentExpression(buildFormInputScript(ref, text, option, checked), verified),
        { userGesture: true, contextId: scoped.contextId },
      );
    } catch (err) {
      return handleContextLostError(err);
    }
    if (result?.editable) {
      if (typeof text !== 'string') return { ok: false, reason: 'needs_text' };
      return controller.typeInScope(target, scoped, { ref, text, sourceAllowed, expectedOrigin, verifiedSource: verified });
    }
    if (result?.ok) return { ok: true, detail: result.detail ?? (result.value != null ? `value=${result.value}` : `checked=${result.checked}`) };
    return { ok: false, reason: result?.reason || 'not_editable', ...(result?.detail ? { detail: result.detail } : {}) };
  });
}

export async function type(controller, tabId, { ref, text, append = false, press_enter, frameId, sessionId, enterDestination, beforeEnter, sourceAllowed, expectedOrigin }) {
  return withScopedRefSession(controller, tabId, { ref, sessionId, frameId, sourceAllowed, expectedOrigin, verifySource: true }, async (target, scoped, verified) => {
    ({ text } = await controller.resolveSecretInput(scoped, { text }));
    return controller.typeInScope(target, scoped, {
      ref, text, append, pressEnter: press_enter, enterDestination, beforeEnter, sourceAllowed, expectedOrigin, verifiedSource: verified,
    });
  });
}

export async function resolveSecretInput(controller, scoped, fields) {
  const redacted = controller.secretVault.redact(fields);
  if (!Object.values(redacted).flat().some((value) => typeof value === 'string' && value.includes('{{secret:'))) return fields;
  if (!scoped.contextId) {
    const frameId = (await controller.sendCommand(scoped.target, 'Page.getFrameTree', {}))?.frameTree?.frame?.id;
    if (!frameId) throw new Error('secret_domain_not_allowed');
    const world = await controller.sendCommand(scoped.target, 'Page.createIsolatedWorld', { frameId, worldName: 'skunk-browser-use' });
    if (!world?.executionContextId) throw new Error('secret_domain_not_allowed');
    scoped.contextId = world.executionContextId;
  }
  scoped.secretInput = true;
  const resolvedNames = new Set();
  const collectSecretNames = (value) => {
    if (typeof value !== 'string') return;
    for (const match of value.matchAll(/\{\{secret:([^{}]+)\}\}/g)) resolvedNames.add(match[1]);
  };
  for (const value of Object.values(redacted)) {
    if (Array.isArray(value)) value.forEach(collectSecretNames);
    else collectSecretNames(value);
  }
  const domainSets = [...resolvedNames]
    .map((name) => controller.secretVault.entries.find((entry) => entry.name === name)?.domains || [])
    .filter((domains) => domains.length > 0);
  scoped.secretDomains = domainSets.length
    ? domainSets.reduce((acc, list) => acc.filter((host) => list.includes(host)))
    : [];
  const url = await controller.evaluate(scoped.target, 'location.href', { contextId: scoped.contextId });
  let entryHost = '';
  try {
    entryHost = new URL(url).hostname;
  } catch {
    entryHost = '';
  }
  scoped.secretEntryHost = entryHost;
  scoped.secretEntryOrigin = parseSecretOrigin(url);
  return Object.fromEntries(Object.entries(redacted).map(([key, value]) => [
    key,
    Array.isArray(value) ? value.map((item) => controller.secretVault.resolve(item, url)) : controller.secretVault.resolve(value, url),
  ]));
}

export function storedSecretValuesForTab(controller, tabId, frameUrl = '') {
  const storedSecrets = controller.storedSecretsByTab.get(tabId);
  if (!storedSecrets?.size) return [];
  const entries = [];
  const seen = new Set();
  for (const stored of storedSecrets.values()) {
    for (const item of stored.values.values()) {
      const allowedDomains = item.domains?.length ? item.domains : (item.entryHost ? [item.entryHost] : null);
      if (!allowedDomains || !isSecretAllowedForUrl(allowedDomains, frameUrl)) continue;
      const entry = stored.identity ? { value: item.value, ...stored.identity } : { value: item.value };
      const key = JSON.stringify(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push(entry);
    }
  }
  return entries;
}

export function retainSameOriginStoredSecrets(controller, tabId, frameUrl = '') {
  const storedSecrets = controller.storedSecretsByTab.get(tabId);
  if (!storedSecrets?.size) return;
  const navigatedOrigin = parseSecretOrigin(frameUrl);
  if (!navigatedOrigin) {
    controller.storedSecretsByTab.delete(tabId);
    return;
  }
  for (const [marker, stored] of storedSecrets) {
    for (const [scopeKey, item] of stored.values) {
      if (!item.entryOrigin || item.entryOrigin !== navigatedOrigin) {
        stored.values.delete(scopeKey);
      }
    }
    if (!stored.values.size) storedSecrets.delete(marker);
  }
  if (!storedSecrets.size) controller.storedSecretsByTab.delete(tabId);
}

export function rememberStoredSecrets(storedSecrets, marker, values, identity = null, domains = null, entryHost = '', entryOrigin = '') {
  const normalizedDomains = Array.isArray(domains) ? [...domains] : [];
  const normalizedEntryHost = typeof entryHost === 'string' ? entryHost : '';
  const normalizedEntryOrigin = parseSecretOrigin(entryOrigin);
  for (const value of values || []) {
    if (!value) continue;
    let stored = storedSecrets.get(marker);
    if (!stored) {
      stored = {
        values: new Map(),
        identity: identity || null,
      };
      storedSecrets.set(marker, stored);
    } else if (identity) {
      stored.identity = identity;
    }
    const scopeKey = JSON.stringify([value, normalizedDomains, normalizedEntryHost, normalizedEntryOrigin]);
    stored.values.set(scopeKey, {
      value,
      domains: normalizedDomains,
      entryHost: normalizedEntryHost,
      entryOrigin: normalizedEntryOrigin,
    });
  }
}

export async function typeInScope(controller, rootTarget, scoped, { ref, text, append = false, pressEnter = false, enterDestination, beforeEnter, sourceAllowed, expectedOrigin, verifiedSource }) {
  const verified = verifiedSource || await controller.verifyScopedSource(scoped, { sourceAllowed, expectedOrigin });
  if (!verified.ok) return { ok: false, reason: verified.reason };
  const preTypeToken = text ? crypto.randomUUID() : '';
  let focused;
  try {
    focused = await controller.evaluate(scoped.target, controller.guardDocumentExpression(buildFocusAndSelectScript(ref, append, preTypeToken), verified), { userGesture: true, contextId: scoped.contextId });
  } catch (err) {
    return handleContextLostError(err);
  }
  if (focused && focused.ok === false) return focused;

  const expectedText = append === true ? (focused?.previousEditorText ?? focused?.previousValue ?? '') + (text || '') : text;
  const replacePlain = !scoped.secretInput && append !== true;
  const secretMarker = scoped.secretInput ? focused?.secretMarker || crypto.randomUUID() : '';
  const tabId = scoped.target.tabId;
  let storedSecrets = controller.storedSecretsByTab.get(tabId);
  if (secretMarker && !storedSecrets) {
    storedSecrets = new Map();
    controller.storedSecretsByTab.set(tabId, storedSecrets);
  }
  if (secretMarker || (replacePlain && focused?.secretMarker != null)) controller.cachedSnapshot = null;
  let detail;
  if (text === '' && append !== true) {
    let deleted = false;
    if (focused?.previousValue && !focused.directValue) {
      const ready = await controller.verifyScopedInputFocus(rootTarget, scoped, verified, ref);
      if (!ready?.ok) return ready;
      await dispatchKeyPress((params) => controller.sendCommand(scoped.target, 'Input.dispatchKeyEvent', params), 'Backspace');
      const settled = await ignoreErrorAsync(() => controller.evaluate(scoped.target, buildSettledReadValueScript(ref), { contextId: scoped.contextId }), null);
      deleted = settled === '';
    }
    const cleared = deleted ? { ok: true, value: '' } : focused?.richText || focused?.directValue
      ? await controller.evaluate(scoped.target, controller.guardDocumentExpression(buildCommitValueScript(ref, '', secretMarker), verified), { userGesture: true, contextId: scoped.contextId })
      : { ok: !focused?.previousValue, value: focused?.previousValue || '' };
    if (!cleared?.ok || cleared.value !== '') return valueFailure(cleared, 'not_cleared');
    let current = null;
    try {
      current = await controller.evaluate(scoped.target, controller.guardDocumentExpression(buildReadValueScript(ref, replacePlain), verified), { contextId: scoped.contextId });
    } catch {
      return { ok: false, reason: 'not_cleared' };
    }
    if ((replacePlain ? current?.value : current) !== '') return { ok: false, reason: 'not_cleared' };
    if (storedSecrets?.delete(current?.clearedMarker)) controller.cachedSnapshot = null;
  } else if (text) {
    const typed = !focused?.directValue;
    if (!typed) {
      const committed = await controller.evaluate(scoped.target, controller.guardDocumentExpression(buildCommitValueScript(ref, expectedText, secretMarker), verified), { userGesture: true, contextId: scoped.contextId });
      if (secretMarker) controller.rememberStoredSecrets(storedSecrets, secretMarker, committed?.storedSecretValues, committed?.secretIdentity || focused?.secretIdentity, scoped.secretDomains, scoped.secretEntryHost, scoped.secretEntryOrigin);
      if (!committed?.ok) return valueFailure(committed, 'not_applied');
    } else {
      if (append === true && !focused?.richText) {
        const ready = await controller.verifyScopedInputFocus(rootTarget, scoped, verified, ref);
        if (!ready?.ok) return ready;
        await dispatchKeyPress((params) => controller.sendCommand(scoped.target, 'Input.dispatchKeyEvent', params), 'End');
      }
      const ready = await controller.verifyScopedInputFocus(rootTarget, scoped, verified, ref);
      if (!ready?.ok) return ready;
      await controller.sendCommand(scoped.target, 'Input.insertText', { text });
      if (secretMarker) {
        const normalizedExpectedText = normalizeInputTextForTag(focused?.tagName, expectedText);
        const remembered = normalizedExpectedText === expectedText ? [expectedText] : [normalizedExpectedText, expectedText];
        controller.rememberStoredSecrets(storedSecrets, secretMarker, remembered, focused?.secretIdentity, scoped.secretDomains, scoped.secretEntryHost, scoped.secretEntryOrigin);
      }
    }
    await controller.evaluate(scoped.target, buildSettledReadValueScript(ref), { contextId: scoped.contextId });
    const expectedIdentity = focused?.secretIdentity
      ? { ...focused.secretIdentity, ...(focused.inputType ? { type: focused.inputType } : {}) }
      : null;
    const check = await ignoreErrorAsync(() => controller.evaluate(scoped.target, controller.guardDocumentExpression(buildTypedTextCheckScript(ref, expectedText, focused?.previousValue, typed, scoped.secretInput, replacePlain, secretMarker, expectedIdentity, focused?.tagName, preTypeToken), verified), { contextId: scoped.contextId }), null);
    if (secretMarker) controller.rememberStoredSecrets(storedSecrets, secretMarker, check?.storedSecretValues, check?.secretIdentity || focused?.secretIdentity, scoped.secretDomains, scoped.secretEntryHost, scoped.secretEntryOrigin);
    if (storedSecrets?.delete(check?.clearedMarker)) controller.cachedSnapshot = null;
    detail = check?.detail;
    if (!check?.applied) return valueFailure(check, 'not_applied');
  }

  if (append !== true && focused?.previousValue?.length) {
    detail = [detail, `replaced ${focused.previousValue.length} chars`].filter(Boolean).join('; ');
  }

  if (pressEnter) {
    if (beforeEnter) {
      const ready = await beforeEnter();
      if (!ready?.ok) return ready || { ok: false, reason: 'submit_destination_changed' };
    } else if (enterDestination !== undefined && (typeof enterDestination !== 'string'
      || await controller.focusedKeyDestination(tabId, { key: 'Enter' }) !== enterDestination)) {
      return { ok: false, reason: 'submit_destination_changed' };
    }
    await dispatchKeyPress((params) => controller.sendCommand(scoped.target, 'Input.dispatchKeyEvent', params), 'Enter');
  }
  return { ok: true, ...(detail ? { detail } : {}) };
}

export async function scroll(controller, tabId, { direction = 'down', amount = 300, ref, frameId, sessionId }) {
  const distance = typeof amount === 'string' && /^\d+$/.test(amount) ? Number(amount) : amount;
  if (!Number.isSafeInteger(distance) || distance < 0) return { ok: false, reason: 'bad_amount' };
  return controller.withSession(tabId, async (target) => {
    let deltaX = 0;
    let deltaY = 0;
    switch (String(direction || 'down').toLowerCase()) {
      case 'up':
        deltaY = -distance;
        break;
      case 'left':
        deltaX = -distance;
        break;
      case 'right':
        deltaX = distance;
        break;
      case 'down':
      default:
        deltaY = distance;
        break;
    }
    if (ref) {
      const scopeOptions = { sessionId, frameId };
      const scoped = await controller.scopeFor(target, scopeOptions);
      return controller.evaluateScoped(target, scopeOptions, buildScrollRefScript(ref, deltaX, deltaY), scoped);
    }
    const scoped = await controller.scopeFor(target);
    return controller.evaluateScoped(target, {}, buildSmartScrollScript(deltaX, deltaY), scoped);
  });
}

export async function pressKey(controller, tabId, { key, modifiers, beforeInput }) {
  const combo = splitKeyCombo(key);
  const names = [...modifierNames(combo.modifiers), ...modifierNames(modifiers)];
  if (!isKnownKeyName(combo.key)) return { ok: false, reason: 'unknown_key' };
  if (names.some((name) => !MODIFIER_BITS.has(name))) return { ok: false, reason: 'unknown_modifier' };
  return controller.withSession(tabId, async (target) => {
    const prepared = await beforeInput?.();
    if (beforeInput && !prepared?.ok) return prepared || { ok: false, reason: 'mcp_host_not_allowed' };
    const inputTarget = prepared?.sessionId ? childTarget(target, prepared.sessionId) : target;
    let blocked;
    await dispatchKeyPress(async (params) => {
      if (beforeInput && params.type === 'keyUp' && params.code === 'Space') {
        const fresh = await beforeInput();
        if (!fresh?.ok || fresh.sessionId !== prepared.sessionId) {
          blocked = fresh?.ok === false ? fresh : { ok: false, reason: 'mcp_host_not_allowed' };
          return;
        }
      }
      await controller.sendCommand(inputTarget, 'Input.dispatchKeyEvent', params);
    }, combo.key, modifierBits(names));
    if (blocked) return blocked;
    return { ok: true };
  });
}

export async function hover(controller, tabId, { ref, frameId, sessionId }) {
  return withScopedRefSession(controller, tabId, { ref, sessionId, frameId }, async (target, scoped) => {
    try {
      const depthResult = await resolveSessionFrameDepth(controller, scoped.target, { sessionId, frameId });
      if (!depthResult.ok) return depthResult;
      let { frameTree } = depthResult;
      const { sessionFrameDepth } = depthResult;
      const evaluateHover = (searchImageMap) => controller.evaluate(scoped.target, buildHoverScript(ref, { sessionFrameDepth, searchImageMap }), {
        userGesture: true, contextId: scoped.contextId,
      });
      let hit = await evaluateHover(false);
      if (hit?.searchImageMap) hit = await evaluateHover(true);
      if (!hit?.ok || !Number.isFinite(hit.x) || !Number.isFinite(hit.y)) {
        return { ok: false, reason: hit?.reason || 'not_found' };
      }
      const { synthetic, outerFrameDepth, ...result } = hit;
      if (synthetic) return result;

      const inputTarget = scoped.local || sessionFrameDepth !== undefined ? scoped.target : target;
      let { x, y } = hit;
      if (outerFrameDepth !== undefined) {
        let ownerTarget = scoped.target;
        let id = frameId;
        let depth = outerFrameDepth;
        const functionDeclaration = `function (x, y) {
            ${frameOffsetSource()}
            ${hitTestSource()}
            const { frames } = frameOffsetOf({ defaultView: { frameElement: this } });
            for (const step of frames) {
              x = step.x + x * step.scaleX;
              y = step.y + y * step.scaleY;
              if (!step.scaleX || !step.scaleY || !hitOwns(deepElementFromPoint(step.doc, x, y), step.frame)) return null;
            }
            const view = frames.at(-1).doc.defaultView;
            return { x, y, depth: frames.length - 1, atTop: view === view.top };
          }`;
        for (;;) {
          frameTree ??= (await controller.sendCommand(ownerTarget, 'Page.getFrameTree'))?.frameTree;
          id ||= frameTree?.frame?.id;
          const frames = flattenFrameTree(frameTree);
          for (let i = 0; i < depth; i++) id = frames.find((frame) => frame.id === id)?.parentId;
          let parentId = frames.find((frame) => frame.id === id)?.parentId;
          if (ownerTarget.sessionId && frameTree?.frame?.id && id === frameTree.frame.id) {
            const parentSessionId = controller.frameSessionsFor(target).get(ownerTarget.sessionId)?.parentSessionId;
            ownerTarget = parentSessionId ? childTarget(target, parentSessionId) : target;
            frameTree = undefined;
            if (!parentId) {
              frameTree = (await controller.sendCommand(ownerTarget, 'Page.getFrameTree'))?.frameTree;
              parentId = flattenFrameTree(frameTree).find((frame) => frame.id === id)?.parentId;
            }
          }
          if (!parentId) return { ok: false, reason: 'frame_coordinates_unavailable' };
          const owner = await controller.sendCommand(ownerTarget, 'DOM.getFrameOwner', { frameId: id });
          if (!owner?.backendNodeId) return { ok: false, reason: 'frame_coordinates_unavailable' };
          const scope = await controller.scopeFor(ownerTarget, { frameId: parentId, allowMainWorld: false });
          const { object } = await controller.sendCommand(ownerTarget, 'DOM.resolveNode', {
            backendNodeId: owner.backendNodeId, executionContextId: scope.contextId,
          });
          if (!object?.objectId) return { ok: false, reason: 'frame_coordinates_unavailable' };
          let projection;
          try {
            const response = await controller.sendCommand(ownerTarget, 'Runtime.callFunctionOn', {
              objectId: object.objectId, functionDeclaration, arguments: [{ value: x }, { value: y }], returnByValue: true,
            });
            projection = response?.result?.value;
          } finally {
            await ignoreErrorAsync(() => controller.sendCommand(ownerTarget, 'Runtime.releaseObject', { objectId: object.objectId }));
          }
          if (!projection) return { ok: false, reason: 'covered' };
          ({ x, y, depth } = projection);
          if (projection.atTop) break;
          id = parentId;
        }
        if (inputTarget !== target) ({ x, y } = hit);
      }
      await controller.sendCommand(inputTarget, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      return result;
    } catch (err) {
      return handleContextLostError(err);
    }
  });
}
