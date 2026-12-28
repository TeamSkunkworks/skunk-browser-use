export const SCHEDULED_WATCH_TABS_STORAGE_KEY = 'scheduledWatchTabs';

const validTabId = (value) => Number.isInteger(value) && value > 0;

export function createScheduledWatchTabRegistry({ storage, tabs, isOwnerActive = async () => false } = {}) {
  let writeChain = Promise.resolve();

  function withLock(task) {
    const run = writeChain.then(task, task);
    writeChain = run.then(() => {}, () => {});
    return run;
  }

  async function readTabs() {
    const stored = await storage.get(SCHEDULED_WATCH_TABS_STORAGE_KEY);
    return Array.isArray(stored[SCHEDULED_WATCH_TABS_STORAGE_KEY])
      ? stored[SCHEDULED_WATCH_TABS_STORAGE_KEY].filter((item) => validTabId(item?.tabId) && validTabId(item?.ownerTabId))
      : [];
  }

  async function writeTabs(items) {
    await storage.set({ [SCHEDULED_WATCH_TABS_STORAGE_KEY]: items });
  }

  function register(tabId, ownerTabId) {
    if (!validTabId(tabId) || !validTabId(ownerTabId)) return Promise.resolve(false);
    return withLock(async () => {
      let active = true;
      try {
        active = await isOwnerActive(ownerTabId);
      } catch {
        active = true;
      }
      if (!active) return false;
      const items = await readTabs();
      const existing = items.find((item) => item.tabId === tabId);
      if (existing) existing.ownerTabId = ownerTabId;
      else items.push({ tabId, ownerTabId });
      await writeTabs(items);
      return true;
    });
  }

  function unregister(tabId) {
    if (!validTabId(tabId)) return Promise.resolve(false);
    return withLock(async () => {
      const items = await readTabs();
      const remaining = items.filter((item) => item.tabId !== tabId);
      if (remaining.length === items.length) return false;
      await writeTabs(remaining);
      return true;
    });
  }

  function cleanup(ownerTabId = null) {
    return withLock(async () => {
      const items = await readTabs();
      const remaining = [];
      let removed = 0;
      for (const item of items) {
        if (ownerTabId != null && item.ownerTabId !== ownerTabId) {
          remaining.push(item);
          continue;
        }
        let active;
        try {
          active = await isOwnerActive(item.ownerTabId);
        } catch {
          active = true;
        }
        if (active) {
          remaining.push(item);
          continue;
        }
        try {
          await tabs.get(item.tabId);
        } catch {
          removed += 1;
          continue;
        }
        try {
          await tabs.remove(item.tabId);
          removed += 1;
        } catch {
          remaining.push(item);
        }
      }
      if (remaining.length !== items.length) await writeTabs(remaining);
      return removed;
    });
  }

  return { register, unregister, cleanup };
}
