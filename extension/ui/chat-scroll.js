export const CHAT_BOTTOM_THRESHOLD_PX = 80;

export function isNearChatBottom({ scrollTop, scrollHeight, clientHeight } = {}, threshold = CHAT_BOTTOM_THRESHOLD_PX) {
  const top = Number(scrollTop);
  const height = Number(scrollHeight);
  const viewportHeight = Number(clientHeight);
  if (!Number.isFinite(top) || !Number.isFinite(height) || !Number.isFinite(viewportHeight)) return true;
  const limit = Number.isFinite(threshold) ? Math.max(0, threshold) : CHAT_BOTTOM_THRESHOLD_PX;
  return height - top - viewportHeight <= limit;
}

export function shouldAutoScrollChat({ following = false, focusInMessages = false, force = false } = {}) {
  return Boolean(force || (following && !focusInMessages));
}

export function shouldShowChatJumpButton({ following = false, focusHeld = false } = {}) {
  return Boolean(!following || focusHeld);
}

export function shouldReleaseChatFocusHold({ focusHeld = false, focusTargetInMessages = false, focusTargetIsJumpButton = false } = {}) {
  return Boolean(focusHeld && !focusTargetInMessages && !focusTargetIsJumpButton);
}
