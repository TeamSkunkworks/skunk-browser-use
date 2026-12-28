import { t } from '../shared/i18n.js';
import { normalizeLimitOutcome } from '../shared/limit-outcomes.js';

const SCHEDULED_NOTIFICATIONS_SETTING = 'scheduledNotificationsEnabled';
const INTERACTIVE_NOTIFICATIONS_SETTING = 'interactiveNotificationsEnabled';
export const INTERACTIVE_NOTIFY_MIN_DURATION_MS = 30_000;

const STATE_KEY = 'scheduledNotificationState';
const NOTIFICATION_PREFIX = 'agy-scheduled:';
const NOTIFICATION_ID_PATTERN = /^agy-scheduled:(\d+):/;
const CLICK_TARGET_LIMIT = 50;
const NAVIGATION_LIMIT = 20;
const TITLE_LIMIT = 120;
const THREAD_ID_LIMIT = 200;
const RESULT_TITLE_KEYS = new Map([
  ['done', 'notify.result.done'],
  ['incomplete', 'notify.result.incomplete'],
  ['error', 'notify.result.error'],
  ['stopped', 'notify.result.stopped'],
  ['paused', 'notify.result.paused'],
  ['changed', 'notify.result.changed'],
  ['needs_confirm', 'notify.result.needs_confirm'],
]);
const INTERACTIVE_RESULT_TITLE_KEYS = new Map([
  ['done', 'notify.interactive.done'],
  ['incomplete', 'notify.interactive.incomplete'],
  ['error', 'notify.interactive.error'],
  ['stopped', 'notify.interactive.stopped'],
  ['paused', 'notify.interactive.paused'],
  ['needs_confirm', 'notify.interactive.needs_confirm'],
]);

export function interactiveNotificationDecision({
  enabled,
  panelVisible,
  durationMs,
  outcome,
  waiting = false,
} = {}) {
  if (enabled !== true || panelVisible !== false) return null;
  if (waiting === true) return { outcome: 'needs_confirm', view: 'chat', waiting: true };
  const normalizedOutcome = normalizeLimitOutcome(outcome);
  if (!INTERACTIVE_RESULT_TITLE_KEYS.has(normalizedOutcome)) return null;
  if (normalizedOutcome === 'needs_confirm') return { outcome: normalizedOutcome, view: null, waiting: false };
  if (!Number.isFinite(durationMs) || durationMs < INTERACTIVE_NOTIFY_MIN_DURATION_MS) return null;
  return { outcome: normalizedOutcome, view: null, waiting: false };
}

const WATCH_ERROR_REASON_KEYS = new Map([
  ['timeout', 'notify.watchError.timeout'],
  ['redirect', 'notify.watchError.redirect'],
  ['unreadable', 'notify.watchError.unreadable'],
  ['selector', 'notify.watchError.selector'],
  ['number_lte', 'notify.watchError.number_lte'],
  ['number_gte', 'notify.watchError.number_gte'],
  ['refused', 'notify.watchError.refused'],
  ['not_recorded', 'notify.watchError.notRecorded'],
]);

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function recordOf(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {};
}

function displayTitle(value) {
  const text = typeof value === 'string' ? value.trim().slice(0, TITLE_LIMIT) : '';
  return text || t('notify.defaultTitle');
}

function threadIdOf(value) {
  return typeof value === 'string' && value ? value.slice(0, THREAD_ID_LIMIT) : null;
}

function notificationIdFor(tabId) {
  const nonce = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  return `${NOTIFICATION_PREFIX}${tabId ?? 0}:${nonce}`;
}

function parseNotificationId(id) {
  const match = typeof id === 'string' ? NOTIFICATION_ID_PATTERN.exec(id) : null;
  if (!match) return null;
  const tabId = Number(match[1]);
  return { tabId: tabId > 0 ? tabId : null };
}

function oldestBeyondLimit(record, limit) {
  const entries = Object.entries(record);
  if (entries.length <= limit) return [];
  entries.reverse().sort(([, a], [, b]) => (b.createdAt || 0) - (a.createdAt || 0));
  return entries.slice(limit).map(([id]) => id);
}

