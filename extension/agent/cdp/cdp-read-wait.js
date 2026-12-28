import { frameTextBlock, redactFrameLabel, redactSensitiveBodyText, uncheckedBlankFramesNote, unreadFramesNote } from '../snapshot/dom-snapshot.js';
import { FRAME_READ_TIMEOUT_MS, childTarget, logIgnored } from './cdp-session-manager.js';
import { buildExtractTableScript, buildFindScript, buildFindSearchScript, buildReadTextScript } from '../page-scripts/read.js';
import { scrubSecretText, storedSecretScrubber } from './cdp-upload-utils.js';
import { ACTION_RESULT_CAP, capTextOnce, clampInt, clipText, formatSearchDetail, formatToolsDetail, sliceRead } from '../page-tools.js';
import { formatExtractedTable, normalizeExtractTableFormat, tableCursor } from './cdp-formatters.js';
import { maskSensitivePlainText } from '../snapshot/snapshot-masking.js';
import { buildSiteToolScript, buildWaitProbeScript } from '../page-scripts/control.js';
import { buildSettleReadScript, buildSettleStopScript, buildSettleWatchScript } from '../page-scripts/settle.js';
import { isContextLostError } from './cdp-operation-utils.js';

function isEvaluationError(error) {
  return Boolean(error?.isEvaluationError) || String(error?.message || '').startsWith('CDP evaluation error:');
}

const SETTLE_TIMEOUT_MS = 3000;

const SETTLE_REPEAT_TIMEOUT_MS = 1000;

const SETTLE_POLL_MS = 40;

const SETTLE_POLL_MIN_MS = 5;

export function hiddenSettleDelayMs(idle, quietMs) {
  if (!(idle >= 0) || idle >= quietMs) return SETTLE_POLL_MS;
  return Math.min(SETTLE_POLL_MS, Math.max(SETTLE_POLL_MIN_MS, quietMs - idle));
}

export function networkIsQuiet({ inflight, lastEventAt, now, quietMs }) {
  if (inflight > 0) return false;
  return now - lastEventAt >= quietMs;
}

export function readableFrameUrl(frameUrl) {
  return Boolean(frameUrl);
}

export function unreadFrameNotes(unread, uncertainBlankCount = 0) {
  const notes = [];
  if (unread?.length) notes.push(unreadFramesNote(unread.map((url) => redactFrameLabel(url))));
  if (uncertainBlankCount > 0) notes.push(uncheckedBlankFramesNote(uncertainBlankCount));
  return notes;
}

export async function isPageHidden(controller, target) {
  const state = await controller.evaluate(target, 'document.visibilityState').catch(() => '');
  return state === 'hidden';
}

export async function readFrameTexts(controller, target, sourceAllowed) {
  const hasSecrets = Boolean(controller.storedSecretsByTab.get(target.tabId)?.size);
  const blocks = [];
  let excludedSourceCount = 0;
  const { unread, uncertainBlankCount = 0, results = [], frameTreeUnavailable } = await controller.eachChildFrame(target, {
    filter: (frameUrl) => {
      if (!readableFrameUrl(frameUrl) || (sourceAllowed && !sourceAllowed(frameUrl))) {
        if (sourceAllowed) excludedSourceCount += 1;
        return false;
      }
      return true;
    },
    timeoutMs: FRAME_READ_TIMEOUT_MS,
  }, async (scope, meta) => {
    let frameUrl = meta.url;
    let storedSecretValues = [];
    const read = await controller.evaluateFrameSource(scope, meta, async (current, _meta, url) => {
      frameUrl = url || frameUrl;
      if (hasSecrets && !frameUrl) frameUrl = await controller.frameUrlForScope(current);
      if (hasSecrets) storedSecretValues = controller.storedSecretValuesForTab(target.tabId, frameUrl);
      return buildReadTextScript(undefined, current.contextId ? storedSecretValues : []);
    }, sourceAllowed);
    if (sourceAllowed && (!read || read.reason === 'mcp_host_not_allowed')) excludedSourceCount += 1;
    const body = storedSecretScrubber(storedSecretValues)(String(read?.text || '').trim());
    return body ? frameTextBlock(frameUrl, body) : '';
  });
  for (const item of results) {
    if (item.value) blocks.push(item.value);
  }
  const notes = unreadFrameNotes(unread, uncertainBlankCount);
  if (frameTreeUnavailable) notes.push('[프레임 목록을 확인하지 못했습니다.]');
  if (excludedSourceCount) notes.push('허용 호스트 밖이거나 출처를 확인할 수 없는 프레임은 읽지 않았습니다.');
  return { text: blocks.join('\n'), notes };
}

