import { EXEC_SCOPES } from '../shared/exec-scope.js';
import { t } from '../shared/i18n.js';
import { LOCALE_PREFERENCES } from '../shared/i18n.js';
import { MAX_DAYS_CAP, MAX_ENTRIES_CAP } from '../history/run-history.js';
import { normalizeReplayPath } from '../agent/replay.js';
import { normalizeResultSchema } from '../shared/result-schema.js';
import { SITE_NOTES_KEY, mergeSiteNotes, normalizeSiteNotes, withSiteNotesLock } from './site-notes.js';
import { AGENT_BACKENDS, AGENT_MODEL_SETTING_KEYS } from '../shared/agent-backend.js';
import { isExpiredOnceSchedule, isSupportedScheduleType } from '../schedule/scheduler.js';
import { parseShortcutTemplate } from '../schedule/shortcut-template.js';

export const SETTINGS_FILE_FORMAT = 'agy-browser-use-settings';
export const SETTINGS_FILE_VERSION = 1;

const SHORTCUT_OPTIONAL_FIELDS = Object.freeze(['maxTokens', 'closeTabsOnSuccess', 'notifyOnChangeOnly', 'saveOnComplete', 'replayPath', 'resultSchema']);
const SHORTCUT_IMPORT_FIELDS = Object.freeze(['title', 'schedule', ...SHORTCUT_OPTIONAL_FIELDS]);
export class SettingsImportReviewStaleError extends Error {
  constructor(siteNotes) {
    super(t('backup.siteNotesChanged'));
    this.name = 'SettingsImportReviewStaleError';
    this.siteNotes = siteNotes;
  }
}
export class ScheduleImportReviewStaleError extends Error {
  constructor() {
    super('Schedule import review is stale');
    this.name = 'ScheduleImportReviewStaleError';
  }
}

export function shouldEnableImportedSchedule(schedule, enableSchedules, now = new Date()) {
  return enableSchedules && schedule?.enabled === true && isSupportedScheduleType(schedule.type) && !isExpiredOnceSchedule(schedule, now);
}

export function hasStaleImportedScheduleReview(sourceShortcuts, selectedIndexes, reviewedShortcuts, enableSchedules, now = new Date()) {
  return selectedIndexes.some((index, position) =>
    (reviewedShortcuts[position]?.schedule?.enabled === true)
      !== shouldEnableImportedSchedule(sourceShortcuts[index]?.schedule, enableSchedules, now));
}


function siteNotesSnapshot(siteNotes) {
  return normalizeSiteNotes(siteNotes).map(({ host, note, updatedAt }) => [host, note, updatedAt]);
}

function sameSiteNotesSnapshot(left, right) {
  return JSON.stringify(siteNotesSnapshot(left)) === JSON.stringify(siteNotesSnapshot(right));
}


const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isNonEmptyString = (value) => typeof value === 'string' && value.trim() !== '';
const isBoolean = (value) => typeof value === 'boolean';
const boundedInteger = (max) => (value) => Number.isInteger(value) && value >= 1 && value <= max;

const SETTING_VALIDATORS = Object.freeze({
  agentBackend: (value) => value === '' || AGENT_BACKENDS.includes(value),
  ...Object.fromEntries(AGENT_MODEL_SETTING_KEYS.map((key) => [key, isNonEmptyString])),
  execScope: (value) => EXEC_SCOPES.includes(value),
  uiLocale: (value) => LOCALE_PREFERENCES.includes(value),
  sendKey: (value) => value === 'enter' || value === 'mod-enter',
  historyEnabled: isBoolean,
  historyMaskInputs: isBoolean,
  historyMaxEntries: boundedInteger(MAX_ENTRIES_CAP),
  historyMaxDays: boundedInteger(MAX_DAYS_CAP),
  confirmRiskyActions: isBoolean,
  previewPlanBeforeRun: isBoolean,
  siteNotes: Array.isArray,
});

export const EXPORTED_SETTING_KEYS = Object.freeze(Object.keys(SETTING_VALIDATORS));

function pickValidSettings(source) {
  const settings = {};
  for (const key of EXPORTED_SETTING_KEYS) {
    const value = source?.[key];
    if (value !== undefined && SETTING_VALIDATORS[key](value)) {
      settings[key] = key === 'siteNotes' ? normalizeSiteNotes(value) : value;
    }
  }
  return settings;
}

export function exportSchedule(schedule) {
  if (!isPlainObject(schedule)) return undefined;
  const exported = { ...schedule };
  delete exported.lastRunKey;
  delete exported.lastRunTimestamp;
  delete exported.watchGeneration;
  return exported;
}

function exportShortcut(shortcut) {
  const entry = {
    command: shortcut.command,
    title: shortcut.title,
    prompt: shortcut.prompt,
    schedule: exportSchedule(shortcut.schedule),
  };
  for (const key of SHORTCUT_OPTIONAL_FIELDS) {
    if (key === 'replayPath') {
      const replayPath = normalizeReplayPath(shortcut.replayPath);
      if (replayPath) entry.replayPath = replayPath;
    } else if (shortcut[key] !== undefined) {
      entry[key] = shortcut[key];
    }
  }
  return entry;
}

