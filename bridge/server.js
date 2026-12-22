import { createBridge } from './core/bridge-factory.js';
import { isMainModule } from './core/main-module.js';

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
} from './core/auth.js';
export {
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
} from './core/session-registry.js';
export { WS_MAX_PAYLOAD_BYTES } from './core/bridge-factory.js';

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

const isEntrypoint = isMainModule(import.meta.url);
let configuredPort = 8765;
try {
  configuredPort = parseBridgePort(process.env.AGY_BRIDGE_PORT);
} catch (err) {
  if (isEntrypoint) {
    console.error(`[Bridge Error] ${err.message}`);
    process.exit(1);
  }
}

export const { startBridge, shutdownBridge, installBridgeShutdown, wss } = createBridge({
  host: process.env.AGY_BRIDGE_HOST || '127.0.0.1',
  port: configuredPort,
});

installBridgeShutdown();

if (isEntrypoint) {
  startBridge().catch((err) => {
    console.error('Failed to start bridge:', err);
    process.exit(1);
  });
}
