import http from 'http';
import crypto from 'crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { AgySessionError, cleanupStaleDirs, shouldReanchor, REANCHOR_TURN_LIMIT } from './backends/agy-session.js';
import { agentSupportsImages, closeAgentStatusChecks, getAgentStatus, invalidateAgentStatus, resolveAgentBackend } from './backends/agent-backends.js';
import { PAUSE_ABORT_REASON } from './backends/agent-process.js';
import { isDevMode, isDevRawMode, devLog, flushDevLog, supportErrorType } from './core/dev-log.js';
import { isMainModule } from './core/main-module.js';
import { runLocalAction } from './local/local-actions.js';
import { IMAGE_ATTACHMENT_SCOPE_MESSAGE, imageAttachmentsAllowed, isWiderScope, normalizeExecScope } from '../extension/shared/exec-scope.js';
import { publicPageUrl } from '../extension/agent/page-tools.js';
import { normalizeUserImages } from '../extension/settings/user-images.js';
import { modelScreenFrameFits } from '../extension/agent/media/screen-capture.js';
import { pickDefaultModel } from '../extension/shared/model-options.js';
import { supportActionExecution } from '../extension/shared/action-execution.js';
import { supportPreQueryFailure } from '../extension/shared/pre-query-failure.js';
import { LIMIT_OUTCOME } from '../extension/shared/limit-outcomes.js';
import { handleMcpRpc, incomingQueryScope, isRpcRequest, MCP_PROTOCOL_VERSIONS } from './mcp/mcp-protocol.js';
import { MCP_GOAL_ERRORS, mcpGoalActionError, normalizeMcpAllowedHosts } from '../extension/mcp/mcp-policy.js';
import { completeMcpResult, dispatchMcpTool, forgetMcpPanel, forwardMcpProgress, noteMcpPanel } from './mcp/mcp-hub.js';
import { bridgeRevision, bridgeSourceRevision, extensionSourceRevision, MESSAGE_CONTRACT_ID } from './build-identity.js';
import {
  AUTH_SUBPROTOCOL,
  AUTH_TOKEN_PREFIX,
  DEFAULT_EXTENSION_ID,
  ensureSharedToken,
  extractHttpToken,
  extractWsToken,
  getAllowedExtensionOrigins,
  getOrCreateSharedToken,
  isAllowedExtensionOrigin,
  isAllowedHost,
  isLoopbackAddress,
  getSharedTokenFile,
  loadSharedToken,
  maskToken,
  restrictTokenFile,
  tokensMatch,
} from './core/auth.js';
import {
  SESSION_IDLE_LIMIT_MS,
  STANDBY_IDLE_LIMIT_MS,
  abortQueries,
  armIdleClose,
  armQueryDeadline,
  armRunImagesIdle,
  armStandbySession,
  askSession,
  canReuseSession,
  claimStandbySession,
  clearIdleClose,
  closeAllSessions,
  closeAllStandbySessions,
  closeRunSession,
  closeSession,
  closeStandbySession,
  drainSessionWork,
  enqueueMessage,
  forgetClientRunImages,
  forgetRunImages,
  isolatedSessions,
  markRunPaused,
  rememberRunImages,
  rememberSession,
  resetSessionFactory,
  runImagesExpired,
  runImagesFor,
  sessionSlot,
  sessions,
  setSessionFactory,
  standbySessions,
  summarizeTurnMetrics,
  trackQuery,
  unmarkRunPaused,
  untrackQuery,
} from './core/session-registry.js';

