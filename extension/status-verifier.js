import { t } from './i18n.js';

const CHECK_FAILURE_STATES = {
  timeout: 'checkTimeout',
  exited: 'checkFailed',
  noModels: 'checkFailed',
};

export function createStatusVerifier({
  bridgeClient,
  onStateChange,
  onBadgeChange,
  onModels,
} = {}) {
  let verifySeq = 0;
  let lastAppliedSeq = 0;

  async function verify(options) {
    const seq = ++verifySeq;
    try {
      let status = await bridgeClient.checkAgyStatus(options);
      if (seq < lastAppliedSeq) return;
      lastAppliedSeq = seq;

      const hasModels = Array.isArray(status?.availableModels) && status.availableModels.length > 0;
      if (status?.loggedIn && !hasModels) {
        status = { ...status, loggedIn: false };
      }

      if (!status?.installed) {
        onBadgeChange?.(t('agy.badge.notInstalled'), 'offline');
        onStateChange?.('notInstalled');
      } else if (!status?.loggedIn && CHECK_FAILURE_STATES[status.reason]) {
        onBadgeChange?.(t('agy.badge.checkFailed'), 'warning');
        onStateChange?.(CHECK_FAILURE_STATES[status.reason]);
      } else if (!status?.loggedIn) {
        onBadgeChange?.(t('agy.badge.notLoggedIn'), 'warning');
        onStateChange?.('notLoggedIn');
      } else {
        onBadgeChange?.(t('agy.badge.loggedIn'), 'online');
        onStateChange?.('ready');
        if (status?.availableModels?.length && onModels) {
          await onModels(status.availableModels, status.defaultModel);
        }
      }
      return status;
    } catch (err) {
      if (seq >= lastAppliedSeq) {
        if (err?.code !== 'status_timeout') lastAppliedSeq = seq;
        onBadgeChange?.(t('agy.badge.checkFailed'), 'warning');
        onStateChange?.('error');
      }
    }
  }

  function reset() {
    lastAppliedSeq = ++verifySeq;
  }

  return {
    verify,
    reset,
  };
}
