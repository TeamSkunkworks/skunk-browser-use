import http from 'node:http';
import { WebSocketServer } from 'ws';
import { closeAgentStatusChecks } from '../backends/agent-backends.js';
import { cleanupStaleDirs } from '../backends/session-directories.js';
import { bridgeRevision, bridgeSourceRevision, extensionSourceRevision, MESSAGE_CONTRACT_ID } from '../build-identity.js';
import { forgetMcpPanel } from '../mcp/mcp-hub.js';
import { AUTH_SUBPROTOCOL, ensureSharedToken, extractWsToken, getSharedTokenFile, isAllowedExtensionOrigin, isAllowedHost, isLoopbackAddress, tokensMatch } from './auth.js';
import { devLogFilePath, devLogRawFilePath, flushDevLog, isDevMode, isDevRawMode } from './dev-log.js';
import { createHttpHandler } from './http-handler.js';
import { drainSessionWork } from './session-registry.js';
import { createWsConnectionHandler } from './ws-connection.js';

export const WS_MAX_PAYLOAD_BYTES = 64 * 1024 * 1024;
const HTTP_SHUTDOWN_GRACE_MS = 1_000;

function bridgeIdentityFields() {
  return {
    bridgeRevision: bridgeRevision(),
    bridgeSourceRevision: bridgeSourceRevision(),
    extensionSourceRevision: extensionSourceRevision(),
    messageContract: MESSAGE_CONTRACT_ID,
  };
}

function formatListenUrl(host, port) {
  const needsBrackets = host.includes(':') && !host.startsWith('[');
  return `ws://${needsBrackets ? `[${host}]` : host}:${port}`;
}

function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === '::1' || host === '[::1]' || host === 'localhost';
}

export function parseBridgePort(raw = process.env.AGY_BRIDGE_PORT) {
  if (raw == null || String(raw).trim() === '') return 8765;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`Invalid AGY_BRIDGE_PORT "${text}". Expected an integer between 0 and 65535.`);
  }
  const port = Number(text);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid AGY_BRIDGE_PORT "${text}". Expected an integer between 0 and 65535.`);
  }
  return port;
}

export function createBridge({ host: defaultHost = process.env.AGY_BRIDGE_HOST || '127.0.0.1', port } = {}) {
  const defaultPort = port === undefined ? parseBridgePort(process.env.AGY_BRIDGE_PORT) : port;
  let server;
  let shuttingDown = false;
  let shutdownFailed = false;
  let shutdownInstalled = false;
  const isShuttingDown = () => shuttingDown;

  function listeningPort() {
    const addr = server?.address();
    return addr && typeof addr === 'object' ? addr.port : defaultPort;
  }

  function createHttpServer() {
    const httpServer = http.createServer(createHttpHandler({
      host: defaultHost,
      listeningPort,
      isShuttingDown,
      bridgeIdentityFields,
    }));
    httpServer.on('upgrade', handleUpgrade);
    return httpServer;
  }

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: WS_MAX_PAYLOAD_BYTES,
    handleProtocols: (protocols) => (protocols.has(AUTH_SUBPROTOCOL) ? AUTH_SUBPROTOCOL : false),
  });
  wss.on('connection', createWsConnectionHandler({ isShuttingDown, reportShutdownFailure, bridgeIdentityFields }));

  function handleUpgrade(req, socket, head) {
    if (isShuttingDown()) {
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
  }

  function reportShutdownFailure(error) {
    shutdownFailed = true;
    console.error('[Bridge] shutdown failed:', error);
  }

  async function shutdownBridge() {
    if (shuttingDown) return;
    shuttingDown = true;
    const deadline = setTimeout(() => {
      reportShutdownFailure('Timed out waiting for work and connections to close; cleanup was not confirmed.');
      process.exit(1);
    }, 15000);

    const httpClosed = server && new Promise((resolve, reject) => {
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

  function installBridgeShutdown() {
    if (shutdownInstalled) return;
    shutdownInstalled = true;
    process.on('SIGINT', shutdownBridge);
    process.on('SIGTERM', shutdownBridge);
  }

  function startBridge(port = defaultPort, host = defaultHost) {
    cleanupStaleDirs();
    const httpServer = server ??= createHttpServer();
    return new Promise((resolve, reject) => {
      const onListenError = (err) => {
        if (err.code === 'EADDRINUSE') {
          console.error(`[Bridge Error] Port ${port} is already in use by another process. Please stop the existing bridge or set AGY_BRIDGE_PORT=<port>.`);
        } else if (err.code === 'EACCES') {
          console.error(`[Bridge Error] Permission denied binding to ${host}:${port}. Choose a port above 1024 with AGY_BRIDGE_PORT=<port> or check permissions.`);
        } else if (err.code === 'EADDRNOTAVAIL') {
          console.error(`[Bridge Error] Address ${host}:${port} is not available on this machine. Check AGY_BRIDGE_HOST (default: 127.0.0.1).`);
        }
        reject(err);
      };
      httpServer.once('error', onListenError);
      httpServer.listen(port, host, () => {
        httpServer.off('error', onListenError);
        let token;
        try {
          token = ensureSharedToken();
        } catch (err) {
          httpServer.close(() => reject(err));
          return;
        }
        const boundPort = httpServer.address().port;
        console.log(`=================================================`);
        console.log(`skunk-browser-use Bridge Server`);
        console.log(`Listening on: ${formatListenUrl(host, boundPort)}`);
        if (!isLoopbackHost(host)) {
          console.warn(`[Bridge Warning] AGY_BRIDGE_HOST="${host}" is not a loopback address, but the bridge rejects all non-loopback client connections for security.`);
        }
        const tokenLocation = process.env.AGY_BRIDGE_TOKEN?.trim() ? 'AGY_BRIDGE_TOKEN' : getSharedTokenFile();
        console.log(`Shared token source: ${tokenLocation}`);
        if (isDevMode()) {
          const supportPath = devLogFilePath();
          const rawPath = devLogRawFilePath();
          console.log(isDevRawMode()
            ? 'Dev mode: recording prompts, reasoning, and actions (page content included; owner-only raw log)'
            : 'Dev mode: support log only (latency, tokens, error type, version; page content omitted)');
          if (supportPath) console.log(`Support log: ${supportPath}`);
          if (rawPath) console.log(`Raw log: ${rawPath}`);
        }
        console.log(`=================================================`);
        resolve({ server: httpServer, port: boundPort, host, token });
      });
    });
  }

  return { startBridge, shutdownBridge, installBridgeShutdown, wss };
}
