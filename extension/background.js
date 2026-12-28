import { createScheduledWatchTabRegistry, SCHEDULED_WATCH_TABS_STORAGE_KEY } from './schedule/scheduled-watch-tabs.js';
import { SchedulerManager } from './schedule/scheduler.js';
import { createScheduledDispatcher, createScheduledRunner, runDueScheduleItems } from './schedule/scheduled-runner.js';
import { createScheduledNotifications } from './schedule/scheduled-notifications.js';
import { watchTextExpression, watchTimeoutError } from './schedule/scheduled-watch.js';
import { buildContextMenuGoal, SELECTION_MENU_ID, SUMMARY_MENU_ID } from './ui/context-menu-goal.js';
import { resolveLocale, setLocale, t } from './shared/i18n.js';

let localeChanged = false;
const localeReady = syncBackgroundLocale();

async function syncBackgroundLocale() {
  try {
    const stored = await chrome.storage?.local?.get('uiLocale');
    if (!localeChanged) setLocale(resolveLocale(stored?.uiLocale, chrome.i18n?.getUILanguage?.()));
  } catch (err) {
    console.warn('[Background] Locale sync failed:', err?.message || err);
  }
}

chrome.storage?.onChanged?.addListener((changes, area) => {
  if (area !== 'local' || !Object.hasOwn(changes, 'uiLocale')) return;
  localeChanged = true;
  setLocale(resolveLocale(changes.uiLocale.newValue, chrome.i18n?.getUILanguage?.()));
  void registerContextMenus();
});

const scheduler = new SchedulerManager();
const ALARM_NAME = 'agy-schedule-check';
const SCHEDULE_PERIOD_MINUTES = 0.5;
const dispatcher = createScheduledDispatcher({
  onDispatching: (item) => scheduler.beginScheduledOccurrence(item),
  isActive: (item, port) => panelPorts.get(port)?.scheduledRuns.has(scheduledOccurrenceKey(item)) === true,
  onActiveTimeout: (item, port) => {
    const active = panelPorts.get(port)?.scheduledRuns.get(scheduledOccurrenceKey(item));
    if (active) active.awaitingResponse = true;
  },
  onAccepted: recordScheduledAcceptance,
  onRefused: (item) => scheduler.markScheduledOccurrenceRefused(item),
  onUncertain: async (item, port) => {
    if (port && !panelPorts.has(port) && await panelPortDocumentAlive(port)) return;
    const record = await scheduler.interruptScheduledOccurrence(item);
    if (record) await notifier.notifyInterrupted(record);
  },
});
const notifier = createScheduledNotifications({
  openSidePanel: (tabId) => openSidePanel(tabId, { focusPrompt: false }),
  postToReadyPanels,
});
const WATCH_TAB_PATH = 'scheduled-watch-tab.html';
const WATCH_TAB_IDS_KEY = 'scheduledWatchTemporaryTabIds';
const WATCH_CHECK_STATE_KEY = 'scheduledWatchCheckState';
const scheduledWatchTabAccess = {
  create: createTemporaryWatchTab,
  get: (tabId) => chrome.tabs.get(tabId),
  remove: removeTemporaryWatchTab,
};
const scheduledWatchRunner = createScheduledRunner({
  submit: () => { throw new Error('알림 전용 페이지 감시는 목표를 실행하지 않습니다.'); },
  validateOccurrence: (shortcut) => scheduler.validateScheduledOccurrence(shortcut),
  saveWatchDigest: (shortcutId, digest, watch) => scheduler.saveWatchDigest(shortcutId, digest, watch),
  readWatchedText: (tabId, selector, options) => readScheduledWatchText(tabId, selector, options),
  tabs: scheduledWatchTabAccess,
  reloadStoredShortcut: async (shortcutId) => {
    const shortcuts = await scheduler.getShortcuts();
    return shortcuts.find((item) => (item.id || item.command || item.prompt) === shortcutId) ?? null;
  },
  notifyWatchResult: (message) => notifier.notifyResult(message),
});

function sidePanelContextTabId(context) {
  const url = context.documentUrl || context.url || '';
  const match = /[?&]tabId=(\d+)(?:&|$)/.exec(url);
  return match ? Number(match[1]) : context.tabId > 0 ? context.tabId : null;
}

async function getSidePanelContexts() {
  try {
    return await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] });
  } catch {
    return null;
  }
}

function matchesPanelContext(context, port, tabId) {
  const documentId = port.sender?.documentId;
  return documentId ? context.documentId === documentId : sidePanelContextTabId(context) === tabId;
}

async function panelPortDocumentAlive(port, tabId = panelPortTabId(port)) {
  const contexts = await getSidePanelContexts();
  return !contexts || contexts.some((context) => matchesPanelContext(context, port, tabId));
}

