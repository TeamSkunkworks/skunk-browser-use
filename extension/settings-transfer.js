import { EXEC_SCOPES } from './agent/exec-scope.js';
import { MAX_DAYS_CAP, MAX_ENTRIES_CAP } from './run-history.js';
import { normalizeReplayPath } from './agent/replay.js';

export const SETTINGS_FILE_FORMAT = 'agy-browser-use-settings';
export const SETTINGS_FILE_VERSION = 1;

const SHORTCUT_OPTIONAL_FIELDS = Object.freeze(['maxTokens', 'closeTabsOnSuccess', 'notifyOnChangeOnly', 'replayPath']);
const SHORTCUT_IMPORT_FIELDS = Object.freeze(['title', 'schedule', ...SHORTCUT_OPTIONAL_FIELDS]);

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isNonEmptyString = (value) => typeof value === 'string' && value.trim() !== '';
const isBoolean = (value) => typeof value === 'boolean';
const boundedInteger = (max) => (value) => Number.isInteger(value) && value >= 1 && value <= max;

const SETTING_VALIDATORS = Object.freeze({
  preferredModel: isNonEmptyString,
  preferredEffort: isNonEmptyString,
  execScope: (value) => EXEC_SCOPES.includes(value),
  historyEnabled: isBoolean,
  historyMaskInputs: isBoolean,
  historyMaxEntries: boundedInteger(MAX_ENTRIES_CAP),
  historyMaxDays: boundedInteger(MAX_DAYS_CAP),
});

export const EXPORTED_SETTING_KEYS = Object.freeze(Object.keys(SETTING_VALIDATORS));

function pickValidSettings(source) {
  const settings = {};
  for (const key of EXPORTED_SETTING_KEYS) {
    const value = source?.[key];
    if (value !== undefined && SETTING_VALIDATORS[key](value)) settings[key] = value;
  }
  return settings;
}

function exportSchedule(schedule) {
  if (!isPlainObject(schedule)) return undefined;
  const exported = { ...schedule };
  delete exported.lastRunKey;
  delete exported.lastRunTimestamp;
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

function parseShortcutEntry(entry, index) {
  const position = index + 1;
  if (!isPlainObject(entry) || !isNonEmptyString(entry.command) || !isNonEmptyString(entry.prompt)) {
    throw new Error(`단축어 ${position}번 항목에 command 또는 prompt가 없습니다.`);
  }
  if (entry.title !== undefined && typeof entry.title !== 'string') {
    throw new Error(`단축어 ${position}번 항목의 title 형식이 올바르지 않습니다.`);
  }
  if (entry.schedule !== undefined && !isPlainObject(entry.schedule)) {
    throw new Error(`단축어 ${position}번 항목의 예약 형식이 올바르지 않습니다.`);
  }
  const shortcut = { command: entry.command, prompt: entry.prompt };
  for (const key of SHORTCUT_IMPORT_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(entry, key)) shortcut[key] = entry[key];
  }
  return shortcut;
}

export function parseSettingsFile(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('설정 파일이 올바른 JSON 형식이 아닙니다.');
  }
  if (!isPlainObject(data) || data.format !== SETTINGS_FILE_FORMAT) {
    throw new Error('이 앱에서 내보낸 설정 파일이 아닙니다.');
  }
  if (data.version !== SETTINGS_FILE_VERSION) {
    throw new Error(`지원하지 않는 설정 파일 버전입니다: ${data.version}`);
  }
  if (!Array.isArray(data.shortcuts)) {
    throw new Error('설정 파일에 단축어 목록(shortcuts)이 없습니다.');
  }
  return {
    settings: pickValidSettings(data.settings),
    shortcuts: data.shortcuts.map(parseShortcutEntry),
  };
}