async function prepareScopedScript(controller, target, { ref, frameId, sessionId, sourceAllowed }, buildScript) {
  let expression;
  try {
    expression = buildScript();
  } catch {
    return { error: { ok: false, reason: 'bad_ref' } };
  }
  const scopeOptions = { ...(ref ? { sessionId, frameId } : {}), allowMainWorld: !sourceAllowed };
  try {
    const scoped = await controller.scopeFor(target, scopeOptions);
    return { expression, scopeOptions, scoped };
  } catch (err) {
    if (err?.isDialogOpened) throw err;
    return { error: { ok: false, reason: 'not_found' } };
  }
}

function mergeChildFrameFailure(result, childResult) {
  if (!childResult) return result;
  return {
    ...result,
    ...(childResult.unreadFrames?.length ? { unreadFrames: childResult.unreadFrames } : {}),
    ...(childResult.uncertainBlankCount > 0 ? { uncertainBlankCount: childResult.uncertainBlankCount } : {}),
    ...(childResult.detail ? { detail: [result?.detail, childResult.detail].filter(Boolean).join('\n') } : {}),
  };
}

function formatFailedFrameResult(result, defaultReason) {
  return {
    ok: false,
    reason: result?.reason || defaultReason,
    ...(result?.unreadFrames?.length ? { unreadFrames: result.unreadFrames } : {}),
    ...(result?.uncertainBlankCount > 0 ? { uncertainBlankCount: result.uncertainBlankCount } : {}),
    ...(result?.detail ? { detail: result.detail } : {}),
  };
}

export async function readText(controller, tabId, { ref, cursor, maxLength, frameId, sessionId, sourceAllowed } = {}) {
  return controller.withSession(tabId, async (target) => {
    const hasSecrets = Boolean(controller.storedSecretsByTab.get(tabId)?.size);
    const prepared = await prepareScopedScript(controller, target, { ref, frameId, sessionId, sourceAllowed }, () => buildReadTextScript(ref));
    if (prepared.error) return prepared.error;
    const { expression: baseExpression, scopeOptions, scoped } = prepared;
    let storedSecretValues = [];
    let isolated = false;
    const buildExpression = async (scope, url) => {
      if (!hasSecrets) return baseExpression;
      isolated = Boolean(scope.contextId);
      const frameUrl = url || await controller.frameUrlForScope(scope);
      storedSecretValues = controller.storedSecretValuesForTab(tabId, frameUrl);
      return scope.contextId && storedSecretValues.length ? buildReadTextScript(ref, storedSecretValues) : baseExpression;
    };
    const raw = await controller.evaluateScoped(target, scopeOptions, buildExpression, scoped, { sourceAllowed });
    if (!raw?.ok) return { ok: false, reason: raw?.reason || 'not_found' };
    const rawText = String(raw.text ?? '');
    let text = storedSecretScrubber(storedSecretValues)(rawText, {
      generatedMask: isolated && raw.generatedMask === true,
      fieldValue: raw.fieldValue === true,
    });
    if (ref && (frameId || sessionId)) {
      text = redactSensitiveBodyText(text);
    }
    let notes = [];
    if (!ref) {
      const frames = await controller.readFrameTexts(target, sourceAllowed);
      text = [text, frames.text].filter(Boolean).join('\n');
      notes = frames.notes;
    }
    const partial = notes.length > 0;
    const sliced = sliceRead(text, { cursor, maxLength });
    if (sliced.invalid) return { ok: false, reason: 'invalid_cursor' };
    if (sliced.stale) {
      return { ok: true, detail: 'stale: the page changed the text already read. Call read again with no cursor.' };
    }
    const tail = sliced.truncated ? `cursor=${sliced.cursor}` : 'end';
    return {
      ok: true,
      ...(partial ? { partial: true } : {}),
      detail: `source=${raw.source} offset=${sliced.offset} length=${sliced.length}${partial ? ' coverage=partial' : ''} ${tail}\n${sliced.content}${partial ? `\n${notes.join('\n')}` : ''}`,
      download: {
        exact: !partial,
        nextCursor: sliced.cursor,
        text: sliced.span,
      },
    };
  });
}

