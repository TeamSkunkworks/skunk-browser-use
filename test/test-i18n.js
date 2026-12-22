import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { messages as panelMessages } from '../extension/locales/panel.js';
import { effectiveTheme, normalizeThemePreference } from '../extension/ui/ui-theme.js';
import { messages as moduleMessages } from '../extension/locales/modules.js';
import { getLocale, normalizeLocalePreference, resolveLocale, setLocale, t } from '../extension/shared/i18n.js';
import { handleMcpPanelRequest } from '../extension/mcp/mcp-panel.js';
import { describeTokenSuffix, formatDuration } from '../extension/agent/run-metrics.js';
import { classifyRiskyAction, hostDisplayOf, parseAllowedHosts } from '../extension/agent/risky-actions.js';
import { buildContextMenuGoal, SELECTION_MENU_ID, SUMMARY_MENU_ID } from '../extension/ui/context-menu-goal.js';
import { normalizeMcpAllowedHosts } from '../extension/mcp/mcp-policy.js';
import { parseResultJson, validateResultAgainstSchema, validateResultSchema } from '../extension/shared/result-schema.js';
import { formatHistoryExport } from '../extension/history/history-export.js';
import { STEP_STATUS_KEYS } from '../extension/history/step-presentation.js';

const EXTENSION_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'extension');
const ko = { ...panelMessages.ko, ...moduleMessages.ko };
const en = { ...panelMessages.en, ...moduleMessages.en };

afterEach(() => setLocale('ko'));

function listJsFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'locales' || entry.name === 'fonts' ? [] : listJsFiles(full);
    return entry.name.endsWith('.js') ? [full] : [];
  });
}

const placeholders = (text) => [...text.matchAll(/(?<!\{)\{(\w+)\}(?!\})/g)].map((match) => match[1]).sort();

function duplicateAttributes(html) {
  const duplicates = [];
  for (const match of html.matchAll(/<([a-zA-Z][\w:-]*)([^>]*)>/g)) {
    const tag = match[1];
    const attrs = match[2];
    const names = [...attrs.matchAll(/([^\s=\/]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"']+))?/g)]
      .map((attr) => attr[1].toLowerCase());
    const id = attrs.match(/(?:^|\s)id\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+))/i);
    const where = id ? `${tag}#${id[1] ?? id[2] ?? id[3]}` : tag;
    const seen = new Set();
    for (const name of names) {
      if (seen.has(name)) duplicates.push(`${where} ${name}`);
      seen.add(name);
    }
  }
  return duplicates;
}

test('system preference follows the browser UI language, defaulting to Korean', () => {
  assert.equal(resolveLocale('system', 'en'), 'en');
  assert.equal(resolveLocale('system', 'en-GB'), 'en');
  assert.equal(resolveLocale('system', 'ko'), 'ko');
  assert.equal(resolveLocale('system', 'ja'), 'ko');
  assert.equal(resolveLocale('system', undefined), 'ko');
  assert.equal(resolveLocale('ko', 'en-US'), 'ko');
  assert.equal(resolveLocale('en', 'ko'), 'en');
  assert.equal(normalizeLocalePreference('fr'), 'system');
});

test('t() switches language, interpolates parameters, and includes import review translations', () => {
  assert.equal(t('attach.max', { max: 4 }), '이미지는 최대 4장까지 첨부할 수 있어요.');
  assert.equal(setLocale('en'), true);
  assert.equal(getLocale(), 'en');
  assert.equal(t('attach.max', { max: 4 }), 'You can attach up to 4 images.');
  assert.equal(t('backup.scheduleExpired'), 'The scheduled time has passed; importing this shortcut will not run it automatically.');
  assert.equal(t('no.such.key'), 'no.such.key');
  assert.equal(setLocale('en'), false);
});

test('form fill actions display a translated label in both panel languages', () => {
  setLocale('ko');
  assert.equal(t('action.form_input'), '양식 입력');
  setLocale('en');
  assert.equal(t('action.form_input'), 'Fill form');
});

test('MCP goal and cancellation validation use the selected language', async () => {
  setLocale('en');
  assert.match((await handleMcpPanelRequest({ tool: 'run_goal', args: { goal: '' } }, {})).error, /non-empty string/);
  assert.match((await handleMcpPanelRequest({ tool: 'run_goal', args: { goal: 'read', maxTokens: 0 } }, {})).error, /maxTokens must be a positive/);
  assert.match((await handleMcpPanelRequest({ tool: 'cancel_run', args: { runId: '' } }, {})).error, /runId must be/);
});

test('every Korean message has an English counterpart with the same placeholders', () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(ko).sort());
  for (const key of Object.keys(ko)) {
    assert.deepEqual(placeholders(en[key]), placeholders(ko[key]), key);
    assert.notEqual(en[key].trim(), '', key);
  }
});

