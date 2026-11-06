import { normalizeReplayPath } from './replay.js';

let sharedWriteChain = Promise.resolve();

export class DuplicateShortcutError extends Error {
  constructor(command) {
    super(`Shortcut command already exists: ${command}`);
    this.name = 'DuplicateShortcutError';
    this.command = command;
  }
}

export function positiveTokenBudget(value) {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.floor(parsed);
}

function assignTokenBudget(record, shortcut) {
  if (!Object.prototype.hasOwnProperty.call(shortcut, 'maxTokens')) return;
  const budget = positiveTokenBudget(shortcut.maxTokens);
  if (budget) record.maxTokens = budget;
  else delete record.maxTokens;
}

function assignCloseTabsOnSuccess(record, shortcut) {
  if (!Object.prototype.hasOwnProperty.call(shortcut, 'closeTabsOnSuccess')) return;
  if (shortcut.closeTabsOnSuccess === true) record.closeTabsOnSuccess = true;
  else delete record.closeTabsOnSuccess;
}

function assignReplayPath(record, shortcut, previous) {
  const provided = Object.prototype.hasOwnProperty.call(shortcut, 'replayPath');
  const promptChanged = previous != null && previous.prompt !== record.prompt;
  if (!provided && !promptChanged) return;
  const replayPath = provided ? normalizeReplayPath(shortcut.replayPath) : null;
  if (replayPath) record.replayPath = replayPath;
  else delete record.replayPath;
}

function toMillis(d) {
  return d instanceof Date ? d.getTime() : (typeof d === 'number' ? d : Date.now());
}

function getEffectiveDay(year, month, target) {
  const lastDay = new Date(year, month + 1, 0).getDate();
  return Math.max(1, Math.min(target, lastDay));
}

function scheduledClock(sched) {
  return (sched.time || '00:00').split(':').map((n) => parseInt(n, 10) || 0);
}

function legacyRunTimestamp(sched, now) {
  const match = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(String(sched.lastRunKey));
  if (!match) return null;
  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  const targetDate = Number.isInteger(sched.dayOfMonth) ? sched.dayOfMonth : 1;
  const day = match[3] ? Number(match[3]) : getEffectiveDay(year, monthIndex, targetDate);
  const [hours, minutes] = scheduledClock(sched);
  return Math.min(new Date(year, monthIndex, day, hours, minutes, 0, 0).getTime(), toMillis(now));
}

function migrateRunRecord(sched, now) {
  if (!('lastRunKey' in sched)) return false;
  if (sched.lastRunTimestamp == null) {
    const legacy = legacyRunTimestamp(sched, now);
    if (legacy != null) sched.lastRunTimestamp = legacy;
  }
  delete sched.lastRunKey;
  return true;
}

function getMostRecentOccurrence(sched, now) {
  const [targetHours, targetMinutes] = scheduledClock(sched);

  if (sched.type === 'daily') {
    const candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), targetHours, targetMinutes, 0, 0);
    if (candidate.getTime() <= now.getTime()) {
      return candidate;
    }
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, targetHours, targetMinutes, 0, 0);
  }

  if (sched.type === 'weekly') {
    const targetDay = typeof sched.dayOfWeek === 'number' ? sched.dayOfWeek : 1;
    const diff = (now.getDay() - targetDay + 7) % 7;
    const candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - diff, targetHours, targetMinutes, 0, 0);
    if (candidate.getTime() <= now.getTime()) {
      return candidate;
    }
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() - diff - 7, targetHours, targetMinutes, 0, 0);
  }

  if (sched.type === 'monthly') {
    const targetDate = Number.isInteger(sched.dayOfMonth) ? sched.dayOfMonth : 1;
    const dayThisMonth = getEffectiveDay(now.getFullYear(), now.getMonth(), targetDate);
    const candidateThisMonth = new Date(now.getFullYear(), now.getMonth(), dayThisMonth, targetHours, targetMinutes, 0, 0);
    if (candidateThisMonth.getTime() <= now.getTime()) {
      return candidateThisMonth;
    }
    const prevYear = now.getFullYear();
    const prevMonth = now.getMonth() - 1;
    const dayPrevMonth = getEffectiveDay(prevYear, prevMonth, targetDate);
    return new Date(prevYear, prevMonth, dayPrevMonth, targetHours, targetMinutes, 0, 0);
  }

  return null;
}

function hasFutureRunRecord(sched, now) {
  return sched.lastRunTimestamp != null && toMillis(sched.lastRunTimestamp) > toMillis(now);
}

export class SchedulerManager {
  withShortcutLock(task) {
    const locks = globalThis.navigator?.locks;
    if (typeof locks?.request === 'function') {
      return locks.request('agy-saved-shortcuts', task);
    }
    const prev = sharedWriteChain;
    const run = prev.then(task, task);
    sharedWriteChain = run.then(() => {}, () => {});
    return run;
  }

  async getShortcuts(now = new Date()) {
    return this.withShortcutLock(() => this.readShortcutsBody(now));
  }

  async readShortcutsBody(now = new Date()) {
    if (typeof chrome === 'undefined' || !chrome.storage?.local) {
      return [];
    }
    const data = await chrome.storage.local.get(['savedShortcuts']);
    const list = data.savedShortcuts || [];
    const shortcuts = typeof structuredClone === 'function' ? structuredClone(list) : list.map((item) => ({ ...item }));
    let migrated = false;
    for (const item of shortcuts) {
      if (item.schedule && migrateRunRecord(item.schedule, now)) migrated = true;
    }
    if (migrated) await chrome.storage.local.set({ savedShortcuts: shortcuts });
    return shortcuts;
  }

