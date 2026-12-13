import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { spawnSync } from 'child_process';
import { WebSocketServer, WebSocket } from 'ws';
import { fileURLToPath } from 'url';
import { isAgyLoginFailure } from './agy-client.js';
import { AgySessionError, cleanupStaleDirs, modelTurnCount, shouldReanchor, REANCHOR_TURN_LIMIT } from './agy-session.js';
import { agentSupportsImages, closeAgentStatusChecks, createAgentSession, getAgentStatus, invalidateAgentStatus, resolveAgentBackend } from './agent-backends.js';
import { PAUSE_ABORT_REASON } from './agent-process.js';
import { isDevMode, isDevRawMode, devLog, flushDevLog, supportErrorType } from './dev-log.js';
import { runLocalAction } from './local-actions.js';
import { IMAGE_ATTACHMENT_SCOPE_MESSAGE, imageAttachmentsAllowed, isWiderScope, normalizeExecScope } from '../extension/agent/exec-scope.js';
import { publicPageUrl } from '../extension/agent/page-tools.js';
import { normalizeUserImages } from '../extension/user-images.js';
import { normalizeUserInstructions } from '../extension/user-instructions.js';
import { modelScreenFrameFits } from '../extension/agent/screen-capture.js';
import { pickDefaultModel } from '../extension/model-options.js';
import { handleMcpRpc, incomingQueryScope, MCP_PROTOCOL_VERSIONS } from './mcp-protocol.js';
import { MCP_GOAL_ERRORS, mcpGoalActionError, normalizeMcpAllowedHosts } from '../extension/mcp-policy.js';
import { completeMcpResult, dispatchMcpTool, forgetMcpPanel, forwardMcpProgress, noteMcpPanel } from './mcp-hub.js';
import { bridgeRevision, bridgeSourceRevision, extensionSourceRevision, MESSAGE_CONTRACT_ID } from './build-identity.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const HOST = process.env.AGY_BRIDGE_HOST || '127.0.0.1';
const PORT = parseInt(process.env.AGY_BRIDGE_PORT || '8765', 10);
const TOKEN_FILE = path.join(__dirname, 'secret.token');

function bridgeIdentityFields() {
  return {
    bridgeRevision: bridgeRevision(),
    bridgeSourceRevision: bridgeSourceRevision(),
    extensionSourceRevision: extensionSourceRevision(),
    messageContract: MESSAGE_CONTRACT_ID,
  };
}

function runIcacls(args) {
  const result = spawnSync('icacls', args, { encoding: 'utf8', windowsHide: true });
  if (result.error || result.status !== 0) {
    throw new Error((result.stderr || result.stdout || result.error?.message || 'icacls failed').trim());
  }
  return result.stdout || '';
}

function parseIcaclsEntries(stdout, file) {
  const entries = [];
  const fileKey = file.toLowerCase();
  const quotedKey = `"${file}"`.toLowerCase();
  for (const line of stdout.split(/\r?\n/)) {
    let text = line.trim();
    if (!text) continue;
    const lower = text.toLowerCase();
    if (lower.startsWith(quotedKey)) text = text.slice(quotedKey.length).trim();
    else if (lower.startsWith(fileKey)) text = text.slice(file.length).trim();
    const match = text.match(/^(.*):((?:\([^)]+\))+)$/);
    if (!match) continue;
    entries.push({
      principal: match[1].trim(),
      inherited: match[2].includes('(I)'),
    });
  }
  return entries;
}

function principalTail(principal) {
  const parts = principal.split('\\');
  return parts[parts.length - 1];
}

function principalsMatch(left, right) {
  return left.localeCompare(right, undefined, { sensitivity: 'accent' }) === 0;
}

function isSystemPrincipal(principal) {
  return principalsMatch(principalTail(principal), 'SYSTEM') || principalsMatch(principal, 'S-1-5-18');
}

function isCurrentUserPrincipal(principal, username, whoamiName) {
  if (whoamiName && principalsMatch(principal, whoamiName)) return true;
  return principalsMatch(principalTail(principal), username);
}

function isAllowedTokenPrincipal(principal, username, whoamiName) {
  return isSystemPrincipal(principal) || isCurrentUserPrincipal(principal, username, whoamiName);
}

function currentWindowsUser() {
  const username = os.userInfo().username;
  const result = spawnSync('whoami', [], { encoding: 'utf8', windowsHide: true });
  const whoamiName = result.status === 0 ? (result.stdout || '').trim() : '';
  return { username, whoamiName };
}

function windowsTokenAclIsRestricted(file, username, whoamiName) {
  const entries = parseIcaclsEntries(runIcacls([file]), file);
  if (entries.length === 0) return false;
  if (entries.some((entry) => entry.inherited)) return false;
  if (entries.some((entry) => !isAllowedTokenPrincipal(entry.principal, username, whoamiName))) return false;
  if (!entries.some((entry) => isCurrentUserPrincipal(entry.principal, username, whoamiName))) return false;
  if (!entries.some((entry) => isSystemPrincipal(entry.principal))) return false;
  return true;
}

function restrictWindowsTokenFile(file) {
  const { username, whoamiName } = currentWindowsUser();
  const grantUser = whoamiName || username;
  runIcacls([file, '/inheritance:r']);
  const extras = [...new Set(
    parseIcaclsEntries(runIcacls([file]), file)
      .map((entry) => entry.principal)
      .filter((principal) => !isAllowedTokenPrincipal(principal, username, whoamiName)),
  )];
  if (extras.length > 0) {
    runIcacls([file, ...extras.flatMap((principal) => ['/remove', principal])]);
  }
  runIcacls([file, '/grant:r', `${grantUser}:F`, '/grant:r', 'SYSTEM:F']);
  if (!windowsTokenAclIsRestricted(file, username, whoamiName)) {
    throw new Error('token file ACL still grants another principal');
  }
  return true;
}