function panelPortTabId(port) {
  const match = port.name.match(/^agy-sidepanel-(\d+)$/);
  return match ? Number(match[1]) : null;
}

function scheduledOccurrenceKey(item) {
  return `${item.id}\u0000${item.occurrenceTimestamp}`;
}

async function recordScheduledAcceptance(item, port) {
  panelPorts.get(port)?.scheduledRuns.set(scheduledOccurrenceKey(item), item);
  await scheduler.markScheduledOccurrenceAccepted(item, new Date());
}

function clearPendingScheduleNotification(item) {
  return notifier.clearPending(item.id, item.occurrenceTimestamp).catch((err) => {
    console.warn('[Notifications] Pending notification cleanup failed:', err?.message);
  });
}

async function recoverScheduledRunRecords() {
  const activeRuns = await readyScheduledRuns();
  if (!activeRuns) return;
  const recovered = await scheduler.recoverScheduledRuns(activeRuns);
  for (const record of recovered) await notifier.notifyInterrupted(record);
}

async function readyScheduledRuns() {
  try {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] });
    const panels = [...panelPorts.values()];
    if (contexts.length !== panels.length || panels.some((panel) => !panel.ready)) return null;
    return [
      ...panels.flatMap((panel) => [...panel.scheduledRuns.values()]),
      ...[...pendingScheduledRefusals.values()].map((entry) => entry.item),
    ];
  } catch {
    return null;
  }
}

const activePanelTabs = new Set();
const panelPorts = new Map();
const pendingScheduledRefusals = new Map();
const pendingPromptFocus = new Set();
const pendingContextGoals = new Map();
const TOGGLE_PANEL_COMMAND = 'toggle-side-panel';
const debuggerTabsKey = 'panelDebuggerTabs';
let debuggerWork = Promise.resolve();
let scheduledWatchStorageWork = Promise.resolve();

function queueScheduledWatchStorageWork(work) {
  const run = scheduledWatchStorageWork.then(work, work);
  scheduledWatchStorageWork = run.then(() => {}, () => {});
  return run;
}
const startupScheduleRecovery = recoverScheduledRunRecords().catch((err) => {
  console.warn('[Background] Scheduled run recovery failed:', err?.message);
});
const scheduledWatchTabs = chrome.storage?.session
  ? createScheduledWatchTabRegistry({
    storage: chrome.storage.session,
    tabs: chrome.tabs,
    isOwnerActive: async (ownerTabId) => {
      if (activePanelTabs.has(ownerTabId) || [...panelPorts.values()].some((panel) => panel.tabId === ownerTabId)) return true;
      const contexts = await getSidePanelContexts();
      return !contexts || contexts.some((context) => sidePanelContextTabId(context) === ownerTabId);
    },
  })
  : null;

function queueDebuggerWork(work) {
  debuggerWork = debuggerWork.then(work).catch(() => {});
  return debuggerWork;
}

async function updateDebuggerTabs(tabId, attached) {
  const session = chrome.storage?.session;
  if (!session) return;
  const stored = await session.get(debuggerTabsKey);
  const tabs = new Set(stored[debuggerTabsKey] || []);
  if (attached) tabs.add(tabId);
  else tabs.delete(tabId);
  await session.set({ [debuggerTabsKey]: [...tabs] });
}

async function cleanupDebuggerTabs() {
  const session = chrome.storage?.session;
  if (!session) return;
  const stored = await session.get(debuggerTabsKey);
  if (!stored[debuggerTabsKey]?.length) return;
  const contexts = await getSidePanelContexts();
  const panels = [...panelPorts];
  if (!contexts || contexts.some((context) => !panels.some(([port, panel]) =>
    panel.ready && matchesPanelContext(context, port, panel.tabId)
  ))) return;
  for (const tabId of stored[debuggerTabsKey] || []) {
    if (activePanelTabs.has(tabId)
      || [...panelPorts.values()].some((panel) => panel.ownedTabs.has(tabId))) continue;
    await chrome.debugger.detach({ tabId }).catch(() => {});
    await updateDebuggerTabs(tabId, false);
  }
}

async function initDefaultSidePanel() {
  if (chrome.sidePanel?.setOptions) {
    await chrome.sidePanel.setOptions({ enabled: false }).catch(() => {});
  }
}

initDefaultSidePanel();

