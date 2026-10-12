/**
 * Prompt Shortcuts & Recurring Scheduler Manager
 * Requirements:
 * - Save successful prompts as shortcuts
 * - Recall them in panel using '/'
 * - Schedule repeat runs: Daily, Weekly, Monthly
 * - Scheduled runs strictly follow the exact same auto-approve rules
 * - Denied domains and boundary actions halt the scheduled run
 */

let sharedWriteChain = Promise.resolve();

const pad2 = (n) => String(n).padStart(2, '0');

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

function toMillis(d) {
  return d instanceof Date ? d.getTime() : (typeof d === 'number' ? d : Date.now());
}

function dateKey(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function weeklyPeriodKey(now, targetDay) {
  const scheduled = new Date(now.getFullYear(), now.getMonth(), now.getDate() - now.getDay() + targetDay);
  return dateKey(scheduled);
}

function getEffectiveDay(year, month, target) {
  const lastDay = new Date(year, month + 1, 0).getDate();
  return Math.max(1, Math.min(target, lastDay));
}

function getOccurrenceKey(type, occurrence, dayOfWeek) {
  if (type === 'monthly') {
    return `${occurrence.getFullYear()}-${pad2(occurrence.getMonth() + 1)}`;
  }
  if (type === 'weekly') {
    const targetDay = typeof dayOfWeek === 'number' ? dayOfWeek : 1;
    return weeklyPeriodKey(occurrence, targetDay);
  }
  return dateKey(occurrence);
}

function getMostRecentOccurrence(sched, now) {
  const [targetHours, targetMinutes] = (sched.time || '00:00').split(':').map((n) => parseInt(n, 10) || 0);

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
    const targetDate = typeof sched.dayOfMonth === 'number' ? sched.dayOfMonth : 1;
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

export class SchedulerManager {
  /**
   * Retrieves all saved shortcuts from storage
   */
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

  async getShortcuts() {
    if (typeof chrome === 'undefined' || !chrome.storage?.local) {
      return [];
    }
    const data = await chrome.storage.local.get(['savedShortcuts']);
    const list = data.savedShortcuts || [];
    return typeof structuredClone === 'function' ? structuredClone(list) : list.map((item) => ({ ...item }));
  }

  async suggestTaskCommand() {
    const taken = new Set((await this.getShortcuts()).map((item) => item.command));
    let n = 1;
    while (taken.has(`/task-${n}`)) n += 1;
    return `/task-${n}`;
  }

  /**
   * Saves or updates a shortcut
   */
  async saveShortcut(shortcut, now = new Date()) {
    return this.withShortcutLock(() => this.saveShortcutBody(shortcut, now));
  }

  async saveShortcutBody(shortcut, now = new Date()) {
    const list = await this.getShortcuts();
    const command = shortcut.command.startsWith('/') ? shortcut.command : '/' + shortcut.command;
    const existingIdx = shortcut.id ? list.findIndex((s) => s.id === shortcut.id) : -1;
    const existing = existingIdx === -1 ? null : list[existingIdx];
    if (list.some((s, idx) => idx !== existingIdx && s.command === command)) {
      throw new DuplicateShortcutError(command);
    }
    if (shortcut.schedule && existing?.schedule) {
      if (!shortcut.schedule.lastRunKey && existing.schedule.lastRunKey) {
        shortcut.schedule.lastRunKey = existing.schedule.lastRunKey;
      }
      if (shortcut.schedule.lastRunTimestamp == null && existing.schedule.lastRunTimestamp != null) {
        shortcut.schedule.lastRunTimestamp = existing.schedule.lastRunTimestamp;
      }
    }

    const sched = shortcut.schedule;
    if (sched?.enabled && !sched.lastRunKey) {
      const mostRecent = getMostRecentOccurrence(sched, now);
      if (mostRecent) {
        sched.lastRunKey = getOccurrenceKey(sched.type, mostRecent, sched.dayOfWeek);
      }
    }

    if (existingIdx !== -1) {
      const next = { ...existing, ...shortcut, command, updatedAt: toMillis(now) };
      assignTokenBudget(next, shortcut);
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
      list.push(created);
    }
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      await chrome.storage.local.set({ savedShortcuts: list });
    }
    return list;
  }

  /**
   * Deletes a shortcut by ID
   */
  async deleteShortcut(id) {
    return this.withShortcutLock(() => this.deleteShortcutBody(id));
  }

  async deleteShortcutBody(id) {
    const list = await this.getShortcuts();
    const filtered = list.filter((s) => s.id !== id);
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      await chrome.storage.local.set({ savedShortcuts: filtered });
    }
    return filtered;
  }

  /**
   * Finds matching shortcuts for autocomplete when user types '/'
   */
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

  /**
   * Checks which scheduled shortcuts are due to run right now
   * @param {Date} now
   * @returns {Array} due shortcuts
   */
  async checkDueSchedules(now = new Date()) {
    const list = await this.getShortcuts();
    const due = [];
    for (const item of list) {
      const sched = item.schedule;
      if (!sched || !sched.enabled) continue;

      const occurrence = getMostRecentOccurrence(sched, now);
      if (!occurrence) continue;
      const occurrenceKey = getOccurrenceKey(sched.type, occurrence, sched.dayOfWeek);
      if (sched.lastRunKey && sched.lastRunKey >= occurrenceKey) {
        continue;
      }

      if (sched.lastRunTimestamp != null && toMillis(sched.lastRunTimestamp) >= occurrence.getTime()) {
        continue;
      }

      due.push(item);
    }

    return due;
  }

  /**
   * Marks shortcut as executed for this period
   */
  async markExecuted(shortcutId, now = new Date()) {
    return this.withShortcutLock(() => this.markExecutedBody(shortcutId, now));
  }

  async markExecutedBody(shortcutId, now = new Date()) {
    const list = await this.getShortcuts();
    const item = list.find((s) => s.id === shortcutId);
    if (!item || !item.schedule) return;

    const occurrence = getMostRecentOccurrence(item.schedule, now);
    if (occurrence) {
      item.schedule.lastRunKey = getOccurrenceKey(item.schedule.type, occurrence, item.schedule.dayOfWeek);
    }
    item.schedule.lastRunTimestamp = toMillis(now);
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      await chrome.storage.local.set({ savedShortcuts: list });
    }
  }
}
