import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resetAgyStatusCache } from '../bridge/backends/agy-client.js';
import { invalidateAgentStatus } from '../bridge/backends/agent-backends.js';
import { claudeBackend } from '../bridge/backends/claude-backend.js';
import { codexBackend } from '../bridge/backends/codex-backend.js';
import { grokBackend } from '../bridge/backends/grok-backend.js';
import { messages as panelMessages } from '../extension/locales/panel.js';
import { effectiveTheme, normalizeThemePreference } from '../extension/ui/ui-theme.js';
import { messages as moduleMessages } from '../extension/locales/modules.js';
import { EventEmitter } from 'node:events';
import { getLocale, normalizeLocale, normalizeLocalePreference, resolveLocale, setLocale, t, tForLocale, withLocale } from '../extension/shared/i18n.js';
import { createWsConnectionHandler } from '../bridge/core/ws-connection.js';
import { resetSessionFactory, setSessionFactory } from '../bridge/core/session-registry.js';
import { AgentSession } from '../bridge/backends/agent-session.js';
import { AgentSessionError } from '../bridge/backends/agent-session-error.js';
import { BridgeClient } from '../extension/connection/bridge-client.js';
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

test('tForLocale and withLocale isolate locale without mutating global state', () => {
  setLocale('ko');
  assert.equal(normalizeLocale('en'), 'en');
  assert.equal(normalizeLocale('jp'), 'ko');
  assert.equal(tForLocale('en', 'bridge.session.ended'), 'The CLI session has ended.');
  assert.equal(getLocale(), 'ko');
  const inside = withLocale('en', () => t('bridge.screen.disabled'));
  assert.match(inside, /Screenshots can only be sent/);
  assert.equal(getLocale(), 'ko');
  assert.throws(() => withLocale('en', () => { throw new Error('boom'); }), /boom/);
  assert.equal(getLocale(), 'ko');
});

