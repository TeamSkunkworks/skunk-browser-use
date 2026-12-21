import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  SETTINGS_FILE_FORMAT,
  SETTINGS_FILE_VERSION,
  buildSettingsExport,
  parseSettingsFile,
  shouldEnableImportedSchedule,
} from '../extension/settings/settings-transfer.js';
import { SchedulerManager } from '../extension/schedule/scheduler.js';
import { createHistoryEnabledTracker } from '../extension/history/run-history.js';

const exportedAt = new Date(Date.UTC(2026, 10, 10, 1, 2, 3));

const storedSettings = {
  agentBackend: 'codex',
  preferredModelCodex: 'gpt-5.4',
  preferredEffortCodex: 'medium',
  preferredModel: 'gemini-2.5-pro',
  preferredEffort: 'high',
  execScope: 'local-read',
  sendKey: 'mod-enter',
  historyEnabled: false,
  historyMaskInputs: true,
  historyMaxEntries: 50,
  historyMaxDays: 7,
  confirmRiskyActions: true,
  bridgeToken: 'secret-token',
  bridgePort: 4317,
  runHistoryIndex: [{ id: 'thread-1' }],
  'runHistory:thread-1': [{ goal: 'private' }],
};

const savedShortcut = {
  id: 'sc_1',
  command: '/report',
  title: 'Report',
  prompt: 'write report',
  schedule: { enabled: true, type: 'daily', time: '09:00', lastRunKey: '2026-11-09', lastRunTimestamp: 1234 },
  createdAt: 1,
  updatedAt: 2,
  maxTokens: 5000,
  closeTabsOnSuccess: true,
  notifyOnChangeOnly: true,
  saveOnComplete: true,
  allowRisky: true,
};

test('export contains only the portable settings and drops secrets, bridge state and run history', () => {
  const data = buildSettingsExport(storedSettings, [], exportedAt);
  assert.deepEqual(data.settings, {
    agentBackend: 'codex',
    preferredModelCodex: 'gpt-5.4',
    preferredEffortCodex: 'medium',
    preferredModel: 'gemini-2.5-pro',
    preferredEffort: 'high',
    execScope: 'local-read',
    sendKey: 'mod-enter',
    historyEnabled: false,
    historyMaskInputs: true,
    historyMaxEntries: 50,
    historyMaxDays: 7,
    confirmRiskyActions: true,
  });
});

test('export strips run bookkeeping and storage identity from shortcuts while keeping the portable fields', () => {
  const data = buildSettingsExport({}, [savedShortcut], exportedAt);
  assert.deepEqual(data.shortcuts, [{
    command: '/report',
    title: 'Report',
    prompt: 'write report',
    schedule: { enabled: true, type: 'daily', time: '09:00' },
    maxTokens: 5000,
    closeTabsOnSuccess: true,
    notifyOnChangeOnly: true,
    saveOnComplete: true,
  }]);
});

test('exported file records the format, version and export time', () => {
  const data = buildSettingsExport({}, [], exportedAt);
  assert.equal(data.format, SETTINGS_FILE_FORMAT);
  assert.equal(data.version, SETTINGS_FILE_VERSION);
  assert.equal(data.exportedAt, '2026-11-10T01:02:03.000Z');
});

test('an empty backend preference round-trips as the bridge default', () => {
  const data = buildSettingsExport({ agentBackend: '' }, [], exportedAt);
  assert.deepEqual(parseSettingsFile(JSON.stringify(data)).settings, { agentBackend: '' });
});

test('an exported file parses portable settings and shortcut entries without safety mode', () => {
  const data = buildSettingsExport(storedSettings, [savedShortcut], exportedAt);
  const parsed = parseSettingsFile(JSON.stringify(data));
  const { confirmRiskyActions, ...importableSettings } = data.settings;
  assert.equal(confirmRiskyActions, true);
  assert.deepEqual(parsed.settings, importableSettings);
  assert.deepEqual(parsed.shortcuts, [{
    command: '/report',
    title: 'Report',
    prompt: 'write report',
    schedule: { enabled: true, type: 'daily', time: '09:00' },
    maxTokens: 5000,
    closeTabsOnSuccess: true,
    notifyOnChangeOnly: true,
    saveOnComplete: true,
  }]);
});