if (chrome.runtime?.onConnect) {
  chrome.runtime.onConnect.addListener((port) => {
    if (port?.name?.startsWith('agy-sidepanel')) {
      dispatcher.addPanel(port);
      const tabId = panelPortTabId(port);
      const ownedTabs = new Set();
      const scheduledRuns = new Map();
      const refusedScheduledRuns = new Map();
      panelPorts.set(port, { tabId, ownedTabs, scheduledRuns, refusedScheduledRuns, ready: false });
      if (tabId && pendingPromptFocus.delete(tabId)) port.postMessage({ type: 'FOCUS_PROMPT' });
      port.onMessage?.addListener((message) => {
        const panel = panelPorts.get(port);
        if (message?.type === 'SCHEDULED_RUN_ACTIVE'
          && panel
          && typeof message.shortcutId === 'string'
          && Number.isSafeInteger(message.occurrenceTimestamp)) {
          const item = {
            id: message.shortcutId,
            occurrenceTimestamp: message.occurrenceTimestamp,
            title: message.title,
            ...(Number.isSafeInteger(message.attempts) ? { attempts: message.attempts } : {}),
          };
          const key = scheduledOccurrenceKey(item);
          panel.refusedScheduledRuns.delete(key);
          panel.scheduledRuns.set(key, item);
          return;
        }
        if (message?.type === 'SCHEDULED_RUN_SETTLED' && panel) {
          const key = scheduledOccurrenceKey({
            id: message.shortcutId,
            occurrenceTimestamp: message.occurrenceTimestamp,
          });
          const active = panel.scheduledRuns.get(key);
          if (active
            && Number.isSafeInteger(active.attempts)
            && Number.isSafeInteger(message.attempts)
            && active.attempts !== message.attempts) {
            return;
          }
          panel.scheduledRuns.delete(key);
          return;
        }
        if (message?.type === 'SCHEDULED_RUN_RESPONSE'
          && panel
          && typeof message.shortcutId === 'string'
          && Number.isSafeInteger(message.occurrenceTimestamp)) {
          if (message.accepted) {
            const active = panel.scheduledRuns.get(scheduledOccurrenceKey({
              id: message.shortcutId,
              occurrenceTimestamp: message.occurrenceTimestamp,
            }));
            if (active?.awaitingResponse
              && (!Number.isSafeInteger(active.attempts)
                || !Number.isSafeInteger(message.attempts)
                || active.attempts === message.attempts)) {
              delete active.awaitingResponse;
              return recordScheduledAcceptance(active, port)
                .then(() => clearPendingScheduleNotification(active))
                .catch((err) => {
                  console.warn('[Scheduler] Failed to mark scheduled run accepted:', err?.message || err);
                });
            }
          } else {
            const item = {
              id: message.shortcutId,
              occurrenceTimestamp: message.occurrenceTimestamp,
              ...(Number.isSafeInteger(message.attempts) ? { attempts: message.attempts } : {}),
            };
            const key = scheduledOccurrenceKey(item);
            const active = panel.scheduledRuns.get(key);
            const isStaleRefusal = Boolean(
              active
              && Number.isSafeInteger(active.attempts)
              && Number.isSafeInteger(item.attempts)
              && active.attempts !== item.attempts,
            );
            if (!isStaleRefusal) {
              panel.refusedScheduledRuns.set(key, Number.isSafeInteger(item.attempts) ? item.attempts : null);
            }
            const existing = pendingScheduledRefusals.get(key);
            pendingScheduledRefusals.set(key, {
              item,
              count: (existing?.count || 0) + 1,
            });
            scheduler.markScheduledOccurrenceRefused(item).then(() => {
              try {
                port.postMessage({
                  type: 'SCHEDULED_RUN_REFUSAL_ACK',
                  shortcutId: item.id,
                  occurrenceTimestamp: item.occurrenceTimestamp,
                  ...(Number.isSafeInteger(item.attempts) ? { attempts: item.attempts } : {}),
                });
              } catch {}
            }, (err) => {
              console.warn('[Scheduler] Failed to mark scheduled run refused:', err?.message || err);
              try {
                port.postMessage({
                  type: 'SCHEDULED_RUN_REFUSAL_FAILED',
                  shortcutId: item.id,
                  occurrenceTimestamp: item.occurrenceTimestamp,
                  ...(Number.isSafeInteger(item.attempts) ? { attempts: item.attempts } : {}),
                });
              } catch {}
            }).finally(() => {
              const current = pendingScheduledRefusals.get(key);
              if (!current) return;
              if (current.count <= 1) pendingScheduledRefusals.delete(key);
              else current.count -= 1;
            });
          }
          return;
        }
        if (message?.type === 'SCHEDULED_HISTORY_READY') {
          const panel = panelPorts.get(port);
          if (panel) panel.ready = true;
          deliverContextGoal(tabId);
          notifier.onPanelReady(tabId).catch((err) => {
            console.warn('[Notifications] Navigation delivery failed:', err?.message);
          });
          return checkSchedules();
        }
        if (!Number.isInteger(message?.tabId) || message.tabId <= 0) return;
        if (message.type === 'PANEL_DEBUGGER_ATTACHED') {
          ownedTabs.add(message.tabId);
          return queueDebuggerWork(() => updateDebuggerTabs(message.tabId, true));
        }
        if (message.type === 'PANEL_DEBUGGER_DETACHED') {
          ownedTabs.delete(message.tabId);
          return queueDebuggerWork(() => updateDebuggerTabs(message.tabId, false));
        }
      });
      port.onDisconnect.addListener(async () => {
        const panel = panelPorts.get(port);
        panelPorts.delete(port);
        if (![...panelPorts.values()].some((panel) => panel.tabId === tabId)) {
          activePanelTabs.delete(tabId);
        }
        if (await panelPortDocumentAlive(port, tabId)) return;
        const interruptScheduledRuns = async () => {
          for (const [key, item] of panel?.scheduledRuns.entries() || []) {
            if (panel.refusedScheduledRuns?.has(key)) {
              const refusedAttempt = panel.refusedScheduledRuns.get(key);
              if (!Number.isSafeInteger(refusedAttempt)
                || !Number.isSafeInteger(item.attempts)
                || refusedAttempt === item.attempts) {
                continue;
              }
            }
            try {
              const record = await scheduler.interruptScheduledOccurrence(item);
              if (record) await notifier.notifyInterrupted(record);
            } catch (err) {
              console.warn('[Background] Scheduled run interruption failed:', err?.message);
            }
          }
        };
        return Promise.all([
          interruptScheduledRuns(),
          queueDebuggerWork(async () => {
            if (chrome.storage?.session) await cleanupDebuggerTabs();
            await scheduledWatchTabs?.cleanup(tabId).catch(() => {});
          }),
        ]);
      });
      if (tabId) {
        activePanelTabs.add(tabId);
      }
    }
  });
}