export function loadSharedToken(file, options = {}) {
  const restrict = options.restrict || restrictTokenFile;
  try {
    if (fs.existsSync(file)) {
      const saved = fs.readFileSync(file, 'utf8').trim();
      if (saved.length >= 16) {
        let secured = false;
        try {
          secured = restrict(file) === true;
        } catch {
          secured = false;
        }
        if (!secured) {
          console.warn('Could not secure bridge/secret.token. Recovery: remove extra ACEs or delete the file and restart.');
          return 'agy-' + crypto.randomBytes(24).toString('hex');
        }
        return saved;
      }
    }
  } catch (err) {
    console.warn('Could not read saved secret.token file:', err.message);
  }

  const token = 'agy-' + crypto.randomBytes(24).toString('hex');
  try {
    fs.writeFileSync(file, token, { encoding: 'utf8', mode: 0o600 });
  } catch (err) {
    console.warn('Could not persist secret.token file:', err.message);
    return token;
  }
  let secured = false;
  try {
    secured = restrict(file) === true;
  } catch {
    secured = false;
  }
  if (!secured) {
    try {
      if (fs.readFileSync(file, 'utf8') === token) fs.unlinkSync(file);
    } catch {
    }
    console.warn('Could not secure bridge/secret.token. Recovery: remove extra ACEs or delete the file and restart.');
    return 'agy-' + crypto.randomBytes(24).toString('hex');
  }
  return token;
}

export function getOrCreateSharedToken() {
  if (process.env.AGY_BRIDGE_TOKEN) {
    return process.env.AGY_BRIDGE_TOKEN.trim();
  }
  return loadSharedToken(TOKEN_FILE);
}

export function restrictTokenFile(file) {
  try {
    if (process.platform !== 'win32') {
      if ((fs.statSync(file).mode & 0o077) !== 0) fs.chmodSync(file, 0o600);
      return (fs.statSync(file).mode & 0o077) === 0;
    }
    return restrictWindowsTokenFile(file);
  } catch (err) {
    console.warn('Could not restrict secret.token permissions:', err.message);
    return false;
  }
}

const SHARED_TOKEN = getOrCreateSharedToken();

export const DEFAULT_EXTENSION_ID = 'nefibgmnajbbgfafiohbgiekcdfocaci';
export const AUTH_SUBPROTOCOL = 'agy-bridge';
export const AUTH_TOKEN_PREFIX = 'agy-auth.';

export function getAllowedExtensionOrigins() {
  const configured = (process.env.AGY_EXTENSION_ID || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  const ids = configured.length ? configured : [DEFAULT_EXTENSION_ID];
  return ids.map((id) => `chrome-extension://${id}`);
}

export function isAllowedExtensionOrigin(origin) {
  if (!origin) return false;
  return getAllowedExtensionOrigins().includes(origin);
}

export function tokensMatch(provided, expected = SHARED_TOKEN) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !provided) return false;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

export function maskToken(token) {
  if (!token) return '(none)';
  return `${String(token).slice(0, 4)}${'*'.repeat(8)}`;
}

export function extractWsToken(req) {
  const header = req.headers['x-bridge-token'];
  if (typeof header === 'string' && header) return header;
  const protocols = String(req.headers['sec-websocket-protocol'] || '')
    .split(',')
    .map((p) => p.trim());
  for (const proto of protocols) {
    if (proto.startsWith(AUTH_TOKEN_PREFIX)) {
      return Buffer.from(proto.slice(AUTH_TOKEN_PREFIX.length), 'base64url').toString('utf8');
    }
  }
  return '';
}

export function isAllowedHost(hostHeader, port) {
  if (typeof hostHeader !== 'string' || !hostHeader) return false;
  const host = hostHeader.toLowerCase();
  return ['127.0.0.1', 'localhost', '[::1]'].some((name) => host === `${name}:${port}`);
}

export function extractHttpToken(req) {
  const header = req.headers['x-bridge-token'];
  if (typeof header === 'string' && header) return header;
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && /^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '');
  return '';
}

const clientRuns = new WeakMap();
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

const pausedRuns = new WeakMap();

function runIsPaused(ws, runId) {
  return Boolean(pausedRuns.get(ws)?.has(runId || ''));
}

function markRunPaused(ws, runId) {
  let runs = pausedRuns.get(ws);
  if (!runs) {
    runs = new Set();
    pausedRuns.set(ws, runs);
  }
  const key = runId || '';
  runs.add(key);
  clearIdleClose(ws, sessions);
  clearIdleClose(ws, isolatedSessions);
  if (key) clearRunImagesIdle(ws, key);
}

function unmarkRunPaused(ws, runId) {
  const runs = pausedRuns.get(ws);
  if (!runs) return;
  if (runId) runs.delete(runId);
  else runs.clear();
  if (runs.size === 0) pausedRuns.delete(ws);
}

function isClientPaused(ws) {
  return Boolean(pausedRuns.get(ws)?.size);
}