const SESSION_ERROR_MESSAGES = new Map([
  ['AGY_SESSION_ENDED', 'CLI 세션이 종료되었습니다.'],
  ['AGY_SESSION_TIMEOUT', 'CLI 응답 대기 시간이 초과되었습니다.'],
  ['AGY_SESSION_ABORTED', '작업이 중지되었습니다.'],
  ['ABORTED', '작업이 중지되었습니다.'],
  ['PAUSED', '질의가 일시정지되었습니다.'],
  ['AGY_SCREEN_UNSUPPORTED', '이 세션은 화면 캡처를 받을 수 없습니다.'],
  ['AGY_SCREEN_LIMIT', '이번 실행에서 보낼 수 있는 화면 캡처 수를 초과했습니다.'],
  ['AGY_SCREEN_TOO_LARGE', '화면 캡처가 모델 전송 크기 제한을 넘습니다.'],
]);

export {
  AUTH_SUBPROTOCOL,
  AUTH_TOKEN_PREFIX,
  DEFAULT_EXTENSION_ID,
  extractHttpToken,
  extractWsToken,
  getAllowedExtensionOrigins,
  getOrCreateSharedToken,
  isAllowedExtensionOrigin,
  isAllowedHost,
  loadSharedToken,
  maskToken,
  restrictTokenFile,
  tokensMatch,
  SESSION_IDLE_LIMIT_MS,
  STANDBY_IDLE_LIMIT_MS,
  armIdleClose,
  armRunImagesIdle,
  armStandbySession,
  askSession,
  claimStandbySession,
  closeAllSessions,
  closeAllStandbySessions,
  closeRunSession,
  closeSession,
  closeStandbySession,
  forgetClientRunImages,
  forgetRunImages,
  rememberRunImages,
  rememberSession,
  resetSessionFactory,
  runImagesFor,
  sessions,
  setSessionFactory,
  standbySessions,
  summarizeTurnMetrics,
};

const HOST = process.env.AGY_BRIDGE_HOST || '127.0.0.1';
const PORT = parseInt(process.env.AGY_BRIDGE_PORT || '8765', 10);

function bridgeIdentityFields() {
  return {
    bridgeRevision: bridgeRevision(),
    bridgeSourceRevision: bridgeSourceRevision(),
    extensionSourceRevision: extensionSourceRevision(),
    messageContract: MESSAGE_CONTRACT_ID,
  };
}

const clientRuns = new WeakMap();
const MAX_ENDED_RUNS = 2000;
const endedRuns = new Set();
const mcpGoalRuns = new WeakMap();

function goalRestriction(ws, msg) {
  let runs = mcpGoalRuns.get(ws);
  const runId = typeof msg.runId === 'string' ? msg.runId : '';
  if (!runId.trim() && (msg.type === 'query_action' || msg.type === 'local_action')
    && (msg.mcpGoal === true || runs?.size)) {
    return { allowedHosts: [], error: 'MCP goal runId is required' };
  }
  let restriction = runs?.get(runId);
  if (msg.type === 'query_action' && msg.mcpGoal === true && !restriction) {
    let error = '';
    let allowedHosts = [];
    try { allowedHosts = normalizeMcpAllowedHosts(msg.allowedHosts); } catch (err) { error = err.message; }
    restriction = { allowedHosts, error };
    if (!runs) { runs = new Map(); mcpGoalRuns.set(ws, runs); }
    runs.set(runId, restriction);
  }
  return restriction || null;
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
  unmarkRunPaused(ws, runId);
  forgetRunImages(ws, runId);
  if (standbySessions.get(ws)?.runId === runId) await closeStandbySession(ws);
  for (const slot of [sessions, isolatedSessions]) {
    if (slot.get(ws)?.runId === runId) await closeSession(ws, slot, false);
  }
}

function forgetClientRun(ws, runId) {
  clientRuns.get(ws)?.delete(runId);
  unmarkRunPaused(ws, runId);
}

function listeningPort() {
  const addr = server.address();
  return addr && typeof addr === 'object' ? addr.port : PORT;
}
const MCP_BODY_LIMIT = 65536;
const MCP_BODY_TIMEOUT_MS = 10_000;
const HTTP_SHUTDOWN_GRACE_MS = 1_000;
let shuttingDown = false;
let shutdownFailed = false;

