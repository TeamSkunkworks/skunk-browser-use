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

      const modelsMissing = Array.isArray(status?.availableModels) && status.availableModels.length === 0;
      if (status?.loggedIn && modelsMissing) {
        status = { ...status, loggedIn: false };
      }

      if (!status?.installed) {
        onBadgeChange?.('미설치', 'offline');
        onStateChange?.('notInstalled');
      } else if (!status?.loggedIn) {
        onBadgeChange?.('미로그인', 'warning');
        onStateChange?.('notLoggedIn');
      } else {
        onBadgeChange?.('로그인됨', 'online');
        onStateChange?.('ready');
        if (status?.availableModels?.length && onModels) {
          await onModels(status.availableModels);
        }
      }
      return status;
    } catch (err) {
      if (seq >= lastAppliedSeq) {
        lastAppliedSeq = seq;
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