test('settings with values outside their allowed range are dropped on parse', () => {
  const text = JSON.stringify({
    format: SETTINGS_FILE_FORMAT,
    version: SETTINGS_FILE_VERSION,
    settings: {
      agentBackend: 'unsupported',
      preferredModel: 'gemini-2.5-flash',
      execScope: 'root',
      sendKey: 'shift-enter',
      historyEnabled: 'yes',
      historyMaxEntries: 5000,
      historyMaxDays: 0,
      historyMaskInputs: false,
      confirmRiskyActions: 'true',
    },
    shortcuts: [],
  });
  assert.deepEqual(parseSettingsFile(text).settings, {
    preferredModel: 'gemini-2.5-flash',
    historyMaskInputs: false,
  });
});

test('parse rejects text that is not JSON', () => {
  assert.throws(() => parseSettingsFile('{not json'), /JSON 형식/);
});

test('parse rejects a file that was not exported by this app', () => {
  assert.throws(() => parseSettingsFile(JSON.stringify({ format: 'other', version: 1, shortcuts: [] })), /내보낸 설정 파일이 아닙니다/);
});

test('parse rejects an unsupported file version', () => {
  const text = JSON.stringify({ format: SETTINGS_FILE_FORMAT, version: 99, shortcuts: [] });
  assert.throws(() => parseSettingsFile(text), /지원하지 않는 설정 파일 버전/);
});

test('parse rejects a shortcut without a prompt and names its position', () => {
  const text = JSON.stringify({
    format: SETTINGS_FILE_FORMAT,
    version: SETTINGS_FILE_VERSION,
    shortcuts: [{ command: '/ok', prompt: 'run' }, { command: '/broken' }],
  });
  assert.throws(() => parseSettingsFile(text), /단축어 2번/);
});

test('parse imports a shortcut with an unsupported schedule type as disabled and keeps the other shortcuts', () => {
  const text = JSON.stringify({
    format: SETTINGS_FILE_FORMAT,
    version: SETTINGS_FILE_VERSION,
    shortcuts: [
      { command: '/future', prompt: 'run', schedule: { enabled: true, type: 'hourly', intervalMinutes: 30 } },
      { command: '/daily', prompt: 'run', schedule: { enabled: true, type: 'daily', time: '09:00' } },
      { command: '/plain', prompt: 'run' },
    ],
  });
  assert.deepEqual(parseSettingsFile(text).shortcuts, [
    { command: '/future', prompt: 'run', schedule: { enabled: false, type: 'hourly', intervalMinutes: 30 } },
    { command: '/daily', prompt: 'run', schedule: { enabled: true, type: 'daily', time: '09:00' } },
    { command: '/plain', prompt: 'run' },
  ]);
});

test('parse disables a schedule whose type is missing or not a known type', () => {
  const text = JSON.stringify({
    format: SETTINGS_FILE_FORMAT,
    version: SETTINGS_FILE_VERSION,
    shortcuts: [
      { command: '/missing', prompt: 'run', schedule: { enabled: true, time: '09:00' } },
      { command: '/cron', prompt: 'run', schedule: { enabled: true, type: 'cron', expression: '0 9 * * *' } },
      { command: '/numeric', prompt: 'run', schedule: { enabled: true, type: 42 } },
    ],
  });
  assert.deepEqual(parseSettingsFile(text).shortcuts.map((item) => item.schedule.enabled), [false, false, false]);
});