function rejectDuringShutdown(res) {
  res.writeHead(503, { Connection: 'close', 'Content-Type': 'text/plain' });
  res.end('Bridge shutting down');
}

function mcpJson(res, status, body, headers = {}) {
  res.removeHeader('Access-Control-Allow-Origin');
  res.removeHeader('Access-Control-Allow-Headers');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(JSON.stringify(body));
}

function readHttpBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const finish = (error) => {
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', finish);
      req.off('close', onClose);
      if (error) reject(error);
      else resolve(Buffer.concat(chunks, size));
    };
    const onData = (chunk) => {
      size += chunk.length;
      if (size > limit) {
        finish(Object.assign(new Error('body too large'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => finish();
    const onClose = () => finish(new Error('request closed before the body was received'));
    const timer = setTimeout(() => {
      finish(Object.assign(new Error('request body timeout'), { status: 408 }));
    }, MCP_BODY_TIMEOUT_MS).unref();
    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', finish);
    req.once('close', onClose);
  });
}

const mcpSessionKey = crypto.randomBytes(32);
const mcpRequests = new Map();
const mcpStdioScope = /^[0-9a-f]{32}$/;

function signMcpSession(id) {
  return crypto.createHmac('sha256', mcpSessionKey).update(id).digest('hex');
}

function validMcpSession(session) {
  if (!/^[0-9a-f]{32}\.[0-9a-f]{64}$/.test(session)) return false;
  return crypto.timingSafeEqual(
    Buffer.from(session.slice(33), 'hex'),
    Buffer.from(signMcpSession(session.slice(0, 32)), 'hex'),
  );
}

function mcpRequestKey(scope, id) {
  return scope && (typeof id === 'string' || Number.isFinite(id)) ? JSON.stringify([scope, id]) : null;
}

async function handleMcpHttp(req, res) {
  res.removeHeader('Access-Control-Allow-Origin');
  res.removeHeader('Access-Control-Allow-Headers');
  if (req.headers.origin) {
    mcpJson(res, 403, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Forbidden' } });
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST', 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }
  if (!tokensMatch(extractHttpToken(req))) {
    mcpJson(res, 401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } });
    return;
  }
  const protocolVersion = req.headers['mcp-protocol-version'] ?? '2025-03-26';
  if (!MCP_PROTOCOL_VERSIONS.includes(protocolVersion)) {
    mcpJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Unsupported MCP protocol version' } });
    return;
  }
  let raw;
  try {
    raw = await readHttpBody(req, MCP_BODY_LIMIT);
  } catch (err) {
    if (res.destroyed || req.socket.destroyed) return;
    const status = err.status || 400;
    const message = status === 413
      ? `요청 본문이 ${MCP_BODY_LIMIT}바이트 상한을 초과했습니다.`
      : status === 408 ? '요청 본문 수신 시간이 초과되었습니다.' : 'Parse error';
    mcpJson(
      res,
      status,
      { jsonrpc: '2.0', id: null, error: { code: -32700, message } },
      { Connection: 'close' },
    );
    return;
  }
  if (shuttingDown) return rejectDuringShutdown(res);
  let message;
  try {
    message = JSON.parse(raw.toString('utf8') || 'null');
  } catch {
    mcpJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  const session = req.headers['mcp-session-id'];
  if (session !== undefined && !validMcpSession(session)) {
    mcpJson(res, 404, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Unknown MCP session' } });
    return;
  }
  const stdioScope = req.headers['x-mcp-stdio-request'];
  const scope = session ?? (mcpStdioScope.test(stdioScope) ? stdioScope : null);
  const rpc = isRpcRequest(message);
  const hasId = rpc && Object.hasOwn(message, 'id');
  if (rpc && !hasId && message.method === 'notifications/cancelled') {
    mcpRequests.get(mcpRequestKey(scope, message.params?.requestId))?.abort();
    res.writeHead(202);
    res.end();
    return;
  }
  const initializing = hasId && message.method === 'initialize';
  const key = hasId && !initializing ? mcpRequestKey(scope, message.id) : null;
  if (mcpRequests.has(key)) {
    mcpJson(res, 400, { jsonrpc: '2.0', id: message.id, error: { code: -32600, message: 'Request ID already in use' } });
    return;
  }
  const controller = hasId && !initializing ? new AbortController() : null;
  if (key) mcpRequests.set(key, controller);
  const stream = hasId && message.method === 'tools/call'
    && String(req.headers.accept || '').split(',').some((item) => {
      const [type, ...parameters] = item.trim().toLowerCase().split(';');
      return type.trim() === 'text/event-stream' && !parameters.some((param) => /^q\s*=\s*0(?:\.0*)?$/.test(param.trim()));
    });
  const startStream = () => {
    if (res.headersSent || res.destroyed || res.writableEnded) return;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.flushHeaders();
  };
  const sendEvent = (value) => {
    if (controller?.signal.aborted || res.destroyed || res.writableEnded) return;
    startStream();
    res.write(`event: message\ndata: ${JSON.stringify(value)}\n\n`);
  };
  const abortOnClose = () => controller?.abort();
  let response;
  try {
    response = await handleMcpRpc(message, {
      onProgress: stream ? sendEvent : undefined,
      callTool: (name, args, context) => {
        if (shuttingDown) return { ok: false, error: 'Bridge shutting down' };
        console.log(`[Bridge] MCP ${name}`);
        const execution = name === 'run_goal' || name === 'run_shortcut';
        if (!execution && controller) {
          if (res.destroyed) abortOnClose();
          else res.once('close', abortOnClose);
        }
        const result = dispatchMcpTool(name, args, { ...context, signal: controller?.signal });
        if (key && stream && execution) startStream();
        return result;
      },
    });
  } finally {
    res.off('close', abortOnClose);
    if (key) mcpRequests.delete(key);
  }
  if (res.destroyed) return;
  if (controller?.signal.aborted) {
    if (!res.headersSent) res.writeHead(202);
    res.end();
    return;
  }
  if (initializing && response?.result) {
    const id = crypto.randomBytes(16).toString('hex');
    res.setHeader('Mcp-Session-Id', `${id}.${signMcpSession(id)}`);
  }
  if (!response) {
    res.writeHead(202);
    res.end();
    return;
  }
  if (stream) {
    sendEvent(response);
    res.end();
    return;
  }
  mcpJson(res, 200, response);
}

const server = http.createServer((req, res) => {
  if (shuttingDown) return rejectDuringShutdown(res);

  if (!isLoopbackAddress(req.socket.remoteAddress)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    return res.end('Forbidden: Only 127.0.0.1 allowed');
  }

  if (!isAllowedHost(req.headers.host, listeningPort())) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    return res.end('Forbidden: Invalid Host');
  }

  const origin = req.headers.origin || '';
  if (isAllowedExtensionOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, x-bridge-token');

  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host}`);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    return res.end('Bad Request: Invalid URL');
  }

  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ status: 'ok', time: Date.now() }));
  }

  if (url.pathname === '/status') {
    if (!isAllowedExtensionOrigin(req.headers.origin || '') && !tokensMatch(extractHttpToken(req))) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('Forbidden');
    }
    Promise.resolve().then(() => getAgentStatus(resolveAgentBackend(url.searchParams.get('backend')))).then((status) => {
      const publicStatus = status && typeof status === 'object' ? { ...status } : status;
      if (publicStatus && typeof publicStatus === 'object') {
        delete publicStatus.agyPath;
        delete publicStatus.cliPath;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        bridge: 'running',
        host: HOST,
        port: listeningPort(),
        ...bridgeIdentityFields(),
        agent: publicStatus,
        ...(publicStatus?.backend === 'agy' ? { agy: publicStatus } : {}),
      }));
    }).catch((err) => {
      if (err?.code === 'bridgeShuttingDown') {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('Bridge shutting down');
        return;
      }
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Status check failed');
    });
    return;
  }

  if (url.pathname === '/mcp') {
    handleMcpHttp(req, res).catch(() => {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) res.end();
      else mcpJson(res, 500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } });
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not Found');
});

export const WS_MAX_PAYLOAD_BYTES = 64 * 1024 * 1024;

export const wss = new WebSocketServer({
  noServer: true,
  maxPayload: WS_MAX_PAYLOAD_BYTES,
  handleProtocols: (protocols) => (protocols.has(AUTH_SUBPROTOCOL) ? AUTH_SUBPROTOCOL : false),
});

function guardMessageHandler(handler) {
  return (raw) => {
    try {
      handler(raw);
    } catch (err) {
      console.error('[Bridge] Unexpected error while handling a message:', err);
    }
  };
}

function reportShutdownFailure(error) {
  shutdownFailed = true;
  console.error('[Bridge] shutdown failed:', error);
}

export async function shutdownBridge() {
  if (shuttingDown) return;
  shuttingDown = true;
  const deadline = setTimeout(() => {
    reportShutdownFailure('Timed out waiting for work and connections to close; cleanup was not confirmed.');
    process.exit(1);
  }, 15000);

  const httpClosed = new Promise((resolve, reject) => {
    const forceClose = setTimeout(() => server.closeAllConnections(), HTTP_SHUTDOWN_GRACE_MS).unref();
    server.close((err) => {
      clearTimeout(forceClose);
      if (err && err.code !== 'ERR_SERVER_NOT_RUNNING') reject(err);
      else resolve();
    });
    server.closeIdleConnections();
  });
  const wsClosed = new Promise((resolve, reject) => {
    wss.close((err) => err ? reject(err) : resolve());
  });
  for (const client of wss.clients) {
    forgetMcpPanel(client);
    try {
      client.close(1001, 'bridge shutdown');
    } catch (err) {
      reportShutdownFailure(err);
      client.terminate();
    }
  }

  const results = await Promise.allSettled([httpClosed, wsClosed, closeAgentStatusChecks(), drainSessionWork()]);
  for (const result of results) {
    if (result.status === 'rejected') reportShutdownFailure(result.reason);
  }
  try {
    await flushDevLog();
  } catch (err) {
    reportShutdownFailure(err);
  }
  clearTimeout(deadline);
  process.exit(shutdownFailed ? 1 : 0);
}

let shutdownInstalled = false;
export function installBridgeShutdown() {
  if (shutdownInstalled) return;
  shutdownInstalled = true;
  process.on('SIGINT', shutdownBridge);
  process.on('SIGTERM', shutdownBridge);
}

installBridgeShutdown();

server.on('upgrade', (req, socket, head) => {
  if (shuttingDown) {
    socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    return;
  }

  if (!isLoopbackAddress(socket.remoteAddress)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }

  if (!isAllowedHost(req.headers.host, listeningPort())) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }

  const origin = req.headers.origin;
  if (origin && !isAllowedExtensionOrigin(origin)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    console.warn('[Bridge] Rejected WebSocket connection: origin not allowed');
    return;
  }

  const providedToken = extractWsToken(req);

  if (!tokensMatch(providedToken)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    console.warn('[Bridge] Rejected WebSocket connection: missing or invalid token');
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req);
  });
});

wss.on('connection', (ws) => {
  ws.on('message', guardMessageHandler((raw) => {
    if (shuttingDown) return;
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

    let queryAbortCtrl = null;
    const receivedAt = Date.now();
    if (msg.type === 'abort_query') {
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
      abortQueries(ws, {
        queryId: msg.queryId,
        runId: msg.runId || '',
      });
      return;
    }
    if (msg.type === 'pause_run') {
      markRunPaused(ws, msg.runId || '');
      return;
    }
    if (msg.type === 'stop') {
      unmarkRunPaused(ws);
      abortQueries(ws);
    }
    if (msg.type === 'end_run') {
      if (typeof msg.runId !== 'string' || !msg.runId.trim()) return;
      if (!endedRuns.has(msg.runId)) {
        abortQueries(ws, {
          runId: msg.runId,
          reason: msg.outcome === LIMIT_OUTCOME.TIME ? LIMIT_OUTCOME.TIME : undefined,
        });
      }
    }

    const restriction = goalRestriction(ws, msg);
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
        msg.backend = registerClientRun(ws, msg.runId, msg.scope, backend, msg.model, msg.effort);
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
              error: status.error,
              details: status.details,
              availableModels: status.availableModels || [],
              defaultModel: status.backend === 'agy' ? pickDefaultModel(status.availableModels) : status.defaultModel,
              modelEfforts: status.modelEfforts,
              modelCatalogReason: status.modelCatalogReason,
              agyPath: status.agyPath,
              cliPath: status.cliPath,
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
        if (shuttingDown) return;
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
        if (!endedRuns.has(runId)) {
          if (endedRuns.size === MAX_ENDED_RUNS) endedRuns.delete(endedRuns.values().next().value);
          endedRuns.add(runId);
          const preQueryFailure = msg.outcome === 'error' ? supportPreQueryFailure(msg.preQueryFailure) : undefined;
          devLog('run ended', '', {
            kind: 'run.end',
            runId,
            ...runLogMeta(ws, runId, null, msg),
            ...(Number.isInteger(msg.step) && msg.step >= 0 ? { step: msg.step } : {}),
            data: { outcome: msg.outcome, steps: msg.steps, endedAt: msg.endedAt, preQueryFailure },
            toConsole: false,
          });
          if (msg.outcome === LIMIT_OUTCOME.TIME) {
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
          const detail = await runLocalAction(msg.action, { scope, signal: abortCtrl.signal });
          console.log(`[Bridge] Local action completed (scope ${scope})`);
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'local_result', id: msg.id, success: true, detail }));
          }
        } catch (err) {
          if (shuttingDown && err.code === 'localCleanupFailed') {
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
          const attachments = normalizeUserImages(msg.attachments);
          if (!attachments.ok) {
            throw new Error(attachments.error);
          }
          if (attachments.images.length > 0
            && (typeof msg.runId !== 'string' || !msg.runId.trim() || !clientRuns.get(ws)?.has(msg.runId))) {
            throw new Error('이미지 첨부를 현재 실행에 연결할 수 없습니다.');
          }
          rememberRunImages(ws, msg.runId, attachments.images);
          const images = runImagesFor(ws, msg.runId);
          if (!hasPreviousAnswer
            && (msg.attachmentsExpected === true || runImagesExpired(ws, msg.runId)) && images.length === 0) {
            throw Object.assign(new Error('이미지 첨부를 복구하지 못해 현재 실행을 중단했습니다. 이미지를 다시 첨부해 새 실행을 시작해 주세요.'), {
              attachmentsMissing: true,
            });
          }
          queueMs = Date.now() - receivedAt;
          const scope = normalizeExecScope(msg.scope);
          if (!imageAttachmentsAllowed(scope) && images.length > 0) {
            throw new Error(IMAGE_ATTACHMENT_SCOPE_MESSAGE);
          }
          const screenshot = normalizeUserImages(msg.screenshot ? [msg.screenshot] : []);
          if (!screenshot.ok) {
            throw new Error(screenshot.error);
          }
          if (!agentSupportsImages(msg.backend) && (attachments.images.length > 0 || msg.screenToModel || screenshot.images.length > 0)) {
            throw new Error(`${msg.backend} does not support images in the browser bridge.`);
          }
          if (screenshot.images.length > 0) {
            if (msg.screenToModel !== true) throw new Error('화면을 모델에 보내기가 켜진 질의에서만 화면을 보낼 수 있습니다.');
            if (!imageAttachmentsAllowed(scope)) throw new Error(IMAGE_ATTACHMENT_SCOPE_MESSAGE);
            if (!modelScreenFrameFits(screenshot.images[0].data)) throw new Error('화면 캡처가 모델 전송 크기 제한을 넘습니다.');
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
          untrackQuery(ws, abortCtrl);
          const aborted = abortCtrl.signal.aborted;
          const abortReason = abortCtrl.signal.reason;
          const waitingForExit = !aborted && err?.code === 'AGENT_PREVIOUS_PROCESS_PENDING';
          const paused = waitingForExit || abortReason === PAUSE_ABORT_REASON;
          if (!paused) {
            forgetRunImages(ws, msg.runId);
          }
          const authFailed = !aborted && err?.code === 'AGENT_NOT_LOGGED_IN';
          let error;
          if (waitingForExit) {
            error = '이전 CLI 프로세스가 아직 종료되지 않아 현재 단계를 보류했습니다. 해당 프로세스가 종료된 뒤 \'계속\'을 누르면 같은 단계부터 다시 시도합니다.';
          } else if (paused) {
            error = '질의가 일시정지되었습니다.';
          } else if (aborted) {
            error = abortReason === LIMIT_OUTCOME.TIME ? '최대 실행 시간을 초과했습니다.' : '작업이 중지되었습니다.';
          } else if (authFailed) {
            error = 'CLI에 다시 로그인해 주세요.';
          } else if (err instanceof AgySessionError) {
            error = SESSION_ERROR_MESSAGES.get(err.code) ?? 'CLI 요청에 실패했습니다.';
          } else {
            error = err?.message || '행동 결정 실패';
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
    abortQueries(ws);
    for (const [runId] of clientRuns.get(ws) ?? []) {
      if (endedRuns.has(runId)) continue;
      devLog('run connection lost', '', {
        kind: 'run.end',
        runId,
        ...runLogMeta(ws, runId),
        data: { connectionLost: true },
        toConsole: false,
      });
    }
    if (!shuttingDown) {
      enqueueMessage(ws, async () => {
        await closeSession(ws);
        await closeSession(ws, isolatedSessions);
      });
    }
    forgetClientRunImages(ws);
    forgetMcpPanel(ws);
    unmarkRunPaused(ws);
    clientRuns.delete(ws);
    mcpGoalRuns.delete(ws);
    console.log('[Bridge] Client disconnected');
  });

  ws.on('error', (err) => {
    console.warn('[Bridge] WebSocket client error:', err.message);
  });
});

export function startBridge(port = PORT, host = HOST) {
  cleanupStaleDirs();
  return new Promise((resolve, reject) => {
    const onListenError = (err) => {
      if (err.code === 'EADDRINUSE') {
        console.error(`[Bridge Error] Port ${port} is already in use by another process. Please stop the existing bridge or set AGY_BRIDGE_PORT=<port>.`);
      }
      reject(err);
    };
    server.once('error', onListenError);
    server.listen(port, host, () => {
      server.off('error', onListenError);
      let token;
      try {
        token = ensureSharedToken();
      } catch (err) {
        server.close(() => reject(err));
        return;
      }
      const boundPort = server.address().port;
      console.log(`=================================================`);
      console.log(`agy-browser-use Bridge Server`);
      console.log(`Listening on: ws://${host}:${boundPort}`);
      const tokenLocation = process.env.AGY_BRIDGE_TOKEN?.trim() ? 'AGY_BRIDGE_TOKEN' : getSharedTokenFile();
      console.log(`Shared token source: ${tokenLocation}`);
      if (isDevMode()) {
        console.log(isDevRawMode()
          ? 'Dev mode: recording prompts, reasoning, and actions (page content included; owner-only raw log)'
          : 'Dev mode: support log only (latency, tokens, error type, version; page content omitted)');
      }
      console.log(`=================================================`);
      resolve({ server, port: boundPort, host, token });
    });
  });
}

if (isMainModule(import.meta.url)) {
  startBridge().catch((err) => {
    console.error('Failed to start bridge:', err);
    process.exit(1);
  });
}