export function createScheduledNotifications({
  chromeApi = globalThis.chrome,
  openSidePanel,
  postToReadyPanels,
  now = () => Date.now(),
}) {
  let queue = Promise.resolve();

  function serialize(task) {
    const run = queue.then(task);
    queue = run.catch(() => {});
    return run;
  }

  async function readState() {
    const local = chromeApi.storage.local;
    const session = chromeApi.storage.session;
    const temporary = (await session?.get(STATE_KEY).catch(() => null))?.[STATE_KEY];
    const saved = temporary ?? (await local.get(STATE_KEY))?.[STATE_KEY];
    return {
      fromSession: Boolean(temporary),
      clickTargets: recordOf(saved?.clickTargets),
      navigations: recordOf(saved?.navigations),
      pending: recordOf(saved?.pending),
    };
  }

  function mutate(change) {
    return serialize(async () => {
      const { fromSession, ...state } = await readState();
      const result = await change(state);
      if (result === false) return false;
      for (const id of oldestBeyondLimit(state.clickTargets, CLICK_TARGET_LIMIT)) {
        await clearNotification(id);
        removeClickTarget(state, id);
      }
      for (const id of oldestBeyondLimit(state.navigations, NAVIGATION_LIMIT)) {
        delete state.navigations[id];
      }
      const session = chromeApi.storage.session;
      try {
        await chromeApi.storage.local.set({ [STATE_KEY]: state });
      } catch (err) {
        if (!session) throw err;
        await session.set({ [STATE_KEY]: state });
        return result;
      }
      if (fromSession) await session.remove(STATE_KEY);
      return result;
    });
  }

  async function isEnabled() {
    const stored = await chromeApi.storage.local.get(SCHEDULED_NOTIFICATIONS_SETTING);
    return stored?.[SCHEDULED_NOTIFICATIONS_SETTING] !== false;
  }

  async function isInteractiveEnabled() {
    const stored = await chromeApi.storage.local.get(INTERACTIVE_NOTIFICATIONS_SETTING);
    return stored?.[INTERACTIVE_NOTIFICATIONS_SETTING] === true;
  }

  function publishResult({ title, body, tabId, threadId, view = null, historyNotice, watchResult }) {
    const id = notificationIdFor(tabId);
    return mutate(async (state) => {
      if (watchResult && tabId != null && !(await chromeApi.tabs.get(tabId).catch(() => null))) return false;
      await show(id, title, body);
      state.clickTargets[id] = watchResult
        ? { watchResult, createdAt: now() }
        : { threadId, view, historyNotice, createdAt: now() };
      return true;
    });
  }

  async function activeTabId() {
    try {
      const [tab] = await chromeApi.tabs.query({ active: true, lastFocusedWindow: true });
      return positiveInteger(tab?.id);
    } catch {
      return null;
    }
  }

  function show(id, title, message) {
    return chromeApi.notifications.create(id, {
      type: 'basic',
      iconUrl: chromeApi.runtime.getURL('icons/icon128.png'),
      title,
      message,
    });
  }

  async function clearNotification(id) {
    try {
      await chromeApi.notifications.clear(id);
    } catch {}
  }

  function removeClickTarget(state, id) {
    delete state.clickTargets[id];
    for (const entry of Object.values(state.pending)) {
      if (entry?.notificationId === id) entry.notificationId = null;
    }
  }

  function deliverNavigation(tabId) {
    return mutate((state) => {
      const navigation = state.navigations[tabId];
      if (!navigation) return false;
      const message = navigation.watchResult
        ? { type: 'OPEN_SCHEDULED_WATCH', watchResult: navigation.watchResult }
        : { type: 'OPEN_SCHEDULED_HISTORY', threadId: navigation.threadId };
      if (navigation.view) message.view = navigation.view;
      if (navigation.historyNotice) message.historyNotice = navigation.historyNotice;
      if (navigation.confirmationId) message.confirmationId = navigation.confirmationId;
      const delivered = postToReadyPanels(tabId, message);
      if (delivered) delete state.navigations[tabId];
      return delivered;
    });
  }

  async function dropPendingEntry(state, id) {
    const entry = state.pending[id];
    if (!entry) return false;
    delete state.pending[id];
    if (entry.notificationId) {
      delete state.clickTargets[entry.notificationId];
      await clearNotification(entry.notificationId);
    }
    return true;
  }

  function prunePending(occurrences) {
    return mutate(async (state) => {
      let changed = false;
      for (const [id, entry] of Object.entries(state.pending)) {
        if (occurrences.get(id) === entry.occurrenceTimestamp) continue;
        await dropPendingEntry(state, id);
        changed = true;
      }
      return changed;
    });
  }

  function clearPending(shortcutId, occurrenceTimestamp) {
    const occurrence = positiveInteger(occurrenceTimestamp);
    if (!shortcutId || occurrence == null) return Promise.resolve(false);
    return mutate(async (state) => {
      if (state.pending[shortcutId]?.occurrenceTimestamp !== occurrence) return false;
      return dropPendingEntry(state, shortcutId);
    });
  }

  async function notifyPending(item) {
    try {
      const occurrence = positiveInteger(item?.occurrenceTimestamp);
      if (!item?.id || occurrence == null || !(await isEnabled())) return false;
      const tabId = await activeTabId();
      const id = notificationIdFor(tabId);
      const message = displayTitle(item.title);
      return await mutate(async (state) => {
        if (state.pending[item.id]?.occurrenceTimestamp === occurrence) return false;
        await show(id, t('notify.pendingTitle'), message);
        await dropPendingEntry(state, item.id);
        const createdAt = now();
        state.clickTargets[id] = { threadId: null, view: 'shortcuts', createdAt };
        state.pending[item.id] = { occurrenceTimestamp: occurrence, notificationId: id };
        return true;
      });
    } catch (err) {
      console.warn('[Notifications] Pending notification failed:', err?.message);
      return false;
    }
  }

  async function notifyResult(message) {
    try {
      const outcome = normalizeLimitOutcome(message?.outcome);
      const changeOnly = outcome === 'done' && message.notifyOnChangeOnly === true;
      if (changeOnly && message.comparisonStatus === 'unchanged') return false;
      const titleKey = message?.watchCheck === true && outcome === 'error'
        ? 'notify.result.watchFailed'
        : changeOnly && message.comparisonStatus === 'changed'
        ? 'notify.result.changedOnly'
        : RESULT_TITLE_KEYS.get(outcome);
      if (!titleKey || !(await isEnabled())) return false;
      const title = t(titleKey);
      const reasonKey = outcome === 'error' && WATCH_ERROR_REASON_KEYS.get(message.watchReason);
      const reason = reasonKey ? t(reasonKey) : '';
      const shortcutTitle = displayTitle(message.title);
      if (message.watchCheck === true) {
        const tabId = message.tabId == null ? null : positiveInteger(message.tabId) ?? (await activeTabId());
        if (typeof message.shortcutId !== 'string' || !message.shortcutId) return false;
        const watchResult = { shortcutId: message.shortcutId, text: reason ? `${title} · ${reason}` : title, shortcutTitle };
        const body = reason ? `${shortcutTitle} · ${reason}` : shortcutTitle;
        return await publishResult({ title, body, tabId, watchResult });
      }
      const tabId = positiveInteger(message.tabId) ?? (await activeTabId());
      const threadId = threadIdOf(message.threadId);
      const historyNotice = !threadId && message.historyNotice === 'save_failed' ? 'save_failed'
        : !threadId && message.historyNotice === 'not_saved' ? 'not_saved' : 'missing';
      const detail = historyNotice === 'save_failed' ? t('notify.result.saveFailed') : reason;
      const body = detail ? `${shortcutTitle} · ${detail}` : shortcutTitle;
      return await publishResult({ title, body, tabId, threadId, historyNotice });
    } catch (err) {
      console.warn('[Notifications] Result notification failed:', err?.message);
      return false;
    }

  }
  async function notifyInterrupted(record) {
    try {
      if (typeof record?.id !== 'string' || !record.id) return false;
      const title = t('notify.interrupted.title');
      const body = t('notify.interrupted.body', { title: displayTitle(record.title) });
      const tabId = await activeTabId();
      return await publishResult({ title, body, tabId, threadId: null, view: 'shortcuts' });
    } catch (err) {
      console.warn('[Notifications] Interrupted run notification failed:', err?.message);
      return false;
    }
  }

  async function notifyInteractiveResult(message) {
    try {
      return await mutate(async (state) => {
        const decision = interactiveNotificationDecision({
          enabled: await isInteractiveEnabled(),
          panelVisible: message?.panelVisible,
          durationMs: message?.durationMs,
          outcome: message?.outcome,
          waiting: message?.waiting === true,
        });
        if (!decision) return false;
        const confirmationId = decision.waiting ? message.confirmationId : null;
        if (decision.waiting && (typeof confirmationId !== 'string' || !confirmationId)) return false;
        const tabId = positiveInteger(message.tabId) ?? (await activeTabId());
        const id = notificationIdFor(tabId);
        const threadId = decision.waiting ? null : threadIdOf(message.threadId);
        const body = t(decision.waiting ? 'notify.interactive.waitingBody' : 'notify.interactive.body');
        await show(id, t(INTERACTIVE_RESULT_TITLE_KEYS.get(decision.outcome)), body);
        state.clickTargets[id] = { threadId, view: decision.view, confirmationId, createdAt: now() };
        return true;
      });
    } catch (err) {
      console.warn('[Notifications] Interactive notification failed:', err?.message);
      return false;
    }
  }

  function clearConfirmation(confirmationId) {
    if (typeof confirmationId !== 'string' || !confirmationId) return Promise.resolve(false);
    return mutate(async (state) => {
      let changed = false;
      for (const [id, target] of Object.entries(state.clickTargets)) {
        if (target.confirmationId !== confirmationId) continue;
        await clearNotification(id);
        delete state.clickTargets[id];
        changed = true;
      }
      for (const [tabId, target] of Object.entries(state.navigations)) {
        if (target.confirmationId !== confirmationId) continue;
        delete state.navigations[tabId];
        changed = true;
      }
      return changed;
    });
  }

  async function onNotificationClicked(notificationId) {
    const parsed = parseNotificationId(notificationId);
    if (!parsed) return false;
    const targetTabId = parsed.tabId == null ? activeTabId() : Promise.resolve(parsed.tabId);
    const opened = parsed.tabId == null
      ? targetTabId.then((tabId) => tabId == null ? false : Promise.resolve().then(() => openSidePanel(tabId)).catch(() => false))
      : openSidePanel(parsed.tabId).catch(() => false);
    const target = await mutate((state) => {
      const found = state.clickTargets[notificationId] ?? null;
      removeClickTarget(state, notificationId);
      return found;
    });
    await clearNotification(notificationId);
    const tabId = await targetTabId;
    if (!(await opened) || target == null || tabId == null) return false;
    const queued = await mutate(async (state) => {
      try {
        const { windowId } = await chromeApi.tabs.update(tabId, { active: true });
        await chromeApi.windows.update(windowId, { focused: true });
      } catch {
        return false;
      }
      state.navigations[tabId] = { ...target, createdAt: now() };
      return true;
    });
    if (!queued) return false;
    await deliverNavigation(tabId);
    return true;
  }

  function onPanelReady(tabId) {
    if (positiveInteger(tabId) == null) return Promise.resolve(false);
    return deliverNavigation(tabId);
  }

  function onTabRemoved(tabId) {
    return mutate(async (state) => {
      delete state.navigations[tabId];
      for (const [id, target] of Object.entries(state.clickTargets)) {
        if (!target.watchResult || parseNotificationId(id)?.tabId !== tabId) continue;
        delete state.clickTargets[id];
        await clearNotification(id);
      }
    });
  }

  return {
    prunePending,
    clearPending,
    notifyPending,
    notifyResult,
    notifyInterrupted,
    notifyInteractiveResult,
    clearConfirmation,
    onNotificationClicked,
    onPanelReady,
    onTabRemoved,
  };
}
