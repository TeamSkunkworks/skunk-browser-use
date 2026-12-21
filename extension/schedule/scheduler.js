import { normalizeReplayPath } from '../agent/replay.js';
import { normalizeResultSchema } from '../shared/result-schema.js';
import { shortcutPromptError } from './shortcut-template.js';

let sharedWriteChain = Promise.resolve();

export class DuplicateShortcutError extends Error {
  constructor(command) {
    super(`Shortcut command already exists: ${command}`);
    this.name = 'DuplicateShortcutError';
    this.command = command;
  }
}

const MINUTE_MS = 60000;
const WATCH_MIN_INTERVAL_MINUTES = 15;
const WATCH_MODES = ['notify', 'run'];
const WATCH_SELECTOR_MAX = 200;
const WATCH_CONDITION_KINDS = ['lte', 'gte', 'absent'];
const SUPPORTED_SCHEDULE_TYPES = Object.freeze(['once', 'interval', 'daily', 'weekly', 'monthly', 'watch']);
const SCHEDULED_RUNS_KEY = 'scheduledRunRecords';
const SCHEDULED_RUNS_LIMIT = 500;
const SCHEDULED_RUN_STATUSES = new Set(['dispatching', 'accepted', 'started', 'completed', 'failed', 'stopped', 'interrupted', 'refused']);
const ACTIVE_SCHEDULED_RUN_STATUSES = new Set(['dispatching', 'accepted', 'started']);

export function positiveTokenBudget(value) {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.floor(parsed);
}

function assignTokenBudget(record, shortcut) {
  if (!Object.prototype.hasOwnProperty.call(shortcut, 'maxTokens')) return;
  const value = shortcut.maxTokens;
  if (value == null || value === '') {
    delete record.maxTokens;
    return;
  }
  const budget = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isInteger(budget) || budget <= 0) {
    throw new RangeError('Token budget must be a positive integer or blank.');
  }
  record.maxTokens = budget;
}

function assignCloseTabsOnSuccess(record, shortcut) {
  if (!Object.prototype.hasOwnProperty.call(shortcut, 'closeTabsOnSuccess')) return;
  if (shortcut.closeTabsOnSuccess === true) record.closeTabsOnSuccess = true;
  else delete record.closeTabsOnSuccess;
}

function assignNotifyOnChangeOnly(record, shortcut) {
  if (!Object.prototype.hasOwnProperty.call(shortcut, 'notifyOnChangeOnly')) return;
  if (shortcut.notifyOnChangeOnly === true) record.notifyOnChangeOnly = true;
  else delete record.notifyOnChangeOnly;
}

function assignSaveOnComplete(record, shortcut) {
  if (!Object.prototype.hasOwnProperty.call(shortcut, 'saveOnComplete')) return;
  if (shortcut.saveOnComplete === true) record.saveOnComplete = true;
  else delete record.saveOnComplete;
}

function assignAllowRisky(record, shortcut) {
  if (!Object.prototype.hasOwnProperty.call(shortcut, 'allowRisky')) return;
  if (shortcut.allowRisky === true) record.allowRisky = true;
  else delete record.allowRisky;
}

function assignReplayPath(record, shortcut, previous) {
  const provided = Object.prototype.hasOwnProperty.call(shortcut, 'replayPath');
  const promptChanged = previous != null && previous.prompt !== record.prompt;
  if (!provided && !promptChanged) return;
  const replayPath = provided ? normalizeReplayPath(shortcut.replayPath) : null;
  if (replayPath) record.replayPath = replayPath;
  else delete record.replayPath;
}

function assignResultSchema(record, shortcut) {
  if (!Object.prototype.hasOwnProperty.call(shortcut, 'resultSchema')) return;
  const schema = normalizeResultSchema(shortcut.resultSchema);
  if (schema) record.resultSchema = schema;
  else delete record.resultSchema;
}

function toMillis(d) {
  return d instanceof Date ? d.getTime() : (typeof d === 'number' ? d : Date.now());
}

function scheduledRunKey(item) {
  if (typeof item?.id !== 'string' || !item.id || !Number.isSafeInteger(item.occurrenceTimestamp) || item.occurrenceTimestamp <= 0) {
    return null;
  }
  return `${item.id}\u0000${item.occurrenceTimestamp}`;
}

function scheduledRunRecords(value) {
  if (!Array.isArray(value)) return [];
  return value.flatMap((record) => {
    if (typeof record?.id !== 'string' || !record.id || !Number.isSafeInteger(record.occurrenceTimestamp) || record.occurrenceTimestamp <= 0) {
      return [];
    }
    const status = SCHEDULED_RUN_STATUSES.has(record.status) ? record.status : 'interrupted';
    return [{ ...record, status }];
  });
}