class MockSocket extends EventEmitter {
  constructor() {
    super();
    this.readyState = 1;
    this.sent = [];
  }
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  emitMessage(payload) {
    this.emit('message', Buffer.from(JSON.stringify(payload)));
  }
  async waitFor(predicate) {
    for (let i = 0; i < 100; i += 1) {
      const found = this.sent.find(predicate);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('Timed out waiting for socket message');
  }
}

test('ws-connection tracks locale per client and translates bridge error messages', async () => {
  const handleConnection = createWsConnectionHandler({
    isShuttingDown: () => false,
    reportShutdownFailure: () => {},
    bridgeIdentityFields: () => ({}),
  });
  const enWs = new MockSocket();
  const koWs = new MockSocket();
  handleConnection(enWs);
  handleConnection(koWs);

  enWs.emitMessage({ type: 'set_locale', locale: 'en' });
  const ack = await enWs.waitFor((m) => m.type === 'set_locale_ok');
  assert.equal(ack.locale, 'en');

  const tinyPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  enWs.emitMessage({
    type: 'query_action',
    id: 'en-screen',
    runId: 'run-en-1',
    scope: 'full',
    backend: 'agy',
    screenToModel: false,
    screenshot: { mimeType: 'image/png', data: tinyPng },
  });
  koWs.emitMessage({
    type: 'query_action',
    id: 'ko-screen',
    runId: 'run-ko-1',
    scope: 'full',
    backend: 'agy',
    screenToModel: false,
    screenshot: { mimeType: 'image/png', data: tinyPng },
  });

  const enResult = await enWs.waitFor((m) => m.type === 'action_result' && m.id === 'en-screen');
  const koResult = await koWs.waitFor((m) => m.type === 'action_result' && m.id === 'ko-screen');
  assert.equal(enResult.success, false);
  assert.equal(enResult.error, 'Screenshots can only be sent when "Send screen to model" is enabled for the query.');
  assert.equal(koResult.success, false);
  assert.equal(koResult.error, '화면을 모델에 보내기가 켜진 질의에서만 화면을 보낼 수 있습니다.');

  enWs.emitMessage({
    type: 'query_action',
    id: 'en-scope',
    runId: 'run-en-2',
    scope: 'browser',
    backend: 'agy',
    attachments: [{ mimeType: 'image/png', data: tinyPng }],
  });
  const enScopeResult = await enWs.waitFor((m) => m.type === 'action_result' && m.id === 'en-scope');
  assert.equal(enScopeResult.success, false);
  assert.equal(enScopeResult.error, tForLocale('en', 'scope.imageAttachmentDisallowed'));

  koWs.emitMessage({
    type: 'query_action',
    id: 'ko-override',
    runId: 'run-ko-2',
    locale: 'en',
    scope: 'full',
    backend: 'agy',
    attachmentsExpected: true,
  });
  const koOverride = await koWs.waitFor((m) => m.type === 'action_result' && m.id === 'ko-override');
  assert.equal(koOverride.success, false);
  assert.equal(koOverride.error, tForLocale('en', 'bridge.attachments.missing'));
  assert.equal(koOverride.attachmentsMissing, true);

  enWs.emit('close');
  koWs.emit('close');
});

test('ws-connection preserves queued request locale after set_locale changes', async () => {
  const handleConnection = createWsConnectionHandler({
    isShuttingDown: () => false,
    reportShutdownFailure: () => {},
    bridgeIdentityFields: () => ({}),
  });
  const ws = new MockSocket();
  handleConnection(ws);

  const tinyPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  ws.emitMessage({
    type: 'query_action',
    id: 'queued-en',
    runId: 'run-queued-en',
    locale: 'en',
    scope: 'full',
    backend: 'agy',
    screenToModel: false,
    screenshot: { mimeType: 'image/png', data: tinyPng },
  });
  ws.emitMessage({ type: 'set_locale', locale: 'ko' });
  ws.emitMessage({
    type: 'query_action',
    id: 'queued-ko',
    runId: 'run-queued-ko',
    scope: 'full',
    backend: 'agy',
    screenToModel: false,
    screenshot: { mimeType: 'image/png', data: tinyPng },
  });

  const enResult = await ws.waitFor((m) => m.type === 'action_result' && m.id === 'queued-en');
  const koResult = await ws.waitFor((m) => m.type === 'action_result' && m.id === 'queued-ko');
  assert.equal(enResult.success, false);
  assert.equal(enResult.error, tForLocale('en', 'bridge.screen.disabled'));
  assert.equal(koResult.success, false);
  assert.equal(koResult.error, tForLocale('ko', 'bridge.screen.disabled'));

  ws.emit('close');
});

test('ws-connection translates mcpGoal allowedHosts validation errors in request locale', async () => {
  setLocale('ko');
  const handleConnection = createWsConnectionHandler({
    isShuttingDown: () => false,
    reportShutdownFailure: () => {},
    bridgeIdentityFields: () => ({}),
  });
  const ws = new MockSocket();
  handleConnection(ws);

  ws.emitMessage({
    type: 'query_action',
    id: 'mcp-en-hosts',
    runId: 'run-mcp-en-hosts',
    locale: 'en',
    mcpGoal: true,
    allowedHosts: 'example.com',
    backend: 'agy',
  });

  const result = await ws.waitFor((m) => m.type === 'action_result' && m.id === 'mcp-en-hosts');
  assert.equal(result.success, false);
  assert.equal(result.error, tForLocale('en', 'mcp.error.allowedHosts.notArray'));

  ws.emitMessage({
    type: 'query_action',
    id: 'mcp-ko-hosts-same-run',
    runId: 'run-mcp-en-hosts',
    locale: 'ko',
    mcpGoal: true,
    allowedHosts: 'example.com',
    backend: 'agy',
  });

  const koResult = await ws.waitFor((m) => m.type === 'action_result' && m.id === 'mcp-ko-hosts-same-run');
  assert.equal(koResult.success, false);
  assert.equal(koResult.error, tForLocale('ko', 'mcp.error.allowedHosts.notArray'));

  ws.emitMessage({
    type: 'query_action',
    id: 'mcp-en-hosts-again',
    runId: 'run-mcp-en-hosts',
    locale: 'en',
    mcpGoal: true,
    allowedHosts: 'example.com',
    backend: 'agy',
  });

  const enAgain = await ws.waitFor((m) => m.type === 'action_result' && m.id === 'mcp-en-hosts-again');
  assert.equal(enAgain.success, false);
  assert.equal(enAgain.error, tForLocale('en', 'mcp.error.allowedHosts.notArray'));

  ws.emit('close');
});

test('ws-connection translates cached check_status errors and details per request locale', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-i18n-status-'));
  const previousAgyPath = process.env.AGY_PATH;
  t.after(() => {
    resetAgyStatusCache();
    invalidateAgentStatus('grok');
    if (previousAgyPath === undefined) delete process.env.AGY_PATH;
    else process.env.AGY_PATH = previousAgyPath;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const fakeAgy = process.platform === 'win32'
    ? path.join(dir, 'agy.cmd')
    : path.join(dir, 'agy');
  if (process.platform === 'win32') {
    fs.writeFileSync(fakeAgy, '@echo off\r\nexit /b 1\r\n');
  } else {
    fs.writeFileSync(fakeAgy, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  }
  process.env.AGY_PATH = fakeAgy;
  resetAgyStatusCache();

  const handleConnection = createWsConnectionHandler({
    isShuttingDown: () => false,
    reportShutdownFailure: () => {},
    bridgeIdentityFields: () => ({}),
  });
  const ws = new MockSocket();
  handleConnection(ws);

  ws.emitMessage({
    type: 'check_status',
    id: 'status-en-exit',
    backend: 'agy',
    locale: 'en',
  });
  const enExit = await ws.waitFor((m) => m.type === 'status_result' && m.id === 'status-en-exit');
  assert.equal(enExit.loggedIn, false);
  assert.equal(enExit.reason, 'exited');
  assert.equal(enExit.error, tForLocale('en', 'bridge.status.agy.exited', { code: 1, summary: tForLocale('en', 'bridge.status.agy.noOutput') }));
  assert.doesNotMatch(enExit.error, /[가-힣]/);

  ws.emitMessage({
    type: 'check_status',
    id: 'status-ko-exit-cached',
    backend: 'agy',
    locale: 'ko',
  });
  const koExit = await ws.waitFor((m) => m.type === 'status_result' && m.id === 'status-ko-exit-cached');
  assert.equal(koExit.error, tForLocale('ko', 'bridge.status.agy.exited', { code: 1, summary: tForLocale('ko', 'bridge.status.agy.noOutput') }));

  invalidateAgentStatus('grok');
  let checks = 0;
  t.mock.method(grokBackend, 'checkStatus', async () => {
    checks += 1;
    return {
      installed: true,
      loggedIn: false,
      reason: 'timeout',
      error: tForLocale('ko', 'bridge.status.agy.timeout'),
      errorKey: 'bridge.status.agy.timeout',
      details: tForLocale('ko', 'bridge.status.agy.connected'),
      detailsKey: 'bridge.status.agy.connected',
    };
  });

  ws.emitMessage({
    type: 'check_status',
    id: 'status-en-timeout',
    backend: 'grok',
    locale: 'en',
  });
  const enTimeout = await ws.waitFor((m) => m.type === 'status_result' && m.id === 'status-en-timeout');
  assert.equal(enTimeout.reason, 'timeout');
  assert.equal(enTimeout.error, tForLocale('en', 'bridge.status.agy.timeout'));
  assert.equal(enTimeout.details, tForLocale('en', 'bridge.status.agy.connected'));
  assert.equal(enTimeout.errorKey, 'bridge.status.agy.timeout');
  assert.equal(enTimeout.detailsKey, 'bridge.status.agy.connected');
  assert.doesNotMatch(enTimeout.error, /[가-힣]/);
  assert.doesNotMatch(enTimeout.details, /[가-힣]/);

  ws.emitMessage({
    type: 'check_status',
    id: 'status-ko-timeout-cached',
    backend: 'grok',
    locale: 'ko',
  });
  const koTimeout = await ws.waitFor((m) => m.type === 'status_result' && m.id === 'status-ko-timeout-cached');
  assert.equal(koTimeout.error, tForLocale('ko', 'bridge.status.agy.timeout'));
  assert.equal(koTimeout.details, tForLocale('ko', 'bridge.status.agy.connected'));
  assert.equal(checks, 1);

  ws.emit('close');
});

test('BridgeClient sends set_locale on connect, sendLocale, and includes locale in requests', async () => {
  const originalWebSocket = globalThis.WebSocket;
  const sent = [];
  class FakeWebSocket {
    static OPEN = 1;
    constructor() {
      this.readyState = FakeWebSocket.OPEN;
      queueMicrotask(() => this.onopen?.());
    }
    send(data) {
      const msg = JSON.parse(data);
      sent.push(msg);
      if (msg.type === 'check_status') {
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: 'status_result', id: msg.id, installed: true, loggedIn: true }) }));
      }
      if (msg.type === 'query_action') {
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: 'action_result', id: msg.id, success: true, action: { action: 'done' } }) }));
      }
      if (msg.type === 'local_action') {
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: 'local_result', id: msg.id, success: true, detail: 'ok' }) }));
      }
    }
    close() {}
  }
  globalThis.WebSocket = FakeWebSocket;
  try {
    setLocale('en');
    const client = new BridgeClient({ port: 8765, token: 'tok' });
    await client.connect();
    assert.deepEqual(sent.find((m) => m.type === 'set_locale'), { type: 'set_locale', locale: 'en' });

    await client.checkStatus({ backend: 'agy' });
    assert.equal(sent.find((m) => m.type === 'check_status').locale, 'en');

    await client.queryAction({ goal: 'hi', backend: 'agy' });
    assert.equal(sent.find((m) => m.type === 'query_action').locale, 'en');

    await client.runLocalAction({ action: 'system_info' }, 'local-read', 'r1');
    assert.equal(sent.find((m) => m.type === 'local_action').locale, 'en');

    setLocale('ko');
    client.sendLocale();
    assert.deepEqual(sent.at(-1), { type: 'set_locale', locale: 'ko' });
  } finally {
    globalThis.WebSocket = originalWebSocket;
  }
});

