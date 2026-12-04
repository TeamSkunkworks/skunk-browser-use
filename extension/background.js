import { SchedulerManager } from './agent/scheduler.js';
import { createScheduledDispatcher } from './scheduled-runner.js';
import { createScheduledNotifications } from './scheduled-notifications.js';
import { buildContextMenuGoal, SELECTION_MENU_ID, SUMMARY_MENU_ID } from './context-menu-goal.js';

const scheduler = new SchedulerManager();
const ALARM_NAME = 'agy-schedule-check';
const dispatcher = createScheduledDispatcher({
  onDispatching: (item) => scheduler.beginScheduledOccurrence(item),
  onAccepted: async (item, port) => {
    const panel = panelPorts.get(port);
    panel?.scheduledRuns.set(scheduledOccurrenceKey(item), item);
    await scheduler.markScheduledOccurrenceAccepted(item, new Date());
  },
  onRefused: (item) => scheduler.markScheduledOccurrenceRefused(item),
  onUncertain: async (item) => {
    const record = await scheduler.interruptScheduledOccurrence(item);
    if (record) await notifier.notifyInterrupted(record);
  },
});
const notifier = createScheduledNotifications({
  openSidePanel: (tabId) => openSidePanel(tabId, { focusPrompt: false }),
  postToReadyPanels,
});

function scheduledOccurrenceKey(item) {
  return `${item.id}\u0000${item.occurrenceTimestamp}`;
}

let scheduleRecovery = null;

function recoverScheduledRunRecords() {
  if (!scheduleRecovery) {
    scheduleRecovery = scheduler.recoverScheduledRuns()
      .then(async (records) => {
        for (const record of records) await notifier.notifyInterrupted(record);
        return records;
      })
      .catch((err) => {
        scheduleRecovery = null;
        throw err;
      });
  }
  return scheduleRecovery.then(async (records) => {
    const activeRuns = await readyScheduledRuns();
    if (!activeRuns) return records;
    const recovered = await scheduler.recoverScheduledRuns(activeRuns);
    for (const record of recovered) await notifier.notifyInterrupted(record);
    return [...records, ...recovered];
  });
}

async function readyScheduledRuns() {
  try {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] });
    const panels = [...panelPorts.values()];
    if (contexts.length !== panels.length || panels.some((panel) => !panel.ready)) return null;
    return panels.flatMap((panel) => [...panel.scheduledRuns.values()]);
  } catch {
    return null;
  }
}

const activePanelTabs = new Set();
const panelPorts = new Map();
const pendingPromptFocus = new Set();
const pendingContextGoals = new Map();
const TOGGLE_PANEL_COMMAND = 'toggle-side-panel';
const debuggerTabsKey = 'panelDebuggerTabs';
let debuggerWork = Promise.resolve();
recoverScheduledRunRecords().catch((err) => {
  console.warn('[Background] Scheduled run recovery failed:', err?.message);
});

function queueDebuggerWork(work) {
  debuggerWork = debuggerWork.then(work).catch(() => {});
  return debuggerWork;
}

async function updateDebuggerTabs(tabId, attached) {
  const stored = await chrome.storage.session.get(debuggerTabsKey);
  const tabs = new Set(stored[debuggerTabsKey] || []);
  if (attached) tabs.add(tabId);
  else tabs.delete(tabId);
  await chrome.storage.session.set({ [debuggerTabsKey]: [...tabs] });
}

async function cleanupDebuggerTabs() {
  const stored = await chrome.storage.session.get(debuggerTabsKey);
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
      const match = port.name.match(/^agy-sidepanel-(\d+)$/);
      const tabId = match ? Number(match[1]) : null;
      const ownedTabs = new Set();
      const scheduledRuns = new Map();
      panelPorts.set(port, { tabId, ownedTabs, scheduledRuns, ready: false });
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
          };
          panel.scheduledRuns.set(scheduledOccurrenceKey(item), item);
          return;
        }
        if (message?.type === 'SCHEDULED_RUN_SETTLED' && panel) {
          panel.scheduledRuns.delete(scheduledOccurrenceKey({
            id: message.shortcutId,
            occurrenceTimestamp: message.occurrenceTimestamp,
          }));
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
      port.onDisconnect.addListener(() => {
        const panel = panelPorts.get(port);
        panelPorts.delete(port);
        if (![...panelPorts.values()].some((panel) => panel.tabId === tabId)) {
          activePanelTabs.delete(tabId);
        }
        const interruptScheduledRuns = async () => {
          for (const item of panel?.scheduledRuns.values() || []) {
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
          for (const ownedTab of ownedTabs) {
            if (activePanelTabs.has(ownedTab)
              || [...panelPorts.values()].some((panel) => panel.ownedTabs.has(ownedTab))) continue;
            await chrome.debugger.detach({ tabId: ownedTab }).catch(() => {});
            await updateDebuggerTabs(ownedTab, false);
          }
          if (chrome.storage?.session) await cleanupDebuggerTabs();
          })]);
      });
      if (tabId) {
        activePanelTabs.add(tabId);
      }
    }
  });
}