function registerClientRun(ws, runId, scope, backend) {
  if (typeof runId !== 'string' || !runId) return backend;
  let runs = clientRuns.get(ws);
  if (!runs) {
    runs = new Map();
    clientRuns.set(ws, runs);
  }
  if (!runs.has(runId)) runs.set(runId, { scope: normalizeExecScope(scope), backend });
  return runs.get(runId).backend;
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

function forgetClientRun(ws, runId) {
  clientRuns.get(ws)?.delete(runId);
  unmarkRunPaused(ws, runId);
}

function listeningPort() {
  const addr = server.address();
  return addr && typeof addr === 'object' ? addr.port : PORT;
}
const MCP_BODY_LIMIT = 65536;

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
    let settled = false;
    const onData = (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settled = true;
        req.off('data', onData);
        req.resume();
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    };
    req.on('data', onData);
    req.on('end', () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks));
      }
    });
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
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
    const status = err.status || 400;
    const message = status === 413
      ? `요청 본문이 ${MCP_BODY_LIMIT}바이트 상한을 초과했습니다.`
      : 'Parse error';
    mcpJson(
      res,
      status,
      { jsonrpc: '2.0', id: null, error: { code: -32700, message } },
      status === 413 ? { Connection: 'close' } : {},
    );
    return;
  }
  let message;
  try {
    message = JSON.parse(raw.toString('utf8') || 'null');
  } catch {
    mcpJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  const stream = message?.method === 'tools/call' && Object.hasOwn(message, 'id')
    && String(req.headers.accept || '').split(',').some((item) => {
      const [type, ...parameters] = item.trim().toLowerCase().split(';');
      return type.trim() === 'text/event-stream' && !parameters.some((param) => /^q\s*=\s*0(?:\.0*)?$/.test(param.trim()));
    });
  const sendEvent = (value) => {
    if (res.destroyed || res.writableEnded) return;
    if (!res.headersSent) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.flushHeaders();
    }
    res.write(`event: message\ndata: ${JSON.stringify(value)}\n\n`);
  };
  const response = await handleMcpRpc(message, {
    onProgress: stream ? sendEvent : undefined,
    callTool: async (name, args, context) => {
      console.log(`[Bridge] MCP ${name}`);
      return dispatchMcpTool(name, args, context);
    },
  });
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
  const remoteAddr = req.socket.remoteAddress;
  if (remoteAddr !== '127.0.0.1' && remoteAddr !== '::1' && remoteAddr !== '::ffff:127.0.0.1') {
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

  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ status: 'ok', time: Date.now() }));
  }

  if (url.pathname === '/token') {
    if (!isAllowedExtensionOrigin(req.headers.origin || '')) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('Forbidden');
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ token: SHARED_TOKEN }));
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
      if (!res.headersSent) mcpJson(res, 500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } });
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

const messageQueues = new WeakMap();

