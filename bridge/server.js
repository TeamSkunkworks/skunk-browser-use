import http from 'http';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { fileURLToPath } from 'url';
import { checkAgyStatus, findAgyPath } from './agy-client.js';
import { AgySession } from './agy-session.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const HOST = process.env.AGY_BRIDGE_HOST || '127.0.0.1';
const PORT = parseInt(process.env.AGY_BRIDGE_PORT || '8765', 10);
const TOKEN_FILE = path.join(__dirname, 'secret.token');

/**
 * Loads or generates shared secret token
 */
export function getOrCreateSharedToken() {
  if (process.env.AGY_BRIDGE_TOKEN) {
    return process.env.AGY_BRIDGE_TOKEN.trim();
  }

  try {
    if (fs.existsSync(TOKEN_FILE)) {
      const saved = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
      if (saved.length >= 16) {
        return saved;
      }
    }
  } catch (_) {}

  // Generate a cryptographically secure token
  const token = 'agy-' + crypto.randomBytes(24).toString('hex');
  try {
    fs.writeFileSync(TOKEN_FILE, token, { encoding: 'utf8', mode: 0o600 });
  } catch (err) {
    console.warn('Could not persist secret.token file:', err.message);
  }
  return token;
}

const SHARED_TOKEN = getOrCreateSharedToken();

// HTTP server for local status check and WebSocket upgrade
const server = http.createServer((req, res) => {
  // Security: only localhost access
  const remoteAddr = req.socket.remoteAddress;
  if (remoteAddr !== '127.0.0.1' && remoteAddr !== '::1' && remoteAddr !== '::ffff:127.0.0.1') {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    return res.end('Forbidden: Only 127.0.0.1 allowed');
  }

  const origin = req.headers.origin || '';
  if (origin.startsWith('chrome-extension://')) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, x-bridge-token');

  const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);

  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ status: 'ok', time: Date.now() }));
  }

  if (url.pathname === '/token') {
    const tokenOrigin = req.headers.origin || '';
    if (tokenOrigin && !tokenOrigin.startsWith('chrome-extension://')) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('Forbidden');
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ token: SHARED_TOKEN }));
  }

  if (url.pathname === '/status') {
    checkAgyStatus().then((status) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        bridge: 'running',
        host: HOST,
        port: PORT,
        agyPath: findAgyPath(),
        agy: status,
      }));
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not Found');
});

// WebSocket Server
export const wss = new WebSocketServer({ noServer: true });

const messageQueues = new WeakMap();

function enqueueMessage(ws, handler) {
  const prevPromise = messageQueues.get(ws) || Promise.resolve();
  const nextPromise = prevPromise
    .catch(() => {})
    .then(() => handler());
  messageQueues.set(ws, nextPromise);
  return nextPromise;
}

// Map of connection -> AbortController
const activeQueries = new Map();
export const sessions = new Map();

export function rememberSession(ws, session) {
  sessions.set(ws, session);
  return session;
}

export async function closeSession(ws) {
  const session = sessions.get(ws);
  if (!session) return;
  sessions.delete(ws);
  try { await session.close(); } catch (_) {}
}

export async function closeAllSessions() {
  for (const ctrl of activeQueries.values()) {
    try { ctrl.abort(); } catch (_) {}
  }
  activeQueries.clear();
  await Promise.all([...sessions.keys()].map((ws) => closeSession(ws)));
}

