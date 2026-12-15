import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  SETTINGS_FILE_FORMAT,
  SETTINGS_FILE_VERSION,
  buildSettingsExport,
  parseSettingsFile,
} from '../extension/settings/settings-transfer.js';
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
  const source = fs.readFileSync(path.resolve('extension/sidepanel.js'), 'utf8');
  assert.match(
    source,
    /if\s*\(changes\.historyEnabled\s*&&\s*drawerHistoryToggle\)\s*\{\s*drawerHistoryToggle\.checked\s*=\s*historyEnabledTracker\.observe\(normalizeHistorySettings\(\{\s*historyEnabled:\s*changes\.historyEnabled\.newValue\s*\}\)\.enabled\);\s*\}/,
  );
  assert.match(
    source,
    /async\s+function\s+loadHistorySettings.*?const\s+observedSeqBeforeLoad\s*=\s*historyEnabledTracker\.observedSeq;.*?if\s*\(historyEnabledTracker\.observedSeq\s*===\s*observedSeqBeforeLoad\)\s*\{\s*drawerHistoryToggle\.checked\s*=\s*historyEnabledTracker\.observe\(settings\.enabled\);\s*\}/s,
  );
  assert.match(
    source,
    /drawerHistoryToggle\.onchange\s*=\s*async\s*\(\)\s*=>\s*\{\s*const\s+nextEnabled\s*=\s*drawerHistoryToggle\.checked;\s*const\s+observedSeqBeforeSave\s*=\s*historyEnabledTracker\.observedSeq;\s*try\s*\{\s*await\s+chrome\.storage\.local\.set\(\{\s*historyEnabled:\s*nextEnabled\s*\}\);\s*\}\s*catch\s*\{\s*try\s*\{\s*const\s+observedSeqBeforeGet\s*=\s*historyEnabledTracker\.observedSeq;\s*const\s+stored\s*=\s*await\s+chrome\.storage\.local\.get\(\['historyEnabled'\]\);\s*drawerHistoryToggle\.checked\s*=\s*historyEnabledTracker\.resolveAfterFailedSave\(\{\s*sinceSeq:\s*observedSeqBeforeGet,\s*fetchedEnabled:\s*normalizeHistorySettings\(stored\)\.enabled,\s*fallbackEnabled:\s*!nextEnabled,\s*\}\);\s*if\s*\(historyEnabledTracker\.observedSeq\s*===\s*observedSeqBeforeGet\)\s*\{\s*historyEnabledTracker\.observe\(drawerHistoryToggle\.checked\);\s*\}\s*\}\s*catch\s*\{\s*drawerHistoryToggle\.checked\s*=\s*historyEnabledTracker\.resolveAfterFailedSave\(\{\s*sinceSeq:\s*observedSeqBeforeSave,\s*fallbackEnabled:\s*!nextEnabled,\s*\}\);\s*\}\s*\}\s*\};/,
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