test('shouldEnableImportedSchedule never enables an unsupported schedule type', () => {
  assert.equal(shouldEnableImportedSchedule({ enabled: true, type: 'hourly' }, true), false);
  assert.equal(shouldEnableImportedSchedule({ enabled: true }, true), false);
  assert.equal(shouldEnableImportedSchedule(undefined, true), false);
  assert.equal(shouldEnableImportedSchedule({ enabled: false, type: 'daily', time: '09:00' }, true), false);
  assert.equal(shouldEnableImportedSchedule({ enabled: true, type: 'daily', time: '09:00' }, false), false);
  for (const schedule of [
    { enabled: true, type: 'daily', time: '09:00' },
    { enabled: true, type: 'weekly', time: '09:00', dayOfWeek: 1 },
    { enabled: true, type: 'monthly', time: '09:00', dayOfMonth: 1 },
    { enabled: true, type: 'interval', intervalHours: 2, startTime: '09:00', endTime: '18:00' },
    { enabled: true, type: 'watch', url: 'https://example.com', intervalMinutes: 30, mode: 'notify' },
    { enabled: true, type: 'once', date: '2030-01-01', time: '09:00' },
  ]) {
    assert.equal(shouldEnableImportedSchedule(schedule, true), true);
  }
});

test('an imported unsupported schedule is saved disabled and cannot be turned on', async () => {
  const previousChrome = globalThis.chrome;
  const store = {};
  globalThis.chrome = {
    storage: {
      local: {
        async get(keys) {
          const out = {};
          for (const key of [keys].flat()) {
            if (key in store) out[key] = structuredClone(store[key]);
          }
          return out;
        },
        async set(items) {
          Object.assign(store, structuredClone(items));
        },
      },
    },
  };
  try {
    const scheduler = new SchedulerManager();
    const imported = await scheduler.importShortcuts([
      { command: '/future', prompt: 'run', schedule: { enabled: true, type: 'hourly', intervalMinutes: 30 } },
      { command: '/daily', prompt: 'run', schedule: { enabled: true, type: 'daily', time: '09:00' } },
      { command: '/plain', prompt: 'run' },
    ], new Date(2030, 0, 1, 8, 0, 0, 0));
    const future = imported.find((item) => item.command === '/future');
    const daily = imported.find((item) => item.command === '/daily');
    assert.equal(future.schedule.type, 'hourly');
    assert.equal(future.schedule.enabled, false);
    assert.equal(daily.schedule.enabled, true);
    await assert.rejects(scheduler.setScheduleEnabled(future.id, true), /지원하지 않는 예약 유형/);
    const [savedFuture] = (await scheduler.getShortcuts()).filter((item) => item.command === '/future');
    assert.equal(savedFuture.schedule.enabled, false);
  } finally {
    globalThis.chrome = previousChrome;
  }
});

test('a stored enabled schedule with an unsupported type is disabled on read and persisted', async () => {
  const previousChrome = globalThis.chrome;
  const store = {
    savedShortcuts: [
      { id: 'sc_future', command: '/future', title: '/future', prompt: 'run', schedule: { enabled: true, type: 'hourly', intervalMinutes: 30 }, createdAt: 1 },
      { id: 'sc_daily', command: '/daily', title: '/daily', prompt: 'run', schedule: { enabled: true, type: 'daily', time: '09:00' }, createdAt: 2 },
    ],
  };
  globalThis.chrome = {
    storage: {
      local: {
        async get(keys) {
          const out = {};
          for (const key of [keys].flat()) {
            if (key in store) out[key] = structuredClone(store[key]);
          }
          return out;
        },
        async set(items) {
          Object.assign(store, structuredClone(items));
        },
      },
    },
  };
  try {
    const scheduler = new SchedulerManager();
    const shortcuts = await scheduler.getShortcuts();
    const future = shortcuts.find((item) => item.command === '/future');
    const daily = shortcuts.find((item) => item.command === '/daily');
    assert.equal(future.schedule.type, 'hourly');
    assert.equal(future.schedule.enabled, false);
    assert.equal(daily.schedule.enabled, true);
    assert.equal(store.savedShortcuts.find((item) => item.command === '/future').schedule.enabled, false);
  } finally {
    globalThis.chrome = previousChrome;
  }
});