async function toggleSidePanel(tabId, { focusPrompt = false } = {}) {
  if (activePanelTabs.has(tabId)) return closeSidePanel(tabId);
  const contextsPromise = getSidePanelContexts();
  const openPromise = openSidePanel(tabId, { focusPrompt });
  const [contexts, opened] = await Promise.all([contextsPromise, openPromise]);
  if (contexts?.some((context) => sidePanelContextTabId(context) === tabId)) {
    pendingPromptFocus.delete(tabId);
    return closeSidePanel(tabId);
  }
  return opened;
}

async function closeSidePanel(tabId) {
  await chrome.sidePanel.setOptions({ tabId, enabled: false }).catch(() => {});
  activePanelTabs.delete(tabId);
}

async function openSidePanel(tabId, { focusPrompt }) {
  chrome.sidePanel.setOptions({
    tabId,
    path: `sidepanel.html?tabId=${tabId}`,
    enabled: true,
  }).catch(() => {});
  if (focusPrompt) pendingPromptFocus.add(tabId);
  const opened = await chrome.sidePanel.open({ tabId }).then(() => true, (err) => {
    console.warn('sidePanel.open failed:', err.message);
    return false;
  });
  if (opened) activePanelTabs.add(tabId);
  else pendingPromptFocus.delete(tabId);
  return opened;
}

function postToReadyPanels(tabId, message) {
  let delivered = false;
  for (const [port, panel] of panelPorts) {
    if (panel.tabId !== tabId || !panel.ready) continue;
    try {
      port.postMessage(message);
      delivered = true;
    } catch {}
  }
  return delivered;
}

function deliverContextGoal(tabId) {
  const draft = pendingContextGoals.get(tabId);
  if (!draft?.opened) return;
  if (postToReadyPanels(tabId, { type: 'FILL_CONTEXT_GOAL', tabId, goal: draft.goal })) {
    pendingContextGoals.delete(tabId);
  }
}

let contextMenuQueue = Promise.resolve();

function registerContextMenus() {
  contextMenuQueue = contextMenuQueue
    .then(async () => {
      await localeReady;
      if (!chrome.contextMenus) return;
      await chrome.contextMenus.removeAll();
      chrome.contextMenus.create({
        id: SELECTION_MENU_ID,
        title: t('contextMenu.askSelection'),
        contexts: ['selection'],
      });
      chrome.contextMenus.create({
        id: SUMMARY_MENU_ID,
        title: t('contextMenu.summarizePage'),
        contexts: ['page', 'selection', 'link', 'image', 'video', 'audio', 'editable'],
      });
    })
    .catch((err) => {
      console.warn('[ContextMenus] Registration failed:', err?.message || err);
    });
  return contextMenuQueue;
}