test('panel markup and scripts only reference defined message keys', () => {
  const html = fs.readFileSync(path.join(EXTENSION_DIR, 'sidepanel.html'), 'utf8');
  const used = new Set([...html.matchAll(/data-i18n(?:-[a-z-]+)?="([^"]+)"/g)].map((match) => match[1]));
  for (const file of listJsFiles(EXTENSION_DIR)) {
    const source = fs.readFileSync(file, 'utf8');
    for (const match of source.matchAll(/(?<![\w.])t\('([\w.-]+)'/g)) used.add(match[1]);
    for (const match of source.matchAll(/data-i18n(?:-[a-z-]+)?="([^"]+)"/g)) used.add(match[1]);
  }
  const missing = [...used].filter((key) => !(key in ko));
  assert.deepEqual(missing, []);
});

test('panel markup does not repeat an attribute name on the same tag', () => {
  const html = fs.readFileSync(path.join(EXTENSION_DIR, 'sidepanel.html'), 'utf8');
  assert.deepEqual(duplicateAttributes(html), []);
});

test('duplicate attribute failures name the tag or its id', () => {
  assert.deepEqual(
    duplicateAttributes('<button id="btnOpenHistory" aria-label="기록" aria-label="기록"></button>'),
    ['button#btnOpenHistory aria-label'],
  );
  assert.deepEqual(
    duplicateAttributes('<div class="a" class="b"></div>'),
    ['div class'],
  );
});

test('panel markup keeps a Korean document language by default', () => {
  const html = fs.readFileSync(path.join(EXTENSION_DIR, 'sidepanel.html'), 'utf8');
  assert.match(html, /<html lang="ko">/);
  const manifest = JSON.parse(fs.readFileSync(path.join(EXTENSION_DIR, 'manifest.json'), 'utf8'));
  assert.equal(manifest.default_locale, 'ko');
  for (const locale of ['ko', 'en']) {
    const file = path.join(EXTENSION_DIR, '_locales', locale, 'messages.json');
    assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).commandToggleSidePanel.message);
  }
});

test('theme preference defaults to dark and system follows the operating system brightness', () => {
  assert.equal(normalizeThemePreference(undefined), 'dark');
  assert.equal(normalizeThemePreference('neon'), 'dark');
  assert.equal(normalizeThemePreference('light'), 'light');
  assert.equal(effectiveTheme('dark', true), 'dark');
  assert.equal(effectiveTheme('light', false), 'light');
  assert.equal(effectiveTheme('system', true), 'light');
  assert.equal(effectiveTheme('system', false), 'dark');
  assert.equal(effectiveTheme(undefined, true), 'dark');
});

test('runtime modules return English strings when locale is en', () => {
  setLocale('en');
  assert.equal(describeTokenSuffix({ tokenReports: 1, totalTokens: 1200, tokenUsageStatus: 'complete' }), '1.2k tokens');
  assert.equal(describeTokenSuffix({ tokenReports: 1, totalTokens: 1200, tokenUsageStatus: 'partial' }), 'at least 1.2k tokens');
  assert.equal(formatDuration(5000), '5s');
  assert.equal(formatDuration(60000), '1m');
  assert.equal(formatDuration(65000), '1m 5s');

  assert.equal(hostDisplayOf(''), '(unknown)');
  assert.equal(hostDisplayOf('file:///tmp/a.html'), 'Local file (file://)');
  assert.throws(() => parseAllowedHosts('https://example.com'), /not a valid hostname/);
  const risky = classifyRiskyAction({
    action: { action: 'upload', path: '/tmp/a.txt' },
    currentUrl: 'https://example.com',
  });
  assert.equal(risky.actionLabel, 'Upload file');

  const summaryGoal = buildContextMenuGoal({ menuItemId: SUMMARY_MENU_ID });
  assert.match(summaryGoal, /in English/i);
  assert.doesNotMatch(summaryGoal, /[가-힣]/);
  const selectionGoal = buildContextMenuGoal({ menuItemId: SELECTION_MENU_ID, selectionText: 'hello' });
  assert.doesNotMatch(selectionGoal, /[가-힣]/);

  assert.throws(() => normalizeMcpAllowedHosts('example.com'), /array of hostnames/);
  assert.equal(validateResultSchema(null).ok, false);
  assert.doesNotMatch(validateResultSchema(null).error, /[가-힣]/);
  assert.doesNotMatch(parseResultJson('').error, /[가-힣]/);
  assert.doesNotMatch(validateResultAgainstSchema({}, { fields: { a: { type: 'string', required: true } } }).reason, /[가-힣]/);
});

test('history export translates step statuses recorded in English into Korean', () => {
  assert.equal(STEP_STATUS_KEYS.Done, 'step.done');
  assert.equal(STEP_STATUS_KEYS['완료'], 'step.done');
  assert.equal(STEP_STATUS_KEYS.success, 'step.done');
  assert.equal(STEP_STATUS_KEYS.Blocked, 'history.markdown.stepBlocked');
  assert.equal(STEP_STATUS_KEYS['차단됨'], 'history.markdown.stepBlocked');

  const thread = {
    goal: 'test',
    createdAt: 0,
    updatedAt: 0,
    turns: [{
      goal: 'test',
      startedAt: 0,
      endedAt: 1000,
      durationMs: 1000,
      outcome: 'done',
      stepCount: 2,
      result: 'ok',
      steps: [
        { step: 1, action: 'click', reason: 'r1', badge: 'ok', status: 'Done' },
        { step: 2, action: 'navigate', reason: 'r2', badge: 'blocked', status: 'Blocked' },
      ],
    }],
  };
  setLocale('ko');
  const md = formatHistoryExport([thread], 'markdown');
  assert.match(md, /완료/);
  assert.match(md, /차단됨/);
});

test('manifest description uses _locales message key in both languages', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(EXTENSION_DIR, 'manifest.json'), 'utf8'));
  assert.equal(manifest.description, '__MSG_extensionDescription__');
  for (const locale of ['ko', 'en']) {
    const file = path.join(EXTENSION_DIR, '_locales', locale, 'messages.json');
    const messages = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(messages.extensionDescription?.message);
  }
});