  async suggestTaskCommand() {
    const taken = new Set((await this.getShortcuts()).map((item) => item.command));
    let n = 1;
    while (taken.has(`/task-${n}`)) n += 1;
    return `/task-${n}`;
  }

  async saveShortcut(shortcut, now = new Date()) {
    return this.withShortcutLock(() => this.saveShortcutBody(shortcut, now));
  }

  async saveShortcutBody(shortcut, now = new Date()) {
    const list = await this.readShortcutsBody(now);
    const command = shortcut.command.startsWith('/') ? shortcut.command : '/' + shortcut.command;
    const existingIdx = shortcut.id ? list.findIndex((s) => s.id === shortcut.id) : -1;
    const existing = existingIdx === -1 ? null : list[existingIdx];
    if (list.some((s, idx) => idx !== existingIdx && s.command === command)) {
      throw new DuplicateShortcutError(command);
    }
    if (shortcut.schedule && existing?.schedule) {
      if (shortcut.schedule.lastRunTimestamp == null && existing.schedule.lastRunTimestamp != null) {
        shortcut.schedule.lastRunTimestamp = existing.schedule.lastRunTimestamp;
      }
    }
    if (shortcut.schedule) migrateRunRecord(shortcut.schedule, now);

    const sched = shortcut.schedule;
    const previousSchedule = existing?.schedule;
    const scheduleChanged = sched && previousSchedule && (
      sched.type !== previousSchedule.type ||
      sched.time !== previousSchedule.time ||
      sched.dayOfWeek !== previousSchedule.dayOfWeek ||
      sched.dayOfMonth !== previousSchedule.dayOfMonth
    );
    if (scheduleChanged) {
      const mostRecent = getMostRecentOccurrence(sched, now);
      if (mostRecent) {
        sched.lastRunTimestamp = Math.max(
          sched.lastRunTimestamp ?? -Infinity,
          previousSchedule.lastRunTimestamp ?? -Infinity,
          mostRecent.getTime(),
        );
      }
    }
    if (sched?.enabled && sched.lastRunTimestamp == null) {
      const mostRecent = getMostRecentOccurrence(sched, now);
      if (mostRecent) {
        sched.lastRunTimestamp = mostRecent.getTime();
      }
    }

    if (existingIdx !== -1) {
      const next = { ...existing, ...shortcut, command, updatedAt: toMillis(now) };
      assignTokenBudget(next, shortcut);
      assignCloseTabsOnSuccess(next, shortcut);
      assignReplayPath(next, shortcut, existing);
      list[existingIdx] = next;
    } else {
      const created = {
        id: shortcut.id || 'sc_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        command,
        title: shortcut.title || shortcut.command,
        prompt: shortcut.prompt,
        schedule: shortcut.schedule || { enabled: false, type: 'daily', time: '09:00' },
        createdAt: shortcut.createdAt || toMillis(now),
      };
      assignTokenBudget(created, shortcut);
      assignCloseTabsOnSuccess(created, shortcut);
      assignReplayPath(created, shortcut, null);
      list.push(created);
    }
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      await chrome.storage.local.set({ savedShortcuts: list });
    }
    return list;
  }

  async deleteShortcut(id) {
    return this.withShortcutLock(() => this.deleteShortcutBody(id));
  }

  async deleteShortcutBody(id) {
    const list = await this.readShortcutsBody();
    const filtered = list.filter((s) => s.id !== id);
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      await chrome.storage.local.set({ savedShortcuts: filtered });
    }
    return filtered;
  }

  async searchShortcuts(query) {
    const list = await this.getShortcuts();
    const q = query.toLowerCase().trim();
    if (!q || q === '/') return list;

    const term = q.startsWith('/') ? q.slice(1) : q;
    return list.filter((s) => {
      const cmd = s.command.slice(1).toLowerCase();
      const title = (s.title || '').toLowerCase();
      const prompt = (s.prompt || '').toLowerCase();
      return cmd.includes(term) || title.includes(term) || prompt.includes(term);
    });
  }

  async checkDueSchedules(now = new Date()) {
    const list = await this.getShortcuts(now);
    const due = [];
    for (const item of list) {
      const sched = item.schedule;
      if (!sched || !sched.enabled) continue;

      const occurrence = getMostRecentOccurrence(sched, now);
      if (!occurrence) continue;
      if (!hasFutureRunRecord(sched, now)) {
        if (sched.lastRunTimestamp != null && toMillis(sched.lastRunTimestamp) >= occurrence.getTime()) {
          continue;
        }
      }

      due.push(item);
    }

    return due;
  }

  async markExecuted(shortcutId, now = new Date()) {
    return this.withShortcutLock(() => this.markExecutedBody(shortcutId, now));
  }

  async markExecutedBody(shortcutId, now = new Date()) {
    const list = await this.readShortcutsBody(now);
    const item = list.find((s) => s.id === shortcutId);
    if (!item || !item.schedule) return;

    item.schedule.lastRunTimestamp = toMillis(now);
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      await chrome.storage.local.set({ savedShortcuts: list });
    }
  }
}
