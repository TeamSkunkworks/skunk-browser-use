import crypto from 'node:crypto';
import { WebSocket } from 'ws';
import { shouldReanchor, REANCHOR_TURN_LIMIT } from '../backends/session-reanchor.js';
import { AgentSessionError } from '../backends/agent-session-error.js';
import { agentSupportsImages, getAgentStatus, invalidateAgentStatus, resolveAgentBackend } from '../backends/agent-backends.js';
import { PAUSE_ABORT_REASON } from '../backends/agent-process.js';
import { devLog, supportErrorType } from './dev-log.js';
import { runLocalAction } from '../local/local-actions.js';
import { createDesktopController } from '../local/desktop-actions.js';
import { DESKTOP_ACTIONS, imageAttachmentScopeMessage, imageAttachmentsAllowed, isWiderScope, normalizeExecScope } from '../../extension/shared/exec-scope.js';
import { publicPageUrl } from '../../extension/agent/page-tools.js';
import { normalizeUserImages } from '../../extension/settings/user-images.js';
import { modelScreenFrameFits } from '../../extension/agent/media/screen-capture.js';
import { pickDefaultModel } from '../../extension/shared/model-options.js';
import { supportActionExecution } from '../../extension/shared/action-execution.js';
import { supportPreQueryFailure } from '../../extension/shared/pre-query-failure.js';
import { LIMIT_OUTCOME } from '../../extension/shared/limit-outcomes.js';
import { normalizeLocale, tForLocale, withLocale } from '../../extension/shared/i18n.js';
import { incomingQueryScope } from '../mcp/mcp-protocol.js';
import { MCP_GOAL_ERRORS, mcpGoalActionError, normalizeMcpAllowedHosts } from '../../extension/mcp/mcp-policy.js';
import { completeMcpResult, forgetMcpPanel, forwardMcpProgress, noteMcpPanel } from '../mcp/mcp-hub.js';
import {
  SESSION_IDLE_LIMIT_MS,
  abortQueries,
  armIdleClose,
  armQueryDeadline,
  armRunImagesIdle,
  armStandbySession,
  askSession,
  canReuseSession,
  clearIdleClose,
  closeRunSession,
  closeSession,
  closeStandbySession,
  enqueueMessage,
  forgetClientRunImages,
  forgetRunImages,
  isolatedSessions,
  markRunPaused,
  rememberRunImages,
  runImagesExpired,
  runImagesFor,
  sessionSlot,
  sessions,
  standbySessions,
  summarizeTurnMetrics,
  trackQuery,
  unmarkRunPaused,
  untrackQuery,
} from './session-registry.js';

const SESSION_ERROR_KEYS = new Map([
  ['AGENT_SESSION_ENDED', 'bridge.session.ended'],
  ['AGENT_SESSION_TIMEOUT', 'bridge.session.timeout'],
  ['ABORTED', 'bridge.session.aborted'],
  ['PAUSED', 'bridge.session.paused'],
  ['AGENT_SCREEN_UNSUPPORTED', 'bridge.session.screenUnsupported'],
  ['AGENT_SCREEN_LIMIT', 'bridge.session.screenLimit'],
  ['AGENT_SCREEN_TOO_LARGE', 'bridge.session.screenTooLarge'],
  ['AGY_STREAM_LINE_LIMIT', 'bridge.session.agyStreamLineLimit'],
  ['AGENT_STREAM_LINE_LIMIT', 'bridge.session.streamLineLimit'],
  ['AGENT_OUTPUT_LIMIT', 'bridge.session.outputLimit'],
  ['AGENT_UNSUPPORTED', 'bridge.session.unsupported'],
  ['AGENT_RATE_LIMIT', 'bridge.session.rateLimit'],
  ['AGENT_NOT_INSTALLED', 'bridge.session.notInstalled'],
]);
const MAX_ENDED_RUNS = 2000;

function localizeStatusText(status, locale) {
  const errorParams = status.errorParams ? { ...status.errorParams } : {};
  if ('summary' in errorParams && !errorParams.summary) {
    errorParams.summary = tForLocale(locale, 'bridge.status.agy.noOutput');
  }
  if ('code' in errorParams && (errorParams.code === '' || errorParams.code == null)) {
    errorParams.code = tForLocale(locale, 'bridge.status.agy.noExitCode');
  }
  const detailsParams = status.detailsParams ? { ...status.detailsParams } : {};
  return {
    error: status.errorKey ? tForLocale(locale, status.errorKey, errorParams) : status.error,
    details: status.detailsKey ? tForLocale(locale, status.detailsKey, detailsParams) : status.details,
  };
}

