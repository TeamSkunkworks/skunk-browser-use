/**
 * Chrome MV3 Background Service Worker
 * Permissions used: sidePanel, tabs, tabGroups, debugger, storage, alarms
 * Schedules wake through chrome.alarms so they survive service-worker sleep.
 * A due run is marked executed only after the side panel accepts it.
 * If the panel is closed, the run stays due and starts the next time the panel is open.
 */

import { SchedulerManager } from './agent/scheduler.js';
import { createScheduledDispatcher } from './scheduled-runner.js';

const scheduler = new SchedulerManager();
const ALARM_NAME = 'agy-schedule-check';
const dispatcher = createScheduledDispatcher();

if (chrome.runtime?.onConnect) {
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name === 'agy-sidepanel') {
      dispatcher.addPanel(port);
    }
  });
}
if (chrome.sidePanel?.setPanelBehavior) {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch((err) => {
    console.warn('sidePanel.setPanelBehavior failed:', err.message);
  });
}

function ensureScheduleAlarm() {
  if (!chrome.alarms?.create) return;
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: 1 });
}

ensureScheduleAlarm();
if (chrome.runtime?.onInstalled) {
  chrome.runtime.onInstalled.addListener(() => ensureScheduleAlarm());
}
if (chrome.runtime?.onStartup) {
  chrome.runtime.onStartup.addListener(() => ensureScheduleAlarm());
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
    console.log('[Background] Due scheduled tasks found:', dueList.map((item) => item.command));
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