function enqueueMessage(ws, handler) {
  const prevPromise = messageQueues.get(ws) || Promise.resolve();
  const nextPromise = prevPromise
    .then(() => handler())
    .catch((err) => console.error('[Bridge] message queue error:', err));
  messageQueues.set(ws, nextPromise);
  return nextPromise;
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

const activeQueries = new Map();

function trackQuery(ws, ctrl) {
  let ctrls = activeQueries.get(ws);
  if (!ctrls) {
    ctrls = new Set();
    activeQueries.set(ws, ctrls);
  }
  ctrls.add(ctrl);
}

function untrackQuery(ws, ctrl) {
  if (ctrl?.deadlineTimer) {
    clearTimeout(ctrl.deadlineTimer);
    ctrl.deadlineTimer = null;
  }
  const ctrls = activeQueries.get(ws);
  if (!ctrls) return;
  ctrls.delete(ctrl);
  if (ctrls.size === 0) activeQueries.delete(ws);
}

function abortQueries(ws, { queryId = '', runId = '', reason = undefined } = {}) {
  const ctrls = activeQueries.get(ws);
  if (!ctrls) return;
  for (const ctrl of [...ctrls]) {
    if (queryId && ctrl.queryId !== queryId) continue;
    if (runId && ctrl.runId !== runId) continue;
    ctrls.delete(ctrl);
    if (ctrl.deadlineTimer) {
      clearTimeout(ctrl.deadlineTimer);
      ctrl.deadlineTimer = null;
    }
    try { ctrl.abort(reason); } catch (err) {
      console.warn('[Bridge] Failed to abort query:', err.message);
    }
  }
  if (ctrls.size === 0) activeQueries.delete(ws);
}

function armQueryDeadline(ctrl, deadlineAt) {
  const deadline = Number(deadlineAt);
  if (!Number.isFinite(deadline) || deadline <= 0) return;
  ctrl.runDeadlineAt = deadline;
  const delay = deadline - Date.now();
  if (delay <= 0) {
    try { ctrl.abort(); } catch {}
    return;
  }
  if (delay > 2147483647) return;
  ctrl.deadlineTimer = setTimeout(() => {
    ctrl.deadlineTimer = null;
    try { ctrl.abort(); } catch {}
  }, delay);
  ctrl.deadlineTimer.unref?.();
}
export const sessions = new Map();
const isolatedSessions = new Map();
export const STANDBY_IDLE_LIMIT_MS = 60000;
export const standbySessions = new Map();
const standbyTimers = new Map();
const standbyMetrics = { claimed: 0, unused: 0 };

function recordStandbyOutcome(outcome) {
  standbyMetrics[outcome] += 1;
  const total = standbyMetrics.claimed + standbyMetrics.unused;
  console.log(`[Bridge] Standby: claimed=${standbyMetrics.claimed} (${(100 * standbyMetrics.claimed / total).toFixed(1)}%), unused=${standbyMetrics.unused} (${(100 * standbyMetrics.unused / total).toFixed(1)}%), pending=${standbySessions.size}`);
}

function refreshStandbyTimer(ws) {
  clearStandbyTimer(ws);
  const timer = setTimeout(() => {
    closeStandbySession(ws).catch(() => {});
  }, STANDBY_IDLE_LIMIT_MS);
  timer.unref();
  standbyTimers.set(ws, timer);
}

function clearStandbyTimer(ws) {
  const timer = standbyTimers.get(ws);
  if (!timer) return;
  clearTimeout(timer);
  standbyTimers.delete(ws);
}

export async function closeStandbySession(ws, { rethrow = false } = {}) {
  clearStandbyTimer(ws);
  const standby = standbySessions.get(ws);
  if (!standby) return;
  standbySessions.delete(ws);
  recordStandbyOutcome('unused');
  try {
    await standby.close();
  } catch (err) {
    console.warn('[Bridge] Failed to close standby session:', err.message);
    if (rethrow) throw err;
  }
}

export async function closeAllStandbySessions({ rethrow = false } = {}) {
  const allWs = [...new Set([...standbySessions.keys(), ...standbyTimers.keys()])];
  const results = await Promise.allSettled(allWs.map((ws) => closeStandbySession(ws, { rethrow })));
  if (rethrow) {
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  }
}

function isLiveSession(session) {
  return typeof session.isLive === 'function'
    ? session.isLive()
    : !session.dead && Boolean(session.proc) && session.proc.exitCode == null && !session.proc.killed;
}

function canReuseSession(ws, session, msg) {
  if (!msg?.conversationId || session.conversationId !== msg.conversationId) return false;
  if (!isLiveSession(session) || (session.backend || 'agy') !== resolveAgentBackend(msg.backend)) return false;
  const defaultEffort = session.backend && session.backend !== 'agy' ? undefined : 'low';
  return session.scope === normalizeExecScope(msg.scope)
    && (session.model || '') === (msg.model || '')
    && (session.effort || defaultEffort) === (msg.effort || defaultEffort)
    && normalizeUserInstructions(session.userInstructions) === normalizeUserInstructions(msg?.userInstructions)
    && !session.viewsImages
    && runImagesFor(ws, msg.runId).length === 0
    && !msg.screenToModel;
}

export function armStandbySession(ws, options) {
  if (resolveAgentBackend(options?.backend) !== 'agy') {
    closeStandbySession(ws).catch(() => {});
    return null;
  }
  const existing = standbySessions.get(ws);
  if (existing && isLiveSession(existing)) {
    const scope = normalizeExecScope(options?.scope);
    const model = options?.model || '';
    const effort = options?.effort || 'low';
    const matches = existing.scope === scope
      && existing.conversationId === (options?.conversationId || '')
      && (!existing.model || existing.model === model)
      && (!existing.effort || existing.effort === effort)
      && (!existing.runId || !options?.runId || existing.runId === options.runId)
      && Boolean(existing.screenToModel) === Boolean(options?.screenToModel);
    if (matches) {
      existing.userInstructions = normalizeUserInstructions(options?.userInstructions);
      if (options?.runId) existing.runId = options.runId;
      if (options?.goal) existing.goal = options.goal;
      if (options?.threadContext) existing.threadContext = options.threadContext;
      if (options?.reanchored) existing.reanchored = true;
      refreshStandbyTimer(ws);
      return existing;
    }
  }

  closeStandbySession(ws).catch(() => {});

  const standby = createSession({
    backend: 'agy',
    model: options?.model,
    effort: options?.effort,
    scope: options?.scope,
    goal: options?.goal || '',
    threadContext: options?.threadContext || [],
    runId: options?.runId || '',
    conversationId: options?.conversationId || '',
    attachments: options?.runId ? runImagesFor(ws, options.runId) : [],
    screenToModel: Boolean(options?.screenToModel),
    userInstructions: options?.userInstructions,
  }, {
    reanchored: Boolean(options?.reanchored),
  });

  standbySessions.set(ws, standby);
  refreshStandbyTimer(ws);

  standby.start().catch((err) => {
    console.warn('[Bridge] Standby session startup failed:', err.message);
    if (standbySessions.get(ws) === standby) closeStandbySession(ws).catch(() => {});
  });
  return standby;
}

export function claimStandbySession(ws, msg, opts) {
  if (resolveAgentBackend(msg?.backend) !== 'agy') return null;
  const standby = standbySessions.get(ws);
  if (!standby) return null;
  if ((standby.conversationId || '') !== (msg?.conversationId || '')) return null;

  clearStandbyTimer(ws);
  standbySessions.delete(ws);

  const scope = normalizeExecScope(msg?.scope);
  const model = msg?.model || '';
  const effort = msg?.effort || 'low';

  const matchesScope = standby.scope === scope;
  const matchesModel = !standby.model || standby.model === model;
  const matchesEffort = !standby.effort || standby.effort === effort;
  const matchesRun = !standby.runId || !msg?.runId || standby.runId === msg.runId;
  const isAlive = isLiveSession(standby);
  const wantsScreen = imageAttachmentsAllowed(scope) && Boolean(msg?.screenToModel);
  const wantsViewer = imageAttachmentsAllowed(scope) && (runImagesFor(ws, msg?.runId).length > 0 || wantsScreen);
  const matchesViewer = Boolean(standby.viewsImages) === wantsViewer;
  const matchesScreen = Boolean(standby.screenToModel) === wantsScreen;

  if (!matchesScope || !matchesModel || !matchesEffort || !matchesRun || !isAlive || !matchesViewer || !matchesScreen) {
    recordStandbyOutcome('unused');
    standby.close().catch(() => {});
    return null;
  }

  if (msg?.runId) {
    standby.runId = msg.runId;
    standby.attachments = runImagesFor(ws, msg.runId);
    if (standby.attachments.length > 0 && typeof standby.writeAttachments === 'function') {
      standby.writeAttachments();
    }
  }
  if (msg?.goal) standby.goal = msg.goal;
  if (msg?.threadContext) standby.threadContext = msg.threadContext;
  if (opts?.reanchored) standby.reanchored = true;
  if (msg?.conversationId) standby.conversationId = msg.conversationId;
  standby.userInstructions = normalizeUserInstructions(msg?.userInstructions);

  recordStandbyOutcome('claimed');
  return standby;
}

export const SESSION_IDLE_LIMIT_MS = 300000;
const idleCloseTimers = new Map();
const isolatedIdleCloseTimers = new Map();

function sessionSlot(ws, msg) {
  const active = sessions.get(ws);
  if (msg?.conversationId) {
    if (active && !active.conversationId) {
      clearIdleClose(ws);
      sessions.delete(ws);
      isolatedSessions.set(ws, active);
      armIdleClose(ws, SESSION_IDLE_LIMIT_MS, isolatedSessions);
    }
    return sessions;
  }
  return active?.conversationId || isolatedSessions.has(ws) ? isolatedSessions : sessions;
}

function timerStore(slot) {
  return slot === isolatedSessions ? isolatedIdleCloseTimers : idleCloseTimers;
}

function clearIdleClose(ws, slot = sessions) {
  const timers = timerStore(slot);
  const timer = timers.get(ws);
  if (!timer) return;
  clearTimeout(timer);
  timers.delete(ws);
}

export function armIdleClose(ws, limitMs = SESSION_IDLE_LIMIT_MS, slot = sessions) {
  clearIdleClose(ws, slot);
  if (isClientPaused(ws)) return;
  const timers = timerStore(slot);
  const timer = setTimeout(() => {
    timers.delete(ws);
    enqueueMessage(ws, () => closeSession(ws, slot, Boolean(slot.get(ws)?.conversationId)));
  }, limitMs);
  timer.unref();
  timers.set(ws, timer);
}

export function rememberSession(ws, session, slot = sessions) {
  slot.set(ws, session);
  return session;
}

export async function closeSession(ws, slot = sessions, closeStandby = slot === sessions, { rethrow = false } = {}) {
  clearIdleClose(ws, slot);
  let firstError = null;
  if (closeStandby) {
    try {
      await closeStandbySession(ws, { rethrow });
    } catch (err) {
      firstError = err;
    }
  }
  const session = slot.get(ws);
  if (session) {
    slot.delete(ws);
    try {
      await session.close();
    } catch (err) {
      console.warn('[Bridge] Failed to close session:', err.message);
      if (rethrow && !firstError) firstError = err;
    }
  }
  if (rethrow && firstError) throw firstError;
}

export async function closeRunSession(ws, runId) {
  const standby = standbySessions.get(ws);
  if (standby && standby.runId === runId) {
    await closeStandbySession(ws);
  }
  for (const slot of [sessions, isolatedSessions]) {
    const session = slot.get(ws);
    if (session?.runId === runId && !session.conversationId) await closeSession(ws, slot, false);
  }
}

export async function closeAllSessions({ rethrow = false } = {}) {
  for (const ws of [...activeQueries.keys()]) abortQueries(ws);
  const results = await Promise.allSettled([
    closeAllStandbySessions({ rethrow }),
    ...[...sessions.keys()].map((ws) => closeSession(ws, sessions, true, { rethrow })),
    ...[...isolatedSessions.keys()].map((ws) => closeSession(ws, isolatedSessions, false, { rethrow })),
  ]);
  if (rethrow) {
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  }
}

export function shutdownBridge() {
  let exitCode = 0;
  Promise.allSettled([closeAllSessions({ rethrow: true }), closeAgentStatusChecks()]).then((results) => {
    for (const result of results) {
      if (result.status === 'rejected') {
        exitCode = 1;
        console.error('[Bridge] shutdown failed:', result.reason);
      }
    }
  }).finally(async () => {
    const flushed = await Promise.race([
      flushDevLog().then(() => true),
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), 3000);
        timer.unref();
      }),
    ]);
    if (!flushed) console.warn('[Bridge] Dev log flush timed out during shutdown; queued raw log lines may be lost.');
    for (const client of wss.clients) {
      try { client.close(1001, 'bridge shutdown'); } catch (err) {
        console.warn('[Bridge] Failed to close client during shutdown:', err.message);
      }
    }
    if (server.listening) server.close();
    process.exit(exitCode);
  });
}

