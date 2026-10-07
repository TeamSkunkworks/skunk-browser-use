/**
 * Chrome MV3 Background Service Worker
 * Permissions used: sidePanel, tabs, tabGroups, debugger, storage, alarms
 * Schedules wake through chrome.alarms so they survive service-worker sleep.
 * A due run is marked executed only after the side panel accepts it.
 * If the panel is closed, the run stays due and starts the next time the panel is open.
 */

import { SchedulerManager } from './agent/scheduler.js';

const scheduler = new SchedulerManager();
const ALARM_NAME = 'agy-schedule-check';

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

function dispatchToPanel(item) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ type: 'TRIGGER_SCHEDULED_RUN', shortcut: item }, (resp) => {
        const err = chrome.runtime?.lastError;
        if (err || !resp?.accepted) resolve(false);
        else resolve(true);
      });
    } catch (_) {
      resolve(false);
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
      const accepted = await dispatchToPanel(item);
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