function toggleSidePanel(tabId, { focusPrompt = false } = {}) {
  return activePanelTabs.has(tabId) ? closeSidePanel(tabId) : openSidePanel(tabId, { focusPrompt });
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

function registerContextMenus() {
  if (!chrome.contextMenus) return;
  chrome.contextMenus.removeAll(() => {
    if (chrome.runtime.lastError) {
      console.warn('[ContextMenus] Registration failed:', chrome.runtime.lastError.message);
      return;
    }
    chrome.contextMenus.create({
      id: SELECTION_MENU_ID,
      title: '선택한 글로 agy에게 묻기',
      contexts: ['selection'],
    });
    chrome.contextMenus.create({
      id: SUMMARY_MENU_ID,
      title: '이 페이지 요약',
      contexts: ['page', 'selection', 'link', 'image', 'video', 'audio', 'editable'],
    });
  });
}

if (chrome.contextMenus?.onClicked) {
  chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (!Number.isInteger(tab?.id) || tab.id <= 0) return;
    const goal = buildContextMenuGoal(info);
    if (!goal) return;
    const draft = { goal, opened: false };
    pendingContextGoals.set(tab.id, draft);
    return openSidePanel(tab.id, { focusPrompt: false }).then((opened) => {
      if (pendingContextGoals.get(tab.id) !== draft) return;
      if (!opened) {
        pendingContextGoals.delete(tab.id);
        return;
      }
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
  });
}

if (chrome.notifications?.onClicked) {
  chrome.notifications.onClicked.addListener((notificationId) => {
    notifier.onNotificationClicked(notificationId).catch((err) => {
      console.warn('[Notifications] Click handling failed:', err?.message);
    });
  });
}

let scheduleAlarmSetup;

function ensureScheduleAlarm() {
  if (!chrome.alarms?.get || !chrome.alarms?.create || scheduleAlarmSetup) return;
  scheduleAlarmSetup = chrome.alarms.get(ALARM_NAME)
    .then(async (alarm) => {
      if (!alarm) await chrome.alarms.create(ALARM_NAME, { periodInMinutes: 1 });
    })
    .catch((err) => {
      console.warn('[Background] Schedule alarm setup failed:', err?.message);
    })
    .finally(() => {
      scheduleAlarmSetup = undefined;
    });
}

ensureScheduleAlarm();
if (chrome.runtime?.onInstalled) {
  chrome.runtime.onInstalled.addListener(() => {
    registerContextMenus();
    ensureScheduleAlarm();
    initDefaultSidePanel();
    return queueDebuggerWork(cleanupDebuggerTabs);
  });
}
if (chrome.runtime?.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    ensureScheduleAlarm();
    initDefaultSidePanel();
    return queueDebuggerWork(cleanupDebuggerTabs);
  });
}
if (chrome.alarms?.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === ALARM_NAME) {
      checkSchedules().catch((err) => {
        console.warn('[Background] Schedule check error:', err.message);
      });
    }
  });
}


let scheduleCheckRunning = false;

async function checkSchedules() {
  if (scheduleCheckRunning) return;
  scheduleCheckRunning = true;
  try {
    await recoverScheduledRunRecords();
    const pendingOccurrences = new Map();
    const dueList = await scheduler.checkDueSchedules(new Date(), pendingOccurrences);
    await notifier.prunePending(pendingOccurrences).catch((err) => {
      console.warn('[Notifications] Pending notification cleanup failed:', err?.message);
    });
    for (const item of dueList) {
      const hadPanels = dispatcher.hasPanels();
      const accepted = await dispatcher.dispatch(item);
      if (!accepted && !hadPanels && await scheduler.validateScheduledOccurrence(item)
        && !(await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] })).length
        && !dispatcher.hasPanels()) {
        await notifier.notifyPending(item);
      }
    }
  } catch (err) {
    console.warn('[Background] Schedule check error:', err.message);
  } finally {
    scheduleCheckRunning = false;
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'SCHEDULED_RUN_FINISHED') {
    if (sender?.id === chrome.runtime.id) notifier.notifyResult(message);
    return;
  }
  if (message.type === 'INTERACTIVE_RUN_FINISHED') {
    if (sender?.id === chrome.runtime.id) notifier.notifyInteractiveResult(message);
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
