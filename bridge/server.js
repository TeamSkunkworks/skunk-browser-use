import { createBridge, parseBridgePort } from './core/bridge-factory.js';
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
export { parseBridgePort, WS_MAX_PAYLOAD_BYTES } from './core/bridge-factory.js';

const defaultHost = process.env.AGY_BRIDGE_HOST || '127.0.0.1';
const isEntrypoint = isMainModule(import.meta.url);
let configuredPort;
let configuredPortError = null;
try {
  configuredPort = parseBridgePort(process.env.AGY_BRIDGE_PORT);
} catch (err) {
  if (isEntrypoint) {
    console.error(`[Bridge Error] ${err.message}`);
    process.exit(1);
  }
  configuredPortError = err;
}

const bridge = createBridge({
  host: defaultHost,
  port: configuredPortError ? null : configuredPort,
});

export function startBridge(port = configuredPort, host = defaultHost) {
  if (port === undefined && configuredPortError) {
    return Promise.reject(configuredPortError);
  }
  return bridge.startBridge(port, host);
}

export const { shutdownBridge, installBridgeShutdown, wss } = bridge;

installBridgeShutdown();

if (isEntrypoint) {
  startBridge().catch((err) => {
    console.error('Failed to start bridge:', err);
    process.exit(1);
  });
}