function shutdownBridge() {
  closeAllSessions().catch((err) => {
    console.error('[Bridge] shutdown failed:', err);
  }).finally(() => {
    for (const client of wss.clients) {
      try { client.close(1001, 'bridge shutdown'); } catch (_) {}
    }
    if (server.listening) server.close();
    process.exit(0);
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

function createSession(msg, revived) {
  const session = new AgySession({
    model: msg.model,
    effort: msg.effort,
    goal: msg.goal,
    threadContext: msg.threadContext,
    runId: msg.runId,
  });
  session.revived = Boolean(revived);
  return session;
}

async function askSession(ws, msg, signal) {
  let revives = 0;
  while (true) {
    let session = sessions.get(ws);
    if (!session || session.runId !== msg.runId) {
      await closeSession(ws);
      session = createSession(msg, revives > 0);
      await session.start();
      rememberSession(ws, session);
    }
    try {
      return await session.ask(msg, signal);
    } catch (err) {
      const recoverable = /session ended|timed out/i.test(String(err?.message || ''));
      if (signal?.aborted || !recoverable) {
        await closeSession(ws);
        throw err;
      }
      revives += 1;
      await closeSession(ws);
      if (revives > 2) throw err;
    }
  }
}

server.on('upgrade', (req, socket, head) => {
  // Verify remote host is 127.0.0.1
  const remoteAddr = socket.remoteAddress;
  if (remoteAddr !== '127.0.0.1' && remoteAddr !== '::1' && remoteAddr !== '::ffff:127.0.0.1') {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }

  // Token authentication check
  const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  const queryToken = url.searchParams.get('token');
  const headerToken = req.headers['x-bridge-token'];
  const providedToken = queryToken || headerToken;

  if (!providedToken || providedToken !== SHARED_TOKEN) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    console.warn('[Bridge] Rejected WebSocket connection: missing or invalid token');
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.isAuthenticated = true;
    wss.emit('connection', ws, req);
  });
});

wss.on('connection', (ws, req) => {
  console.log('[Bridge] Client connected. Authenticated:', ws.isAuthenticated);

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch (e) {
      return ws.send(JSON.stringify({ type: 'error', error: 'Invalid JSON message' }));
    }

    let queryAbortCtrl = null;
    if (msg.type === 'stop' || msg.type === 'query_action') {
      const currentAbort = activeQueries.get(ws);
      if (currentAbort) {
        currentAbort.abort();
        activeQueries.delete(ws);
      }
    }

    if (msg.type === 'query_action') {
      queryAbortCtrl = new AbortController();
      activeQueries.set(ws, queryAbortCtrl);
    }

    enqueueMessage(ws, async () => {
      // Handle authentication message
      if (msg.type === 'auth') {
        if (msg.token === SHARED_TOKEN) {
          ws.isAuthenticated = true;
          return ws.send(JSON.stringify({ type: 'auth_ok' }));
        }
        ws.send(JSON.stringify({ type: 'error', error: 'Invalid secret token' }));
        return ws.close(4401, 'Unauthorized');
      }

      // Reject non-authenticated requests
      if (!ws.isAuthenticated) {
        return ws.send(JSON.stringify({ type: 'error', error: 'Unauthorized: authenticate first' }));
      }

      // Handle Ping
      if (msg.type === 'ping') {
        return ws.send(JSON.stringify({ type: 'pong', timestamp: Date.now() }));
      }

      // Handle agy status check
      if (msg.type === 'check_status') {
        const status = await checkAgyStatus();
        return ws.send(JSON.stringify({
          type: 'status_result',
          installed: status.installed,
          loggedIn: status.loggedIn,
          error: status.error,
          details: status.details,
          availableModels: status.availableModels || [],
        }));
      }

      // Handle Stop
      if (msg.type === 'stop') {
        console.log('[Bridge] Received stop signal');
        if (activeQueries.get(ws)) {
          activeQueries.delete(ws);
        }
        await closeSession(ws);
        return ws.send(JSON.stringify({ type: 'stopped', id: msg.id }));
      }

      // Handle query_action
      if (msg.type === 'query_action') {
        const { id, step, model } = msg;
        const abortCtrl = queryAbortCtrl;

        try {
          if (abortCtrl?.signal?.aborted) {
            throw new Error('Operation aborted by user');
          }
          console.log(`[Bridge] Querying agy session (${model || 'auto'}) for step ${step} on ${msg.url}`);
          const result = await askSession(ws, msg, abortCtrl.signal);
          if (result?.action?.action === 'done') {
            await closeSession(ws);
          }

          if (activeQueries.get(ws) === abortCtrl) {
            activeQueries.delete(ws);
          }

          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'action_result',
              id,
              success: true,
              action: result.action,
              attempt: result.attempt,
              reasoning: result.reasoning || '',
            }));
          }
        } catch (err) {
          await closeSession(ws);
          if (activeQueries.get(ws) === abortCtrl) {
            activeQueries.delete(ws);
          }
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'action_result',
              id,
              success: false,
              error: abortCtrl.signal.aborted ? '작업이 중지되었습니다.' : (err.message || '행동 결정 실패'),
              aborted: Boolean(abortCtrl.signal.aborted),
            }));
          }
        }
      }
    });
  });

  ws.on('close', () => {
    const abortCtrl = activeQueries.get(ws);
    if (abortCtrl) {
      abortCtrl.abort();
      activeQueries.delete(ws);
    }
    closeSession(ws);
    console.log('[Bridge] Client disconnected');
  });

  ws.on('error', (err) => {
    console.warn('[Bridge] WebSocket client error:', err.message);
  });
});

export function startBridge(port = PORT, host = HOST) {
  return new Promise((resolve, reject) => {
    server.listen(port, host, () => {
      console.log(`=================================================`);
      console.log(`agy-browser-use Bridge Server`);
      console.log(`Listening on: ws://${host}:${port}`);
      console.log(`Shared Token: ${SHARED_TOKEN}`);
      console.log(`=================================================`);
      resolve({ server, port, host, token: SHARED_TOKEN });
    });
    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        console.error(`[Bridge Error] Port ${port} is already in use by another process. Please stop the existing bridge or set AGY_BRIDGE_PORT=<port>.`);
      }
      reject(err);
    });
  });
}

// Start immediately if executed directly
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  startBridge().catch((err) => {
    console.error('Failed to start bridge:', err);
    process.exit(1);
  });
}
