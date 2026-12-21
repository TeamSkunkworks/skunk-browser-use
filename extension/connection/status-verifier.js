import { t } from '../shared/i18n.js';
import { normalizeAgentBackend } from '../shared/agent-backend.js';

const CHECK_FAILURE_STATES = {
  timeout: 'checkTimeout',
  exited: 'checkFailed',
  noModels: 'checkFailed',
  backendMismatch: 'checkFailed',
};

export function createStatusVerifier({
  bridgeClient,
  onStateChange,
  onBadgeChange,
  onStatus,
} = {}) {
  let verifySeq = 0;
  let lastAppliedSeq = 0;

  async function verify(options = {}) {
    const seq = ++verifySeq;
    try {
      const reply = await bridgeClient.checkStatus(options);
      if (seq < lastAppliedSeq) return;
      lastAppliedSeq = seq;

      const backend = normalizeAgentBackend(reply?.backend) || 'agy';
      const hasAgyModels = Array.isArray(reply?.availableModels) && reply.availableModels.length > 0;
      const status = options.backend && options.backend !== backend
        ? { backend: options.backend, installed: false, loggedIn: false, supportsImages: false, reason: 'backendMismatch' }
        : {
            ...reply,
            backend,
            loggedIn: reply?.loggedIn === true && (backend !== 'agy' || hasAgyModels),
            supportsImages: reply?.supportsImages === true || (backend === 'agy' && reply?.supportsImages === undefined),
          };
      onStatus?.(status);

      if (status.reason === 'unsupported' || status.reason === 'incompatible') {
        onBadgeChange?.(t('diag.login.unsupported'), 'warning');
        onStateChange?.(status.reason);
      } else if (!status.loggedIn && CHECK_FAILURE_STATES[status.reason]) {
        onBadgeChange?.(t('agy.badge.checkFailed'), 'warning');
        onStateChange?.(CHECK_FAILURE_STATES[status.reason]);
      } else if (!status.installed) {
        onBadgeChange?.(t('agy.badge.notInstalled'), 'offline');
        onStateChange?.('notInstalled');
      } else if (!status.loggedIn) {
        onBadgeChange?.(t('agy.badge.notLoggedIn'), 'warning');
        onStateChange?.('notLoggedIn');
      } else {
        onBadgeChange?.(t('agy.badge.loggedIn'), 'online');
        onStateChange?.('ready');
      }
      return status;
    } catch (err) {
      const timedOut = err?.code === 'status_timeout';
      if (seq < lastAppliedSeq) return timedOut ? { reason: 'status_timeout' } : undefined;
      if (!timedOut) lastAppliedSeq = seq;
      onBadgeChange?.(t('agy.badge.checkFailed'), 'warning');
      onStateChange?.(timedOut ? 'checkTimeout' : 'error');
      if (timedOut) return { reason: 'status_timeout' };
    }
  }

  function reset() {
    lastAppliedSeq = ++verifySeq;
  }

  function markLoginRequired(backend, status) {
    if (backend !== status.backend) return;
    reset();
    onStatus?.({ ...status, loggedIn: false, reason: 'notLoggedIn' });
    onBadgeChange?.(t('agy.badge.notLoggedIn'), 'warning');
    onStateChange?.('notLoggedIn');
  }

  return {
    verify,
    reset,
    markLoginRequired,
  };
}