if (chrome.contextMenus?.onClicked) {
  chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    if (!Number.isInteger(tab?.id) || tab.id <= 0) return;
    if (!buildContextMenuGoal(info)) return;
    const draft = { goal: null, opened: false };
    pendingContextGoals.set(tab.id, draft);
    const opening = openSidePanel(tab.id, { focusPrompt: false });
    return Promise.all([opening, localeReady]).then(([opened]) => {
      if (pendingContextGoals.get(tab.id) !== draft) return;
      if (!opened) {
        pendingContextGoals.delete(tab.id);
        return;
      }
      draft.goal = buildContextMenuGoal(info);
      draft.opened = true;
      deliverContextGoal(tab.id);
    });
  });
}

if (chrome.action?.onClicked) {
  chrome.action.onClicked.addListener(async (tab) => {
    if (!tab?.id) return;
    await toggleSidePanel(tab.id);
  });
}

if (chrome.commands?.onCommand) {
  chrome.commands.onCommand.addListener((command, tab) => {
    if (command === TOGGLE_PANEL_COMMAND && tab?.id) return toggleSidePanel(tab.id, { focusPrompt: true });
  });
}

if (chrome.tabs?.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    activePanelTabs.delete(tabId);
    pendingContextGoals.delete(tabId);
    notifier.onTabRemoved(tabId).catch(() => {});
    scheduledWatchTabs?.unregister(tabId).catch(() => {});
  });
}

if (scheduledWatchTabs) {
  scheduledWatchTabs.cleanup().catch((err) => {
    console.warn('[ScheduledWatch] Startup tab cleanup failed:', err?.message || err);
  });
}
if (chrome.notifications?.onClicked) {
  chrome.notifications.onClicked.addListener((notificationId) => {
    notifier.onNotificationClicked(notificationId).catch((err) => {
      console.warn('[Notifications] Click handling failed:', err?.message);
    });
  });
}

async function rememberScheduledWatchTab(tabId) {
  return queueScheduledWatchStorageWork(async () => {
    const session = chrome.storage?.session;
    if (!session?.get || !session?.set) throw new Error('감시 탭 정리 상태를 저장할 수 없습니다.');
    const stored = await session.get(WATCH_TAB_IDS_KEY);
    const ids = Array.isArray(stored[WATCH_TAB_IDS_KEY]) ? stored[WATCH_TAB_IDS_KEY] : [];
    if (!ids.includes(tabId)) await session.set({ [WATCH_TAB_IDS_KEY]: [...ids, tabId] });
  });
}

async function forgetScheduledWatchTab(tabId) {
  return queueScheduledWatchStorageWork(async () => {
    const session = chrome.storage?.session;
    if (!session?.get || !session?.set) return;
    const stored = await session.get(WATCH_TAB_IDS_KEY);
    const ids = Array.isArray(stored[WATCH_TAB_IDS_KEY]) ? stored[WATCH_TAB_IDS_KEY] : [];
    await session.set({ [WATCH_TAB_IDS_KEY]: ids.filter((id) => id !== tabId) });
  });
}

async function createTemporaryWatchTab({ url }) {
  const token = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const markerUrl = `${chrome.runtime.getURL(WATCH_TAB_PATH)}?token=${token}`;
  const tab = await chrome.tabs.create({ url: markerUrl, active: false });
  if (!Number.isInteger(tab?.id)) throw new Error('감시 탭을 만들지 못했습니다.');
  try {
    await rememberScheduledWatchTab(tab.id);
    return await chrome.tabs.update(tab.id, { url, active: false });
  } catch (error) {
    await removeTemporaryWatchTab(tab.id).catch(() => {});
    throw error;
  }
}

async function removeTemporaryWatchTab(tabId) {
  try {
    await chrome.tabs.remove(tabId);
  } finally {
    await forgetScheduledWatchTab(tabId);
  }
}

async function readScheduledWatchText(tabId, selector, { signal } = {}) {
  const target = { tabId };
  let attached = false;
  const detach = async () => {
    if (!attached) return;
    attached = false;
    try {
      await chrome.debugger.detach(target);
    } catch {}
  };
  const onAbort = () => {
    detach().catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    if (signal?.aborted) throw watchTimeoutError();
    await chrome.debugger.attach(target, '1.3');
    attached = true;
    if (signal?.aborted) throw watchTimeoutError();
    const command = chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
      expression: watchTextExpression(selector),
      returnByValue: true,
      awaitPromise: true,
    });
    const result = await new Promise((resolve, reject) => {
      const fail = () => reject(watchTimeoutError());
      if (signal?.aborted) {
        fail();
        return;
      }
      signal?.addEventListener('abort', fail, { once: true });
      command.then((value) => {
        signal?.removeEventListener('abort', fail);
        resolve(value);
      }, (error) => {
        signal?.removeEventListener('abort', fail);
        reject(error);
      });
    });
    if (result?.exceptionDetails) throw new Error('감시할 페이지 본문을 읽지 못했습니다.');
    return result?.result?.value;
  } catch (cause) {
    if (signal?.aborted) throw watchTimeoutError();
    throw Object.assign(new Error('감시할 페이지 본문을 읽지 못했습니다.', { cause }), { watchReason: 'unreadable' });
  } finally {
    signal?.removeEventListener('abort', onAbort);
    await detach();
  }
}