let shutdownInstalled = false;
export function installBridgeShutdown() {
  if (shutdownInstalled) return;
  shutdownInstalled = true;
  process.once('SIGINT', shutdownBridge);
  process.once('SIGTERM', shutdownBridge);
}

installBridgeShutdown();

const runImages = new WeakMap();
const runImageIdleTimers = new WeakMap();

function runScopedMap(storage, ws, create = false) {
  if (!ws || (typeof ws !== 'object' && typeof ws !== 'function')) return null;
  let entries = storage.get(ws);
  if (!entries && create) {
    entries = new Map();
    storage.set(ws, entries);
  }
  return entries || null;
}

function clearRunImagesIdle(ws, runId) {
  const timers = runScopedMap(runImageIdleTimers, ws);
  const timer = timers?.get(runId);
  if (!timer) return;
  clearTimeout(timer);
  timers.delete(runId);
  if (timers.size === 0) runImageIdleTimers.delete(ws);
}

export function rememberRunImages(ws, runId, images) {
  if (!runId?.trim?.() || !ws) return;
  clearRunImagesIdle(ws, runId);
  if (images.length > 0) {
    runScopedMap(runImages, ws, true).set(runId, { images, expired: false });
  }
}

export function armRunImagesIdle(ws, runId, limitMs = SESSION_IDLE_LIMIT_MS) {
  clearRunImagesIdle(ws, runId);
  const entry = runScopedMap(runImages, ws)?.get(runId);
  if (!entry?.images.length || runIsPaused(ws, runId)) return;
  const timers = runScopedMap(runImageIdleTimers, ws, true);
  const timer = setTimeout(() => {
    if (timers.get(runId) !== timer) return;
    timers.delete(runId);
    if (timers.size === 0) runImageIdleTimers.delete(ws);
    const current = runScopedMap(runImages, ws)?.get(runId);
    if (!current) return;
    console.log(`[Bridge] Dropped images of run ${runId} after ${limitMs}ms idle`);
    current.images = [];
    current.expired = true;
  }, limitMs);
  timer.unref();
  timers.set(runId, timer);
}