export async function extractTable(controller, tabId, { ref, cursor, maxRows, maxLength, format, frameId, sessionId, sourceAllowed } = {}) {
  const kind = normalizeExtractTableFormat(format);
  if (!kind) return { ok: false, reason: 'bad_format' };
  const parsed = tableCursor(cursor);
  if (parsed.invalid) return { ok: false, reason: 'invalid_cursor' };
  const pageRows = clampInt(maxRows, 1, 1000, 1000);
  const pageLength = clampInt(maxLength, 200, 20000, 8000);
  return controller.withSession(tabId, async (target) => {
    const hasSecrets = Boolean(controller.storedSecretsByTab.get(tabId)?.size);
    const allowed = sourceAllowed || (hasSecrets ? () => true : undefined);
    const buildTableScript = (storedSecretValues = []) => buildExtractTableScript(ref, { start: parsed.start, maxRows: pageRows, maxLength: pageLength, storedSecretValues });
    const prepared = await prepareScopedScript(
      controller,
      target,
      { ref, frameId, sessionId, sourceAllowed: allowed },
      buildTableScript,
    );
    if (prepared.error) return prepared.error;
    const { expression, scopeOptions, scoped } = prepared;
    let tableUrl = '';
    const tableScript = hasSecrets ? async (scope, url) => {
      tableUrl = url || await controller.frameUrlForScope(scope);
      return buildTableScript(controller.storedSecretValuesForTab(tabId, tableUrl));
    } : expression;
    const frameScript = hasSecrets ? async (scope, meta, url) => buildTableScript(controller.storedSecretValuesForTab(tabId, url || await controller.frameUrlForScope(scope) || meta.url)) : () => expression;
    let raw = await controller.evaluateScoped(target, scopeOptions, tableScript, scoped, { sourceAllowed: allowed });
    if (!ref && !raw?.ok && raw?.reason === 'no_table') {
      if (!raw?.hasActiveModal) {
        const childRaw = await controller.findInChildFrames(target, hasSecrets ? frameScript : expression, { sourceAllowed: allowed });
        if (childRaw?.ok) raw = childRaw;
      } else {
        const childRaw = await controller.findInChildFrames(target, async (scope, meta, url) => {
          if (meta.sessionId || !meta.frameId) return null;
          return (await controller.isFrameInActiveModal(target, meta.frameId, meta.frameParents, scope.commandOptions)) ? frameScript(scope, meta, url) : null;
        }, { sourceAllowed: allowed });
        if (childRaw?.ok) raw = childRaw;
      }
    }
    if (raw?.ok) {
      const scrub = storedSecretScrubber(hasSecrets ? controller.storedSecretValuesForTab(tabId, raw.frame ? raw.frame.url : tableUrl) : []);
      const maskCell = (cell) => maskSensitivePlainText(redactSensitiveBodyText(scrub(cell)));
      const { headers, rows } = raw.table;
      raw = { ...raw, table: { ...raw.table, headers: headers?.map(maskCell) ?? null, rows: rows.map((row) => row.map(maskCell)) } };
    }
    return formatExtractedTable(raw, { format: kind, maxRows: pageRows, maxLength: pageLength, cursor });
  });
}

async function refFrameShown(controller, target, scopedTarget, frameId, commandOptions) {
  const ownerTargets = controller.frameOwnerTargets(target, { target: scopedTarget });
  const parents = new Map();
  const remember = (node, parentId) => {
    if (!node?.frame?.id) return;
    const { id } = node.frame;
    const parent = node.frame.parentId || parentId;
    if (parent) parents.set(id, parent);
    for (const child of node.childFrames || []) remember(child, id);
  };
  const root = await controller.childFrameTree(target, commandOptions);
  const rootId = root?.frame?.id;
  if (!rootId) return null;
  remember(root);
  const remaining = ownerTargets.filter((owner) => owner.sessionId).values();
  if (!frameId) {
    const { value: owner, done } = remaining.next();
    if (done) return null;
    const local = await controller.childFrameTree(owner, commandOptions);
    frameId = local?.frame?.id;
    remember(local);
  }
  const seen = new Set();
  let unknown = false;
  while (frameId && frameId !== rootId && !seen.has(frameId)) {
    seen.add(frameId);
    const shown = await controller.frameHostShown(ownerTargets, frameId, commandOptions);
    if (shown === false) return false;
    if (shown === null) unknown = true;
    while (!parents.has(frameId)) {
      const { value: owner, done } = remaining.next();
      if (done) return null;
      remember(await controller.childFrameTree(owner, commandOptions));
    }
    frameId = parents.get(frameId);
  }
  return frameId === rootId && !unknown ? true : null;
}