test('ws-connection preserves original error message when budgetExhausted is added after an attempt error', async (t) => {
  class StubSession extends AgentSession {
    constructor(options) {
      super(options);
      this.onTurn = options.onTurn;
    }
    async start() {}
    async turn() {
      return this.onTurn();
    }
    async close() {
      this.dead = true;
    }
  }

  t.after(() => resetSessionFactory());

  const handleConnection = createWsConnectionHandler({
    isShuttingDown: () => false,
    reportShutdownFailure: () => {},
    bridgeIdentityFields: () => ({}),
  });
  const ws = new MockSocket();
  handleConnection(ws);

  const sendQuery = (payload) => {
    ws.emitMessage({
      type: 'query_action',
      scope: 'full',
      backend: 'agy',
      locale: 'en',
      ...payload,
    });
    return ws.waitFor((m) => m.type === 'action_result' && m.id === payload.id);
  };

  setSessionFactory((options) => new StubSession({
    ...options,
    onTurn: () => {
      throw Object.assign(new AgentSessionError('rate limit hit', 'AGENT_RATE_LIMIT'), {
        usage: { totalTokens: 10 },
      });
    },
  }));
  const rateLimitResult = await sendQuery({
    id: 'budget-with-agent-error',
    runId: 'run-budget-1',
    remainingTokenBudget: 10,
  });
  assert.equal(rateLimitResult.success, false);
  assert.equal(rateLimitResult.budgetExhausted, true);
  assert.equal(rateLimitResult.error, tForLocale('en', 'bridge.session.rateLimit'));

  setSessionFactory((options) => new StubSession({
    ...options,
    onTurn: () => {
      throw Object.assign(new Error('JSON parse failed'), {
        usage: { totalTokens: 10 },
      });
    },
  }));
  const plainErrorResult = await sendQuery({
    id: 'budget-with-plain-error',
    runId: 'run-budget-2',
    remainingTokenBudget: 10,
  });
  assert.equal(plainErrorResult.success, false);
  assert.equal(plainErrorResult.budgetExhausted, true);
  assert.equal(plainErrorResult.error, 'JSON parse failed');

  setSessionFactory((options) => new StubSession({
    ...options,
    onTurn: () => assert.fail('turn should not run when remaining budget is already exhausted'),
  }));
  const enBudgetOnly = await sendQuery({
    id: 'budget-only-en',
    runId: 'run-budget-3',
    remainingTokenBudget: 0,
  });
  assert.equal(enBudgetOnly.success, false);
  assert.equal(enBudgetOnly.budgetExhausted, true);
  assert.equal(enBudgetOnly.error, tForLocale('en', 'bridge.session.budgetExhausted'));

  const koBudgetOnly = await sendQuery({
    id: 'budget-only-ko',
    runId: 'run-budget-4',
    locale: 'ko',
    remainingTokenBudget: 0,
  });
  assert.equal(koBudgetOnly.success, false);
  assert.equal(koBudgetOnly.budgetExhausted, true);
  assert.equal(koBudgetOnly.error, tForLocale('ko', 'bridge.session.budgetExhausted'));

  ws.emit('close');
});