function isMissingTabError(error) {
  return /\bNo tab with id\b/i.test(String(error?.message || error));
}

async function closeScheduledWatchTabForRecovery(tabId) {
  try {
    if (!(await chrome.tabs.get(tabId))) return null;
  } catch (error) {
    return isMissingTabError(error) ? null : tabId;
  }
  try {
    await chrome.tabs.remove(tabId);
    return null;
  } catch (error) {
    if (isMissingTabError(error)) return null;
    try {
      return (await chrome.tabs.get(tabId)) ? tabId : null;
    } catch (getError) {
      return isMissingTabError(getError) ? null : tabId;
    }
  }
}

async function cleanupScheduledWatchTabIds(attemptedIds, { clearCheckState = false } = {}) {
  const session = chrome.storage?.session;
  const tabIds = [...new Set(attemptedIds.filter((tabId) => Number.isInteger(tabId)))];
  const results = await Promise.all(tabIds.map(closeScheduledWatchTabForRecovery));
  const remainingTabIds = results.filter((tabId) => tabId !== null);
  const remainingSet = new Set(remainingTabIds);
  const closedSet = new Set(tabIds.filter((tabId) => !remainingSet.has(tabId)));
  await queueScheduledWatchStorageWork(async () => {
    const latestStored = session?.get ? await session.get(WATCH_TAB_IDS_KEY) : {};
    const latestIds = (Array.isArray(latestStored[WATCH_TAB_IDS_KEY]) ? latestStored[WATCH_TAB_IDS_KEY] : [])
      .filter((tabId) => Number.isInteger(tabId));
    const nextIds = [...new Set([
      ...latestIds.filter((tabId) => !closedSet.has(tabId)),
      ...remainingTabIds,
    ])];
    if (nextIds.length) {
      if (session?.set) await session.set({ [WATCH_TAB_IDS_KEY]: nextIds });
      if (clearCheckState) {
        if (session?.remove) await session.remove(WATCH_CHECK_STATE_KEY);
        else if (session?.set) await session.set({ [WATCH_CHECK_STATE_KEY]: {} });
      }
    } else if (clearCheckState) {
      if (session?.remove) await session.remove([WATCH_TAB_IDS_KEY, WATCH_CHECK_STATE_KEY]);
      else if (session?.set) await session.set({ [WATCH_TAB_IDS_KEY]: [], [WATCH_CHECK_STATE_KEY]: {} });
    } else if (session?.remove) {
      await session.remove(WATCH_TAB_IDS_KEY);
    } else if (session?.set) {
      await session.set({ [WATCH_TAB_IDS_KEY]: [] });
    }
  });
  return remainingTabIds;
}

const pendingPanelWatchTabUrls = new Set();

async function recoverScheduledWatchState() {
  const session = chrome.storage?.session;
  const stored = session?.get
    ? await session.get([WATCH_TAB_IDS_KEY, WATCH_CHECK_STATE_KEY])
    : {};
  const tabIds = new Set(
    (Array.isArray(stored[WATCH_TAB_IDS_KEY]) ? stored[WATCH_TAB_IDS_KEY] : [])
      .filter((tabId) => Number.isInteger(tabId)),
  );
  const markerUrl = chrome.runtime.getURL(WATCH_TAB_PATH);
  const markerTabs = await chrome.tabs.query({ url: `${markerUrl}*` });
  const pendingDuringQuery = new Set(pendingPanelWatchTabUrls);
  const panelStored = session?.get ? await session.get(SCHEDULED_WATCH_TABS_STORAGE_KEY) : {};
  const panelWatchTabIds = new Set(
    (Array.isArray(panelStored[SCHEDULED_WATCH_TABS_STORAGE_KEY]) ? panelStored[SCHEDULED_WATCH_TABS_STORAGE_KEY] : [])
      .map((item) => item?.tabId)
      .filter((tabId) => Number.isInteger(tabId)),
  );
  for (const tab of markerTabs) {
    if (
      Number.isInteger(tab.id)
      && tab.url?.startsWith(`${markerUrl}?token=`)
      && !pendingDuringQuery.has(tab.url)
      && !pendingPanelWatchTabUrls.has(tab.url)
      && !panelWatchTabIds.has(tab.id)
    ) {
      tabIds.add(tab.id);
    }
  }
  return cleanupScheduledWatchTabIds([...tabIds], { clearCheckState: true });
}