function waitProbeBuilder(controller, tabId, conditions, commandOptions) {
  const expression = buildWaitProbeScript(conditions);
  if (!conditions.text || !controller.storedSecretsByTab.get(tabId)?.size) return () => expression;
  return async (scope, url) => {
    if (!scope.contextId) return expression;
    const frameUrl = url || await controller.frameUrlForScope(scope, commandOptions);
    const storedSecretValues = controller.storedSecretValuesForTab(tabId, frameUrl);
    return storedSecretValues.length ? buildWaitProbeScript({ ...conditions, storedSecretValues }) : expression;
  };
}

export async function textInChildFrames(controller, target, text, commandOptions = {}, sourceAllowed) {
  const frameDeadline = Math.min(commandOptions.deadline ?? Infinity, Date.now() + FRAME_READ_TIMEOUT_MS);
  const hostCommandOptions = { ...commandOptions, deadline: frameDeadline };
  const build = waitProbeBuilder(controller, target.tabId, { text, state: 'visible' }, hostCommandOptions);
  const hostShown = new Map();
  const { unread = [], uncertainBlankCount = 0, results = [], frameTreeUnavailable } = await controller.eachChildFrame(target, {
    filter: (frameUrl) => readableFrameUrl(frameUrl) && (!sourceAllowed || sourceAllowed(frameUrl)),
    timeoutMs: FRAME_READ_TIMEOUT_MS,
    commandOptions: hostCommandOptions,
    admit: (cand, frameParents, rootId) => controller.childFrameHostVisible(target, cand, frameParents, hostCommandOptions, hostShown, rootId),
  }, async (scope, meta) => {
    if (!scope.contextId && !sourceAllowed && controller.storedSecretsByTab.get(target.tabId)?.size) {
      const isolated = await controller.scopeFor(scope.target, {
        ...hostCommandOptions, frameId: meta.ownerFrameId || meta.frameId, allowMainWorld: false,
      });
      scope = { ...isolated, commandOptions: scope.commandOptions };
    }
    const probe = await controller.evaluateFrameSource(scope, meta, (current, _meta, url) => build(current, url), sourceAllowed, hostCommandOptions);
    return Boolean(probe?.present);
  });
  return {
    present: results.some((item) => Boolean(item.value)),
    unread,
    uncertainBlankCount,
    frameTreeUnavailable: Boolean(frameTreeUnavailable),
  };
}