function guardMessageHandler(handler) {
  return (raw) => {
    try {
      handler(raw);
    } catch (err) {
      console.error('[Bridge] Unexpected error while handling a message:', err);
    }
  };
}

export function createWsConnectionHandler({ isShuttingDown, reportShutdownFailure, bridgeIdentityFields, desktopControllerFactory = createDesktopController }) {
  const clientRuns = new WeakMap();
  const clientLocales = new WeakMap();
  const endedRuns = new WeakMap();
  const recentRunEnds = new Map();
  const mcpGoalRuns = new WeakMap();

  function rememberBounded(set, value) {
    if (set.size === MAX_ENDED_RUNS) set.delete(set.values().next().value);
    set.add(value);
  }

  function endMessageId(msg) {
    return typeof msg.endId === 'string' && /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(msg.endId)
      ? msg.endId : null;
  }

  function endMessageKey(msg) {
    return JSON.stringify([msg.runId, endMessageId(msg)]);
  }

  function hasEndedRun(ws, msg) {
    if (endedRuns.get(ws)?.has(msg.runId)) return true;
    if (clientRuns.get(ws)?.has(msg.runId)) return false;
    const previous = recentRunEnds.get(endMessageKey(msg));
    return previous && (endMessageId(msg) !== null || previous.closed);
  }

  function rememberRunEnd(msg, connection) {
    const key = endMessageKey(msg);
    recentRunEnds.delete(key);
    if (recentRunEnds.size === MAX_ENDED_RUNS) recentRunEnds.delete(recentRunEnds.keys().next().value);
    recentRunEnds.set(key, connection);
  }

  function clientLocale(ws) {
    return clientLocales.get(ws) || normalizeLocale(undefined);
  }

  function setClientLocale(ws, locale) {
    clientLocales.set(ws, normalizeLocale(locale));
  }

  function goalRestriction(ws, msg, locale) {
    let runs = mcpGoalRuns.get(ws);
    const runId = typeof msg.runId === 'string' ? msg.runId : '';
    if (!runId.trim() && (msg.type === 'query_action' || msg.type === 'local_action')
      && (msg.mcpGoal === true || runs?.size)) {
      return { allowedHosts: [], error: 'MCP goal runId is required' };
    }
    let restriction = runs?.get(runId);
    if (msg.type === 'query_action' && msg.mcpGoal === true && !restriction) {
      let errorKey = '';
      let fallbackError = '';
      let allowedHosts = [];
      try {
        allowedHosts = withLocale(locale, () => normalizeMcpAllowedHosts(msg.allowedHosts));
      } catch (err) {
        if (err?.i18nKey) errorKey = err.i18nKey;
        else fallbackError = err.message;
      }
      restriction = { allowedHosts, errorKey, fallbackError };
      if (!runs) { runs = new Map(); mcpGoalRuns.set(ws, runs); }
      runs.set(runId, restriction);
    }
    if (!restriction) return null;
    const error = restriction.errorKey ? tForLocale(locale, restriction.errorKey) : restriction.fallbackError;
    return { allowedHosts: restriction.allowedHosts, error };
  }

  function validateGoalAction(action, restriction, currentUrl) {
    const reason = mcpGoalActionError(action, { allowedHosts: restriction.allowedHosts, currentUrl });
    if (reason) throw new Error(MCP_GOAL_ERRORS[reason]);
  }

  function registerClientRun(ws, runId, scope, backend, model, effort) {
    if (typeof runId !== 'string' || !runId) return backend;
    let runs = clientRuns.get(ws);
    if (!runs) {
      runs = new Map();
      clientRuns.set(ws, runs);
    }
    if (!runs.has(runId)) runs.set(runId, { scope: normalizeExecScope(scope), backend, model: model || '', effort });
    return runs.get(runId).backend;
  }

  function rememberClientRunModel(ws, runId, meta) {
    const runInfo = clientRuns.get(ws)?.get(runId);
    if (!runInfo || !meta) return;
    if (meta.backend) runInfo.backend = meta.backend;
    if (meta.model) runInfo.model = meta.model;
    if (meta.effort !== undefined) runInfo.effort = meta.effort;
  }

  function runLogMeta(ws, runId, slot, msg, meta = null) {
    const activeSession = slot?.get?.(ws);
    const matchedSession = activeSession && (!runId || activeSession.runId === runId)
      ? activeSession
      : [sessions.get(ws), isolatedSessions.get(ws)].find((s) => s && (!runId || s.runId === runId));
    const runInfo = clientRuns.get(ws)?.get(runId);
    const backend = matchedSession?.backend ?? meta?.backend ?? msg?.backend ?? runInfo?.backend;
    const settings = matchedSession?.modelSettings;
    const model = settings?.model || meta?.model || runInfo?.model || msg?.model || (backend ? null : undefined);
    const effort = settings?.effort ?? meta?.effort ?? runInfo?.effort ?? msg?.effort;
    return {
      ...(backend ? { backend } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
    };
  }

  function clientRunScope(ws, runId) {
    return clientRuns.get(ws)?.get(runId)?.scope ?? null;
  }

  function resetDesktop(ws, runId) {
    for (const [id, run] of clientRuns.get(ws) ?? []) {
      if (runId && id !== runId) continue;
      run.desktopController?.dispose();
      run.desktopController = undefined;
      run.desktopAction = undefined;
      run.desktopFrameDigest = undefined;
    }
  }

  function desktopFrameDigest(screenshot, meta) {
    if (typeof screenshot?.data !== 'string' || !modelScreenFrameFits(screenshot.data)) return undefined;
    return crypto.createHash('sha256').update(JSON.stringify([screenshot.mimeType, meta?.imageWidth, meta?.imageHeight, screenshot.data])).digest('hex');
  }

  function assertScopeNotWider(ws, runId, scope, { requireRun = false } = {}) {
    const normalized = normalizeExecScope(scope);
    const runScope = clientRunScope(ws, runId);
    if (!runScope) {
      if (requireRun) throw new Error('No run in progress for this local action');
      return normalized;
    }
    if (isWiderScope(normalized, runScope)) {
      throw new Error(`Scope "${normalized}" is wider than the "${runScope}" scope of the run`);
    }
    return normalized;
  }

  async function closeTimedOutRun(ws, runId) {
    if (!runId) return;
    resetDesktop(ws, runId);
    unmarkRunPaused(ws, runId);
    forgetRunImages(ws, runId);
    if (standbySessions.get(ws)?.runId === runId) await closeStandbySession(ws);
    for (const slot of [sessions, isolatedSessions]) {
      if (slot.get(ws)?.runId === runId) await closeSession(ws, slot, false);
    }
  }

  function forgetClientRun(ws, runId) {
    resetDesktop(ws, runId);
    clientRuns.get(ws)?.delete(runId);
    unmarkRunPaused(ws, runId);
  }

  return function handleConnection(ws) {
    const connection = { closed: false };
    ws.on('message', guardMessageHandler((raw) => {
      if (isShuttingDown()) return;
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return ws.send(JSON.stringify({ type: 'error', error: 'Invalid JSON message' }));
      }

      if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) {
        return ws.send(JSON.stringify({ type: 'error', error: 'Invalid message' }));
      }

      if (msg.type === 'ping') {
        return ws.send(JSON.stringify({ type: 'pong', timestamp: Date.now() }));
      }

      if (msg.type === 'set_locale') {
        setClientLocale(ws, msg.locale);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'set_locale_ok', locale: clientLocale(ws) }));
        }
        return;
      }

      const requestLocale = typeof msg.locale === 'string' ? normalizeLocale(msg.locale) : clientLocale(ws);
      if (typeof msg.locale === 'string') {
        setClientLocale(ws, requestLocale);
      }

      let queryAbortCtrl = null;
      const receivedAt = Date.now();
      if (msg.type === 'abort_query') {
        resetDesktop(ws, msg.runId);
        const timedOut = msg.reason === LIMIT_OUTCOME.TIME;
        if (!timedOut) markRunPaused(ws, msg.runId || '');
        abortQueries(ws, {
          queryId: msg.queryId || '',
          runId: msg.runId || '',
          reason: timedOut ? LIMIT_OUTCOME.TIME : PAUSE_ABORT_REASON,
        });
        if (timedOut) enqueueMessage(ws, () => closeTimedOutRun(ws, msg.runId));
        return;
      }
      if (msg.type === 'abort_local') {
        if (typeof msg.queryId !== 'string' || !msg.queryId) return;
        resetDesktop(ws, msg.runId);
        abortQueries(ws, {
          queryId: msg.queryId,
          runId: msg.runId || '',
        });
        return;
      }
      if (msg.type === 'pause_run') {
        if (clientRunScope(ws, msg.runId) === 'computer') {
          resetDesktop(ws, msg.runId);
          abortQueries(ws, { runId: msg.runId, reason: PAUSE_ABORT_REASON });
        }
        markRunPaused(ws, msg.runId || '');
        return;
      }
      if (msg.type === 'stop') {
        resetDesktop(ws);
        unmarkRunPaused(ws);
        abortQueries(ws);
      }
      if (msg.type === 'end_run') {
        if (typeof msg.runId !== 'string' || !msg.runId.trim()) return;
        resetDesktop(ws, msg.runId);
        if (!hasEndedRun(ws, msg)) {
          abortQueries(ws, {
            runId: msg.runId,
            reason: msg.outcome === LIMIT_OUTCOME.TIME ? LIMIT_OUTCOME.TIME : undefined,
          });
        }
      }

      const restriction = goalRestriction(ws, msg, requestLocale);
      if (msg.type === 'query_action' && (msg.mcp === true || restriction)) {
        msg.scope = incomingQueryScope(msg.scope, true);
        msg.screenToModel = false;
      }

      if (msg.type === 'query_action') {
        try {
          assertScopeNotWider(ws, msg.runId, msg.scope);
          const pinned = clientRuns.get(ws)?.get(msg.runId)?.backend;
          const backend = msg.backend == null || msg.backend === '' ? (pinned || resolveAgentBackend()) : resolveAgentBackend(msg.backend);
          if (pinned && pinned !== backend) throw new Error('Cannot change the agent backend of an active run.');
          if (normalizeExecScope(msg.scope) === 'computer') {
            if (typeof msg.runId !== 'string' || !msg.runId.trim() || endedRuns.get(ws)?.has(msg.runId)) throw new Error('Computer Use requires an active run ID');
            if (!agentSupportsImages(backend) || msg.screenToModel !== true) throw new Error('Computer Use requires an image-capable agent session');
          }
          msg.backend = registerClientRun(ws, msg.runId, msg.scope, backend, msg.model, msg.effort);
          const runInfo = clientRuns.get(ws)?.get(msg.runId);
          if (runInfo?.scope === 'computer') runInfo.desktopAction = undefined;
        } catch (err) {
          console.log(`[Bridge] Step ${Number.isSafeInteger(msg.step) ? msg.step : '?'} rejected: ${supportErrorType(err)}`);
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'action_result',
              id: msg.id,
              success: false,
              error: err.message,
            }));
          }
          return;
        }
        unmarkRunPaused(ws, msg.runId || '');
      }
      if (msg.type === 'query_action' || msg.type === 'local_action') {
        queryAbortCtrl = new AbortController();
        queryAbortCtrl.queryId = msg.id || '';
        queryAbortCtrl.runId = msg.runId || '';
        trackQuery(ws, queryAbortCtrl);
        if (msg.type === 'local_action') armQueryDeadline(queryAbortCtrl, msg.runDeadlineAt);
      }
      if (msg.type === 'check_status') {
        (async () => {
          let backend;
          try {
            backend = resolveAgentBackend(msg.backend);
            const status = await getAgentStatus(backend, { force: msg.force === true });
            const { error, details } = localizeStatusText(status, requestLocale);
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({
                type: 'status_result',
                id: msg.id,
                ...bridgeIdentityFields(),
                backend: status.backend,
                supportsImages: status.supportsImages,
                installed: status.installed,
                loggedIn: status.loggedIn,
                reason: status.reason,
                error,
                details,
                ...(status.errorKey ? { errorKey: status.errorKey } : {}),
                ...(status.errorParams ? { errorParams: status.errorParams } : {}),
                ...(status.detailsKey ? { detailsKey: status.detailsKey } : {}),
                ...(status.detailsParams ? { detailsParams: status.detailsParams } : {}),
                availableModels: status.availableModels || [],
                defaultModel: status.backend === 'agy' ? pickDefaultModel(status.availableModels) : status.defaultModel,
                modelEfforts: status.modelEfforts,
                modelCatalogReason: status.modelCatalogReason,
                cliPath: status.cliPath,
                ...(status.cliVersion ? { cliVersion: status.cliVersion } : {}),
                ...(status.configuredPath ? { configuredPath: status.configuredPath } : {}),
                ...(status.pathError ? { pathError: status.pathError } : {}),
                ...(status.statusCode ? { statusCode: status.statusCode } : {}),
                ...(status.statusParams ? { statusParams: status.statusParams } : {}),
              }));
            }
          } catch (err) {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({
                type: 'status_result',
                id: msg.id,
                ...bridgeIdentityFields(),
                backend,
                supportsImages: backend ? agentSupportsImages(backend) : undefined,
                installed: true,
                reason: 'exited',
                loggedIn: false,
                error: err.message,
                details: err.message,
                availableModels: [],
              }));
            }
          }
        })();
        return;
      }
      if (msg.type === 'prepare_session') {
        let backend;
        try { backend = resolveAgentBackend(msg.backend); } catch { return; }
        msg.backend = backend;
        enqueueMessage(ws, () => {
          if (isShuttingDown()) return;
          const currentSession = sessions.get(ws);
          if (!currentSession || !canReuseSession(ws, currentSession, msg) || shouldReanchor(currentSession, msg)) {
            armStandbySession(ws, {
              backend,
              model: msg.model,
              effort: msg.effort,
              scope: msg.scope,
              conversationId: msg.conversationId,
              screenToModel: msg.screenToModel,
              userInstructions: msg.userInstructions,
            });
          }
        });
        return;
      }

      if (msg.type === 'panel_state') {
        if (noteMcpPanel(ws, msg)) {
          ws.send(JSON.stringify({ type: 'panel_state_ok' }));
        }
        return;
      }

      if (msg.type === 'mcp_result') {
        completeMcpResult(msg, ws);
        return;
      }
      if (msg.type === 'mcp_progress') {
        forwardMcpProgress(msg, ws);
        return;
      }

      enqueueMessage(ws, async () => {

        if (msg.type === 'stop') {
          console.log('[Bridge] Received stop signal');
          await closeSession(ws);
          await closeSession(ws, isolatedSessions);
          mcpGoalRuns.delete(ws);
          if (ws.readyState === WebSocket.OPEN) {
            try {
              ws.send(JSON.stringify({ type: 'stopped', id: msg.id }));
            } catch {}
          }
          return;
        }

        if (msg.type === 'action_execution') {
          const query = clientRuns.get(ws)?.get(msg.runId)?.executionQuery;
          if (query && query.requestId === msg.requestId) {
            const data = supportActionExecution(msg.data);
            if (data) devLog('action execution', '', { ...query, kind: 'action.execution', data });
          }
          return;
        }

        if (msg.type === 'end_run') {
          const { runId } = msg;
          if (!hasEndedRun(ws, msg)) {
            let clientEndedRuns = endedRuns.get(ws);
            if (!clientEndedRuns) {
              clientEndedRuns = new Set();
              endedRuns.set(ws, clientEndedRuns);
            }
            rememberBounded(clientEndedRuns, runId);
            rememberRunEnd(msg, connection);
            const preQueryFailure = msg.outcome === 'error' ? supportPreQueryFailure(msg.preQueryFailure) : undefined;
            devLog('run ended', '', {
              kind: 'run.end',
              runId,
              ...runLogMeta(ws, runId, null, msg),
              ...(Number.isInteger(msg.step) && msg.step >= 0 ? { step: msg.step } : {}),
              data: { outcome: msg.outcome, steps: msg.steps, endedAt: msg.endedAt, preQueryFailure },
              toConsole: false,
            });
            if (msg.outcome === LIMIT_OUTCOME.TIME || clientRunScope(ws, runId) === 'computer') {
              await closeTimedOutRun(ws, runId);
            } else {
              await closeRunSession(ws, runId);
              forgetRunImages(ws, runId);
            }
            forgetClientRun(ws, runId);
            mcpGoalRuns.get(ws)?.delete(runId);
          }
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'end_run_ack', runId }));
          return;
        }

        if (msg.type === 'end_conversation') {
          if (!msg.conversationId) return;
          if (standbySessions.get(ws)?.conversationId === msg.conversationId) {
            await closeStandbySession(ws);
          }
          if (sessions.get(ws)?.conversationId === msg.conversationId) {
            await closeSession(ws);
          }
          return;
        }

        if (msg.type === 'local_action') {
          const abortCtrl = queryAbortCtrl;
          const active = sessions.get(ws);
          const hasRunId = Boolean(msg.runId);
          const ownsActive = active && ((hasRunId && active.runId === msg.runId)
            || (msg.conversationId && active.conversationId === msg.conversationId));
          const ownsIsolated = hasRunId && isolatedSessions.get(ws)?.runId === msg.runId;
          const slot = ownsActive ? sessions : ownsIsolated ? isolatedSessions : null;
          const scope = normalizeExecScope(msg.scope);
          if (slot) clearIdleClose(ws, slot);
          try {
            if (abortCtrl?.signal?.aborted || (abortCtrl?.runDeadlineAt && Date.now() >= abortCtrl.runDeadlineAt)) {
              throw new Error('Operation aborted by user');
            }
            if (restriction) throw new Error('Local actions are forbidden for MCP goals');
            assertScopeNotWider(ws, msg.runId, scope, { requireRun: true });
            let result;
            if (DESKTOP_ACTIONS.includes(msg.action?.action)) {
              const run = clientRuns.get(ws)?.get(msg.runId);
              if (scope !== 'computer' || run?.desktopAction !== msg.action.action) throw new Error('Desktop action requires the current Computer Use decision');
              run.desktopAction = undefined;
              run.desktopController ??= desktopControllerFactory();
              result = await run.desktopController.run(msg.action, { signal: abortCtrl.signal });
              abortCtrl.signal.throwIfAborted();
              if (msg.action.action === 'desktop_snapshot') {
                run.desktopFrameDigest = desktopFrameDigest(result.screenshot, result.screenMeta);
              }
            } else {
              result = { detail: await runLocalAction(msg.action, { scope, signal: abortCtrl.signal }) };
            }
            abortCtrl.signal.throwIfAborted();
            console.log(`[Bridge] Local action completed (scope ${scope})`);
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'local_result', id: msg.id, success: true, ...result }));
            }
          } catch (err) {
            if (isShuttingDown() && err.code === 'localCleanupFailed') {
              reportShutdownFailure('Local shell cleanup was not confirmed.');
            }
            console.log('[Bridge] Local action rejected');
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'local_result', id: msg.id, success: false, error: err.message }));
            }
          } finally {
            untrackQuery(ws, abortCtrl);
            if (slot?.has(ws)) armIdleClose(ws, SESSION_IDLE_LIMIT_MS, slot);
          }
          return;
        }

        if (msg.type === 'query_action') {
          const { id, step, model } = msg;
          const abortCtrl = queryAbortCtrl;
          const slot = sessionSlot(ws, msg);
          clearIdleClose(ws, slot);
          const requestId = crypto.randomUUID();
          const queryLog = { requestId, step, runId: msg.runId, toConsole: false };
          const hasPreviousAnswer = typeof msg.resultSchemaPreviousAnswer === 'string';
          const phase = msg.planOnly === true ? 'plan' : (msg.resultSchemaError || hasPreviousAnswer ? 'correction' : 'action');
          devLog('query started', '', { ...queryLog, kind: 'query.start', data: { phase } });

          let queueMs = 0;
          try {
            if (abortCtrl?.signal?.aborted) {
              throw new Error('Operation aborted by user');
            }
            if (restriction?.error) throw new Error(restriction.error);
            if (restriction && (msg.screenshot || (Array.isArray(msg.attachments) && msg.attachments.length))) {
              throw new Error('Files and screenshots are forbidden for MCP goals');
            }
            const attachments = withLocale(requestLocale, () => normalizeUserImages(msg.attachments));
            if (!attachments.ok) {
              throw new Error(attachments.error);
            }
            if (attachments.images.length > 0
              && (typeof msg.runId !== 'string' || !msg.runId.trim() || !clientRuns.get(ws)?.has(msg.runId))) {
              throw new Error(tForLocale(requestLocale, 'bridge.attachments.cannotLinkRun'));
            }
            rememberRunImages(ws, msg.runId, attachments.images);
            const images = runImagesFor(ws, msg.runId);
            if (!hasPreviousAnswer
              && (msg.attachmentsExpected === true || runImagesExpired(ws, msg.runId)) && images.length === 0) {
              throw Object.assign(new Error(tForLocale(requestLocale, 'bridge.attachments.missing')), {
                attachmentsMissing: true,
              });
            }
            queueMs = Date.now() - receivedAt;
            const scope = normalizeExecScope(msg.scope);
            if (!imageAttachmentsAllowed(scope) && images.length > 0) {
              throw new Error(withLocale(requestLocale, imageAttachmentScopeMessage));
            }
            const screenshot = withLocale(requestLocale, () => normalizeUserImages(msg.screenshot ? [msg.screenshot] : []));
            if (!screenshot.ok) {
              throw new Error(screenshot.error);
            }
            if (!agentSupportsImages(msg.backend) && (attachments.images.length > 0 || msg.screenToModel || screenshot.images.length > 0)) {
              throw new Error(tForLocale(requestLocale, 'bridge.screen.backendUnsupported', { backend: msg.backend }));
            }
            if (screenshot.images.length > 0) {
              if (msg.screenToModel !== true) throw new Error(tForLocale(requestLocale, 'bridge.screen.disabled'));
              if (!imageAttachmentsAllowed(scope)) throw new Error(withLocale(requestLocale, imageAttachmentScopeMessage));
              if (!modelScreenFrameFits(screenshot.images[0].data)) throw new Error(tForLocale(requestLocale, 'bridge.session.screenTooLarge'));
              if (msg.screenMeta?.source === 'desktop' && scope !== 'computer') throw new Error('Desktop screenshot requires the Computer Use scope');
            }
            const desktopRun = clientRuns.get(ws)?.get(msg.runId);
            if (desktopRun?.scope === 'computer') {
              if (scope === 'computer' && msg.screenMeta?.source === 'desktop') {
                const digest = desktopFrameDigest(screenshot.images[0], msg.screenMeta);
                if (!digest || digest !== desktopRun.desktopFrameDigest) {
                  resetDesktop(ws, msg.runId);
                  throw new Error('Desktop screenshot must match the latest desktop capture');
                }
                desktopRun.desktopFrameDigest = undefined;
              } else resetDesktop(ws, msg.runId);
            }
            const scopeNote = scope === 'browser' ? '' : ` · scope ${scope}`;
            console.log(`[Bridge] Querying ${msg.backend} session (${model || 'auto'}${scopeNote}) for step ${step} on ${publicPageUrl(msg.url)}`);
            const result = await askSession(ws, {
              ...msg,
              requestId,
              queryId: id,
              siteTools: restriction ? undefined : msg.siteTools,
              screenshot: screenshot.images[0] ?? null,
              mcpAllowedHosts: restriction?.allowedHosts,
            }, abortCtrl.signal);
            abortCtrl.signal.throwIfAborted();
            if (restriction) validateGoalAction(result.action, restriction, msg.url);
            const finished = result?.action?.action === 'done';
            rememberClientRunModel(ws, msg.runId, runLogMeta(ws, msg.runId, slot, msg));

            untrackQuery(ws, abortCtrl);

            const timings = {
              queueMs,
              sessionMs: result.timings?.sessionMs || 0,
              modelMs: result.timings?.modelMs || 0,
            };
            const usage = result.usage || null;
            console.log(summarizeTurnMetrics(step, usage, timings));

            if (ws.readyState === WebSocket.OPEN) {
              const runInfo = clientRuns.get(ws)?.get(msg.runId);
              if (runInfo?.scope === 'computer') {
                if (scope === 'computer' && phase === 'action' && DESKTOP_ACTIONS.includes(result.action?.action)) runInfo.desktopAction = result.action.action;
                else resetDesktop(ws, msg.runId);
              }
              if (runInfo && phase === 'action' && Number.isSafeInteger(step) && step >= 1) {
                runInfo.executionQuery = queryLog;
              }
              ws.send(JSON.stringify({
                type: 'action_result',
                id,
                requestId,
                success: true,
                action: result.action,
                attempt: result.attempt,
                retries: result.retries,
                reasoning: result.reasoning || '',
                usage,
                timings,
              }));
            }
            devLog('query succeeded', '', { ...queryLog, kind: 'query.result', data: { success: true, done: finished } });
            armIdleClose(ws, SESSION_IDLE_LIMIT_MS, slot);
            armRunImagesIdle(ws, msg.runId);
            const activeSession = slot.get(ws);
            if (!finished
              && phase !== 'correction'
              && !restriction
              && (!standbySessions.get(ws)?.conversationId || msg.conversationId === standbySessions.get(ws)?.conversationId)
              && activeSession?.turns >= REANCHOR_TURN_LIMIT - 1) {
              armStandbySession(ws, {
                backend: msg.backend,
                model: msg.model,
                effort: msg.effort,
                scope: msg.scope,
                conversationId: msg.conversationId,
                screenToModel: msg.screenToModel,
                runId: msg.runId,
                goal: msg.goal,
                threadContext: msg.threadContext,
                reanchored: true,
              });
            }
          } catch (err) {
            if (err?.attachmentsMissing !== true) resetDesktop(ws, msg.runId);
            untrackQuery(ws, abortCtrl);
            const cleanupFailed = err?.code === 'AGENT_CLEANUP_FAILED';
            const aborted = abortCtrl.signal.aborted && !cleanupFailed;
            const abortReason = abortCtrl.signal.reason;
            const waitingForExit = !aborted && err?.code === 'AGENT_PREVIOUS_PROCESS_PENDING';
            const paused = waitingForExit || (!cleanupFailed && abortReason === PAUSE_ABORT_REASON);
            if (!paused) {
              forgetRunImages(ws, msg.runId);
            }
            const authFailed = !aborted && err?.code === 'AGENT_NOT_LOGGED_IN';
            let error;
            if (cleanupFailed) {
              error = err.message;
            } else if (waitingForExit) {
              error = tForLocale(requestLocale, 'bridge.session.previousProcessPending');
            } else if (paused) {
              error = tForLocale(requestLocale, 'bridge.session.paused');
            } else if (aborted) {
              error = tForLocale(requestLocale, abortReason === LIMIT_OUTCOME.TIME ? 'bridge.session.timeLimitExceeded' : 'bridge.session.aborted');
            } else if (authFailed) {
              error = tForLocale(requestLocale, 'bridge.session.authFailed');
            } else if (err instanceof AgentSessionError) {
              const key = err.errorKey || SESSION_ERROR_KEYS.get(err.code);
              error = tForLocale(requestLocale, key ?? 'bridge.session.requestFailed', err.errorKey ? err.errorParams : undefined);
            } else if (err?.code === 'AGENT_BUDGET_EXHAUSTED' || (err?.budgetExhausted && !err?.message)) {
              error = tForLocale(requestLocale, 'bridge.session.budgetExhausted');
            } else {
              error = err?.message || tForLocale(requestLocale, 'bridge.session.actionFailed');
            }
            const usage = err?.usage || null;
            const errorMeta = runLogMeta(ws, msg.runId, slot, msg, err?.runLogMeta);
            rememberClientRunModel(ws, msg.runId, errorMeta);
            devLog('query failed', '', { ...queryLog, kind: 'query.result', data: { success: false } });
            const timings = { queueMs, sessionMs: err?.timings?.sessionMs || 0, modelMs: err?.timings?.modelMs || 0 };
            if (aborted) {
              console.log(`[Bridge] Step ${step ?? '?'} ${paused ? 'paused' : 'aborted'}`);
              devLog(`step aborted (step ${step ?? '?'})`, error, {
                kind: 'error',
                step,
                runId: msg?.runId,
                requestId,
                ...errorMeta,
                aborted: true,
                usage,
                usageUnit: 'per-turn',
                timings,
                toConsole: false,
                errorType: paused ? 'paused' : 'aborted',
              });
            } else {
              const errorType = supportErrorType(err);
              console.log(`[Bridge] Step ${Number.isSafeInteger(step) ? step : '?'} failed: ${errorType} (request ${requestId})`);
              console.log(summarizeTurnMetrics(step, usage, timings));
              if (authFailed) {
                invalidateAgentStatus(msg.backend);
              }
              devLog(`step failed (step ${step ?? '?'})`, error, {
                kind: 'error',
                step,
                runId: msg?.runId,
                requestId,
                ...errorMeta,
                usage,
                usageUnit: 'per-turn',
                timings,
                toConsole: false,
                errorType,
              });
            }
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({
                type: 'action_result',
                id,
                success: false,
                attachmentsMissing: err?.attachmentsMissing === true ? true : undefined,
                error,
                budgetExhausted: !aborted && err?.budgetExhausted ? true : undefined,
                authFailedBackend: authFailed ? msg.backend : undefined,
                aborted,
                paused,
                usage,
                timings,
                retries: err.retries,
              }));
            }
            if (paused && slot.get(ws) && !slot.get(ws).dead) {
              markRunPaused(ws, msg.runId || '');
            } else {
              unmarkRunPaused(ws, msg.runId || '');
              await closeSession(ws, slot, Boolean(msg.conversationId));
            }
          }
        }
      });
    }));

    ws.on('close', () => {
      connection.closed = true;
      abortQueries(ws);
      resetDesktop(ws);
      for (const [runId] of clientRuns.get(ws) ?? []) {
        if (endedRuns.get(ws)?.has(runId)) continue;
        devLog('run connection lost', '', {
          kind: 'run.end',
          runId,
          ...runLogMeta(ws, runId),
          data: { connectionLost: true },
          toConsole: false,
        });
      }
      if (!isShuttingDown()) {
        enqueueMessage(ws, async () => {
          await closeSession(ws);
          await closeSession(ws, isolatedSessions);
        });
      }
      forgetClientRunImages(ws);
      forgetMcpPanel(ws);
      unmarkRunPaused(ws);
      clientRuns.delete(ws);
      clientLocales.delete(ws);
      endedRuns.delete(ws);
      mcpGoalRuns.delete(ws);
      console.log('[Bridge] Client disconnected');
    });

    ws.on('error', (err) => {
      console.warn('[Bridge] WebSocket client error:', err.message);
    });
  };
}