test('ws-connection localizes claude, codex, and grok check_status errors and preserves i18n keys', async (t) => {
  t.after(() => {
    invalidateAgentStatus('claude');
    invalidateAgentStatus('codex');
    invalidateAgentStatus('grok');
  });

  const handleConnection = createWsConnectionHandler({
    isShuttingDown: () => false,
    reportShutdownFailure: () => {},
    bridgeIdentityFields: () => ({}),
  });
  const ws = new MockSocket();
  handleConnection(ws);

  const originalClaudeCheck = claudeBackend.checkStatus;
  const originalCodexCheck = codexBackend.checkStatus;
  const cases = [
    {
      backend: 'claude',
      mock: () => t.mock.method(claudeBackend, 'checkStatus', async () => originalClaudeCheck({
        cli: { path: '/fake/claude', env: {} },
        run: async () => ({ code: 1, stdout: '{"loggedIn":false}', stderr: '' }),
      })),
      errorKey: 'bridge.status.claude.notLoggedIn',
    },
    {
      backend: 'codex',
      mock: () => t.mock.method(codexBackend, 'checkStatus', async () => originalCodexCheck({
        cli: { path: '/fake/codex', env: {} },
        run: async () => ({ code: 1, stdout: '', stderr: 'Incorrect API key provided' }),
      })),
      errorKey: 'bridge.status.codex.notLoggedIn',
    },
    {
      backend: 'grok',
      mock: () => t.mock.method(grokBackend, 'checkStatus', async () => ({
        installed: true,
        loggedIn: false,
        reason: 'unsupported',
        error: 'The bridge requires grok 1.0.45 (c33bff361a6f)...',
        errorKey: 'bridge.status.grok.unsupported',
        errorParams: { version: 'grok 1.0.45 (c33bff361a6f)' },
      })),
      errorKey: 'bridge.status.grok.unsupported',
      errorParams: { version: 'grok 1.0.45 (c33bff361a6f)' },
    },
  ];

  for (const item of cases) {
    invalidateAgentStatus(item.backend);
    item.mock();

    ws.emitMessage({ type: 'check_status', id: `${item.backend}-ko`, backend: item.backend, locale: 'ko' });
    const koResult = await ws.waitFor((m) => m.type === 'status_result' && m.id === `${item.backend}-ko`);
    assert.equal(koResult.errorKey, item.errorKey);
    assert.deepEqual(koResult.errorParams, item.errorParams);
    assert.equal(koResult.error, tForLocale('ko', item.errorKey, item.errorParams));

    ws.emitMessage({ type: 'check_status', id: `${item.backend}-en`, backend: item.backend, locale: 'en' });
    const enResult = await ws.waitFor((m) => m.type === 'status_result' && m.id === `${item.backend}-en`);
    assert.equal(enResult.errorKey, item.errorKey);
    assert.deepEqual(enResult.errorParams, item.errorParams);
    assert.equal(enResult.error, tForLocale('en', item.errorKey, item.errorParams));
  }

  ws.emit('close');
});