export async function waitFor(controller, tabId, { ref, text, url, state, timeoutMs, frameId, sessionId, signal, sourceAllowed } = {}) {
  if (signal?.aborted) return { ok: false, reason: 'aborted' };
  const timeout = clampInt(timeoutMs, 200, 15000, 5000);
  const waitText = String(text || '').trim();
  const waitUrl = String(url || '');
  if (state === 'hidden' && !ref && !waitText) {
    return { ok: false, reason: 'bad_wait', detail: 'wait with state "hidden" requires text or ref' };
  }
  if (!ref && !waitText && !waitUrl.trim()) {
    if (timeoutMs === undefined || timeoutMs === null || timeoutMs === '') return { ok: false, reason: 'bad_wait' };
    let timer;
    let onAbort;
    const aborted = new Promise((resolve) => {
      onAbort = () => resolve('aborted');
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    const outcome = await Promise.race([
      new Promise((resolve) => { timer = setTimeout(() => resolve('done'), timeout); }),
      aborted,
    ]);
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    return outcome === 'aborted' ? { ok: false, reason: 'aborted' } : { ok: true, detail: `waited ${timeout}ms` };
  }
  const deadline = Date.now() + timeout;
  return controller.withSession(tabId, async (target) => {
    const pending = new AbortController();
    const commandOptions = { deadline, signal: pending.signal };
    const checkChildText = !ref && Boolean(waitText);
    const checkRefFrame = ref && (frameId || sessionId);
    const urlExpression = waitUrl && checkRefFrame ? buildWaitProbeScript({ url }) : null;
    let build;
    try {
      build = waitProbeBuilder(controller, tabId, { ref, text: waitText, url: urlExpression ? undefined : url, state }, commandOptions);
    } catch {
      return { ok: false, reason: 'bad_ref' };
    }
    const protectStoredSecrets = Boolean(waitText && controller.storedSecretsByTab.get(tabId)?.size);
    const scopeOptions = {
      ...(ref ? { sessionId, frameId } : {}), ...commandOptions, allowMainWorld: !sourceAllowed && !protectStoredSecrets,
    };
    let onAbort;
    const aborted = new Promise((resolve) => {
      onAbort = () => {
        pending.abort();
        resolve(null);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    if (signal?.aborted) pending.abort();
    try {
      const scoped = await controller.scopeFor(target, scopeOptions).catch((err) => {
        if (err?.isDialogOpened || err?.isDeadlineExceeded || err?.isAborted) throw err;
        return null;
      });
      if (!scoped) return { ok: false, reason: 'not_found' };
      const urlScope = urlExpression ? await controller.scopeFor(target, { ...commandOptions, allowMainWorld: !sourceAllowed }) : null;
      while (true) {
        if (signal?.aborted) return { ok: false, reason: 'aborted' };
        if (Date.now() >= deadline) return { ok: false, reason: 'timeout' };
        const urlProbe = !urlScope ? null : await Promise.race([
          controller.evaluateScoped(target, commandOptions, urlExpression, urlScope, { ...commandOptions, sourceAllowed }),
          aborted,
        ]);
        if (signal?.aborted) return { ok: false, reason: 'aborted' };
        if (Date.now() >= deadline) return { ok: false, reason: 'timeout' };
        if (urlProbe?.reason === 'mcp_host_not_allowed') return urlProbe;
        const urlMatched = !urlScope || urlProbe?.matched;
        const probe = urlMatched ? await Promise.race([
          controller.evaluateScoped(target, scopeOptions, build, scoped, { ...commandOptions, sourceAllowed }),
          aborted,
        ]) : null;
        if (signal?.aborted) return { ok: false, reason: 'aborted' };
        if (Date.now() >= deadline) return { ok: false, reason: 'timeout' };
        if (probe?.reason === 'mcp_host_not_allowed') return probe;
        if (checkChildText && (!waitUrl || probe?.urlMatched)) {
          const childResult = probe?.present ? { present: false, unread: [] } : await controller.textInChildFrames(target, waitText, commandOptions, sourceAllowed);
          if (signal?.aborted) return { ok: false, reason: 'aborted' };
          if (Date.now() >= deadline) return { ok: false, reason: 'timeout' };
          const present = Boolean(probe?.present || childResult.present);
          const matched = state === 'hidden' ? !present : present;
          if (matched && !(state === 'hidden' && childResult.frameTreeUnavailable)) {
            if (state === 'hidden' && (childResult.unread.length || childResult.uncertainBlankCount > 0)) {
              const unreadFrames = childResult.unread.map((frameUrl) => redactFrameLabel(frameUrl));
              const notes = unreadFrameNotes(childResult.unread, childResult.uncertainBlankCount);
              return {
                ok: true,
                ...(unreadFrames.length ? { unreadFrames } : {}),
                ...(childResult.uncertainBlankCount > 0 ? { uncertainBlankCount: childResult.uncertainBlankCount } : {}),
                detail: `hidden (읽은 프레임 기준)\n${notes.join('\n')}`,
              };
            }
            return { ok: true, detail: state === 'hidden' ? 'hidden' : 'visible' };
          }
        } else if (probe) {
          let matched = probe.matched;
          let detail = probe.detail;
          if (checkRefFrame && (state === 'hidden' ? !matched : matched)) {
            const shown = await refFrameShown(controller, target, scoped.target, frameId, commandOptions);
            if (signal?.aborted) return { ok: false, reason: 'aborted' };
            if (Date.now() >= deadline) return { ok: false, reason: 'timeout' };
            matched = state === 'hidden' ? shown === false : shown === true;
            if (matched && state === 'hidden') detail = 'hidden';
          }
          if (matched) return { ok: true, detail: detail || 'matched' };
        }
        const left = deadline - Date.now();
        if (left <= 0) return { ok: false, reason: 'timeout' };
        let timer;
        await Promise.race([
          new Promise((resolve) => { timer = setTimeout(resolve, Math.min(150, left)); }),
          aborted,
        ]);
        clearTimeout(timer);
      }
    } catch (err) {
      if (err?.isAborted) return { ok: false, reason: 'aborted' };
      if (err?.isDeadlineExceeded || err?.isCommandTimeout) return { ok: false, reason: 'timeout' };
      throw err;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      pending.abort();
    }
  }, { deadline, signal }).catch((err) => {
    if (err?.isAborted) return { ok: false, reason: 'aborted' };
    if (err?.isDeadlineExceeded) return { ok: false, reason: 'timeout' };
    throw err;
  });
}

export async function findSearch(controller, tabId, { sourceAllowed } = {}) {
  return controller.withSession(tabId, async (target) => {
    const hasSecrets = Boolean(controller.storedSecretsByTab.get(tabId)?.size);
    const allowed = sourceAllowed || (hasSecrets ? () => true : undefined);
    const script = hasSecrets ? async (scope, url) => buildFindSearchScript(controller.storedSecretValuesForTab(tabId, url || await controller.frameUrlForScope(scope))) : buildFindSearchScript();
    const frameScript = hasSecrets ? (scope, meta, url) => script(scope, url || meta.url) : script;
    const scoped = await controller.scopeFor(target, { allowMainWorld: !allowed });
    let result = await controller.evaluateScoped(target, {}, script, scoped, { sourceAllowed: allowed });
    if (result?.reason === 'mcp_host_not_allowed') return result;
    if (!result?.fields?.length) {
      const childResult = await controller.findInChildFrames(
        target,
        frameScript,
        { sourceAllowed: allowed },
        (candidate) => Boolean(candidate?.ok && candidate.fields?.length),
        (candidate) => Boolean(candidate?.ok && candidate.toggles?.length),
        (candidate) => Boolean(!result?.searchable && candidate?.ok && (candidate.links?.length || candidate.template)),
      );
      if (childResult?.ok) result = childResult;
      else result = mergeChildFrameFailure(result, childResult);
    }
    if (!result?.ok) return formatFailedFrameResult(result, 'search_failed');
    const url = result.frame?.url || (hasSecrets ? await controller.frameUrlForScope(scoped) : '');
    const scrub = storedSecretScrubber(hasSecrets ? controller.storedSecretValuesForTab(tabId, url) : []);
    const detail = scrub(formatSearchDetail(result));
    const unread = {
      ...(result.unreadFrames?.length ? { unreadFrames: result.unreadFrames } : {}),
      ...(result.uncertainBlankCount > 0 ? { uncertainBlankCount: result.uncertainBlankCount } : {}),
    };
    if ((result.unreadFrames?.length || result.uncertainBlankCount > 0) && !result.searchable) {
      return { ok: false, reason: 'not_found', ...unread, detail };
    }
    return { ok: true, ...unread, detail };
  });
}

export async function listSiteTools(controller, tabId) {
  return controller.withSession(tabId, async (target) => {
    const result = await controller.evaluate(target, buildSiteToolScript('list', '', {}));
    if (!result?.ok) return { ok: false, reason: result?.reason || 'no_site_tools' };
    return { ok: true, detail: formatToolsDetail(result) };
  });
}

export async function callSiteTool(controller, tabId, { tool, args } = {}) {
  if (!String(tool || '').trim()) return { ok: false, reason: 'missing_tool' };
  return controller.withSession(tabId, async (target) => {
    let result;
    try {
      result = await controller.evaluate(target, buildSiteToolScript('call', tool, args));
    } catch (error) {
      if (!isEvaluationError(error)) throw error;
      const message = controller.secretVault.redact(String(error?.message || ''));
      console.debug('Site tool evaluation failed:', message);
      return { ok: false, reason: 'tool_error', detail: capTextOnce(message, ACTION_RESULT_CAP) };
    }
    if (!result?.ok) return { ok: false, reason: result?.reason || 'tool_not_found' };
    return { ok: true, detail: capTextOnce(result.detail || 'called', ACTION_RESULT_CAP) };
  });
}

export async function findInChildFrames(controller, target, scriptOrBuilder, { sourceAllowed } = {}, accept = (result) => Boolean(result?.ok), ...fallbackChecks) {
  const build = typeof scriptOrBuilder === 'function' ? scriptOrBuilder : () => scriptOrBuilder;
  let found = null;
  let fallback = null;
  let fallbackRank = fallbackChecks.length;
  const { unread = [], uncertainBlankCount = 0, frameTreeUnavailable } = await controller.eachChildFrame(target, { filter: readableFrameUrl, concurrency: 1, timeoutMs: FRAME_READ_TIMEOUT_MS }, async (scope, meta, _commandOptions, frameParents) => {
    const result = await controller.evaluateFrameSource(scope, { ...meta, frameParents }, build, sourceAllowed);
    const accepted = accept(result);
    const rank = accepted ? -1 : fallbackChecks.findIndex((check, index) => index < fallbackRank && check(result));
    if (!accepted && rank === -1) return false;
    const match = { ...result, frame: { frameId: meta.frameId, sessionId: meta.sessionId, url: meta.url } };
    if (accepted) found = match;
    else {
      fallback = match;
      fallbackRank = rank;
    }
    return accepted;
  });
  if (found || fallback) return found || fallback;
  if (!unread.length && !uncertainBlankCount && !frameTreeUnavailable) return null;
  const unreadFrames = unread.map((frameUrl) => redactFrameLabel(frameUrl));
  const notes = unreadFrameNotes(unread, uncertainBlankCount);
  if (frameTreeUnavailable) notes.push('[프레임 목록을 확인하지 못했습니다.]');
  return {
    ok: false,
    ...(unreadFrames.length ? { unreadFrames } : {}),
    ...(uncertainBlankCount > 0 ? { uncertainBlankCount } : {}),
    ...(notes.length ? { detail: notes.join('\n') } : {}),
  };
}

export async function find(controller, tabId, { query, sourceAllowed }) {
  return controller.withSession(tabId, async (target) => {
    const hasSecrets = Boolean(controller.storedSecretsByTab.get(tabId)?.size);
    const scoped = await controller.scopeFor(target, { allowMainWorld: !sourceAllowed });
    const buildScript = async (scope, approvedUrl) => {
      if (!hasSecrets || !scope.contextId) return buildFindScript(query, []);
      const url = approvedUrl || await controller.frameUrlForScope(scope);
      return buildFindScript(query, controller.storedSecretValuesForTab(tabId, url));
    };
    let result = await controller.evaluateScoped(target, {}, buildScript, scoped, { sourceAllowed });
    let matchedChildFrame = null;
    if (!result?.ok && result?.reason !== 'empty' && result?.reason !== 'mcp_host_not_allowed') {
      const frameScript = async (scope, meta, approvedUrl) => {
        const url = approvedUrl || (hasSecrets ? await controller.frameUrlForScope(scope) : meta.url);
        if (hasSecrets) matchedChildFrame = { scope, url };
        return buildFindScript(query, hasSecrets && scope.contextId ? controller.storedSecretValuesForTab(tabId, url) : []);
      };
      const childResult = await controller.findInChildFrames(target, frameScript, { sourceAllowed });
      if (childResult?.ok) result = childResult;
      else {
        matchedChildFrame = null;
        result = mergeChildFrameFailure(result, childResult);
      }
    }
    if (!result?.ok) return formatFailedFrameResult(result, 'not_found');
    let text = result.text || '';
    if (hasSecrets && text) {
      const fieldValue = result.fieldValue === true;
      const fallback = matchedChildFrame ? !matchedChildFrame.scope?.contextId : !scoped.contextId;
      if (fallback || fieldValue) {
        const url = matchedChildFrame ? matchedChildFrame.url : await controller.frameUrlForScope(scoped);
        text = scrubSecretText(text, controller.storedSecretValuesForTab(tabId, url), { fieldValue });
      }
    }
    if (result.fieldValue === true) text = clipText(text, 80);
    if (result.blocked) return { ok: true, detail: `found "${text}" - blocked by inert content or an open modal dialog, so it is not listed in the next observation` };
    if (!result.listed) return { ok: true, detail: `found "${text}" - scrolled into view` };
    controller.cachedSnapshot = null;
    return { ok: true, detail: `found "${text}" - listed in the next observation, tagged (found)` };
  });
}

export function settleLimit(controller, tabId, timeoutMs) {
  return controller.slowSettleTabId === tabId ? Math.min(timeoutMs, SETTLE_REPEAT_TIMEOUT_MS) : timeoutMs;
}

export async function waitForSettle(controller, tabId, options = {}) {
  if (controller.hasBlockingDialog()) return 'dialog';
  const timeoutMs = clampInt(options.timeoutMs, 50, SETTLE_TIMEOUT_MS, SETTLE_TIMEOUT_MS);
  const quietMs = clampInt(options.quietMs, 20, 1000, 200);
  const since = Number(options.since) || 0;
  return controller.withSession(tabId, async (target) => {
    const started = Date.now();
    if (!controller.blockingRequestCount({ since, now: started })) controller.lastNetAt = started;
    const limit = controller.settleLimit(tabId, timeoutMs);
    const outcome = await controller.settlePolledPage(target, { since, quietMs, started, limit });
    if (outcome !== 'dialog') controller.slowSettleTabId = outcome === 'timeout' ? tabId : null;
    return outcome;
  });
}

export async function settlePolledPage(controller, target, { since, quietMs, started, limit }) {
  const deadline = started + limit;
  const token = crypto.randomUUID();
  const watchOptions = { deadline };
  const install = buildSettleWatchScript(token, deadline);
  const reads = [buildSettleReadScript(undefined, token), buildSettleReadScript(quietMs, token)];
  const watches = new Map();
  const arm = async (watch) => {
    try {
      watch.armed = await controller.evaluate(watch.target, install, watchOptions) === true;
      watch.cleanup = watch.armed;
    } catch (err) {
      watch.armed = isContextLostError(err);
      watch.cleanup ||= Boolean(err?.isCommandTimeout);
    }
  };
  let outcome = 'timeout';
  try {
    while (Date.now() < deadline) {
      controller.assertTargetActive(target);
      if (controller.hasBlockingDialog()) {
        outcome = 'dialog';
        break;
      }
      const children = controller.frameSessionsFor(target);
      const installing = [];
      const add = (scope) => {
        if (watches.has(scope.sessionId)) return;
        const watch = { target: scope };
        watches.set(scope.sessionId, watch);
        installing.push(arm(watch));
      };
      add(target);
      for (const child of children?.values() || []) {
        if (child.type === 'iframe' && !watches.has(child.sessionId)) add(childTarget(target, child.sessionId));
      }
      if (installing.length) await Promise.all(installing);
      const now = Date.now();
      const inflight = controller.blockingRequestCount({ since, now });
      const networkQuiet = networkIsQuiet({ inflight, lastEventAt: controller.lastNetAt, now, quietMs });
      let idle = Infinity;
      await Promise.all(Array.from(watches.values(), async (watch) => {
        const sessionId = watch.target.sessionId;
        if (sessionId !== target.sessionId && !children?.has(sessionId)) {
          watches.delete(sessionId);
          return;
        }
        if (!watch.armed) return;
        const age = await controller.evaluate(watch.target, reads[Number(networkQuiet)], watchOptions)
          .catch((err) => isContextLostError(err) ? 0 : undefined);
        if (age >= 0) idle = Math.min(idle, age);
        else if (age === -1) {
          await arm(watch);
          if (watch.armed) idle = 0;
        }
      }));
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      if (controller.hasBlockingDialog()) {
        outcome = 'dialog';
        break;
      }
      const checkedAt = Date.now();
      const currentInflight = controller.blockingRequestCount({ since, now: checkedAt });
      const newChild = Array.from(controller.frameSessionsFor(target)?.values() || [])
        .some((child) => child.type === 'iframe' && !watches.has(child.sessionId));
      if (idle >= quietMs && !newChild && networkQuiet &&
          networkIsQuiet({ inflight: currentInflight, lastEventAt: controller.lastNetAt, now: checkedAt, quietMs })) {
        outcome = 'quiet';
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(remaining, hiddenSettleDelayMs(idle, quietMs))));
    }
  } finally {
    const remaining = deadline - Date.now();
    const stop = buildSettleStopScript(token);
    const stopping = [];
    for (const watch of watches.values()) {
      if (watch.cleanup) {
        stopping.push(controller.evaluate(watch.target, stop, { timeoutMs: remaining > 0 ? remaining : 250 }).catch(logIgnored));
      }
    }
    if (remaining > 0 && stopping.length) await Promise.all(stopping);
  }
  return outcome === 'quiet' && Date.now() >= deadline ? 'timeout' : outcome;
}
