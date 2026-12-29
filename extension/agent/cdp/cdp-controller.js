import * as frameGeometry from './cdp-frame-geometry.js';
import * as mcpPolicy from './cdp-mcp-policy.js';
import * as input from './cdp-input.js';
import * as fileUpload from './cdp-upload.js';
import * as readWait from './cdp-read-wait.js';
import { PAGE_FINGERPRINT_SCRIPT, getPageFingerprintScript } from '../snapshot/page-fingerprint.js';
import { CdpSessionManager, FRAME_READ_TIMEOUT_MS, childTarget, frameUrlKey, isFrameTargetType, logIgnored, webOriginOf } from './cdp-session-manager.js';
import { ignoreError, ignoreErrorAsync } from '../../shared/ignore-error.js';
import { CUSTOM_GRID_ROLES, CUSTOM_INTERACTIVE_ROLES, FRAME_TEXT_LIMIT, MAX_FRAME_PROBES, PDF_VIEWER_NOTE, SRCDOC_FRAME_LABEL, collectCustomElements, customRoleCountExpression, customRolePagePrelude, describedCustomRole, formatUnreadFrameLabels, frameTextBlock, freezeSnapshotTree, getSnapshotScript, isNonEmptyFrameDoc, labelHelpersSource, redactFrameLabel } from '../snapshot/dom-snapshot.js';
import { buildClearRefsScript, buildPageScript, buildSiteToolScript } from '../page-scripts/control.js';
import { MAX_CHILD_FRAMES, flattenFrameTree } from './cdp-frame-geometry.js';
import { capTextOnce, clampInt, javascriptResultCap, redactNetUrl } from '../page-tools.js';
import { isContextLostError } from './cdp-operation-utils.js';
import { findUploadAcceptMismatch, isAbsolutePath, isUploadPathAllowed, scrubSecretText, scrubSnapshotOutput } from './cdp-upload-utils.js';
import { readableFrameUrl, unreadFrameNotes } from './cdp-read-wait.js';
import { findRefSource, sanitizeRef } from '../page-scripts/shared.js';
import { saveDownload, savePdf } from './cdp-download.js';
import { formatExtractedTable } from './cdp-formatters.js';
import { dispatchKeyPress, keyDescriptor, modifierBits, splitKeyCombo } from './cdp-key-utils.js';
import { summarizeCaptchas } from '../captcha/captcha-detection.js';

export { hiddenSettleDelayMs } from './cdp-read-wait.js';
export { MAX_CHILD_FRAMES } from './cdp-frame-geometry.js';
export { flattenFrameTree } from './cdp-frame-geometry.js';
export { networkIsQuiet } from './cdp-read-wait.js';

function evaluationError(details, fallback) {
  const detail = details ? JSON.stringify(details) : '';
  return new Error(detail ? `${fallback}: ${detail}` : fallback);
}

function customRoleSignature(matches) {
  return matches
    .filter((item) => item.role && item.backendDOMNodeId)
    .map((item) => `${item.backendDOMNodeId}:${item.role}`)
    .sort()
    .join('\n');
}

function snapshotRecentLogs(rows) {
  return rows.slice(-20).map((row) => (row && typeof row === 'object' ? { ...row } : row));
}

const UPLOAD_DIRECTORY_WAIT_MS = 30000;

const REF_CLEANUP_TIMEOUT_MS = 1000;

const PAGE_FINGERPRINT_EXTERNAL_SCRIPT = getPageFingerprintScript({ externalFrames: true });

export const MAX_FRAME_CONCURRENCY = 4;

export const CUSTOM_ROLE_ELEMENT_LIMIT = 16;

function frameListed(frameUrl, pageUrl, hints) {
  if (!frameUrl || !hints?.length) return false;
  const want = frameUrlKey(frameUrl);
  for (const hint of hints) {
    if (!hint || hint === 'cross-origin-frame') continue;
    if (hint === frameUrl) return true;
    const abs = ignoreError(() => new URL(hint, pageUrl || frameUrl).href, null);
    if (abs && (abs === frameUrl || frameUrlKey(abs) === want)) return true;
    if (frameUrlKey(hint) === want) return true;
  }
  return false;
}

export function shouldReadChildFrame(frameUrl, pageUrl, blockedHints) {
  if (!frameUrl || frameUrl === 'about:blank') return false;
  if (frameUrl === SRCDOC_FRAME_LABEL) return frameListed(frameUrl, pageUrl, blockedHints);
  const crossOrigin = ignoreError(() => new URL(frameUrl).origin !== new URL(pageUrl).origin, true);
  if (crossOrigin) return true;
  return frameListed(frameUrl, pageUrl, blockedHints);
}

function blankFrameNonEmptyExpression() {
  return `((${isNonEmptyFrameDoc.toString()})(document))`;
}

function settleBeforeDeadline(task, deadline) {
  let timer;
  return Promise.race([
    Promise.resolve(task).then((value) => ({ completed: true, value })),
    new Promise((resolve) => {
      const check = () => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) resolve({ completed: false });
        else timer = setTimeout(check, remaining);
      };
      check();
    }),
  ]).finally(() => clearTimeout(timer));
}