export function runImagesFor(ws, runId) {
  return runScopedMap(runImages, ws)?.get(runId)?.images || [];
}

function runImagesExpired(ws, runId) {
  return runScopedMap(runImages, ws)?.get(runId)?.expired === true;
}

export function forgetRunImages(ws, runId) {
  clearRunImagesIdle(ws, runId);
  const entries = runScopedMap(runImages, ws);
  entries?.delete(runId);
  if (entries?.size === 0) runImages.delete(ws);
}

export function forgetClientRunImages(ws) {
  const entries = runScopedMap(runImages, ws);
  if (!entries) return;
  for (const runId of entries.keys()) clearRunImagesIdle(ws, runId);
  runImages.delete(ws);
  runImageIdleTimers.delete(ws);
}

const defaultSessionFactory = (msg, opts) => createAgentSession(resolveAgentBackend(msg.backend), {
  model: msg.model,
  effort: msg.effort,
  goal: msg.goal,
  threadContext: msg.threadContext,
  runId: msg.runId,
  conversationId: msg.conversationId,
  scope: msg.scope,
  mcpAllowedHosts: msg.mcpAllowedHosts,
  screenToModel: Boolean(msg.screenToModel),
  userInstructions: msg.userInstructions,
  attachments: msg.attachments || [],
  revived: Boolean(opts?.revived),
  reanchored: Boolean(opts?.reanchored),
});

let sessionFactory = defaultSessionFactory;

export function setSessionFactory(factory) {
  sessionFactory = factory;
}

export function resetSessionFactory() {
  sessionFactory = defaultSessionFactory;
}

function createSession(msg, opts) {
  return sessionFactory(msg, opts);
}

async function askSessionAttempts(ws, msg, signal, totals) {
  const backend = resolveAgentBackend(msg.backend);
  const slot = sessionSlot(ws, msg);
  let revives = 0;
  while (true) {
    let session = slot.get(ws);
    const sessionStartedAt = Date.now();
    let started = null;
    let fromStandby = false;
    const continues = Boolean(session) && (session.backend || 'agy') === backend
      && session.mcpAllowedHosts === msg.mcpAllowedHosts
      && (session.runId === msg.runId || (!msg.mcpAllowedHosts && canReuseSession(ws, session, msg)));
    if (!continues) {
      const standby = revives === 0 && !msg.mcpAllowedHosts ? claimStandbySession(ws, msg) : null;
      if (session) {
        await session.close().catch((err) => console.warn('[Bridge] Failed to close session:', err.message));
        slot.delete(ws);
      }
      if (standby) {
        session = standby;
        rememberSession(ws, session, slot);
        started = session;
        fromStandby = true;
      } else {
        session = createSession({ ...msg, attachments: runImagesFor(ws, msg.runId) }, { revived: revives > 0 });
        await session.start();
        rememberSession(ws, session, slot);
        started = session;
        totals.sessionMs += Date.now() - sessionStartedAt;
      }
    } else if (shouldReanchor(session, msg)) {
      const reason = modelTurnCount(session) >= REANCHOR_TURN_LIMIT ? 'turns' : 'url';
      console.log(`[Bridge] Re-anchoring ${backend} session (${reason})`);
      const reanchored = session.runId === msg.runId;
      const standby = msg.mcpAllowedHosts ? null : claimStandbySession(ws, msg, { reanchored });
      if (session) {
        await session.close().catch((err) => console.warn('[Bridge] Failed to close session:', err.message));
        slot.delete(ws);
      }
      if (standby) {
        session = standby;
        rememberSession(ws, session, slot);
        started = session;
        fromStandby = true;
      } else {
        session = createSession({ ...msg, attachments: runImagesFor(ws, msg.runId) }, { reanchored });
        await session.start();
        rememberSession(ws, session, slot);
        started = session;
        totals.sessionMs += Date.now() - sessionStartedAt;
      }
    } else if (session.runId !== msg.runId) {
      session.beginRun(msg);
    }
    const startupWaitMs = () => fromStandby
      ? (started?.initAt ? Math.max(0, started.initAt - sessionStartedAt) : 0)
      : (started?.initWaitMs || 0);
    try {
      attachDiscardedUsageHandler(ws, session);
      const carried = { usage: totals.usage, modelMs: totals.modelMs, reportedTokens: totals.reportedTokens };
      const result = await session.ask(msg, signal, { sessionMs: () => totals.sessionMs + startupWaitMs(), carried, revives });
      return { ...result, timings: { sessionMs: totals.sessionMs + startupWaitMs(), ...result.timings } };
    } catch (err) {
      totals.sessionMs += startupWaitMs() + (err.startupMs || 0);
      totals.usage = err.usage || null;
      totals.reportedTokens = err.reportedTokens || 0;
      totals.modelMs = err.modelMs || 0;
      const recoverable = !err.budgetExhausted && err instanceof AgySessionError && err.code === 'AGY_SESSION_ENDED';
      const paused = Boolean(signal?.aborted && signal.reason === PAUSE_ABORT_REASON);
      if ((paused || err?.code === 'AGENT_PREVIOUS_PROCESS_PENDING') && session && !session.dead) {
        throw err;
      }
      if (signal?.aborted || !recoverable) {
        await closeSession(ws, slot, Boolean(msg.conversationId));
        throw err;
      }
      revives += 1;
      await closeSession(ws, slot, Boolean(msg.conversationId));
      if (revives > 2) throw err;
      console.log(`[Bridge] Reviving ${backend} session (${revives}/2): ${err?.message || 'session error'}`);
    }
  }
}

