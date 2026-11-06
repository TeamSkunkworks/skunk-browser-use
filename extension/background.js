import { SchedulerManager } from './agent/scheduler.js';
import { createScheduledDispatcher } from './scheduled-runner.js';
import { createScheduledNotifications } from './scheduled-notifications.js';

const scheduler = new SchedulerManager();
const ALARM_NAME = 'agy-schedule-check';
const dispatcher = createScheduledDispatcher();
const notifier = createScheduledNotifications({
  openSidePanel: (tabId) => openSidePanel(tabId, { focusPrompt: false }),
  postToReadyPanels,
});

const activePanelTabs = new Set();
const panelPorts = new Map();
const pendingPromptFocus = new Set();
const TOGGLE_PANEL_COMMAND = 'toggle-side-panel';
const debuggerTabsKey = 'panelDebuggerTabs';
let debuggerWork = Promise.resolve();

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
      panelPorts.set(port, { tabId, ownedTabs, ready: false });
      if (tabId && pendingPromptFocus.delete(tabId)) port.postMessage({ type: 'FOCUS_PROMPT' });
      port.onMessage?.addListener((message) => {
        if (message?.type === 'SCHEDULED_HISTORY_READY') {
          const panel = panelPorts.get(port);
          if (panel) panel.ready = true;
          notifier.onPanelReady(tabId).catch((err) => {
            console.warn('[Notifications] Navigation delivery failed:', err?.message);
          });
          return;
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
        panelPorts.delete(port);
        if (![...panelPorts.values()].some((panel) => panel.tabId === tabId)) {
          activePanelTabs.delete(tabId);
        }
        return queueDebuggerWork(async () => {
          for (const ownedTab of ownedTabs) {
            if (activePanelTabs.has(ownedTab)
              || [...panelPorts.values()].some((panel) => panel.ownedTabs.has(ownedTab))) continue;
            await chrome.debugger.detach({ tabId: ownedTab }).catch(() => {});
            await updateDebuggerTabs(ownedTab, false);
          }
          if (chrome.storage?.session) await cleanupDebuggerTabs();
        });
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
    } catch (_) {}
  }
  return delivered;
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

function ensureScheduleAlarm() {
  if (!chrome.alarms?.create) return;
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: 1 });
}

ensureScheduleAlarm();
if (chrome.runtime?.onInstalled) {
  chrome.runtime.onInstalled.addListener(() => {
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
    const dueList = await scheduler.checkDueSchedules(new Date());
    if (dueList.length === 0) return;
    for (const item of dueList) {
      const hadPanels = dispatcher.hasPanels();
      const shortcut = { ...item };
      delete shortcut.occurrenceTimestamp;
      const accepted = await dispatcher.dispatch(shortcut);
      if (accepted) {
        await scheduler.markExecuted(item.id, new Date());
      } else if (!hadPanels) {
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
  if (message.type === 'PING') {
    sendResponse({ status: 'PONG' });
    return true;
  }
  if (message.type === 'CHECK_SCHEDULES_NOW') {
    checkSchedules().then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
    return true;
  }
});