async function runLimited(items, limit, fn) {
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      const index = next;
      const item = items[index];
      next += 1;
      try {
        await fn(item, index);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

function compareKeyTuples(a, b) {
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const left = a[index] ?? '';
    const right = b[index] ?? '';
    if (left !== right) return left < right ? -1 : 1;
  }
  return 0;
}

function createCommandLimiter(limit) {
  let active = 0;
  const waiting = [];
  return {
    async run(task) {
      if (active >= limit) await new Promise((resolve) => waiting.push(resolve));
      else active += 1;
      try {
        return await task();
      } finally {
        const next = waiting.shift();
        if (next) next();
        else active -= 1;
      }
    },
  };
}

export { PAGE_FINGERPRINT_SCRIPT, redactFrameLabel, redactNetUrl };
export { formatExtractedTable };
export { formatConsoleRow, formatNetworkRow } from './cdp-formatters.js';
export { FRAME_READ_TIMEOUT_MS, requestBlocksSettle } from './cdp-session-manager.js';
export { dispatchKeyPress, keyDescriptor, modifierBits, splitKeyCombo };
export { findUploadAcceptMismatch, isAbsolutePath, isUploadPathAllowed, scrubSecretText, scrubSnapshotOutput };
export class CdpController extends CdpSessionManager {
  constructor() {
    super();
    this.uploadDirectoryWaitMs = UPLOAD_DIRECTORY_WAIT_MS;
    this.panelShotTimeoutMs = 4000;
    this.panelShotTimeouts = 0;
    this.resetSessionState();
  }

  resetSessionState() {
    super.resetSessionState();
    this.frameRefSlots = new Map();
    this.frameRefSeq = 0;
    this.invalidateSnapshot();
    this.modelShots = new Map();
  }

  invalidateSnapshot(tabId) {
    if (tabId !== undefined) {
      for (const key of this.frameRefSlots?.keys() || []) {
        if (key.startsWith(`${tabId}:`)) this.frameRefSlots.delete(key);
      }
    }
    this.cachedFingerprint = '';
    this.cachedSnapshot = null;
  }

  beginSession(tabId, options = undefined) {
    this.panelShotTimeouts = 0;
    return super.beginSession(tabId, options);
  }

  async clearRefs(target) {
    const expression = buildClearRefsScript();
    const sameProcessFrames = async () => {
      let cleaned = false;
      const tree = await ignoreErrorAsync(() => this.sendCommand(target, 'Page.getFrameTree', {}), null);
      const frames = flattenFrameTree(tree?.frameTree);
      if (frames.length) {
        await Promise.all(frames.map((frame) => ignoreErrorAsync(async () => {
          const world = await this.sendCommand(target, 'Page.createIsolatedWorld', { frameId: frame.id, worldName: 'agy-browser-use' });
          if (world?.executionContextId) {
            cleaned = true;
            await this.evaluate(target, expression, { contextId: world.executionContextId });
          }
        })));
      }
      if (!cleaned) {
        await ignoreErrorAsync(() => this.evaluate(target, expression));
      }
    };
    const clears = [
      ignoreErrorAsync(sameProcessFrames),
      ...[...(this.childSessions?.values() || [])]
        .filter((child) => isFrameTargetType(child.type))
        .map((child) => ignoreErrorAsync(() => (
          this.evaluate({ tabId: target.tabId, sessionId: child.sessionId }, expression)
        ))),
    ];
    let timer;
    const expired = new Promise((resolve) => { timer = setTimeout(resolve, REF_CLEANUP_TIMEOUT_MS); });
    await Promise.race([Promise.all(clears), expired]);
    clearTimeout(timer);
  }

  async evaluate(target, expression, { userGesture = false, contextId, timeoutMs = this.commandTimeoutMs, deadline, signal, commandLimiter } = {}) {
    const params = {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture,
    };
    if (contextId) params.contextId = contextId;
    const result = await this.sendCommand(target, 'Runtime.evaluate', params, timeoutMs, { deadline, signal, commandLimiter });
    if (result?.exceptionDetails) {
      const error = new Error('CDP evaluation error: ' + this.secretVault.redact(JSON.stringify(result.exceptionDetails)));
      error.isEvaluationError = true;
      throw error;
    }
    return result?.result?.value;
  }

  async capturePanelShot(tabId) {
    return frameGeometry.capturePanelShot(this, tabId);
  }

  clearModelShot(tabId) {
    return frameGeometry.clearModelShot(this, tabId);
  }

  getModelShotInfo(tabId) {
    return frameGeometry.getModelShotInfo(this, tabId);
  }

  modelPointToCss(tabId, x, y) {
    return frameGeometry.modelPointToCss(this, tabId, x, y);
  }

  async captureModelShot(tabId) {
    return frameGeometry.captureModelShot(this, tabId);
  }


  async frameOffset(target, frameId) {
    return frameGeometry.frameOffset(this, target, frameId);
  }

  async localFrameContext(target, frameId, commandOptions = undefined) {
    return frameGeometry.localFrameContext(this, target, frameId, commandOptions);
  }

  frameContext(target, frameId, frameParents, contexts, commandOptions = undefined) {
    return frameGeometry.frameContext(this, target, frameId, frameParents, contexts, commandOptions);
  }

  frameRefBase(tabId, meta, blockIndex = undefined) {
    return frameGeometry.frameRefBase(this, tabId, meta, blockIndex);
  }

  absorbFrameElements(snapshot, inner, offset, meta) {
    return frameGeometry.absorbFrameElements(snapshot, inner, offset, meta);
  }

  async eachChildFrame(target, options = {}, visit) {
    const {
      filter = () => true,
      admit,
      probeBlanks = false,
      skipBlankVisit = false,
      concurrency: requestedConcurrency,
      timeoutMs = 0,
      deadline,
      signal,
      commandOptions: sharedCommandOptions,
    } = options;
    const commandOptions = sharedCommandOptions || { deadline, signal };
    commandOptions.deadline ??= deadline ?? Date.now() + (timeoutMs || FRAME_READ_TIMEOUT_MS);
    const operationDeadline = commandOptions.deadline;
    const concurrency = clampInt(requestedConcurrency, 1, MAX_CHILD_FRAMES, MAX_FRAME_CONCURRENCY);

    let tree = null;
    try {
      const treeResult = await settleBeforeDeadline(
        this.sendCommand(target, 'Page.getFrameTree', {}, this.commandTimeoutMs, commandOptions),
        operationDeadline,
      );
      if (treeResult.completed) tree = treeResult.value;
      else commandOptions.deadline = Math.min(commandOptions.deadline, Date.now());
    } catch (err) {
      if (commandOptions.signal?.aborted) throw err;
      if (err?.isDeadlineExceeded || err?.isCommandTimeout) {
        commandOptions.deadline = Math.min(commandOptions.deadline, Date.now());
      }
      tree = null;
    }
    const frameParents = new Map();
    const rememberParents = (node, parentId = '') => {
      if (!node?.frame) return;
      frameParents.set(node.frame.id, node.frame.parentId || parentId);
      for (const child of node.childFrames || []) rememberParents(child, node.frame.id);
    };
    rememberParents(tree?.frameTree);
    const rawCandidates = flattenFrameTree(tree?.frameTree).slice(1).map((frame) => ({
      type: 'frame',
      target,
      frame,
      frameUrl: frame.url || '',
    }));
    const rootId = tree?.frameTree?.frame?.id;
    const sessionRoots = new Map();
    for (const child of this.frameSessionsFor(target)?.values() || []) {
      if (child.type !== 'iframe') continue;
      rawCandidates.push({ type: 'childSession', child, frameUrl: child.url || '' });
    }
    const isBlankCandidate = (cand) => !cand.frameUrl || cand.frameUrl === 'about:blank';
    rawCandidates.sort((a, b) => Number(isBlankCandidate(a)) - Number(isBlankCandidate(b)));
    let blankOrder = 0;
    const ensureBlankOrder = (cand) => {
      if (!cand.blankOrder && isBlankCandidate(cand)) {
        blankOrder += 1;
        cand.blankOrder = blankOrder;
      }
    };
    for (const cand of rawCandidates) {
      ensureBlankOrder(cand);
    }

    const labelOf = (cand) => {
      if (cand.blankOrder && (cand.frameUrl === 'about:blank' || (!cand.frameUrl && cand.type === 'frame'))) {
        return `about:blank #${cand.blankOrder}`;
      }
      return cand.frameUrl || cand.frame?.id || cand.child?.sessionId || 'frame';
    };

    const childScope = (sessionId) => ({ target: childTarget(target, sessionId), contextId: undefined, commandOptions });

    const resolveScope = async (cand) => {
      if (cand.type === 'childSession') {
        const scope = childScope(cand.child.sessionId);
        const localTree = cand.localTree || await this.childFrameTree(scope.target, commandOptions, timeoutMs);
        const mainFrame = localTree?.frame;
        if (!mainFrame && unknownChildUrl(cand)) throw new Error('frame URL unavailable');
        if (mainFrame?.url) cand.frameUrl = cand.child.url = mainFrame.url;
        ensureBlankOrder(cand);
        if (mainFrame?.id) {
          cand.localTree = localTree;
          sessionRoots.set(cand.child.sessionId, mainFrame);
        } else {
          treeFailures.add(labelOf(cand));
        }
        return {
          scope,
          meta: { frameId: '', ownerFrameId: mainFrame?.id || '', sessionId: cand.child.sessionId, url: cand.frameUrl, origin: mainFrame?.securityOrigin || '', label: labelOf(cand) },
        };
      }
      try {
        const world = await this.sendCommand(cand.target, 'Page.createIsolatedWorld', {
          frameId: cand.frame.id,
          worldName: 'agy-browser-use',
        }, this.commandTimeoutMs, commandOptions);
        const contextId = world?.executionContextId;
        if (!contextId) throw new Error('no frame context');
        return {
          scope: { target: cand.target, contextId, commandOptions },
          meta: { frameId: cand.frame.id, sessionId: cand.target.sessionId || '', url: cand.frameUrl, origin: cand.frame.securityOrigin || '', label: labelOf(cand) },
        };
      } catch (err) {
        if (err?.isDeadlineExceeded || err?.isCommandTimeout || err?.isAborted) throw err;
        throw new Error('frame not readable');
      }
    };

    const unknownChildUrl = (cand) => cand.type === 'childSession' && (!cand.frameUrl || cand.frameUrl === 'about:blank');
    const matchesCandidate = (cand) => filter(cand.frameUrl, cand.child?.sessionId ?? cand.target?.sessionId)
      || (probeBlanks && isBlankCandidate(cand));

    const readCandidate = async (cand, { probeOnly = false } = {}) => {
      const read = async () => {
        const wasUnknown = unknownChildUrl(cand);
        if (admit) {
          const admitted = await admit(cand, frameParents, rootId);
          if (admitted === false) return { skipped: true };
          if (admitted === null) return { ok: false, unread: labelOf(cand), transient: false };
        }
        const { scope, meta } = await resolveScope(cand);
        if (cand.type === 'childSession' && !matchesCandidate(cand)) return { skipped: true };
        if (cand.type === 'childSession' && meta.ownerFrameId) sessionFrames.add(meta.ownerFrameId);
        const frameId = meta.ownerFrameId || meta.frameId;
        if (frameId && readingFrames.has(frameId)) return { skipped: true };
        if (frameId) readingFrames.add(frameId);
        const isBlank = isBlankCandidate(cand);
        if (isBlank) {
          if (wasUnknown) {
            if (blankEvaluatedCount >= MAX_FRAME_PROBES) return { ok: false, uncertainBlank: true };
            blankEvaluatedCount += 1;
            probeOnly = blankSuccessCount >= MAX_CHILD_FRAMES;
          }
          const nonEmpty = await this.evaluate(scope.target, blankFrameNonEmptyExpression(), {
            contextId: scope.contextId,
            ...commandOptions,
          });
          if (!nonEmpty) return { skipped: true, emptyBlank: true };
          if (skipBlankVisit && await this.evaluate(scope.target, 'Boolean(window.frameElement)', { contextId: scope.contextId, ...commandOptions })) return { skipped: true };
          if (probeOnly) return { ok: false, unread: labelOf(cand), transient: false, capSkipped: true };
        }
        const value = await visit(scope, meta, commandOptions, frameParents);
        return { ok: true, value, scope, meta, isBlank };
      };
      try {
        return await read();
      } catch (err) {
        if (commandOptions.signal?.aborted) throw err;
        if (err?.isCommandTimeout || err?.isDeadlineExceeded) {
          commandOptions.deadline = Math.min(commandOptions.deadline, Date.now());
          stopped = true;
        }
        if (probeBlanks && skipBlankVisit && isBlankCandidate(cand)) {
          return { ok: false, uncertainBlank: true };
        }
        return { ok: false, unread: labelOf(cand), transient: err?.message !== 'frame not readable' };
      }
    };

    const treeFailures = new Set();
    const readingFrames = new Set();
    const sessionFrames = new Set();
    const outcomes = new Map();
    const filterSkipped = [];
    let pendingIndices = null;
    let pendingCursor = 0;
    let nextIndex = 0;
    let realSuccessCount = 0;
    let blankSuccessCount = 0;
    let blankEvaluatedCount = 0;
    let stopped = false;

    const nextCandidateIndex = () => {
      if (pendingIndices) {
        if (pendingCursor < pendingIndices.length) {
          const index = pendingIndices[pendingCursor];
          pendingCursor += 1;
          return index;
        }
        return -1;
      }
      if (nextIndex < rawCandidates.length) {
        const index = nextIndex;
        nextIndex += 1;
        return index;
      }
      return -1;
    };

    const pickNext = () => {
      if (stopped || commandOptions.signal?.aborted || Date.now() >= commandOptions.deadline) {
        stopped = true;
        return null;
      }
      while (true) {
        const index = nextCandidateIndex();
        if (index < 0) return null;
        const cand = rawCandidates[index];
        if (!unknownChildUrl(cand) && !matchesCandidate(cand)) {
          if (!pendingIndices) filterSkipped.push(index);
          continue;
        }
        if (cand.type === 'frame' && readingFrames.has(cand.frame.id)) continue;
        if (!unknownChildUrl(cand) && isBlankCandidate(cand) && matchesCandidate(cand)) {
          if (blankEvaluatedCount >= MAX_FRAME_PROBES) continue;
          blankEvaluatedCount += 1;
          return { index, probeOnly: blankSuccessCount >= MAX_CHILD_FRAMES };
        }
        if (realSuccessCount >= MAX_CHILD_FRAMES) {
          continue;
        }
        return { index, probeOnly: false };
      }
    };

    const worker = async () => {
      while (!stopped) {
        const next = pickNext();
        if (!next) return;
        const outcome = await readCandidate(rawCandidates[next.index], { probeOnly: next.probeOnly });
        outcomes.set(next.index, outcome);
        if (!outcome.ok) continue;
        if (outcome.isBlank) blankSuccessCount += 1;
        else realSuccessCount += 1;
        if (outcome.value === true) stopped = true;
      }
    };
    const runWorkers = async () => {
      const remaining = pendingIndices ? pendingIndices.length - pendingCursor : rawCandidates.length - nextIndex;
      if (remaining <= 0) return;
      const result = await settleBeforeDeadline(Promise.all(Array.from({
        length: Math.min(concurrency, remaining),
      }, worker)), operationDeadline);
      if (!result.completed) {
        commandOptions.deadline = Math.min(commandOptions.deadline, Date.now());
        stopped = true;
      }
    };
    await runWorkers();
    const initialCount = rawCandidates.length;
    for (let index = 0; index < initialCount; index += 1) {
      const cand = rawCandidates[index];
      if (!cand.localTree) continue;
      const frame = cand.localTree.frame;
      rememberParents(cand.localTree, frameParents.get(frame.id));
      const nestedTarget = childScope(cand.child.sessionId).target;
      for (const nestedFrame of flattenFrameTree(cand.localTree).slice(1)) {
        const nested = { type: 'frame', target: nestedTarget, frame: nestedFrame, frameUrl: nestedFrame.url || '' };
        ensureBlankOrder(nested);
        rawCandidates.push(nested);
      }
    }
    for (let index = 0; index < initialCount; index += 1) {
      const cand = rawCandidates[index];
      const frame = cand.localTree?.frame;
      if (frame && !frameParents.get(frame.id)) {
        const parentId = sessionRoots.get(cand.child.parentSessionId)?.id || rootId;
        if (parentId && parentId !== frame.id) frameParents.set(frame.id, parentId);
      }
    }
    if (!stopped && nextIndex < rawCandidates.length) await runWorkers();
    while (!stopped && filterSkipped.length) {
      const retry = [];
      const stillSkipped = [];
      for (const index of filterSkipped) {
        const cand = rawCandidates[index];
        if (cand.type === 'frame' && readingFrames.has(cand.frame.id)) continue;
        if (matchesCandidate(cand)) retry.push(index);
        else stillSkipped.push(index);
      }
      filterSkipped.length = 0;
      filterSkipped.push(...stillSkipped);
      if (!retry.length) break;
      pendingIndices = retry;
      pendingCursor = 0;
      await runWorkers();
      pendingIndices = null;
    }

    const unread = [...treeFailures];
    const capSkipped = [];
    const results = [];
    let hasReadFailure = treeFailures.size > 0 || commandOptions.deadline <= Date.now();
    let realCount = 0;
    let blankCount = 0;
    let uncertainBlankCount = 0;
    let halt = false;
    for (let index = 0; index < rawCandidates.length; index += 1) {
      const outcome = outcomes.get(index);
      if (!outcome || outcome.skipped) continue;
      if (halt) continue;
      const cand = rawCandidates[index];
      if (!outcome.ok) {
        if (cand.type === 'frame' && sessionFrames.has(cand.frame.id)) continue;
        if (outcome.uncertainBlank) {
          uncertainBlankCount += 1;
          continue;
        }
        if (outcome.transient) hasReadFailure = true;
        unread.push(outcome.unread);
        if (outcome.capSkipped) capSkipped.push(outcome.unread);
        continue;
      }
      if (outcome.isBlank) {
        if (blankCount >= MAX_CHILD_FRAMES) {
          const label = labelOf(cand);
          unread.push(label);
          capSkipped.push(label);
          continue;
        }
        blankCount += 1;
      } else {
        if (realCount >= MAX_CHILD_FRAMES) {
          const label = labelOf(cand);
          unread.push(label);
          capSkipped.push(label);
          continue;
        }
        realCount += 1;
      }
      results.push(outcome);
      if (outcome.value === true) halt = true;
    }
    if (!halt) {
      for (let index = 0; index < rawCandidates.length; index += 1) {
        if (outcomes.has(index)) continue;
        const cand = rawCandidates[index];
        if (!unknownChildUrl(cand) && !matchesCandidate(cand)) continue;
        if (cand.type === 'frame' && sessionFrames.has(cand.frame.id)) continue;
        if (isBlankCandidate(cand) && matchesCandidate(cand)) {
          uncertainBlankCount += 1;
          continue;
        }
        const label = labelOf(cand);
        unread.push(label);
        capSkipped.push(label);
      }
    }

    return { visited: results.length, unread, capSkipped, uncertainBlankCount, hasReadFailure, results, frameParents, frameTreeUnavailable: !tree?.frameTree?.frame?.id };
  }

  async childFrameTree(target, commandOptions = {}, timeoutMs) {
    try {
      const tree = await this.sendCommand(target, 'Page.getFrameTree', {}, timeoutMs || this.commandTimeoutMs, commandOptions);
      return tree?.frameTree || null;
    } catch (err) {
      if (err?.isDeadlineExceeded || err?.isCommandTimeout || err?.isAborted) throw err;
      return null;
    }
  }

  appendFrameText(snapshot, url, text, documentSources) {
    const body = capTextOnce(String(text || ''), FRAME_TEXT_LIMIT).trim();
    if (!body) return;
    const block = frameTextBlock(url, body);
    if (!Array.isArray(snapshot.visibleTextParts)) {
      snapshot.visibleTextParts = [{
        url: snapshot.url,
        text: snapshot.visibleText,
        documentSources: Array.isArray(snapshot.documentSources) ? snapshot.documentSources : [],
      }];
    }
    snapshot.visibleTextParts.push({ url, text: block, documentSources });
    snapshot.visibleText = [snapshot.visibleText, block].filter(Boolean).join('\n');
  }


  async discoverCustomRoles(scope) {
    let count;
    try {
      count = await this.frameEvaluate(scope, customRoleCountExpression(), { contextId: scope.contextId });
    } catch (err) {
      if (err?.isDialogOpened || isContextLostError(err)) throw err;
      return { signature: null, matches: [] };
    }
    if (typeof count !== 'number' || count < 1) return { signature: '', matches: [] };
    try {
      return count <= CUSTOM_ROLE_ELEMENT_LIMIT
        ? await this.partialCustomRoles(scope)
        : await this.queriedCustomRoles(scope);
    } catch (err) {
      if (err?.isDialogOpened || isContextLostError(err)) throw err;
      return { signature: null, matches: [] };
    }
  }

  async partialCustomRoles(scope) {
    return this.withObjectGroup(scope, 'agy-custom-element-roles', async (objectGroup) => {
      let incomplete = false;
      const objectId = await this.evaluateRemoteObject(
        scope,
        `(() => { ${customRolePagePrelude()} return (${collectCustomElements.toString()})(); })()`,
        objectGroup,
        'Custom element discovery failed',
      );
      if (!objectId) return { signature: '', matches: [] };
      const elements = await this.indexedObjectProperties(scope, objectId);
      if (!elements.length) return { signature: '', matches: [] };
      const raw = [];
      const backendIds = [];
      await runLimited(elements, MAX_FRAME_CONCURRENCY, async (property) => {
        const index = Number(property.name);
        try {
          const tree = await this.frameCommand(scope, 'Accessibility.getPartialAXTree', {
            objectId: property.value.objectId,
            fetchRelatives: false,
          });
          const node = tree?.nodes?.[0];
          raw[index] = node && !node.ignored ? node.role?.value || '' : '';
          backendIds[index] = node?.backendDOMNodeId || 0;
        } catch (err) {
          if (err?.isDialogOpened || isContextLostError(err)) throw err;
          incomplete = true;
          raw[index] = '';
          backendIds[index] = 0;
        }
      });
      const filtered = await this.frameCommand(scope, 'Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function(rawRoles) {
          ${customRolePagePrelude()}
          return this.map((el, index) => acceptedCustomRole(rawRoles[index], (attribute) => el.hasAttribute(attribute)));
        }`,
        arguments: [{ value: raw }],
        returnByValue: true,
      });
      if (filtered?.exceptionDetails) throw evaluationError(filtered.exceptionDetails, 'Custom element role filter failed');
      const roles = filtered?.result?.value || [];
      const matches = [];
      for (let index = 0; index < roles.length; index += 1) {
        if (!roles[index] || !backendIds[index]) {
          if (raw[index] && !backendIds[index]) incomplete = true;
          continue;
        }
        matches.push({ backendDOMNodeId: backendIds[index], role: roles[index] });
      }
      return { signature: incomplete ? null : customRoleSignature(matches), matches };
    });
  }

  async customRoleDocumentIds(scope) {
    return this.withObjectGroup(scope, 'agy-custom-element-docs', async (objectGroup) => {
      const ids = [];
      if (!scope.contextId) {
        const root = await this.frameCommand(scope, 'DOM.getDocument', { depth: 0 });
        if (root?.root?.nodeId) ids.push(root.root.nodeId);
      }
      const objectId = await this.evaluateRemoteObject(
        scope,
        `(() => {
          const docs = ${scope.contextId ? '[document]' : '[]'};
          const roots = [document];
          for (let index = 0; index < roots.length; index += 1) {
            let nodes = [];
            try { nodes = [...roots[index].querySelectorAll('*')]; } catch (e) { nodes = []; }
            for (const el of nodes) {
              if (el.shadowRoot) roots.push(el.shadowRoot);
              if (el.localName === 'iframe' || el.localName === 'frame') {
                try {
                  if (el.contentDocument) {
                    docs.push(el.contentDocument);
                    roots.push(el.contentDocument);
                  }
                } catch (e) {}
              }
            }
          }
          return docs;
        })()`,
        objectGroup,
        'Frame document discovery failed',
      );
      if (!objectId) return ids;
      const docs = await this.indexedObjectProperties(scope, objectId);
      for (const property of docs) {
        const requested = await this.frameCommand(scope, 'DOM.requestNode', { objectId: property.value.objectId });
        if (requested?.nodeId) ids.push(requested.nodeId);
      }
      return ids;
    });
  }

  async queriedCustomRoles(scope) {
    const documents = await this.customRoleDocumentIds(scope);
    if (!documents.length) return this.partialCustomRoles(scope);
    const jobs = [];
    for (const nodeId of documents) {
      for (const role of [...CUSTOM_INTERACTIVE_ROLES, ...CUSTOM_GRID_ROLES]) jobs.push({ nodeId, role });
    }
    const found = new Map();
    let incomplete = false;
    await runLimited(jobs, MAX_FRAME_CONCURRENCY, async (job) => {
      try {
        const tree = await this.frameCommand(scope, 'Accessibility.queryAXTree', {
          nodeId: job.nodeId,
          role: job.role,
        });
        for (const node of tree?.nodes || []) {
          if (node.ignored || !node.backendDOMNodeId || found.has(node.backendDOMNodeId)) continue;
          found.set(node.backendDOMNodeId, node.role?.value || job.role);
        }
      } catch (err) {
        if (err?.isDialogOpened || isContextLostError(err)) throw err;
        incomplete = true;
      }
    });
    const matches = [];
    await runLimited([...found.entries()], MAX_FRAME_CONCURRENCY, async ([backendDOMNodeId, axRole]) => {
      try {
        const described = await this.frameCommand(scope, 'DOM.describeNode', { backendNodeId: backendDOMNodeId });
        const role = describedCustomRole(described?.node, axRole);
        if (role) matches.push({ backendDOMNodeId, role });
      } catch (err) {
        if (err?.isDialogOpened || isContextLostError(err)) throw err;
        incomplete = true;
      }
    });
    return { signature: incomplete ? null : customRoleSignature(matches), matches };
  }

  async snapshotWithMatches(scope, options, matches) {
    const active = matches.filter((item) => item.role && item.backendDOMNodeId);
    if (!active.length) {
      return await this.frameEvaluate(scope, getSnapshotScript(options), { contextId: scope.contextId });
    }
    return this.withObjectGroup(scope, 'agy-custom-element-roles', async (objectGroup) => {
      const resolvedEntries = new Array(active.length);
      let incomplete = false;
      await runLimited(active, MAX_FRAME_CONCURRENCY, async (item, index) => {
        try {
          const resolved = await this.frameCommand(scope, 'DOM.resolveNode', {
            backendNodeId: item.backendDOMNodeId,
            objectGroup,
            ...(scope.contextId ? { executionContextId: scope.contextId } : {}),
          });
          if (!resolved?.object?.objectId) {
            incomplete = true;
            return;
          }
          resolvedEntries[index] = {
            node: { objectId: resolved.object.objectId },
            role: item.role,
          };
        } catch (err) {
          if (err?.isDialogOpened || isContextLostError(err)) throw err;
          incomplete = true;
        }
      });
      const nodes = [];
      const roles = [];
      for (const entry of resolvedEntries) {
        if (!entry) continue;
        nodes.push(entry.node);
        roles.push(entry.role);
      }
      if (!nodes.length) {
        const value = await this.frameEvaluate(scope, getSnapshotScript(options), { contextId: scope.contextId });
        if (value && incomplete) value.customRoleIncomplete = true;
        return value;
      }
      const holderObjectId = await this.evaluateRemoteObject(
        scope,
        '[]',
        objectGroup,
        'Custom element snapshot failed',
      );
      if (!holderObjectId) throw evaluationError(null, 'Custom element snapshot failed');
      const result = await this.frameCommand(scope, 'Runtime.callFunctionOn', {
        objectId: holderObjectId,
        functionDeclaration: [
          'function(roleNames, ...nodes) {',
          'const customRoles = new WeakMap(nodes.map((el, index) => [el, roleNames[index] || ""]));',
          'return (' + getSnapshotScript({ ...options, customRoleSource: 'customRoles' }) + ');',
          '}',
        ].join('\n'),
        arguments: [{ value: roles }, ...nodes],
        returnByValue: true,
        awaitPromise: true,
      });
      if (result?.exceptionDetails) throw evaluationError(result.exceptionDetails, 'Custom element snapshot failed');
      const value = result?.result?.value;
      if (value && incomplete) value.customRoleIncomplete = true;
      return value;
    });
  }

  async withObjectGroup(scope, prefix, fn) {
    const objectGroup = `${prefix}-${crypto.randomUUID()}`;
    try {
      return await fn(objectGroup);
    } finally {
      await this.frameCommand(scope, 'Runtime.releaseObjectGroup', { objectGroup }).catch(logIgnored);
    }
  }

  async evaluateRemoteObject(scope, expression, objectGroup, errorMessage) {
    const evaluated = await this.frameCommand(scope, 'Runtime.evaluate', {
      expression,
      returnByValue: false,
      objectGroup,
      ...(scope.contextId ? { contextId: scope.contextId } : {}),
    });
    if (evaluated?.exceptionDetails) throw evaluationError(evaluated.exceptionDetails, errorMessage);
    return evaluated?.result?.objectId;
  }

  async indexedObjectProperties(scope, objectId) {
    const properties = await this.frameCommand(scope, 'Runtime.getProperties', { objectId, ownProperties: true });
    return (properties?.result || []).filter((property) => /^\d+$/.test(property.name) && property.value?.objectId);
  }

  frameCommand(scope, method, params = {}) {
    return this.sendCommand(scope.target, method, params, undefined, scope.commandOptions || {});
  }

  frameEvaluate(scope, expression, options = {}) {
    return this.evaluate(scope.target, expression, { ...options, ...(scope.commandOptions || {}) });
  }

  async frameUrlForScope(scope, options = {}) {
    try {
      return await this.frameEvaluate(scope, 'location.href', { ...options, contextId: scope.contextId }) || '';
    } catch (err) {
      if ((options.deadline !== undefined || options.signal)
        && (err?.isDeadlineExceeded || err?.isCommandTimeout || err?.isAborted || err?.isDialogOpened)) throw err;
      return '';
    }
  }

  async readDomSnapshot(scope, options, known = null) {
    const tabId = scope.target.tabId;
    const hasSecrets = Boolean(this.storedSecretsByTab.get(tabId)?.size);
    let storedSecretValues = [];
    if (scope.contextId && hasSecrets) {
      const frameUrl = options?.frameUrl || scope.url || await this.frameUrlForScope(scope);
      storedSecretValues = this.storedSecretValuesForTab(tabId, frameUrl);
      if (storedSecretValues.length) options = { ...options, storedSecretValues };
    }
    const found = known || await this.discoverCustomRoles(scope);
    const value = !found.matches?.length
      ? await this.frameEvaluate(scope, getSnapshotScript(options), { contextId: scope.contextId })
      : await this.snapshotWithMatches(scope, options, found.matches);
    if (value && found.signature == null) value.customRoleIncomplete = true;
    if (!scope.contextId && hasSecrets && value) {
      const frameUrl = options?.frameUrl || scope.url || value.url || await this.frameUrlForScope(scope);
      storedSecretValues = this.storedSecretValuesForTab(tabId, frameUrl);
    }
    return scrubSnapshotOutput(value, storedSecretValues, Boolean(scope.contextId));
  }

  async readSnapshotFrame(target, job) {
    const commandOptions = job.scope.commandOptions || {};
    if (commandOptions.signal?.aborted || (commandOptions.deadline !== undefined && Date.now() >= commandOptions.deadline)) {
      job.failed = true;
      return;
    }
    const read = async () => {
      if ((job.parent && !job.parent.failed) || job.meta?.url === 'about:srcdoc') {
        const includedByParent = await this.frameEvaluate(job.scope, 'Boolean(window.frameElement)', {
          contextId: job.scope.contextId,
        });
        if (includedByParent) return null;
      }
      if (!job.offset) {
        const ownerFrameId = job.meta.frameId || job.meta.ownerFrameId;
        const context = await this.frameContext(target, ownerFrameId, job.frameParents, job.contexts, commandOptions);
        job.offset = context;
        if (context.clip) job.frameContext = { ...context, viewport: job.viewport };
      }
      return await this.readDomSnapshot(job.scope, {
        stableRefs: true,
        refBase: job.refBases[0],
        refBases: job.refBases,
        frameContext: job.frameContext,
        frameUrl: job.meta?.url || '',
      }, job.knownRoles) || undefined;
    };
    try {
      job.inner = await read();
      if (job.inner === undefined) job.failed = true;
    } catch (err) {
      if ((err?.isCommandTimeout || err?.isDeadlineExceeded) && Number.isFinite(commandOptions.deadline)) {
        commandOptions.deadline = Math.min(commandOptions.deadline, Date.now());
      }
      job.failed = true;
    }
  }

  async collectChildFrames(target, snapshot, frameRoles, { deadline } = {}) {
    if (!Array.isArray(snapshot.visibleTextParts)) {
      snapshot.visibleTextParts = [{
        url: snapshot.url,
        text: snapshot.visibleText,
        documentSources: Array.isArray(snapshot.documentSources) ? snapshot.documentSources : [],
      }];
    }
    const frameDeadline = deadline === undefined
      ? Date.now() + FRAME_READ_TIMEOUT_MS
      : Math.min(deadline, Date.now() + FRAME_READ_TIMEOUT_MS);
    const commandOptions = {
      deadline: frameDeadline,
      commandLimiter: createCommandLimiter(MAX_FRAME_CONCURRENCY),
    };
    const { visited, unread: rawUnread, uncertainBlankCount = 0, hasReadFailure, results, frameParents = new Map(), frameTreeUnavailable, capSkipped = [] } = await this.eachChildFrame(target, {
      filter: (frameUrl, sessionId) => (sessionId && Boolean(frameUrl) && frameUrl !== 'about:blank')
        || shouldReadChildFrame(frameUrl, snapshot.url, snapshot.crossOriginFrames),
      probeBlanks: true,
      skipBlankVisit: true,
      timeoutMs: FRAME_READ_TIMEOUT_MS,
      commandOptions,
    }, async (scope, meta) => ({
      scope,
      meta,
      refBases: [],
      knownRoles: frameRoles?.get(meta.ownerFrameId || meta.frameId || meta.sessionId),
    }));
    const unread = rawUnread.map((label) => redactFrameLabel(label));
    const documentSources = new Map();
    const addDocumentSource = (source) => {
      const url = typeof source?.url === 'string' ? source.url : '';
      const origin = typeof source?.origin === 'string' ? source.origin : '';
      if (url || origin) documentSources.set(`${url}\u0000${origin}`, { url, origin });
    };
    for (const source of snapshot.documentSources || []) addDocumentSource(source);
    const attachIncomplete = this.temporaryFrameSessions.get(target)?.incomplete;
    if (attachIncomplete) unread.push('하위 프레임 연결 미확인');

    const contexts = new Map();
    const jobs = results.map((item) => ({ ...item.value, frameParents, contexts, viewport: snapshot.viewport }));
    const jobsByFrameId = new Map(jobs.map((job) => [job.meta.frameId || job.meta.ownerFrameId, job]));
    for (const job of jobs) {
      job.refBases.push(this.frameRefBase(target.tabId, job.meta, 0));
      if (!job.meta.frameId || !job.meta.sessionId) continue;
      const parent = jobsByFrameId.get(frameParents.get(job.meta.frameId));
      if (parent && parent !== job && parent.meta.sessionId === job.meta.sessionId) job.parent = parent;
    }
    const totalDeadline = deadline === undefined
      ? Date.now() + FRAME_READ_TIMEOUT_MS * 2
      : Math.min(deadline, Date.now() + FRAME_READ_TIMEOUT_MS * 2);
    let batchDeadline = Math.min(Date.now() + FRAME_READ_TIMEOUT_MS, totalDeadline);
    let pending = jobs;
    while (pending.length) {
      if (commandOptions.signal?.aborted || Date.now() >= batchDeadline) {
        for (const job of jobs) {
          if (job.complete) continue;
          job.failed = true;
          job.complete = true;
        }
        break;
      }
      const ready = pending.filter((job) => !job.parent || job.parent.complete);
      if (!ready.length) {
        for (const job of pending) {
          job.failed = true;
          job.complete = true;
        }
        break;
      }
      const batchCommandOptions = { ...commandOptions, deadline: batchDeadline };
      for (const job of ready) {
        job.scope = { ...job.scope, commandOptions: batchCommandOptions };
        const needed = job.inner?.refBlocksRequired || 1;
        while (job.refBases.length < needed) job.refBases.push(this.frameRefBase(target.tabId, job.meta, job.refBases.length));
      }
      const result = await settleBeforeDeadline(runLimited(ready, MAX_FRAME_CONCURRENCY, async (job) => {
        await this.readSnapshotFrame(target, job);
        job.complete = job.failed || !job.inner?.refBlocksRequired;
      }), batchDeadline);
      if (!result.completed) {
        batchCommandOptions.deadline = Math.min(batchCommandOptions.deadline, Date.now());
        let progressed = false;
        for (const job of ready) {
          if (job.complete) continue;
          job.failed = true;
          job.complete = true;
          progressed = true;
        }
        const remaining = pending.filter((job) => !job.complete);
        if (progressed && remaining.length && !commandOptions.signal?.aborted && Date.now() < totalDeadline) {
          batchDeadline = Math.min(Date.now() + FRAME_READ_TIMEOUT_MS, totalDeadline);
          pending = remaining;
          continue;
        }
        for (const job of jobs) {
          if (job.complete) continue;
          job.failed = true;
          job.complete = true;
        }
        break;
      }
      pending = pending.filter((job) => !job.complete);
    }

    for (const job of jobs) {
      if (job.inner?.customRoleIncomplete) snapshot.customRoleIncomplete = true;
      if (job.failed) {
        unread.push(redactFrameLabel(job.meta.label || job.meta.url || job.meta.frameId || job.meta.sessionId || 'frame'));
        continue;
      }
      if (!job.inner) continue;
      if (job.offset?.clippingUnknown) {
        const label = redactFrameLabel(job.meta.label || job.meta.url || job.meta.frameId || job.meta.sessionId || 'frame');
        if (!unread.includes(label)) unread.push(label);
      }
      const innerSources = Array.isArray(job.inner.documentSources) ? job.inner.documentSources : [];
      const frameUrl = typeof job.inner.url === 'string' ? job.inner.url : '';
      const currentSource = innerSources.find((source) => source?.url === frameUrl);
      const frameSource = {
        url: frameUrl,
        origin: currentSource?.origin || webOriginOf(frameUrl),
      };
      for (const source of innerSources) addDocumentSource(source);
      if (frameSource.url && !innerSources.some((source) => source?.url === frameSource.url)) {
        addDocumentSource(frameSource);
      }
      this.absorbFrameElements(snapshot, job.inner, job.offset, { frameId: job.meta.frameId, sessionId: job.meta.sessionId, url: frameSource.url, origin: frameSource.origin, frameContext: job.frameContext });
      this.appendFrameText(snapshot, frameSource.url, job.inner.visibleText, innerSources);
      const frameHidden = Boolean(job.offset?.hostHidden || job.offset?.clip?.collapsed);
      const frameId = typeof job.meta.frameId === 'string' ? job.meta.frameId : '';
      if (frameHidden && frameId) {
        snapshot.hiddenCaptchaFrameIds = [...(snapshot.hiddenCaptchaFrameIds || []), frameId];
      }
      if (Array.isArray(job.inner.captchaWidgets)) {
        const widgets = job.inner.captchaWidgets.map((widget) => {
          if (!widget || typeof widget !== 'object') return widget;
          const next = frameId && !widget.frameId ? { ...widget, frameId } : widget;
          if (!frameHidden) return next;
          return {
            ...next,
            hasToken: null,
            challengeVisible: false,
            verifying: false,
            checkboxChecked: null,
            seen: false,
            refs: [],
            ...(next.ref != null ? { ref: null } : {}),
          };
        });
        snapshot.captchaWidgets = [...(snapshot.captchaWidgets || []), ...widgets];
      }
      const frameUrls = [job.meta.url, frameSource.url].filter(Boolean);
      if (frameHidden) {
        const hiddenUrls = [...frameUrls, ...innerSources.map((source) => source?.url).filter(Boolean)];
        if (hiddenUrls.length) {
          snapshot.hiddenCaptchaFrameUrls = [...(snapshot.hiddenCaptchaFrameUrls || []), ...hiddenUrls];
        }
      } else if (frameUrls.length) {
        snapshot.captchaFrameUrls = [...(snapshot.captchaFrameUrls || []), ...frameUrls];
      }
    }
    snapshot.documentSources = [...documentSources.values()];
    snapshot.documentSourcesComplete = !frameTreeUnavailable && !rawUnread.length && !hasReadFailure
      && !attachIncomplete && !capSkipped.length && !uncertainBlankCount && !jobs.some((job) => job.failed)
      && !(visited === 0 && snapshot.crossOriginFrames?.length);

    if (hasReadFailure || frameTreeUnavailable || attachIncomplete || jobs.some((job) => job.failed)) snapshot.frameReadIncomplete = true;

    if (visited === 0) {
      for (const hint of snapshot.crossOriginFrames || []) {
        const label = redactFrameLabel(hint);
        if (!unread.includes(label)) unread.push(label);
      }
    }
    const notes = [];
    if (unread.length) {
      snapshot.unreadFrames = unread;
      notes.push(`읽지 못한 프레임: ${formatUnreadFrameLabels(unread)}`);
    }
    if (frameTreeUnavailable) notes.push('[프레임 목록을 확인하지 못했습니다.]');
    if (uncertainBlankCount > 0) {
      snapshot.observationIncomplete = true;
      notes.push(...unreadFrameNotes([], uncertainBlankCount));
    }
    if (notes.length) {
      snapshot.overflowNote = [snapshot.overflowNote, ...notes].filter(Boolean).join('\n');
    }
  }

  blockingDialogFields(target) {
    if (!this.dialogBlocksTarget(target)) return { blockingDialog: null, dialogMessage: '', dialogType: '' };
    const reason = this.pendingDialogScopeError(this.currentPendingDialogEntry());
    if (reason) return { blockingDialog: { reason }, dialogMessage: '', dialogType: '' };
    const dialogType = this.pendingDialog.type || 'alert';
    const dialogMessage = this.formatDialogMessage(this.pendingDialog.message);
    const originTabId = this.pendingDialog.tabId;
    const isPopup = originTabId != null && originTabId !== this.session?.tabId;
    const originUrl = isPopup && this.pendingDialog.url
      ? redactNetUrl(this.pendingDialog.url, (text) => this.secretVault.redact(text))
      : '';
    const blockingDialog = isPopup
      ? { type: dialogType, message: dialogMessage, tabId: originTabId, ...(originUrl ? { url: originUrl } : {}) }
      : { type: dialogType, message: dialogMessage };
    return { blockingDialog, dialogMessage, dialogType };
  }

  async dialogSnapshot(tabId, target, discoverSiteTools = true) {
    if (target) this.assertTargetActive(target);
    let url = '';
    let title = '';
    if (typeof chrome !== 'undefined' && chrome.tabs?.get) {
      const tab = await ignoreErrorAsync(() => chrome.tabs.get(tabId), null);
      if (tab?.url) url = tab.url;
      if (tab?.title) title = tab.title;
    }
    if ((!url || !title) && target) {
      await ignoreErrorAsync(async () => {
        let timer = null;
        try {
          const info = await Promise.race([
            this.sendCommand(target, 'Target.getTargetInfo', {}),
            new Promise((_, reject) => { timer = setTimeout(reject, 300); }),
          ]);
          if (info?.targetInfo?.url && !url) url = info.targetInfo.url;
          if (info?.targetInfo?.title && !title) title = info.targetInfo.title;
        } finally {
          clearTimeout(timer);
        }
      });
    }
    url = url || this.cachedSnapshot?.url || '';
    title = title || this.cachedSnapshot?.title || '';
    const dialogFields = this.blockingDialogFields(target);
    if (!dialogFields.blockingDialog) return this.captureSnapshot(tabId, target, discoverSiteTools);
    return freezeSnapshotTree({
      url,
      title,
      visibleText: dialogFields.blockingDialog?.reason
        ? `[JavaScript dialog outside the MCP target scope: ${dialogFields.blockingDialog.reason}]`
        : `[JavaScript dialog open${this.dialogOriginLabel(this.pendingDialog)} (${dialogFields.dialogType}): ${dialogFields.dialogMessage}]`,
      interactiveElements: [],
      documentSources: [{ url: this.pendingDialog?.url || url, origin: webOriginOf(this.pendingDialog?.url || url) }],
      documentSourcesComplete: true,
      overflowNote: '',
      siteTools: [],
      crossOriginFrames: [],
      captchas: [],
      timestamp: Date.now(),
      screenshot: '',
      ...dialogFields,
      consoleLogs: snapshotRecentLogs(this.consoleLogs),
      networkLogs: snapshotRecentLogs(this.networkLogs),
      downloadText: this.downloadDetail(),
    });
  }

  async readMainDocument(tabId) {
    return this.withSession(tabId, async (target) => {
      const revision = this.mainDocumentRevision;
      const result = await this.sendCommand(target, 'Page.getFrameTree', {}, 2000, { allowDuringDialog: true });
      const frame = result?.frameTree?.frame;
      if (!frame?.id || !frame.loaderId || !frame.url || revision !== this.mainDocumentRevision) return null;
      const url = frame.url.includes('#') ? frame.url : frame.url + (frame.urlFragment || '');
      return { id: JSON.stringify([frame.id, frame.loaderId, revision]), loaderId: frame.loaderId, url };
    });
  }
  async frameDocumentSource(tabId, { frameId, sessionId } = {}) {
    if (!frameId && !sessionId) return null;
    try {
      const source = await this.withSession(tabId, async (target) => {
        const scopedResult = await this.scopeStrict(target, { frameId, sessionId });
        if (!scopedResult.ok) return null;
        const source = await this.evaluate(scopedResult.scoped.target, '({ url: String(location.href), origin: String(location.origin) })', {
          contextId: scopedResult.scoped.contextId,
        });
        return source;
      }, { observeFrames: true });
      return source && typeof source.url === 'string' && typeof source.origin === 'string' ? source : null;
    } catch {
      return null;
    }
  }

  async takeSnapshot(tabId, { discoverSiteTools = true } = {}) {
    return this.withSession(tabId, async (target) => {
      try {
        return await this.captureSnapshot(tabId, target, discoverSiteTools);
      } catch (err) {
        if (err?.isDialogOpened) return this.dialogSnapshot(tabId, target, discoverSiteTools);
        throw err;
      }
    }, { observeFrames: true });
  }

  async captureSnapshot(tabId, target, discoverSiteTools = true) {
    if (this.dialogBlocksTarget(target)) {
      return this.dialogSnapshot(tabId, target, discoverSiteTools);
    }

    const started = Date.now();
    const snapshotTimeoutMs = this.snapshotTimeoutMs ?? this.commandTimeoutMs;
    const deadline = started + snapshotTimeoutMs;
    const commandOptions = { deadline };
    let siteToolNames = [];
    if (discoverSiteTools) {
      const siteTools = await this.evaluate(target, buildSiteToolScript('names'), { timeoutMs: 2000, deadline }).catch((error) => {
        console.debug('Site tool discovery failed:', error?.message || error);
        return null;
      });
      if (siteTools?.reason && siteTools.reason !== 'no_site_tools') {
        console.debug('Site tool discovery failed:', siteTools.reason);
      }
      if (siteTools?.ok) siteToolNames = siteTools.names;
    }
    const scoped = { ...(await this.scopeFor(target, commandOptions)), commandOptions };
    let fingerprint = '';
    let pageUrl = '';
    let discovery = null;
    const frameRoles = new Map();
    try {
      const script = PAGE_FINGERPRINT_EXTERNAL_SCRIPT;
      const page = await this.evaluateScoped(target, commandOptions, script, scoped, commandOptions);
      pageUrl = page?.url || '';
      const pageFp = page?.fingerprint;
      const frameSessions = [...(this.frameSessionsFor(target)?.values() || [])].filter((child) => isFrameTargetType(child.type));
      const frameFp = frameSessions.map((child) => child.url || '')
        .sort()
        .join(',');
      const keys = [];
      let complete = Boolean(pageFp);
      if (complete && (page.needsExternalFrames || frameSessions.length)) {
        const externalFrameUrls = [...(page.externalFrameUrls || [])];
        const { visited, unread = [], capSkipped = [], hasReadFailure } = await this.eachChildFrame(target, {
          concurrency: MAX_FRAME_CONCURRENCY,
          timeoutMs: FRAME_READ_TIMEOUT_MS,
          commandOptions: {
            deadline: Math.min(deadline, Date.now() + FRAME_READ_TIMEOUT_MS),
            commandLimiter: createCommandLimiter(MAX_FRAME_CONCURRENCY),
          },
          filter: (frameUrl, sessionId) => (sessionId && readableFrameUrl(frameUrl))
            || shouldReadChildFrame(frameUrl, page.url, externalFrameUrls),
        }, async (scope, meta) => {
          const inner = await this.frameEvaluate(scope, script, { contextId: scope.contextId });
          if (!inner?.fingerprint) complete = false;
          let childSignature = '';
          if (inner?.roleCandidateCount) {
            const childRoles = await this.discoverCustomRoles(scope);
            if (childRoles.signature == null) complete = false;
            else frameRoles.set(meta.ownerFrameId || meta.frameId || meta.sessionId, childRoles);
            childSignature = childRoles.signature || '';
          }
          externalFrameUrls.push(...(inner?.externalFrameUrls || []));
          keys.push([
            meta.frameId,
            meta.sessionId,
            meta.url,
            inner?.fingerprint,
            childSignature,
          ].map((value) => String(value ?? '')));
        });
        const capCounts = new Map();
        for (const item of capSkipped) capCounts.set(item, (capCounts.get(item) || 0) + 1);
        const hasNonCapUnread = unread.some((item) => {
          const remaining = capCounts.get(item) || 0;
          if (remaining > 0) {
            capCounts.set(item, remaining - 1);
            return false;
          }
          return true;
        });
        if (!visited || hasReadFailure || hasNonCapUnread) complete = false;
      }
      if (complete && page?.roleCandidateCount) {
        discovery = await this.discoverCustomRoles(scoped);
        if (discovery.signature == null) complete = false;
      }
      keys.sort(compareKeyTuples);
      fingerprint = complete && !this.temporaryFrameSessions.has(target)
        ? JSON.stringify([tabId, pageFp, frameFp, keys, discovery?.signature || '']) : '';
    } catch (err) {
      if (err?.isDialogOpened || err?.isCommandTimeout || err?.isDeadlineExceeded || err?.isAborted) throw err;
      fingerprint = '';
      discovery = null;
    }
    if (fingerprint && fingerprint === this.cachedFingerprint && this.cachedSnapshot) {
      return freezeSnapshotTree({
        ...this.cachedSnapshot,
        siteTools: siteToolNames,
        consoleLogs: snapshotRecentLogs(this.consoleLogs),
        networkLogs: snapshotRecentLogs(this.networkLogs),
        downloadText: this.downloadDetail(),
        ...this.blockingDialogFields(target),
        screenshot: '',
        snapshotMs: Date.now() - started,
      });
    }

    let snapshot;
    try {
      snapshot = await this.readDomSnapshot(scoped, { stableRefs: true, frameUrl: pageUrl }, discovery) || {};
    } catch (err) {
      if (!scoped.contextId || err?.isDialogOpened || err?.isCommandTimeout || err?.isDeadlineExceeded || err?.isAborted || !isContextLostError(err)) throw err;
      Object.assign(scoped, await this.scopeFor(target, commandOptions), { commandOptions });
      fingerprint = '';
      frameRoles.clear();
      snapshot = await this.readDomSnapshot(scoped, { stableRefs: true }) || {};
    }
    snapshot.interactiveElements = snapshot.interactiveElements || [];
    snapshot.siteTools = siteToolNames;

    if (snapshot.pdfViewer) {
      snapshot.observationIncomplete = true;
      snapshot.overflowNote = [snapshot.overflowNote, PDF_VIEWER_NOTE].filter(Boolean).join('\n');
    } else {
      await this.collectChildFrames(target, snapshot, frameRoles, { deadline }).catch((err) => {
        logIgnored(err);
        snapshot.frameReadIncomplete = true;
        snapshot.documentSourcesComplete = false;
      });
    }
    const visibleFrameUrls = new Set(snapshot.captchaFrameUrls || []);
    const hiddenFrameUrls = new Set(
      (snapshot.hiddenCaptchaFrameUrls || []).filter((url) => url && !visibleFrameUrls.has(url)),
    );
    snapshot.captchas = summarizeCaptchas({
      widgets: snapshot.captchaWidgets || [],
      frameUrls: [
        ...(snapshot.captchaFrameUrls || []),
        ...(Array.isArray(snapshot.documentSources)
          ? snapshot.documentSources.map((source) => source?.url).filter((url) => url && !hiddenFrameUrls.has(url))
          : []),
        ...(Array.isArray(snapshot.crossOriginFrames)
          ? snapshot.crossOriginFrames.filter((url) => url && !hiddenFrameUrls.has(url))
          : []),
      ],
      elements: snapshot.interactiveElements || [],
      hiddenFrameIds: snapshot.hiddenCaptchaFrameIds || [],
    });
    delete snapshot.captchaWidgets;
    delete snapshot.captchaFrameUrls;
    delete snapshot.hiddenCaptchaFrameIds;
    delete snapshot.hiddenCaptchaFrameUrls;
    if (Array.isArray(snapshot.crossOriginFrames)) {
      snapshot.crossOriginFrames = snapshot.crossOriginFrames.map((hint) => redactFrameLabel(hint));
    }
    if (snapshot.customRoleIncomplete || snapshot.frameReadIncomplete || snapshot.unreadFrames?.length) {
      snapshot.observationIncomplete = true;
    }
    if (snapshot.customRoleIncomplete || snapshot.frameReadIncomplete) {
      fingerprint = '';
      delete snapshot.customRoleIncomplete;
      delete snapshot.frameReadIncomplete;
    }

    Object.assign(snapshot, this.blockingDialogFields(target));
    snapshot.consoleLogs = snapshotRecentLogs(this.consoleLogs);
    snapshot.networkLogs = snapshotRecentLogs(this.networkLogs);
    snapshot.downloadText = this.downloadDetail();
    snapshot.screenshot = '';
    snapshot.snapshotMs = Date.now() - started;
    if (this.temporaryFrameSessions.has(target)) return freezeSnapshotTree(snapshot);
    if (fingerprint && !this.dialogBlocksTarget(target)) {
      this.cachedFingerprint = fingerprint;
      this.cachedSnapshot = freezeSnapshotTree(snapshot);
    } else {
      this.cachedFingerprint = '';
      this.cachedSnapshot = null;
    }

    return freezeSnapshotTree(snapshot);
  }

  enableMcpNavigation(policy, options) {
    return mcpPolicy.enableMcpNavigation(this, policy, options);
  }

  async withMcpActivationPolicy(tabId, hosts, work) {
    return mcpPolicy.withMcpActivationPolicy(this, tabId, hosts, work);
  }

  async scopeFor(target, { sessionId, frameId, allowMainWorld = true, deadline, signal } = {}) {
    const scopedTarget = sessionId ? childTarget(target, sessionId) : target;
    const local = Boolean(sessionId && !frameId);
    if (local && allowMainWorld) return { target: scopedTarget, contextId: undefined, local };
    try {
      const targetFrameId = frameId || (await this.sendCommand(scopedTarget, 'Page.getFrameTree', {}, this.commandTimeoutMs, { deadline, signal }))?.frameTree?.frame?.id;
      if (!targetFrameId) throw new Error('missing frame id');
      const world = await this.sendCommand(scopedTarget, 'Page.createIsolatedWorld', { frameId: targetFrameId, worldName: 'agy-browser-use' }, this.commandTimeoutMs, { deadline, signal });
      if (!world?.executionContextId) throw new Error('missing isolated world context');
      return { target: scopedTarget, contextId: world.executionContextId, local };
    } catch (err) {
      if (err?.isDialogOpened || err?.isCommandTimeout || err?.isDeadlineExceeded || err?.isAborted || !allowMainWorld || frameId) throw err;
      console.warn('Isolated world unavailable, using main world:', err?.message || err);
      return { target, contextId: undefined, local: false };
    }
  }

  async scopeStrict(target, { sessionId, frameId } = {}) {
    try {
      return { ok: true, scoped: await this.scopeFor(target, { sessionId, frameId, allowMainWorld: false }) };
    } catch (err) {
      if (err?.isDialogOpened) throw err;
      return { ok: false, reason: 'isolated_world_failed' };
    }
  }

  async sourceGuardedExpression(scope, build, sourceAllowed, options) {
    if (!sourceAllowed) return build(scope);
    if (!scope.contextId) return null;
    const url = await this.frameUrlForScope(scope, options);
    if (!url || !await sourceAllowed(url)) return null;
    const expression = await build(scope, url);
    return expression && `(() => location.href === ${JSON.stringify(url)} && self.origin === location.origin
      ? (${expression})
      : { ok: false, reason: 'mcp_host_not_allowed' })()`;
  }

  async evaluateFrameSource(scope, meta, build, sourceAllowed, options = {}) {
    if (sourceAllowed && !scope.contextId) {
      const fresh = await this.scopeFor(scope.target, { ...options, ...(scope.commandOptions || {}), frameId: meta.ownerFrameId || meta.frameId, allowMainWorld: false });
      scope = scope.commandOptions ? { ...fresh, commandOptions: scope.commandOptions } : fresh;
    }
    const expression = await this.sourceGuardedExpression(scope, (current, url) => build(current, meta, url), sourceAllowed, options);
    return expression ? this.frameEvaluate(scope, expression, { ...options, contextId: scope.contextId }) : null;
  }

  async evaluateScoped(target, scopeOptions, expression, scoped, options = {}) {
    const build = typeof expression === 'function' ? expression : () => expression;
    const { sourceAllowed, ...evaluateOptions } = options;
    const evaluateIn = async (scope) => {
      const guarded = await this.sourceGuardedExpression(scope, build, sourceAllowed, evaluateOptions);
      return guarded ? this.evaluate(scope.target, guarded, { ...evaluateOptions, contextId: scope.contextId })
        : { ok: false, reason: 'mcp_host_not_allowed' };
    };
    try {
      if (sourceAllowed && !scoped.contextId) {
        Object.assign(scoped, await this.scopeFor(target, { ...scopeOptions, ...evaluateOptions, allowMainWorld: false }));
      }
      return await evaluateIn(scoped);
    } catch (err) {
      if (
        !scoped.contextId
        || err?.isDialogOpened
        || err?.isCommandTimeout
        || err?.isDeadlineExceeded
        || err?.isAborted
        || !isContextLostError(err)
      ) {
        throw err;
      }
      const fresh = await this.scopeFor(target, {
        ...scopeOptions, ...evaluateOptions, allowMainWorld: !sourceAllowed && scopeOptions.allowMainWorld !== false,
      });
      Object.assign(scoped, fresh);
      return evaluateIn(fresh);
    }
  }

  async resolveRefPoint(target, options) {
    return input.resolveRefPoint(this, target, options);
  }

  async releaseBlockedMcpClick(target, params) {
    return mcpPolicy.releaseBlockedMcpClick(this, target, params);
  }

  async dispatchClick(target, x, y, options = undefined) {
    return input.dispatchClick(this, target, x, y, options);
  }

  async isPageHidden(target) {
    return readWait.isPageHidden(this, target);
  }

  async dispatchDrag(target, x1, y1, x2, y2, options = undefined) {
    return input.dispatchDrag(this, target, x1, y1, x2, y2, options);
  }

  async dispatchClickInView(tabId, target, x, y, options = undefined) {
    return input.dispatchClickInView(this, tabId, target, x, y, options);
  }

  async click(tabId, options) {
    return input.click(this, tabId, options);
  }

  async doubleClick(tabId, params) {
    return input.doubleClick(this, tabId, params);
  }

  async rightClick(tabId, params) {
    return input.rightClick(this, tabId, params);
  }

  async drag(tabId, params) {
    return input.drag(this, tabId, params);
  }

  async clearFileInput(target, options) {
    return fileUpload.clearFileInput(this, target, options);
  }

  async uploadToDropTarget(scoped, targetObjectId, clean, signal) {
    return fileUpload.uploadToDropTarget(this, scoped, targetObjectId, clean, signal);
  }

  async upload(tabId, options = undefined) {
    return fileUpload.upload(this, tabId, options);
  }

  async clickAt(tabId, options) {
    return input.clickAt(this, tabId, options);
  }

  async inspectRefDestination(tabId, { ref, frameId, sessionId } = {}) {
    let safeRef;
    try {
      safeRef = sanitizeRef(ref);
    } catch {
      return null;
    }
    try {
      const destination = await this.withSession(tabId, async (target) => {
        const scopedResult = await this.scopeStrict(target, { frameId, sessionId });
        if (!scopedResult.ok) return null;
        const scoped = scopedResult.scoped;
        const result = await this.evaluate(scoped.target, `(() => {
          ${labelHelpersSource()}
          ${findRefSource(safeRef)}
          const el = findRef();
          if (!el) return null;
          let href = rawHrefOf(el);
          let resolvedHref = href == null ? '' : resolvedHrefOf(el);
          let resolvedFormAction = '';
          let opensNewTab = href != null && !isAllowedNavigationTarget(linkTargetOf(el));
          for (let node = el; node; node = parentNodeOf(node)) {
            if (node !== el && node.matches?.('a, area') && rawHrefOf(node) != null) {
              const destination = resolvedHrefOf(node);
              if (!destination || (href != null && resolvedHref !== destination)) return null;
              href = rawHrefOf(node);
              resolvedHref = destination;
              if (!isAllowedNavigationTarget(linkTargetOf(node))) opensNewTab = true;
            }
            const control = node.matches?.('label') && node.namespaceURI === 'http://www.w3.org/1999/xhtml'
              ? node.control : node;
            if (control === undefined) return null;
            if (isSubmitControl(control) && !isAllowedNavigationTarget(formTargetOf(control, control.form))) {
              opensNewTab = true;
            }
            const action = resolvedFormActionOf(control);
            if (action === null || (action && resolvedFormAction && action !== resolvedFormAction)) return null;
            if (action) resolvedFormAction = action;
          }
          const hasHref = href != null;
          if (hasHref && !resolvedHref) return null;
          const enterOpensNewTab = !isAllowedNavigationTarget(enterFormTargetOf(el));
          return {
            href: href ?? '',
            hasHref,
            resolvedHref,
            resolvedFormAction,
            enterFormAction: enterFormActionOf(el),
            sourceOrigin: String(el.ownerDocument?.defaultView?.location?.origin || ''),
            ...(opensNewTab ? { opensNewTab: true } : {}),
            ...(enterOpensNewTab ? { enterOpensNewTab: true } : {}),
          };
        })()`, { contextId: scoped.contextId });
        return result;
      }, { observeFrames: true });
      return destination && typeof destination.sourceOrigin === 'string' && typeof destination.hasHref === 'boolean' ? destination : null;
    } catch {
      return null;
    }
  }

  async inspectPoint(tabId, options) {
    return frameGeometry.inspectPoint(this, tabId, options);
  }

  async focusedElementScope(target) {
    return input.focusedElementScope(this, target);
  }

  async focusedKeyTarget(tabId, options) {
    return input.focusedKeyTarget(this, tabId, options);
  }

  async focusedDocumentSource(tabId) {
    return input.focusedDocumentSource(this, tabId);
  }

  async focusedKeyDestination(tabId, options) {
    return input.focusedKeyDestination(this, tabId, options);
  }

  async runPageScript(tabId, { code, maxLength }) {
    return this.withSession(tabId, async (target) => {
      const source = String(code || '');
      if (!source.trim()) return { ok: false, reason: 'empty_code' };
      const cap = javascriptResultCap(maxLength);
      const result = await this.evaluate(target, buildPageScript(source, cap), { userGesture: true });
      if (!result || result.ok === false) return { ok: false, reason: result?.reason || 'script_error' };
      return { ok: true, detail: capTextOnce(result.value, cap) };
    });
  }

  async verifyScopedSource(scoped, options = undefined) {
    return input.verifyScopedSource(this, scoped, options);
  }

  guardDocumentExpression(expression, verified) {
    return input.guardDocumentExpression(expression, verified);
  }

  async verifyScopedInputFocus(rootTarget, scoped, verified, ref) {
    return input.verifyScopedInputFocus(this, rootTarget, scoped, verified, ref);
  }

  async formInput(tabId, options) {
    return input.formInput(this, tabId, options);
  }

  async readFrameTexts(target, sourceAllowed) {
    return readWait.readFrameTexts(this, target, sourceAllowed);
  }

  async readText(tabId, options = undefined) {
    return readWait.readText(this, tabId, options);
  }

  async isFrameInActiveModal(target, frameId, frameParents, commandOptions = undefined) {
    return frameGeometry.isFrameInActiveModal(this, target, frameId, frameParents, commandOptions);
  }

  async extractTable(tabId, options = undefined) {
    return readWait.extractTable(this, tabId, options);
  }

  async frameHostShown(targets, frameId, commandOptions = undefined) {
    return frameGeometry.frameHostShown(this, targets, frameId, commandOptions);
  }

  async frameHostShownOn(target, frameId, commandOptions = undefined) {
    return frameGeometry.frameHostShownOn(this, target, frameId, commandOptions);
  }

  cachedFrameHostShown(targets, frameId, commandOptions, cache) {
    return frameGeometry.cachedFrameHostShown(this, targets, frameId, commandOptions, cache);
  }

  frameOwnerTargets(target, cand) {
    return frameGeometry.frameOwnerTargets(this, target, cand);
  }

  frameHostChain(frameId, frameParents) {
    return frameGeometry.frameHostChain(frameId, frameParents);
  }

  async childFrameHostId(target, cand, commandOptions) {
    return frameGeometry.childFrameHostId(this, target, cand, commandOptions);
  }

  async childFrameHostVisible(target, cand, frameParents, commandOptions, cache, rootId) {
    return frameGeometry.childFrameHostVisible(this, target, cand, frameParents, commandOptions, cache, rootId);
  }

  async textInChildFrames(target, text, commandOptions = undefined, sourceAllowed) {
    return readWait.textInChildFrames(this, target, text, commandOptions, sourceAllowed);
  }

  async waitFor(tabId, options = undefined) {
    return readWait.waitFor(this, tabId, options);
  }

  async findSearch(tabId, options = undefined) {
    return readWait.findSearch(this, tabId, options);
  }

  async listSiteTools(tabId) {
    return readWait.listSiteTools(this, tabId);
  }

  async callSiteTool(tabId, options = undefined) {
    return readWait.callSiteTool(this, tabId, options);
  }

  async findInChildFrames(target, scriptOrBuilder, options3 = undefined, accept = undefined, ...fallbackChecks) {
    return readWait.findInChildFrames(this, target, scriptOrBuilder, options3, accept, ...fallbackChecks);
  }

  async find(tabId, options) {
    return readWait.find(this, tabId, options);
  }

  async type(tabId, options) {
    return input.type(this, tabId, options);
  }

  async resolveSecretInput(scoped, fields) {
    return input.resolveSecretInput(this, scoped, fields);
  }

  storedSecretValuesForTab(tabId, frameUrl = undefined) {
    return input.storedSecretValuesForTab(this, tabId, frameUrl);
  }

  retainSameOriginStoredSecrets(tabId, frameUrl = undefined) {
    return input.retainSameOriginStoredSecrets(this, tabId, frameUrl);
  }

  rememberStoredSecrets(storedSecrets, marker, values, identity = undefined, domains = undefined, entryHost = undefined, entryOrigin = undefined) {
    return input.rememberStoredSecrets(storedSecrets, marker, values, identity, domains, entryHost, entryOrigin);
  }

  async typeInScope(rootTarget, scoped, options) {
    return input.typeInScope(this, rootTarget, scoped, options);
  }

  async scroll(tabId, options) {
    return input.scroll(this, tabId, options);
  }

  async pressKey(tabId, options) {
    return input.pressKey(this, tabId, options);
  }

  async hover(tabId, options) {
    return input.hover(this, tabId, options);
  }

  settleLimit(tabId, timeoutMs) {
    return readWait.settleLimit(this, tabId, timeoutMs);
  }

  async waitForSettle(tabId, options = undefined) {
    return readWait.waitForSettle(this, tabId, options);
  }

  async settlePolledPage(target, options) {
    return readWait.settlePolledPage(this, target, options);
  }

  savePdf(tabId, options = undefined) {
    return savePdf(this, tabId, options);
  }

  saveDownload(tabId, options = undefined) {
    return saveDownload(this, tabId, options);
  }
}
