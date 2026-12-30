import crypto from 'node:crypto';
import { getAgentStatus, resolveAgentBackend } from '../backends/agent-backends.js';
import { handleMcpRpc, isRpcRequest, MCP_PROTOCOL_VERSIONS } from '../mcp/mcp-protocol.js';
import { dispatchMcpTool } from '../mcp/mcp-hub.js';
import { extractHttpToken, isAllowedExtensionOrigin, isAllowedHost, isLoopbackAddress, tokensMatch } from './auth.js';

const MCP_BODY_LIMIT = 65536;
const MCP_BODY_TIMEOUT_MS = 10_000;
const mcpStdioScope = /^[0-9a-f]{32}$/;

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

export function createHttpHandler({ host, listeningPort, isShuttingDown, bridgeIdentityFields }) {
  const mcpSessionKey = crypto.randomBytes(32);
  const mcpRequests = new Map();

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
    if (isShuttingDown()) return rejectDuringShutdown(res);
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
          if (isShuttingDown()) return { ok: false, error: 'Bridge shutting down' };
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

  return function handleRequest(req, res) {
    if (isShuttingDown()) return rejectDuringShutdown(res);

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
      const authenticated = tokensMatch(extractHttpToken(req));
      if (!isAllowedExtensionOrigin(req.headers.origin || '') && !authenticated) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        return res.end('Forbidden');
      }
      let backend;
      try {
        backend = resolveAgentBackend(url.searchParams.get('backend'));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        return res.end(`Bad Request: ${err.message}`);
      }
      Promise.resolve().then(() => getAgentStatus(backend)).then((status) => {
        const publicStatus = status && typeof status === 'object' ? { ...status } : status;
        if (publicStatus && typeof publicStatus === 'object') {
          delete publicStatus.cliPath;
          if (!authenticated) {
            delete publicStatus.configuredPath;
            delete publicStatus.pathError;
            delete publicStatus.statusParams;
            delete publicStatus.error;
            delete publicStatus.errorParams;
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          bridge: 'running',
          host,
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
  };
}