function attachDiscardedUsageHandler(ws, session) {
  if (!session || session.onDiscardedUsage) return;
  session.onDiscardedUsage = (lateUsage, lateRunId, lateStep, lateQueryId) => {
    const targetRunId = lateRunId || session.runId || '';
    const targetStep = Number.isInteger(lateStep) && lateStep > 0 ? lateStep : null;
    const targetQueryId = typeof lateQueryId === 'string' && lateQueryId ? lateQueryId : null;
    console.log(summarizeTurnMetrics(targetStep, lateUsage, { queueMs: 0, sessionMs: 0, modelMs: 0 }));
    devLog('late usage recorded', '', {
      kind: 'usage.late',
      runId: targetRunId,
      step: targetStep,
      queryId: targetQueryId,
      usage: lateUsage,
      toConsole: false,
    });
    if (ws && ws.readyState === WebSocket.OPEN && typeof ws.send === 'function') {
      ws.send(JSON.stringify({
        type: 'late_usage',
        runId: targetRunId,
        step: targetStep,
        queryId: targetQueryId,
        usage: lateUsage,
      }));
    }
  };
}

export async function askSession(ws, msg, signal) {
  const totals = { usage: null, modelMs: 0, sessionMs: 0, reportedTokens: 0 };
  try {
    return await askSessionAttempts(ws, msg, signal, totals);
  } catch (err) {
    err.usage = totals.usage;
    err.timings = { sessionMs: totals.sessionMs, modelMs: totals.modelMs };
    throw err;
  }
}

function formatBridgeMs(ms) {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
}

export function summarizeTurnMetrics(step, usage, timings) {
  const t = timings || {};
  const parts = [
    `queue ${formatBridgeMs(t.queueMs || 0)}`,
    `session ${formatBridgeMs(t.sessionMs || 0)}`,
    `model ${formatBridgeMs(t.modelMs || 0)}`,
  ];
  if (usage) {
    const input = Number.isFinite(usage.inputTokens) ? ` in ${usage.inputTokens}` : '';
    const cache = Number.isFinite(usage.cacheReadTokens) ? ` (cache ${usage.cacheReadTokens})` : '';
    const output = Number.isFinite(usage.outputTokens) ? ` out ${usage.outputTokens}` : '';
    const thinking = Number.isFinite(usage.thinkingTokens) ? ` think ${usage.thinkingTokens}` : '';
    const total = Number.isFinite(usage.totalTokens) ? ` total ${usage.totalTokens}` : '';
    parts.push(`tokens${input}${cache}${output}${thinking}${total}`);
  } else {
    parts.push('tokens n/a');
  }
  return `[Bridge] Step ${step}: ${parts.join(' · ')}`;
}