function boundedScheduledRunRecords(records) {
  const active = records.filter((record) => ACTIVE_SCHEDULED_RUN_STATUSES.has(record.status));
  const settled = records.filter((record) => !ACTIVE_SCHEDULED_RUN_STATUSES.has(record.status));
  return [...settled.slice(-SCHEDULED_RUNS_LIMIT), ...active];
}

function advanceScheduledCursor(shortcuts, record, timestamp) {
  const shortcut = shortcuts.find((item) => item.id === record.id);
  if (!shortcut?.schedule
    || (record.shortcutCreatedAt != null && shortcut.createdAt !== record.shortcutCreatedAt)
    || (record.shortcutUpdatedAt != null && shortcut.updatedAt !== record.shortcutUpdatedAt)) return false;
  const lastRun = Number.isFinite(shortcut.schedule.lastRunTimestamp) ? shortcut.schedule.lastRunTimestamp : -Infinity;
  if (timestamp > lastRun) shortcut.schedule.lastRunTimestamp = timestamp;
  if (shortcut.schedule.type === 'once') shortcut.schedule.enabled = false;
  return true;
}

function getEffectiveDay(year, month, target) {
  const lastDay = new Date(year, month + 1, 0).getDate();
  return Math.max(1, Math.min(target, lastDay));
}

function scheduledClock(sched) {
  return (sched.time || '00:00').split(':').map((n) => parseInt(n, 10) || 0);
}

function clockMinutes(time) {
  if (typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) return null;
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
}

function onceOccurrence(sched) {
  if (typeof sched.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(sched.date)) return null;
  const minutes = clockMinutes(sched.time);
  if (minutes == null) return null;
  const [year, month, day] = sched.date.split('-').map(Number);
  const occurrence = new Date(year, month - 1, day, Math.floor(minutes / 60), minutes % 60, 0, 0);
  if (occurrence.getFullYear() !== year || occurrence.getMonth() !== month - 1 ||
      occurrence.getDate() !== day || occurrence.getHours() * 60 + occurrence.getMinutes() !== minutes) return null;
  return occurrence;
}

function validInterval(sched) {
  const start = clockMinutes(sched.startTime);
  const end = clockMinutes(sched.endTime);
  return Number.isSafeInteger(sched.intervalHours) && sched.intervalHours >= 1 &&
    start != null && end != null && start < end;
}

function validWatchCondition(condition, phrase) {
  if (!phrase || !condition || typeof condition !== 'object') return false;
  if (!WATCH_CONDITION_KINDS.includes(condition.kind)) return false;
  if (condition.kind === 'absent') return true;
  return Number.isFinite(condition.value);
}

function validWatch(sched) {
  if (!Number.isSafeInteger(sched.intervalMinutes) || sched.intervalMinutes < WATCH_MIN_INTERVAL_MINUTES) return false;
  if (!WATCH_MODES.includes(sched.mode)) return false;
  if (sched.phrase != null && typeof sched.phrase !== 'string') return false;
  if (sched.selector != null && (typeof sched.selector !== 'string' || sched.selector.length > WATCH_SELECTOR_MAX)) return false;
  if (sched.condition != null && !validWatchCondition(sched.condition, sched.phrase)) return false;
  try {
    return new URL(sched.url).protocol === 'https:';
  } catch {
    return false;
  }
}

export function watchStateChanged(sched, previous) {
  if (sched.type !== 'watch' || sched.enabled !== true) return true;
  return previous?.type !== 'watch' || previous.enabled !== true ||
    sched.url !== previous.url ||
    (sched.phrase ?? '') !== (previous.phrase ?? '') ||
    (sched.selector ?? '') !== (previous.selector ?? '') ||
    JSON.stringify(sched.condition ?? null) !== JSON.stringify(previous.condition ?? null) ||
    sched.intervalMinutes !== previous.intervalMinutes ||
    sched.mode !== previous.mode ||
    (sched.watchGeneration ?? null) !== (previous.watchGeneration ?? null);
}