let scheduledWatchRecovery;
let scheduledWatchRecoveryDone = false;
let scheduledWatchRetry;
let pendingWatchTabCleanupIds = [];

function ensureScheduledWatchRecovery() {
  if (!scheduledWatchRecovery) {
    scheduledWatchRecovery = recoverScheduledWatchState().then((remainingTabIds) => {
      scheduledWatchRecoveryDone = true;
      pendingWatchTabCleanupIds = remainingTabIds;
    }).catch((error) => {
      scheduledWatchRecovery = undefined;
      throw error;
    });
    return scheduledWatchRecovery;
  }
  if (!scheduledWatchRecoveryDone || !pendingWatchTabCleanupIds.length) {
    return scheduledWatchRecovery;
  }
  if (!scheduledWatchRetry) {
    scheduledWatchRetry = cleanupScheduledWatchTabIds(pendingWatchTabCleanupIds).then((remainingTabIds) => {
      pendingWatchTabCleanupIds = remainingTabIds;
    }).finally(() => {
      scheduledWatchRetry = undefined;
    });
  }
  return scheduledWatchRetry;
}

async function setScheduledWatchCheckState(shortcutId, occurrenceTimestamp, active) {
  return queueScheduledWatchStorageWork(async () => {
    const session = chrome.storage?.session;
    if (!session) return false;
    const stored = await session.get(WATCH_CHECK_STATE_KEY);
    const current = stored[WATCH_CHECK_STATE_KEY];
    const checks = current && typeof current === 'object' && !Array.isArray(current) ? { ...current } : {};
    if (active) {
      if (checks[shortcutId]?.occurrenceTimestamp === occurrenceTimestamp) return false;
      checks[shortcutId] = { occurrenceTimestamp };
      await session.set({ [WATCH_CHECK_STATE_KEY]: checks });
      return true;
    }
    if (checks[shortcutId]?.occurrenceTimestamp !== occurrenceTimestamp) return false;
    delete checks[shortcutId];
    if (Object.keys(checks).length) await session.set({ [WATCH_CHECK_STATE_KEY]: checks });
    else await session.remove(WATCH_CHECK_STATE_KEY);
    return true;
  });
}

async function checkNotificationWatch(item) {
  if (!await scheduler.validateScheduledOccurrence(item)) return;
  if (!await setScheduledWatchCheckState(item.id, item.occurrenceTimestamp, true)) return;
  try {
    const shortcut = await scheduler.validateScheduledOccurrence(item);
    if (!shortcut || !await scheduledWatchRunner.checkNotifyWatch(shortcut)) return;
    await scheduler.markWatchExecuted(shortcut);
  } finally {
    await setScheduledWatchCheckState(item.id, item.occurrenceTimestamp, false);
  }
}

void ensureScheduledWatchRecovery().catch((error) => {
  console.warn('[ScheduledWatch] Recovery failed:', error?.message);
});


let scheduleAlarmSetup;

function ensureScheduleAlarm() {
  if (!chrome.alarms?.get || !chrome.alarms?.create || scheduleAlarmSetup) return;
  scheduleAlarmSetup = chrome.alarms.get(ALARM_NAME)
    .then(async (alarm) => {
      if (alarm?.periodInMinutes !== SCHEDULE_PERIOD_MINUTES) {
        await chrome.alarms.create(ALARM_NAME, { periodInMinutes: SCHEDULE_PERIOD_MINUTES });
      }
    })
    .catch((err) => {
      console.warn('[Background] Schedule alarm setup failed:', err?.message);
    })
    .finally(() => {
      scheduleAlarmSetup = undefined;
    });
}

ensureScheduleAlarm();
void registerContextMenus();
if (chrome.runtime?.onInstalled) {
  chrome.runtime.onInstalled.addListener(() => {
    ensureScheduleAlarm();
    initDefaultSidePanel();
    return Promise.all([registerContextMenus(), queueDebuggerWork(cleanupDebuggerTabs)]);
  });
}
if (chrome.runtime?.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    ensureScheduleAlarm();
    initDefaultSidePanel();
    return Promise.all([registerContextMenus(), queueDebuggerWork(cleanupDebuggerTabs)]);
  });
}
if (chrome.alarms?.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === ALARM_NAME) {
      if (chrome.storage?.session) void queueDebuggerWork(cleanupDebuggerTabs);
      checkSchedules().catch((err) => {
        console.warn('[Background] Schedule check error:', err.message);
      });
    }
  });
}


