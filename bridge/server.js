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

export const { startBridge, shutdownBridge, installBridgeShutdown, wss } = createBridge({
  host: process.env.AGY_BRIDGE_HOST || '127.0.0.1',
  port: parseInt(process.env.AGY_BRIDGE_PORT || '8765', 10),
});

installBridgeShutdown();

if (isMainModule(import.meta.url)) {
  startBridge().catch((err) => {
    console.error('Failed to start bridge:', err);
    process.exit(1);
  });
}