function validateSchedule(sched, previous, now) {
  if (sched?.enabled && !isSupportedScheduleType(sched.type)) {
    throw new RangeError('지원하지 않는 예약 유형이라 켜둘 수 없습니다.');
  }
  if (sched?.type === 'once') {
    const occurrence = onceOccurrence(sched);
    if (!occurrence) throw new RangeError('한 번 예약의 날짜와 시각을 확인해 주세요.');
    const changed = previous?.type !== 'once' || sched.date !== previous.date || sched.time !== previous.time;
    if (sched.enabled && changed && occurrence.getTime() <= toMillis(now)) {
      throw new RangeError('한 번 예약은 현재보다 나중인 날짜와 시각을 선택해 주세요.');
    }
  }
  if (sched?.type === 'interval' && !validInterval(sched)) {
    throw new RangeError('반복 간격은 1시간 이상의 정수로, 시작 시각은 종료 시각보다 이르게 설정해 주세요.');
  }
  if (['daily', 'weekly', 'monthly'].includes(sched?.type) && clockMinutes(sched.time) == null) {
    throw new RangeError('반복 예약의 시각을 HH:MM 형식으로 설정해 주세요.');
  }
  if (sched?.type === 'weekly' && !(Number.isInteger(sched.dayOfWeek) && sched.dayOfWeek >= 0 && sched.dayOfWeek <= 6)) {
    throw new RangeError('매주 예약의 요일은 0(일)부터 6(토)까지의 정수로 설정해 주세요.');
  }
  if (sched?.type === 'monthly' && !(Number.isInteger(sched.dayOfMonth) && sched.dayOfMonth >= 1 && sched.dayOfMonth <= 31)) {
    throw new RangeError('매월 예약의 일자는 1부터 31까지의 정수로 설정해 주세요.');
  }
  if (sched?.type === 'watch' && !validWatch(sched)) {
    throw new RangeError('페이지 감시는 https 주소, 15분 이상의 확인 간격, 알림 또는 실행 방식을 설정해 주세요.');
  }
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

  if (sched.type === 'once') {
    const occurrence = onceOccurrence(sched);
    return occurrence && occurrence.getTime() <= now.getTime() ? occurrence : null;
  }

  if (sched.type === 'interval') {
    if (!validInterval(sched)) return null;
    const start = clockMinutes(sched.startTime);
    const end = clockMinutes(sched.endTime);
    const step = sched.intervalHours * 60;
    const lastMinutes = start + Math.floor((end - start) / step) * step;
    const nowMs = now.getTime();
    for (const dayOffset of [0, 1]) {
      for (let minutes = lastMinutes; minutes >= start; minutes -= step) {
        const hour = Math.floor(minutes / 60);
        const minute = minutes % 60;
        const occurrence = new Date(now.getFullYear(), now.getMonth(), now.getDate() - dayOffset,
          hour, minute, 0, 0);
        if (occurrence.getTime() <= nowMs) return occurrence;
        const earlier = new Date(occurrence.getTime() - 3600000);
        if (earlier.getTime() <= nowMs
          && earlier.getFullYear() === occurrence.getFullYear()
          && earlier.getMonth() === occurrence.getMonth()
          && earlier.getDate() === occurrence.getDate()
          && earlier.getHours() === occurrence.getHours()
          && earlier.getMinutes() === occurrence.getMinutes()) {
          return earlier;
        }
      }
    }
    return null;
  }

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

function upsertShortcut(list, shortcut, now) {
  const command = shortcut.command.startsWith('/') ? shortcut.command : '/' + shortcut.command;
  const existingIdx = shortcut.id ? list.findIndex((s) => s.id === shortcut.id) : -1;
  const existing = existingIdx === -1 ? null : list[existingIdx];
  if (list.some((s, idx) => idx !== existingIdx && String(s.command).toLowerCase() === command.toLowerCase())) {
    throw new DuplicateShortcutError(command);
  }
  const promptError = shortcutPromptError(shortcut.prompt ?? existing?.prompt, {
    scheduled: (shortcut.schedule ?? existing?.schedule)?.enabled === true,
  });
  if (promptError) throw new RangeError(promptError);
  validateSchedule(shortcut.schedule, existing?.schedule, now);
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
    sched.dayOfMonth !== previousSchedule.dayOfMonth ||
    sched.date !== previousSchedule.date ||
    sched.intervalHours !== previousSchedule.intervalHours ||
    sched.startTime !== previousSchedule.startTime ||
    sched.endTime !== previousSchedule.endTime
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
  if (sched) {
    if (sched.type === 'watch' && previousSchedule?.type === 'watch' && previousSchedule.watchGeneration != null) {
      sched.watchGeneration = previousSchedule.watchGeneration;
    } else {
      delete sched.watchGeneration;
    }
  }
  const watchReset = sched != null && watchStateChanged(sched, previousSchedule);
  if (watchReset && sched.type === 'watch' && sched.enabled === true) {
    sched.watchGeneration = crypto.randomUUID();
    sched.lastRunTimestamp = toMillis(now) - sched.intervalMinutes * MINUTE_MS;
  }
  if (sched?.enabled && sched.type !== 'once' && sched.lastRunTimestamp == null) {
    const mostRecent = getMostRecentOccurrence(sched, now);
    if (mostRecent) {
      sched.lastRunTimestamp = mostRecent.getTime();
    }
  }

  if (existingIdx !== -1) {
    const next = { ...existing, ...shortcut, command, updatedAt: Math.max(toMillis(now), (existing.updatedAt ?? -Infinity) + 1) };
    assignTokenBudget(next, shortcut);
    assignCloseTabsOnSuccess(next, shortcut);
    assignNotifyOnChangeOnly(next, shortcut);
    assignSaveOnComplete(next, shortcut);
    assignAllowRisky(next, shortcut);
    assignReplayPath(next, shortcut, existing);
    assignResultSchema(next, shortcut);
    if (watchReset) {
      delete next.lastDigest;
      delete next.watchRun;
    }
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
    assignNotifyOnChangeOnly(created, shortcut);
    assignSaveOnComplete(created, shortcut);
    assignAllowRisky(created, shortcut);
    assignReplayPath(created, shortcut, null);
    assignResultSchema(created, shortcut);
    list.push(created);
  }
}

function uniqueCommand(command, list) {
  const base = command.startsWith('/') ? command : '/' + command;
  const taken = new Set(list.map((s) => String(s.command).toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`.toLowerCase())) n += 1;
  return `${base}-${n}`;
}

export function isSupportedScheduleType(type) {
  return SUPPORTED_SCHEDULE_TYPES.includes(type);
}

export function isExpiredOnceSchedule(schedule, now = new Date()) {
  if (schedule?.type !== 'once') return false;
  const occurrence = onceOccurrence(schedule);
  return occurrence !== null && occurrence.getTime() <= toMillis(now);
}

function importedSchedule(schedule, now) {
  if (!schedule) return undefined;
  const imported = { ...schedule };
  delete imported.lastRunKey;
  delete imported.lastRunTimestamp;
  delete imported.watchGeneration;
  if (!isSupportedScheduleType(imported.type)) imported.enabled = false;
  if (imported.type === 'once' && imported.enabled && isExpiredOnceSchedule(imported, now)) {
    imported.enabled = false;
  }
  return imported;
}

async function persistShortcuts(list) {
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    await chrome.storage.local.set({ savedShortcuts: list });
  }
}

function isWithinScheduleWindow(schedule, now) {
  if (schedule.type !== 'interval') return true;
  if (!validInterval(schedule)) return false;
  const start = clockMinutes(schedule.startTime);
  const end = clockMinutes(schedule.endTime);
  const minute = now.getHours() * 60 + now.getMinutes();
  if (minute >= start && minute <= end) return true;
  const step = schedule.intervalHours * 60;
  const lastMinutes = start + Math.floor((end - start) / step) * step;
  const year = now.getFullYear();
  const month = now.getMonth();
  const day = now.getDate();
  const windowStart = new Date(year, month, day, Math.floor(start / 60), start % 60, 0, 0).getTime();
  const windowEnd = Math.max(
    new Date(year, month, day, Math.floor(end / 60), end % 60, 59, 999).getTime(),
    new Date(year, month, day, Math.floor(lastMinutes / 60), lastMinutes % 60, 59, 999).getTime(),
  );
  const nowMs = now.getTime();
  return nowMs >= windowStart && nowMs <= windowEnd;
}

function dueOccurrence(schedule, now) {
  if (schedule.type === 'watch') {
    if (schedule.lastRunTimestamp == null) return null;
    const occurrence = toMillis(schedule.lastRunTimestamp) + schedule.intervalMinutes * MINUTE_MS;
    return occurrence <= toMillis(now) ? occurrence : null;
  }
  const occurrence = getMostRecentOccurrence(schedule, now)?.getTime();
  if (occurrence == null) return null;
  if (!hasFutureRunRecord(schedule, now) && schedule.lastRunTimestamp != null && toMillis(schedule.lastRunTimestamp) >= occurrence) {
    return null;
  }
  return occurrence;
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

  async setConfirmRiskyActions(enabled) {
    return this.withShortcutLock(async () => {
      if (enabled) {
        await chrome.storage.local.set({ confirmRiskyActions: true });
        return;
      }
      const shortcuts = await this.readShortcutsBody();
      for (const shortcut of shortcuts) delete shortcut.allowRisky;
      await chrome.storage.local.set({
        confirmRiskyActions: false,
        riskyApprovalEpoch: crypto.randomUUID(),
        savedShortcuts: shortcuts,
      });
    });
  }

  async getShortcuts(now = new Date()) {
    return this.withShortcutLock(() => this.readShortcutsBody(now));
  }

  async readShortcutsBody(now = new Date(), persistMigration = true) {
    if (typeof chrome === 'undefined' || !chrome.storage?.local) {
      return [];
    }
    const data = await chrome.storage.local.get(['savedShortcuts']);
    const list = data.savedShortcuts || [];
    const shortcuts = typeof structuredClone === 'function' ? structuredClone(list) : list.map((item) => ({ ...item }));
    let migrated = false;
    for (const item of shortcuts) {
      if (item.schedule && migrateRunRecord(item.schedule, now)) migrated = true;
      if (item.schedule?.enabled && !isSupportedScheduleType(item.schedule.type)) {
        item.schedule.enabled = false;
        migrated = true;
      }
      if (Object.prototype.hasOwnProperty.call(item, 'replayPath')) {
        const replayPath = normalizeReplayPath(item.replayPath);
        if (JSON.stringify(replayPath) !== JSON.stringify(item.replayPath) || !replayPath) {
          if (replayPath) item.replayPath = replayPath;
          else delete item.replayPath;
          migrated = true;
        }
      }
    }
    if (migrated && persistMigration) await chrome.storage.local.set({ savedShortcuts: shortcuts });
    return shortcuts;
  }

  async suggestTaskCommand() {
    const taken = new Set((await this.getShortcuts()).map((item) => String(item.command).toLowerCase()));
    let n = 1;
    while (taken.has(`/task-${n}`)) n += 1;
    return `/task-${n}`;
  }

  async saveShortcut(shortcut, now = new Date(), approvalEpoch) {
    return this.withShortcutLock(async () => {
      const list = await this.readShortcutsBody(now);
      const requestedApproval = shortcut.allowRisky === true;
      const preservesApproval = !Object.hasOwn(shortcut, 'allowRisky') && shortcut.id &&
        list.some((item) => item.id === shortcut.id && item.allowRisky === true);
      if ((requestedApproval || preservesApproval) && globalThis.chrome?.storage?.local) {
        const { confirmRiskyActions, riskyApprovalEpoch } = await chrome.storage.local.get([
          'confirmRiskyActions', 'riskyApprovalEpoch',
        ]);
        if (confirmRiskyActions === false || (requestedApproval && approvalEpoch !== riskyApprovalEpoch)) {
          shortcut = { ...shortcut, allowRisky: false };
        }
      }
      upsertShortcut(list, shortcut, now);
      await persistShortcuts(list);
      return list;
    });
  }

  async importShortcuts(shortcuts, nowOrProvider = new Date(), settings = {}) {
    return this.withShortcutLock(async () => {
      const now = typeof nowOrProvider === 'function' ? nowOrProvider() : nowOrProvider;
      const list = await this.readShortcutsBody(now, false);
      for (const shortcut of shortcuts) {
        const command = uniqueCommand(shortcut.command, list);
        upsertShortcut(list, { ...shortcut, command, id: undefined, schedule: importedSchedule(shortcut.schedule, now) }, now);
      }
      if (typeof chrome !== 'undefined' && chrome.storage?.local) {
        await chrome.storage.local.set({ ...settings, savedShortcuts: list });
      }
      return list;
    });
  }

  async setScheduleEnabled(id, enabled, now) {
    return this.withShortcutLock(async () => {
      const when = now ?? new Date();
      const list = await this.readShortcutsBody(when);
      const item = list.find((shortcut) => shortcut.id === id);
      if (!item?.schedule || Boolean(item.schedule.enabled) === enabled) return;
      const schedule = { ...item.schedule, enabled };
      if (enabled) {
        if (schedule.type === 'once') {
          validateSchedule(schedule, null, when);
        } else if (schedule.type !== 'watch') {
          const mostRecent = getMostRecentOccurrence(schedule, when);
          if (mostRecent && (schedule.lastRunTimestamp ?? -Infinity) < mostRecent.getTime()) {
            schedule.lastRunTimestamp = mostRecent.getTime();
          }
        }
      }
      upsertShortcut(list, { id, command: item.command, schedule }, when);
      await persistShortcuts(list);
    });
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

  async checkDueSchedules(now = new Date(), pendingOccurrences) {
    return this.withShortcutLock(() => this.checkDueSchedulesBody(now, pendingOccurrences));
  }

  async validateScheduledOccurrence(queued, now) {
    const list = await this.getShortcuts(now);
    const item = list.find((shortcut) => shortcut.id === queued.id);
    if (!item?.schedule?.enabled || item.createdAt !== queued.createdAt || item.updatedAt !== queued.updatedAt) return null;
    const currentTime = now ?? new Date();
    if (!isWithinScheduleWindow(item.schedule, currentTime)) return null;
    const occurrence = dueOccurrence(item.schedule, currentTime);
    return occurrence !== null && occurrence === queued.occurrenceTimestamp
      ? { ...item, occurrenceTimestamp: queued.occurrenceTimestamp }
      : null;
  }

  async checkDueSchedulesBody(now, pendingOccurrences) {
    const list = await this.readShortcutsBody(now);
    const nowMs = toMillis(now);
    let recoveredWatch = false;
    const due = [];
    for (const item of list) {
      const sched = item.schedule;
      if (!sched || !sched.enabled) continue;
      if (sched.type === 'interval' && !validInterval(sched)) continue;
      const canDispatch = isWithinScheduleWindow(sched, now);
      if (!canDispatch && !pendingOccurrences) continue;

      if (sched.type === 'watch' && sched.lastRunTimestamp != null && hasFutureRunRecord(sched, nowMs)) {
        sched.lastRunTimestamp = nowMs;
        recoveredWatch = true;
      }

      const occurrence = dueOccurrence(sched, now);
      if (occurrence === null) continue;
      if (sched.type === 'watch' && item.watchRun) {
        if (!item.watchRun.executionStarted && !watchStateChanged(sched, item.watchRun.watch)) {
          if (item.watchRun.previousDigest == null) delete item.lastDigest;
          else item.lastDigest = item.watchRun.previousDigest;
        }
        delete item.watchRun;
        recoveredWatch = true;
      }
      pendingOccurrences?.set(item.id, occurrence);
      if (canDispatch) due.push({ ...item, occurrenceTimestamp: occurrence });
    }

    if (recoveredWatch) await persistShortcuts(list);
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
    if (item.schedule.type === 'once') item.schedule.enabled = false;
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      await chrome.storage.local.set({ savedShortcuts: list });
    }
  }

  async markWatchExecuted({ id, schedule: watch, occurrenceTimestamp }, now = new Date()) {
    return this.withShortcutLock(async () => {
      const list = await this.readShortcutsBody(now);
      const schedule = list.find((item) => item.id === id)?.schedule;
      if (!schedule || watchStateChanged(schedule, watch)) return false;
      if (dueOccurrence(schedule, now) !== occurrenceTimestamp) return false;

      schedule.lastRunTimestamp = toMillis(now);
      await persistShortcuts(list);
      return true;
    });
  }

  async getScheduledRunRecords() {
    const storage = globalThis.chrome?.storage?.local;
    if (!storage) return [];
    return this.withShortcutLock(async () => {
      const data = await storage.get(SCHEDULED_RUNS_KEY);
      return scheduledRunRecords(data[SCHEDULED_RUNS_KEY]);
    });
  }

  async beginScheduledOccurrence(item) {
    const key = scheduledRunKey(item);
    const storage = globalThis.chrome?.storage?.local;
    if (!key || !storage) return false;
    return this.withShortcutLock(async () => {
      const data = await storage.get(SCHEDULED_RUNS_KEY);
      const records = scheduledRunRecords(data[SCHEDULED_RUNS_KEY]);
      const index = records.findIndex((record) => scheduledRunKey(record) === key);
      const previous = index < 0 ? null : records[index];
      if (previous && previous.status !== 'refused') return false;
      const record = {
        id: item.id,
        occurrenceTimestamp: item.occurrenceTimestamp,
        title: item.title || item.command || item.id,
        status: 'dispatching',
        attempts: (previous?.attempts || 0) + 1,
        shortcutCreatedAt: item.createdAt ?? null,
        shortcutUpdatedAt: item.updatedAt ?? null,
        updatedAt: Date.now(),
      };
      if (index < 0) records.push(record);
      else records[index] = record;
      await storage.set({ [SCHEDULED_RUNS_KEY]: boundedScheduledRunRecords(records) });
      item.attempts = record.attempts;
      return true;
    });
  }

  async mutateScheduledOccurrence(item, transition, cursorTimestamp, requireUnchangedShortcut = false) {
    const key = scheduledRunKey(item);
    const storage = globalThis.chrome?.storage?.local;
    if (!key || !storage) return null;
    return this.withShortcutLock(async () => {
      const data = await storage.get([SCHEDULED_RUNS_KEY, 'savedShortcuts']);
      const records = scheduledRunRecords(data[SCHEDULED_RUNS_KEY]);
      const index = records.findIndex((record) => scheduledRunKey(record) === key);
      if (index < 0) return null;
      const current = records[index];
      if (requireUnchangedShortcut) {
        const stored = (data.savedShortcuts || []).find((shortcut) => shortcut.id === current.id);
        const createdAt = current.shortcutCreatedAt ?? item.createdAt ?? null;
        const updatedAt = current.shortcutUpdatedAt ?? item.updatedAt ?? null;
        const acceptedOnce = stored?.schedule?.type === 'once'
          && Number.isFinite(stored.schedule.lastRunTimestamp)
          && stored.schedule.lastRunTimestamp >= current.occurrenceTimestamp;
        if (!stored?.schedule
          || (stored.createdAt ?? null) !== createdAt
          || (stored.updatedAt ?? null) !== updatedAt
          || (!stored.schedule.enabled && !acceptedOnce)) return null;
      }
      const status = transition(current);
      if (!status) return null;
      const record = { ...current, status, updatedAt: Date.now() };
      const cloneShortcuts = () => (data.savedShortcuts || []).map((shortcut) => ({
        ...shortcut,
        ...(shortcut.schedule ? { schedule: { ...shortcut.schedule } } : {}),
      }));
      const changes = {};
      if (status === 'refused' && current.status === 'interrupted' && current.cursorRestore) {
        const shortcuts = data.savedShortcuts || [];
        const shortcutIndex = shortcuts.findIndex((entry) => entry.id === current.id);
        const shortcut = shortcuts[shortcutIndex];
        const { lastRunTimestamp, enabled } = current.cursorRestore;
        if (shortcut?.schedule
          && (shortcut.createdAt ?? null) === (current.shortcutCreatedAt ?? null)
          && (shortcut.updatedAt ?? null) === (current.shortcutUpdatedAt ?? null)
          && shortcut.schedule.lastRunTimestamp === current.occurrenceTimestamp
          && shortcut.schedule.enabled === (shortcut.schedule.type === 'once' ? false : enabled)) {
          const schedule = { ...shortcut.schedule, enabled };
          if (lastRunTimestamp == null) delete schedule.lastRunTimestamp;
          else schedule.lastRunTimestamp = lastRunTimestamp;
          changes.savedShortcuts = shortcuts.slice();
          changes.savedShortcuts[shortcutIndex] = { ...shortcut, schedule };
        }
        delete record.cursorRestore;
      }
      if (Number.isSafeInteger(cursorTimestamp) && cursorTimestamp > 0) {
        const shortcuts = cloneShortcuts();
        const before = shortcuts.find((entry) => entry.id === record.id)?.schedule;
        const restore = before && current.status === 'dispatching' && status === 'interrupted'
          ? {
            lastRunTimestamp: Number.isFinite(before.lastRunTimestamp) ? before.lastRunTimestamp : null,
            enabled: before.enabled,
          }
          : null;
        if (advanceScheduledCursor(shortcuts, record, cursorTimestamp)) {
          changes.savedShortcuts = shortcuts;
          if (restore) record.cursorRestore = restore;
        }
      }
      records[index] = record;
      changes[SCHEDULED_RUNS_KEY] = boundedScheduledRunRecords(records);
      await storage.set(changes);
      return record;
    });
  }

  markScheduledOccurrenceRefused(item) {
    return this.mutateScheduledOccurrence(item, (record) => {
      if (record.status !== 'dispatching' && record.status !== 'interrupted') return null;
      if (Number.isSafeInteger(item?.attempts) && record.attempts !== item.attempts) return null;
      if (record.status === 'interrupted' && !record.cursorRestore) return null;
      return 'refused';
    });
  }

  markScheduledOccurrenceAccepted(item, now = new Date()) {
    return this.mutateScheduledOccurrence(item, (record) => {
      if (['completed', 'failed', 'stopped'].includes(record.status)) return null;
      if (record.status === 'started' || record.status === 'interrupted') return record.status;
      return 'accepted';
    }, toMillis(now));
  }

  markScheduledOccurrenceStarted(item, now = new Date()) {
    return this.mutateScheduledOccurrence(item, (record) => {
      if (['completed', 'failed', 'stopped'].includes(record.status)) return null;
      return 'started';
    }, toMillis(now), true);
  }

  finishScheduledOccurrence(item, outcome, now = new Date()) {
    return this.mutateScheduledOccurrence(item, (record) => {
      if (['completed', 'failed', 'stopped'].includes(record.status)) return null;
      if (outcome === 'done' || outcome === 'changed') return 'completed';
      if (outcome === 'stopped' || outcome === 'paused') return 'stopped';
      return 'failed';
    }, toMillis(now));
  }

  interruptScheduledOccurrence(item) {
    return this.mutateScheduledOccurrence(item, (record) => (
      ACTIVE_SCHEDULED_RUN_STATUSES.has(record.status) ? 'interrupted' : null
    ), item?.occurrenceTimestamp);
  }

  async recordScheduledOccurrenceError(item, error, now = new Date()) {
    const key = scheduledRunKey(item);
    const storage = globalThis.chrome?.storage?.local;
    if (!key || !storage) return null;
    const message = String(error?.message || error || '').trim().slice(0, 500);
    return this.withShortcutLock(async () => {
      const data = await storage.get([SCHEDULED_RUNS_KEY, 'savedShortcuts']);
      const records = scheduledRunRecords(data[SCHEDULED_RUNS_KEY]);
      const index = records.findIndex((record) => scheduledRunKey(record) === key);
      const updatedAt = toMillis(now);
      const changes = {};
      let record;
      if (index < 0) {
        record = {
          id: item.id,
          occurrenceTimestamp: item.occurrenceTimestamp,
          title: item.title || item.command || item.id,
          status: 'failed',
          attempts: Number.isSafeInteger(item.attempts) ? item.attempts : 0,
          shortcutCreatedAt: item.createdAt ?? null,
          shortcutUpdatedAt: item.updatedAt ?? null,
          updatedAt,
          ...(message ? { error: message } : {}),
        };
        records.push(record);
      } else {
        const current = records[index];
        if (['completed', 'failed', 'stopped'].includes(current.status)) return null;
        const status = current.status === 'refused'
          ? 'failed'
          : (current.status === 'started' ? 'started' : 'interrupted');
        record = {
          ...current,
          status,
          updatedAt,
          ...(message ? { error: message } : {}),
        };
        if (current.status === 'dispatching' || current.status === 'accepted') {
          const shortcuts = (data.savedShortcuts || []).map((shortcut) => ({
            ...shortcut,
            ...(shortcut.schedule ? { schedule: { ...shortcut.schedule } } : {}),
          }));
          const before = shortcuts.find((entry) => entry.id === record.id)?.schedule;
          const restore = before && current.status === 'dispatching' && status === 'interrupted'
            ? {
              lastRunTimestamp: Number.isFinite(before.lastRunTimestamp) ? before.lastRunTimestamp : null,
              enabled: before.enabled,
            }
            : null;
          if (advanceScheduledCursor(shortcuts, record, item.occurrenceTimestamp)) {
            changes.savedShortcuts = shortcuts;
            if (restore) record.cursorRestore = restore;
          }
        }
        records[index] = record;
      }
      changes[SCHEDULED_RUNS_KEY] = boundedScheduledRunRecords(records);
      await storage.set(changes);
      return record;
    });
  }

  async recoverScheduledRuns(activeRuns) {
    const activeRunKeys = new Set(activeRuns.map(scheduledRunKey).filter(Boolean));
    const storage = globalThis.chrome?.storage?.local;
    if (!storage) return [];
    return this.withShortcutLock(async () => {
      const data = await storage.get([SCHEDULED_RUNS_KEY, 'savedShortcuts']);
      const records = scheduledRunRecords(data[SCHEDULED_RUNS_KEY]);
      const shortcuts = (data.savedShortcuts || []).map((shortcut) => ({
        ...shortcut,
        ...(shortcut.schedule ? { schedule: { ...shortcut.schedule } } : {}),
      }));
      const recovered = [];
      const now = Date.now();
      for (let index = 0; index < records.length; index += 1) {
        const record = records[index];
        if (!ACTIVE_SCHEDULED_RUN_STATUSES.has(record.status)
          || activeRunKeys.has(scheduledRunKey(record))) continue;
        const interrupted = { ...record, status: 'interrupted', updatedAt: now };
        records[index] = interrupted;
        advanceScheduledCursor(shortcuts, interrupted, record.occurrenceTimestamp);
        recovered.push(interrupted);
      }
      if (recovered.length > 0) {
        await storage.set({
          [SCHEDULED_RUNS_KEY]: boundedScheduledRunRecords(records),
          savedShortcuts: shortcuts,
        });
      }
      return recovered;
    });
  }

  async saveWatchDigest(shortcutId, digest, watch) {
    return this.withShortcutLock(() => this.saveWatchDigestBody(shortcutId, digest, watch));
  }

  async saveWatchDigestBody(shortcutId, digest, watch) {
    const list = await this.readShortcutsBody();
    const item = list.find((s) => s.id === shortcutId);
    if (!item || watchStateChanged(item.schedule ?? {}, watch)) return false;
    item.lastDigest = digest;
    delete item.watchRun;
    await persistShortcuts(list);
    return true;
  }

  async beginWatchRun(shortcutId, digest, watch, occurrenceTimestamp, previousDigest) {
    return this.withShortcutLock(() => this.beginWatchRunBody(shortcutId, digest, watch, occurrenceTimestamp, previousDigest));
  }

  async beginWatchRunBody(shortcutId, digest, watch, occurrenceTimestamp, previousDigest) {
    if (!Number.isFinite(occurrenceTimestamp)) return false;
    const list = await this.readShortcutsBody();
    const item = list.find((s) => s.id === shortcutId);
    if (!item || watchStateChanged(item.schedule ?? {}, watch) ||
      (item.lastDigest ?? null) !== (previousDigest ?? null) || item.watchRun) return false;
    item.lastDigest = digest;
    item.watchRun = {
      occurrenceTimestamp,
      previousDigest: previousDigest ?? null,
      digest,
      executionStarted: false,
      watch: { ...watch },
    };
    await persistShortcuts(list);
    return true;
  }

  async markWatchRunExecutionStarted(shortcutId, watch, occurrenceTimestamp) {
    return this.withShortcutLock(async () => {
      const list = await this.readShortcutsBody();
      const item = list.find((s) => s.id === shortcutId);
      const run = item?.watchRun;
      if (!item || !run || run.occurrenceTimestamp !== occurrenceTimestamp ||
        watchStateChanged(item.schedule ?? {}, watch) || watchStateChanged(item.schedule ?? {}, run.watch)) return false;
      if (!run.executionStarted) {
        run.executionStarted = true;
        delete run.started;
        await persistShortcuts(list);
      }
      return true;
    });
  }

  async finishWatchRun(shortcutId, watch, occurrenceTimestamp, didStart) {
    return this.withShortcutLock(async () => {
      const list = await this.readShortcutsBody();
      const item = list.find((s) => s.id === shortcutId);
      const run = item?.watchRun;
      if (!item || !run || run.occurrenceTimestamp !== occurrenceTimestamp ||
        watchStateChanged(item.schedule ?? {}, watch) || watchStateChanged(item.schedule ?? {}, run.watch)) return false;
      if (run.executionStarted && didStart !== false) return true;
      if (run.previousDigest == null) delete item.lastDigest;
      else item.lastDigest = run.previousDigest;
      delete item.watchRun;
      await persistShortcuts(list);
      return true;
    });
  }
}
