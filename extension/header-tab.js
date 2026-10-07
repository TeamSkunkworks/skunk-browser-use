export function headerTabId({ running, targetTabId, activeTabId } = {}) {
  if (running && targetTabId) return targetTabId;
  return activeTabId || null;
}