test('ws-connection prefers AgentSessionError errorKey over SESSION_ERROR_KEYS fallback', async (t) => {
  class StubSession {
    constructor({ onTurn }) {
      this.onTurn = onTurn;
      this.dead = false;
      this.transportIdentity = {};
      this.modelSettings = { model: '', effort: undefined };
    }
    isLive() {
      return !this.dead;
    }
    async start() {}
    async ask() {
      return this.onTurn();
    }
    async close() {
      this.dead = true;
    }
  }

  t.after(() => resetSessionFactory());

  const handleConnection = createWsConnectionHandler({
    isShuttingDown: () => false,
    reportShutdownFailure: () => {},
    bridgeIdentityFields: () => ({}),
  });
  const ws = new MockSocket();
  handleConnection(ws);

  const sendQuery = (payload) => {
    ws.emitMessage({
      type: 'query_action',
      scope: 'full',
      backend: 'agy',
      ...payload,
    });
    return ws.waitFor((m) => m.type === 'action_result' && m.id === payload.id);
  };

  setSessionFactory(() => new StubSession({
    onTurn: () => {
      throw new AgentSessionError('active tools remain', 'AGENT_UNSUPPORTED', {
        errorKey: 'bridge.status.grok.toolsNotEmpty',
        errorParams: { count: 2 },
      });
    },
  }));
  const koSpecific = await sendQuery({ id: 'errkey-ko', runId: 'run-errkey-ko', locale: 'ko' });
  assert.equal(koSpecific.success, false);
  assert.equal(koSpecific.error, tForLocale('ko', 'bridge.status.grok.toolsNotEmpty', { count: 2 }));

  const enSpecific = await sendQuery({ id: 'errkey-en', runId: 'run-errkey-en', locale: 'en' });
  assert.equal(enSpecific.success, false);
  assert.equal(enSpecific.error, tForLocale('en', 'bridge.status.grok.toolsNotEmpty', { count: 2 }));

  setSessionFactory(() => new StubSession({
    onTurn: () => {
      throw new AgentSessionError('unsupported CLI', 'AGENT_UNSUPPORTED');
    },
  }));
  const koFallback = await sendQuery({ id: 'fallback-ko', runId: 'run-fallback-ko', locale: 'ko' });
  assert.equal(koFallback.success, false);
  assert.equal(koFallback.error, tForLocale('ko', 'bridge.session.unsupported'));

  ws.emit('close');
});