server.on('upgrade', (req, socket, head) => {
  const remoteAddr = socket.remoteAddress;
  if (remoteAddr !== '127.0.0.1' && remoteAddr !== '::1' && remoteAddr !== '::ffff:127.0.0.1') {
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
      markRunPaused(ws, msg.runId || '');
      abortQueries(ws, {
        queryId: msg.queryId || '',
        runId: msg.runId || '',
        reason: PAUSE_ABORT_REASON,
      });
      return;
    }
    if (msg.type === 'abort_local') {
      abortQueries(ws, {
        queryId: msg.queryId || '',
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
    if (msg.type === 'end_run' && msg.runId) {
      abortQueries(ws, { runId: msg.runId });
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
        msg.backend = registerClientRun(ws, msg.runId, msg.scope, backend);
      } catch (err) {
        console.log(`[Bridge] Step ${msg.step ?? '?'} rejected: ${err.message}`);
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
      enqueueMessage(ws, async () => {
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
      noteMcpPanel(ws, msg);
      return ws.send(JSON.stringify({ type: 'panel_state_ok' }));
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
        return ws.send(JSON.stringify({ type: 'stopped', id: msg.id }));
      }

      if (msg.type === 'end_run') {
        devLog('run ended', '', {
          kind: 'run.end',
          runId: msg.runId,
          ...(Number.isInteger(msg.step) && msg.step >= 0 ? { step: msg.step } : {}),
          data: {
            ...(typeof msg.outcome === 'string' ? { outcome: msg.outcome } : {}),
            ...(Number.isInteger(msg.steps) && msg.steps >= 0 ? { steps: msg.steps } : {}),
          },
          toConsole: false,
        });
        await closeRunSession(ws, msg.runId);
        forgetRunImages(ws, msg.runId);
        forgetClientRun(ws, msg.runId);
        mcpGoalRuns.get(ws)?.delete(msg.runId || '');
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
        const slot = sessionSlot(ws, msg);
        const scope = normalizeExecScope(msg.scope);
        clearIdleClose(ws, slot);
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
          console.log('[Bridge] Local action rejected');
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'local_result', id: msg.id, success: false, error: err.message }));
          }
        } finally {
          untrackQuery(ws, abortCtrl);
          if (slot.has(ws)) armIdleClose(ws, SESSION_IDLE_LIMIT_MS, slot);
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
        const phase = msg.planOnly === true ? 'plan' : (msg.resultSchemaError ? 'correction' : 'action');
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
          if ((msg.attachmentsExpected === true || runImagesExpired(ws, msg.runId)) && images.length === 0) {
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
          if (restriction) validateGoalAction(result.action, restriction, msg.url);
          const finished = result?.action?.action === 'done';
          if (finished) {
            forgetRunImages(ws, msg.runId);
          }

          untrackQuery(ws, abortCtrl);

          const timings = {
            queueMs,
            sessionMs: result.timings?.sessionMs || 0,
            modelMs: result.timings?.modelMs || 0,
          };
          const usage = result.usage || null;
          console.log(summarizeTurnMetrics(step, usage, timings));

          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'action_result',
              id,
              success: true,
              action: result.action,
              attempt: result.attempt,
              reasoning: result.reasoning || '',
              usage,
              timings,
            }));
          }
          devLog('query succeeded', '', { ...queryLog, kind: 'query.result', data: { success: true, done: finished } });
          const keepsConversation = Boolean(msg.conversationId) && slot.get(ws)?.conversationId === msg.conversationId;
          if (finished && !keepsConversation) {
            await closeSession(ws, slot, Boolean(msg.conversationId));
          } else {
            armIdleClose(ws, SESSION_IDLE_LIMIT_MS, slot);
            armRunImagesIdle(ws, msg.runId);
            const activeSession = slot.get(ws);
            if (!finished
              && !restriction
              && (!standbySessions.get(ws)?.conversationId || msg.conversationId === standbySessions.get(ws)?.conversationId)
              && activeSession && modelTurnCount(activeSession) >= REANCHOR_TURN_LIMIT - 1) {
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
          }
        } catch (err) {
          untrackQuery(ws, abortCtrl);
          const aborted = Boolean(abortCtrl?.signal?.aborted);
          const waitingForExit = !aborted && err?.code === 'AGENT_PREVIOUS_PROCESS_PENDING';
          const paused = waitingForExit || (aborted && abortCtrl?.signal?.reason === PAUSE_ABORT_REASON);
          if (!paused) {
            forgetRunImages(ws, msg.runId);
          }
          const error = waitingForExit
            ? '이전 CLI 프로세스가 아직 종료되지 않아 현재 단계를 보류했습니다. 해당 프로세스가 종료된 뒤 \'계속\'을 누르면 같은 단계부터 다시 시도합니다.'
            : (paused ? '질의가 일시정지되었습니다.'
              : (aborted ? '작업이 중지되었습니다.' : (err?.message || '행동 결정 실패')));
          const authFailed = !aborted && (err?.code === 'AGENT_NOT_LOGGED_IN'
            || (msg.backend === 'agy' && isAgyLoginFailure(error)));
          const usage = err?.usage || null;
          devLog('query failed', '', { ...queryLog, kind: 'query.result', data: { success: false } });
          const timings = { queueMs, sessionMs: err?.timings?.sessionMs || 0, modelMs: err?.timings?.modelMs || 0 };
          if (aborted) {
            console.log(`[Bridge] Step ${step ?? '?'} ${paused ? 'paused' : 'aborted'}`);
            devLog(`step aborted (step ${step ?? '?'})`, error, {
              kind: 'error',
              step,
              runId: msg?.runId,
              requestId,
              aborted: true,
              usage,
              timings,
              toConsole: false,
              errorType: paused ? 'paused' : 'aborted',
            });
          } else {
            console.log(`[Bridge] Step ${step ?? '?'} failed: ${error}`);
            console.log(summarizeTurnMetrics(step, usage, timings));
            if (authFailed) {
              invalidateAgentStatus(msg.backend);
            }
            devLog(`step failed (step ${step ?? '?'})`, error, {
              kind: 'error',
              step,
              runId: msg?.runId,
              requestId,
              usage,
              timings,
              toConsole: false,
              errorType: supportErrorType(err),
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
    enqueueMessage(ws, async () => {
      await closeSession(ws);
      await closeSession(ws, isolatedSessions);
    });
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
      const boundPort = server.address().port;
      console.log(`=================================================`);
      console.log(`agy-browser-use Bridge Server`);
      console.log(`Listening on: ws://${host}:${boundPort}`);
      console.log(`Shared Token: ${maskToken(SHARED_TOKEN)} (full value in bridge/secret.token)`);
      if (isDevMode()) {
        console.log(isDevRawMode()
          ? 'Dev mode: recording prompts, reasoning, and actions (page content included; owner-only raw log)'
          : 'Dev mode: support log only (latency, tokens, error type, version; page content omitted)');
      }
      console.log(`=================================================`);
      resolve({ server, port: boundPort, host, token: SHARED_TOKEN });
    });
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  startBridge().catch((err) => {
    console.error('Failed to start bridge:', err);
    process.exit(1);
  });
}
