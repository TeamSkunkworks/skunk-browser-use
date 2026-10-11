/**
 * Chrome MV3 Background Service Worker
 * Permissions used: sidePanel, tabs, tabGroups, debugger, storage, alarms
 * Schedules wake through chrome.alarms so they survive service-worker sleep.
 * A due run is marked executed only after the side panel accepts it.
 * If the panel is closed, a missed run stays due and executes once the next time the panel is open.
 */

import { SchedulerManager } from './agent/scheduler.js';
import { createScheduledDispatcher } from './scheduled-runner.js';

const scheduler = new SchedulerManager();
const ALARM_NAME = 'agy-schedule-check';
const dispatcher = createScheduledDispatcher();

const activePanelTabs = new Set();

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
      if (tabId) {
        activePanelTabs.add(tabId);
        port.onDisconnect.addListener(() => {
          activePanelTabs.delete(tabId);
        });
      }
    }
  });
}

if (chrome.action?.onClicked) {
  chrome.action.onClicked.addListener(async (tab) => {
    if (!tab?.id) return;
    const tabId = tab.id;
    if (activePanelTabs.has(tabId)) {
      await chrome.sidePanel.setOptions({ tabId, enabled: false }).catch(() => {});
      activePanelTabs.delete(tabId);
    } else {
      await chrome.sidePanel.setOptions({
        tabId,
        path: `sidepanel.html?tabId=${tabId}`,
        enabled: true,
      }).catch(() => {});
      await chrome.sidePanel.open({ tabId }).catch((err) => {
        console.warn('sidePanel.open failed:', err.message);
      });
      activePanelTabs.add(tabId);
    }
  });
}

if (chrome.tabs?.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    activePanelTabs.delete(tabId);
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
  });
}
if (chrome.runtime?.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    ensureScheduleAlarm();
    initDefaultSidePanel();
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
      const accepted = await dispatcher.dispatch(item);
      if (accepted) {
        await scheduler.markExecuted(item.id, new Date());
      }
    }
  } catch (err) {
    console.warn('[Background] Schedule check error:', err.message);
  } finally {
    scheduleCheckRunning = false;
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'PING') {
    sendResponse({ status: 'PONG' });
    return true;
  }
  if (message.type === 'CHECK_SCHEDULES_NOW') {
    checkSchedules().then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
    return true;
  }
});