test('import review shows the unsupported reason instead of the file-off reason', () => {
  const uiSource = fs.readFileSync(path.resolve('extension/settings/settings-transfer-ui.js'), 'utf8');
  assert.match(uiSource, /!isSupportedScheduleType\(item\.schedule\.type\)[\s\S]*?t\('backup\.scheduleUnsupported'\)/);
  assert.ok(uiSource.indexOf("t('backup.scheduleUnsupported')") < uiSource.indexOf("t('backup.scheduleFileOff')"));
});

test('schedule description shows unsupported instead of no-repeat for an unknown type', () => {
  const slashSource = fs.readFileSync(path.resolve('extension/ui/slash-batch-controller.js'), 'utf8');
  assert.match(slashSource, /if \(!schedule\) return t\('sched\.desc\.none'\);\s*if \(!isSupportedScheduleType\(schedule\.type\)\) return t\('sched\.desc\.unsupported'\);/);
});

test('confirmRiskyActions is exported but never imported', () => {
  for (const value of [true, false]) {
    const exported = buildSettingsExport({ confirmRiskyActions: value }, [], exportedAt);
    assert.equal(exported.settings.confirmRiskyActions, value);
    const parsed = parseSettingsFile(JSON.stringify(exported));
    assert.equal(Object.hasOwn(parsed.settings, 'confirmRiskyActions'), false);
  }
});

test('previewPlanBeforeRun is exported but never imported', () => {
  for (const value of [true, false]) {
    const exported = buildSettingsExport({ previewPlanBeforeRun: value }, [], exportedAt);
    assert.equal(exported.settings.previewPlanBeforeRun, value);
    const parsed = parseSettingsFile(JSON.stringify(exported));
    assert.equal(Object.hasOwn(parsed.settings, 'previewPlanBeforeRun'), false);
  }
});

test('parse rejects a shortcut with an invalid resultSchema using a Korean error', () => {
  const text = JSON.stringify({
    format: SETTINGS_FILE_FORMAT,
    version: SETTINGS_FILE_VERSION,
    shortcuts: [{ command: '/bad', prompt: 'run', resultSchema: { fields: {} } }],
  });
  assert.throws(() => parseSettingsFile(text), /[가-힣]/);
});

test('riskyHostRules is never exported and an imported riskyHostRules entry is ignored', () => {
  const exported = buildSettingsExport({ ...storedSettings, riskyHostRules: [{ host: 'shop.example.com', mode: 'allow', includeSubdomains: true }] }, [], exportedAt);
  assert.equal(Object.hasOwn(exported.settings, 'riskyHostRules'), false);
  const tampered = { ...exported, settings: { ...exported.settings, riskyHostRules: [{ host: 'evil.example.com', mode: 'allow', includeSubdomains: true }] } };
  const parsed = parseSettingsFile(JSON.stringify(tampered));
  assert.equal(Object.hasOwn(parsed.settings, 'riskyHostRules'), false);
});