export function buildSettingsExport(stored, shortcuts, exportedAt = new Date()) {
  return {
    format: SETTINGS_FILE_FORMAT,
    version: SETTINGS_FILE_VERSION,
    exportedAt: exportedAt.toISOString(),
    settings: pickValidSettings(stored),
    shortcuts: shortcuts.map(exportShortcut),
  };
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TIME_PATTERN = /^\d{2}:\d{2}$/;

function validateImportedSchedule(schedule, position) {
  if (!isSupportedScheduleType(schedule.type)) return;
  const { type } = schedule;
  const validDate = typeof schedule.date === 'string' && DATE_PATTERN.test(schedule.date);
  const validTime = typeof schedule.time === 'string' && TIME_PATTERN.test(schedule.time);
  if (type === 'once' && (!validDate || !validTime)) {
    throw new Error(t('transfer.shortcutBadSchedule', { position }));
  }
  if ((type === 'daily' || type === 'weekly' || type === 'monthly') && !validTime) {
    throw new Error(t('transfer.shortcutBadSchedule', { position }));
  }
  if (type === 'interval' && !(typeof schedule.intervalHours === 'number' && Number.isFinite(schedule.intervalHours) && schedule.intervalHours > 0)) {
    throw new Error(t('transfer.shortcutBadSchedule', { position }));
  }
  if (type === 'watch' && (!isNonEmptyString(schedule.url) || !(Number.isSafeInteger(schedule.intervalMinutes) && schedule.intervalMinutes >= 15))) {
    throw new Error(t('transfer.shortcutBadSchedule', { position }));
  }
}

function parseShortcutEntry(entry, index) {
  const position = index + 1;
  if (!isPlainObject(entry) || !isNonEmptyString(entry.command) || !isNonEmptyString(entry.prompt)) {
    throw new Error(t('transfer.shortcutMissingField', { position }));
  }
  const { error: templateError } = parseShortcutTemplate(entry.prompt);
  if (templateError) {
    throw new Error(t('transfer.shortcutBadPrompt', { position, message: templateError }));
  }
  if (entry.title !== undefined && typeof entry.title !== 'string') {
    throw new Error(t('transfer.shortcutBadTitle', { position }));
  }
  if (entry.maxTokens !== undefined && entry.maxTokens !== null
    && !(typeof entry.maxTokens === 'number' && Number.isInteger(entry.maxTokens) && entry.maxTokens > 0)) {
    throw new Error(t('transfer.shortcutBadMaxTokens', { position }));
  }
  if (entry.schedule !== undefined && !isPlainObject(entry.schedule)) {
    throw new Error(t('transfer.shortcutBadSchedule', { position }));
  }
  if (entry.schedule !== undefined) validateImportedSchedule(entry.schedule, position);
  const shortcut = { command: entry.command, prompt: entry.prompt };
  for (const key of SHORTCUT_IMPORT_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(entry, key)) continue;
    if (key === 'resultSchema') {
      const schema = normalizeResultSchema(entry.resultSchema);
      if (schema) shortcut.resultSchema = schema;
    } else if (key === 'schedule') {
      shortcut.schedule = isSupportedScheduleType(entry.schedule?.type)
        ? entry.schedule
        : { ...entry.schedule, enabled: false };
    } else {
      shortcut[key] = entry[key];
    }
  }
  return shortcut;
}

export function parseSettingsFile(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(t('transfer.invalidJson'));
  }
  if (!isPlainObject(data) || data.format !== SETTINGS_FILE_FORMAT) {
    throw new Error(t('transfer.notExport'));
  }
  if (data.version !== SETTINGS_FILE_VERSION) {
    throw new Error(t('transfer.unsupportedVersion', { version: data.version }));
  }
  if (!Array.isArray(data.shortcuts)) {
    throw new Error(t('transfer.missingShortcuts'));
  }
  return {
    settings: Object.fromEntries(Object.entries(pickValidSettings(data.settings))
      .filter(([key]) => key !== 'confirmRiskyActions' && key !== 'previewPlanBeforeRun')),
    shortcuts: data.shortcuts.map(parseShortcutEntry),
  };
}

export async function saveSettingsImport(scheduler, settings, shortcuts, { expectedSiteNotes, scheduleReview, now } = {}) {
  const { siteNotes, ...updates } = settings;
  const importTime = () => {
    const timestamp = typeof now === 'function' ? now() : now ?? new Date();
    if (scheduleReview && hasStaleImportedScheduleReview(
      scheduleReview.sourceShortcuts,
      scheduleReview.selectedIndexes,
      shortcuts,
      scheduleReview.enableSchedules,
      timestamp,
    )) {
      throw new ScheduleImportReviewStaleError();
    }
    return timestamp;
  };
  const save = async () => {
    if (shortcuts.length) return (await scheduler.importShortcuts(shortcuts, importTime, updates)).slice(-shortcuts.length);
    if (Object.keys(updates).length) await chrome.storage.local.set(updates);
    return [];
  };
  if (siteNotes === undefined) return save();
  return withSiteNotesLock(async () => {
    const stored = await chrome.storage.local.get(SITE_NOTES_KEY);
    const existing = normalizeSiteNotes(stored[SITE_NOTES_KEY]);
    if (expectedSiteNotes !== undefined && !sameSiteNotesSnapshot(existing, expectedSiteNotes)) {
      throw new SettingsImportReviewStaleError(existing);
    }
    updates[SITE_NOTES_KEY] = mergeSiteNotes(existing, siteNotes);
    return save();
  });
}