let scheduleCheckRunning = false;
let scheduleCheckPending = false;
const inflightNotificationWatches = new Set();

async function dispatchDueSchedule(item) {
  const hadPanels = dispatcher.hasPanels();
  const accepted = await dispatcher.dispatch(item);
  if (accepted) {
    await clearPendingScheduleNotification(item);
  } else if (!hadPanels && await scheduler.validateScheduledOccurrence(item)
    && !(await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] })).length
    && !dispatcher.hasPanels()) {
    await notifier.notifyPending(item);
  }
}

async function checkSchedules() {
  if (scheduleCheckRunning) {
    scheduleCheckPending = true;
    return;
  }
  scheduleCheckRunning = true;
  try {
    do {
      scheduleCheckPending = false;
      await checkSchedulesOnce();
    } while (scheduleCheckPending);
  } finally {
    scheduleCheckRunning = false;
  }
}

async function checkSchedulesOnce() {
  try {
    await startupScheduleRecovery;
    await recoverScheduledRunRecords();
    await ensureScheduledWatchRecovery();
    const pendingOccurrences = new Map();
    const dueList = await scheduler.checkDueSchedules(new Date(), pendingOccurrences);
    await notifier.prunePending(pendingOccurrences).catch((err) => {
      console.warn('[Notifications] Pending notification cleanup failed:', err?.message);
    });
    await runDueScheduleItems(dueList, {
      inflightWatches: inflightNotificationWatches,
      checkNotificationWatch: (item) => checkNotificationWatch(item).catch((err) => {
        console.warn('[Background] Schedule check error:', err?.message);
      }),
      dispatchItem: dispatchDueSchedule,
      onDispatchError: async (item, err) => {
        console.warn(
          `[Background] Schedule dispatch error (${item?.id}, occurrenceTimestamp=${item?.occurrenceTimestamp}):`,
          err?.message || err,
        );
        await scheduler.recordScheduledOccurrenceError(item, err).catch((recordErr) => {
          console.warn(
            `[Background] Failed to record schedule dispatch error (${item?.id}, occurrenceTimestamp=${item?.occurrenceTimestamp}):`,
            recordErr?.message || recordErr,
          );
        });
      },
    });
  } catch (err) {
    console.warn('[Background] Schedule check error:', err?.message);
  }
}
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message?.type) return;

  if (message.type === 'CREATE_SCHEDULED_WATCH_TAB') {
    if (sender?.id !== chrome.runtime.id || !scheduledWatchTabs ||
      typeof message.url !== 'string' || !Number.isInteger(message.ownerTabId) || message.ownerTabId <= 0) {
      sendResponse({ ok: false });
      return;
    }
    const operation = (async () => {
      const token = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const markerUrl = `${chrome.runtime.getURL(WATCH_TAB_PATH)}?token=${token}`;
      pendingPanelWatchTabUrls.add(markerUrl);
      let tab;
      try {
        tab = await chrome.tabs.create({ url: markerUrl, active: false });
        if (!(await scheduledWatchTabs.register(tab.id, message.ownerTabId))) throw new Error('inactive_owner');
        await chrome.tabs.update(tab.id, { url: message.url, active: false });
        return tab.id;
      } catch (error) {
        if (Number.isInteger(tab?.id)) await chrome.tabs.remove(tab.id).catch(() => {});
        throw error;
      } finally {
        pendingPanelWatchTabUrls.delete(markerUrl);
      }
    })();
    operation.then((tabId) => sendResponse({ ok: true, tabId }), () => sendResponse({ ok: false }));
    return true;
  }
  if (message.type === 'UNREGISTER_SCHEDULED_WATCH_TAB') {
    if (sender?.id !== chrome.runtime.id) {
      sendResponse({ ok: false });
      return;
    }
    const operation = scheduledWatchTabs ? scheduledWatchTabs.unregister(message.watchTabId) : Promise.resolve(false);
    operation.then((ok) => sendResponse({ ok })).catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (message.type === 'SCHEDULED_RUN_FINISHED') {
    if (sender?.id === chrome.runtime.id) notifier.notifyResult(message);
    return;
  }
  if (message.type === 'INTERACTIVE_RUN_FINISHED') {
    if (sender?.id === chrome.runtime.id) notifier.notifyInteractiveResult(message);
    return;
  }
  if (message.type === 'CLEAR_INTERACTIVE_CONFIRMATION') {
    if (sender?.id === chrome.runtime.id) notifier.clearConfirmation(message.confirmationId).catch(() => {});
    return;
  }
  if (message.type === 'PING') {
    sendResponse({ status: 'PONG' });
    return true;
  }
  if (message.type === 'CHECK_SCHEDULES_NOW') {
    checkSchedules().then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
    return true;
  }
});