test('sidepanel syncs historyEnabled across panels via normalizeHistorySettings and tracks the latest value', () => {
  const entrySource = fs.readFileSync(path.resolve('extension/sidepanel.js'), 'utf8');
  const settingsSource = fs.readFileSync(path.resolve('extension/settings/settings-controller.js'), 'utf8');
  assert.match(
    entrySource,
    /if\s*\(changes\.historyEnabled\s*&&\s*dom\.drawerHistoryToggle\)\s*\{\s*dom\.drawerHistoryToggle\.checked\s*=\s*services\.historyEnabledTracker\.observe\(normalizeHistorySettings\(\{\s*historyEnabled:\s*changes\.historyEnabled\.newValue\s*\}\)\.enabled\);\s*\}/,
  );
  assert.match(
    settingsSource,
    /async\s+function\s+loadHistorySettings.*?const\s+observedSeqBeforeLoad\s*=\s*services\.historyEnabledTracker\.observedSeq;.*?if\s*\(services\.historyEnabledTracker\.observedSeq\s*===\s*observedSeqBeforeLoad\)\s*\{\s*dom\.drawerHistoryToggle\.checked\s*=\s*services\.historyEnabledTracker\.observe\(settings\.enabled\);\s*\}/s,
  );
  assert.match(
    settingsSource,
    /dom\.drawerHistoryToggle\.onchange\s*=\s*async\s*\(\)\s*=>\s*\{\s*const\s+nextEnabled\s*=\s*dom\.drawerHistoryToggle\.checked;\s*const\s+observedSeqBeforeSave\s*=\s*services\.historyEnabledTracker\.observedSeq;\s*try\s*\{\s*await\s+chrome\.storage\.local\.set\(\{\s*historyEnabled:\s*nextEnabled\s*\}\);\s*\}\s*catch\s*\{\s*try\s*\{\s*const\s+observedSeqBeforeGet\s*=\s*services\.historyEnabledTracker\.observedSeq;\s*const\s+stored\s*=\s*await\s+chrome\.storage\.local\.get\(\['historyEnabled'\]\);\s*dom\.drawerHistoryToggle\.checked\s*=\s*services\.historyEnabledTracker\.resolveAfterFailedSave\(\{\s*sinceSeq:\s*observedSeqBeforeGet,\s*fetchedEnabled:\s*normalizeHistorySettings\(stored\)\.enabled,\s*fallbackEnabled:\s*!nextEnabled,\s*\}\);\s*if\s*\(services\.historyEnabledTracker\.observedSeq\s*===\s*observedSeqBeforeGet\)\s*\{\s*services\.historyEnabledTracker\.observe\(dom\.drawerHistoryToggle\.checked\);\s*\}\s*\}\s*catch\s*\{\s*dom\.drawerHistoryToggle\.checked\s*=\s*services\.historyEnabledTracker\.resolveAfterFailedSave\(\{\s*sinceSeq:\s*observedSeqBeforeSave,\s*fallbackEnabled:\s*!nextEnabled,\s*\}\);\s*\}\s*\}\s*\};/,
  );
});

test('historyEnabled tracker keeps the latest onChanged value when set and re-read both fail', () => {
  const tracker = createHistoryEnabledTracker();
  tracker.observe(false);
  const nextEnabled = true;
  const observedSeqBeforeSave = tracker.observedSeq;
  tracker.observe(true);
  assert.equal(tracker.resolveAfterFailedSave({ sinceSeq: observedSeqBeforeSave, fallbackEnabled: !nextEnabled }), true);
});

test('historyEnabled tracker falls back to the previous value when set and re-read fail without a concurrent change', () => {
  const tracker = createHistoryEnabledTracker();
  tracker.observe(false);
  const nextEnabled = true;
  const observedSeqBeforeSave = tracker.observedSeq;
  assert.equal(tracker.resolveAfterFailedSave({ sinceSeq: observedSeqBeforeSave, fallbackEnabled: !nextEnabled }), false);
});

test('historyEnabled tracker does not let a stale re-read overwrite a newer onChanged value', () => {
  const tracker = createHistoryEnabledTracker();
  tracker.observe(false);
  const observedSeqBeforeGet = tracker.observedSeq;
  tracker.observe(true);
  assert.equal(tracker.resolveAfterFailedSave({ sinceSeq: observedSeqBeforeGet, fetchedEnabled: false, fallbackEnabled: false }), true);
});

test('historyEnabled tracker uses the re-read value when no onChanged arrives during the failed save', () => {
  const tracker = createHistoryEnabledTracker();
  tracker.observe(true);
  const observedSeqBeforeGet = tracker.observedSeq;
  assert.equal(tracker.resolveAfterFailedSave({ sinceSeq: observedSeqBeforeGet, fetchedEnabled: false, fallbackEnabled: false }), false);
  assert.equal(tracker.resolveAfterFailedSave({ sinceSeq: observedSeqBeforeGet, fetchedEnabled: true, fallbackEnabled: false }), true);
});
