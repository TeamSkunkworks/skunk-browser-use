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

function dateKey(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function weeklyPeriodKey(now, targetDay) {
  const scheduled = new Date(now.getFullYear(), now.getMonth(), now.getDate() - now.getDay() + targetDay);
  return dateKey(scheduled);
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

  /**
   * Saves or updates a shortcut
   */
  async saveShortcut(shortcut, now = new Date()) {
    return this.withShortcutLock(() => this.saveShortcutBody(shortcut, now));
  }

  async saveShortcutBody(shortcut, now = new Date()) {
    const list = await this.getShortcuts();
    const existingIdx = list.findIndex((s) => s.id === shortcut.id || s.command === shortcut.command);
    const existing = existingIdx === -1 ? null : list[existingIdx];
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
      const currentHours = String(now.getHours()).padStart(2, '0');
      const currentMinutes = String(now.getMinutes()).padStart(2, '0');
      const currentTimeStr = `${currentHours}:${currentMinutes}`;
      const todayDateKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
      const thisMonthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

      if (sched.type === 'monthly') {
        const targetDate = typeof sched.dayOfMonth === 'number' ? sched.dayOfMonth : 1;
        const lastDayOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
        const effectiveTargetDay = Math.max(1, Math.min(targetDate, lastDayOfMonth));
        const currentDayOfMonth = now.getDate();
        if (
          currentDayOfMonth > effectiveTargetDay ||
          (currentDayOfMonth === effectiveTargetDay && currentTimeStr >= (sched.time || '00:00'))
        ) {
          sched.lastRunKey = thisMonthKey;
        }
      } else if (sched.type === 'weekly') {
        const targetDay = typeof sched.dayOfWeek === 'number' ? sched.dayOfWeek : 1;
        const currentDayOfWeek = now.getDay();
        if (
          currentDayOfWeek > targetDay ||
          (currentDayOfWeek === targetDay && currentTimeStr >= (sched.time || '00:00'))
        ) {
          sched.lastRunKey = weeklyPeriodKey(now, targetDay);
        }
      } else if (currentTimeStr >= (sched.time || '00:00')) {
        sched.lastRunKey = todayDateKey;
      }
    }

    if (existingIdx !== -1) {
      list[existingIdx] = { ...existing, ...shortcut, updatedAt: Date.now() };
    } else {
      list.push({
        id: shortcut.id || 'sc_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        command: shortcut.command.startsWith('/') ? shortcut.command : '/' + shortcut.command,
        title: shortcut.title || shortcut.command,
        prompt: shortcut.prompt,
        schedule: shortcut.schedule || { enabled: false, type: 'daily', time: '09:00' },
        createdAt: Date.now(),
      });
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

    const currentHours = String(now.getHours()).padStart(2, '0');
    const currentMinutes = String(now.getMinutes()).padStart(2, '0');
    const currentTimeStr = `${currentHours}:${currentMinutes}`;
    const currentDayOfWeek = now.getDay(); // 0 = Sun, 1 = Mon ...
    const currentDayOfMonth = now.getDate(); // 1 - 31
    const lastDayOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    const todayDateKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(currentDayOfMonth).padStart(2, '0')}`;
    const thisMonthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

    for (const item of list) {
      const sched = item.schedule;
      if (!sched || !sched.enabled) continue;

      const isPastOrAtTime = currentTimeStr >= (sched.time || '00:00');
      if (sched.type === 'daily') {
        if (isPastOrAtTime && sched.lastRunKey !== todayDateKey) {
          due.push(item);
        }
      } else if (sched.type === 'weekly') {
        const targetDay = typeof sched.dayOfWeek === 'number' ? sched.dayOfWeek : 1;
        const reached = currentDayOfWeek > targetDay || (currentDayOfWeek === targetDay && isPastOrAtTime);
        if (reached && sched.lastRunKey !== weeklyPeriodKey(now, targetDay)) {
          due.push(item);
        }
      } else if (sched.type === 'monthly') {
        const targetDate = typeof sched.dayOfMonth === 'number' ? sched.dayOfMonth : 1;
        const effectiveTargetDay = Math.max(1, Math.min(targetDate, lastDayOfMonth));
        const reached = currentDayOfMonth > effectiveTargetDay || (currentDayOfMonth === effectiveTargetDay && isPastOrAtTime);
        if (reached && sched.lastRunKey !== thisMonthKey) {
          due.push(item);
        }
      }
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

    if (item.schedule.type === 'monthly') {
      item.schedule.lastRunKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    } else if (item.schedule.type === 'weekly') {
      const targetDay = typeof item.schedule.dayOfWeek === 'number' ? item.schedule.dayOfWeek : 1;
      item.schedule.lastRunKey = weeklyPeriodKey(now, targetDay);
    } else {
      item.schedule.lastRunKey = dateKey(now);
    }
    item.schedule.lastRunTimestamp = Date.now();

    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      await chrome.storage.local.set({ savedShortcuts: list });
    }
  }
}
