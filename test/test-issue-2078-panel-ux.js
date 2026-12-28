import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { isUploadPathAllowed, normalizeUploadPath } from '../extension/agent/cdp/cdp-upload-utils.js';
import { upload } from '../extension/agent/cdp/cdp-upload.js';
import { parseSettingsFile, SETTINGS_FILE_FORMAT, SETTINGS_FILE_VERSION } from '../extension/settings/settings-transfer.js';
import { renderDiagnosticRows } from '../extension/connection/connection-diagnostics.js';
import { setLocale, t } from '../extension/shared/i18n.js';

const ROOT = path.resolve(import.meta.dirname, '..');

function makeElement(tag) {
  return {
    tagName: tag.toUpperCase(),
    scope: '',
    className: '',
    textContent: '',
    attributes: {},
    children: [],
    onclick: null,
    classList: {
      add(...names) {
        this._set = this._set || new Set();
        for (const n of names) this._set.add(n);
      },
      contains(name) {
        return Boolean(this._set?.has(name));
      },
    },
    setAttribute(name, value) {
      this.attributes[name] = String(value);
    },
    append(...nodes) {
      this.children.push(...nodes);
    },
    replaceChildren(...nodes) {
      this.children = [...nodes];
    },
  };
}

function makeDoc() {
  return { createElement: (tag) => makeElement(tag) };
}

function buildExport(shortcuts) {
  return JSON.stringify({
    format: SETTINGS_FILE_FORMAT,
    version: SETTINGS_FILE_VERSION,
    exportedAt: '2026-01-01T00:00:00.000Z',
    settings: {},
    shortcuts,
  });
}

test('isUploadPathAllowed compares Windows paths case-insensitively', () => {
  assert.equal(
    isUploadPathAllowed('C:\\Users\\Alice\\Report.pdf', {
      allowedContext: 'Upload c:\\users\\alice\\report.pdf please',
      windowsRuntime: true,
    }),
    true,
  );
  assert.equal(
    isUploadPathAllowed('d:/Docs/File.TXT', {
      allowedContext: 'D:\\docs\\file.txt',
      windowsRuntime: true,
    }),
    true,
  );
  assert.equal(
    isUploadPathAllowed('/home/Alice/Report.pdf', {
      allowedContext: '/home/alice/report.pdf',
      windowsRuntime: false,
    }),
    false,
  );
});

test('upload returns aborted immediately when AbortSignal is already aborted', async () => {
  const controller = new AbortController();
  controller.abort();
  const cdp = {
    uploadDirectoryWaitMs: 30000,
    sendCommand() {
      throw new Error('should not call sendCommand');
    },
  };
  const result = await upload(cdp, 1, {
    ref: 'e1',
    path: '/tmp/folder',
    signal: controller.signal,
  });
  assert.deepEqual(result, { ok: false, reason: 'aborted' });
});

test('upload aborts directory polling promptly when signal fires', async () => {
  const ac = new AbortController();
  const calls = [];
  const cdp = {
    uploadDirectoryWaitMs: 30000,
    async withSession(_tabId, fn) {
      return fn({ tabId: 1 });
    },
    async scopeStrict(target) {
      return { ok: true, scoped: { target } };
    },
    async sendCommand(_target, method, params) {
      calls.push({ method, params });
      if (method === 'Runtime.evaluate') {
        return { result: { objectId: 'input-1' } };
      }
      if (method === 'DOM.requestNode') {
        return { nodeId: 10 };
      }
      if (method === 'Runtime.callFunctionOn' && params?.functionDeclaration?.includes('this.ownerDocument.createElement')) {
        return { result: { objectId: 'stage-1' } };
      }
      if (method === 'Runtime.callFunctionOn' && params?.functionDeclaration?.includes('const tracker')) {
        return { result: { objectId: 'tracker-1' } };
      }
      if (method === 'Runtime.callFunctionOn' && params?.functionDeclaration?.includes('this.canceled = true')) {
        return {};
      }
      if (method === 'Runtime.callFunctionOn' && params?.awaitPromise) {
        return new Promise((resolve) => setTimeout(() => resolve({ result: { value: { changed: false } } }), 5000));
      }
      return { result: { value: { multiple: false, webkitdirectory: true, accept: '', disabled: false } } };
    },
    async clearFileInput() { assert.fail("directory abort must not clear original input"); },
  };

  setTimeout(() => ac.abort(), 30);
  const start = Date.now();
  const result = await upload(cdp, 1, {
    ref: '1',
    path: '/tmp/empty-dir',
    signal: ac.signal,
  });
  const elapsed = Date.now() - start;
  assert.deepEqual(result, { ok: false, reason: 'aborted' });
  assert.ok(elapsed < 1000, `expected quick abort, took ${elapsed}ms`);
});

test('upload aborts ordinary input and clears files when signal fires', async () => {
  const ac = new AbortController();
  const calls = [];
  const cdp = {
    uploadDirectoryWaitMs: 30000,
    async withSession(_tabId, fn) {
      return fn({ tabId: 1 });
    },
    async scopeStrict(target) {
      return { ok: true, scoped: { target } };
    },
    async sendCommand(_target, method, params) {
      calls.push({ method, params });
      if (method === 'Runtime.evaluate') {
        return { result: { objectId: 'input-1' } };
      }
      if (method === 'DOM.requestNode') {
        return { nodeId: 10 };
      }
      if (method === 'Runtime.callFunctionOn' && params?.functionDeclaration?.includes('const tracker')) {
        return { result: { objectId: 'tracker-1' } };
      }
      if (method === 'Runtime.callFunctionOn' && params?.functionDeclaration?.includes('this.canceled = true')) {
        return {};
      }
      if (method === 'Runtime.callFunctionOn' && params?.awaitPromise) {
        return new Promise((resolve) => setTimeout(() => resolve({ result: { value: { changed: false } } }), 5000).unref());
      }
      return { result: { value: { multiple: false, webkitdirectory: false, accept: '', disabled: false } } };
    },
    async clearFileInput(target, params) { calls.push({ method: 'clearFileInput', target, params }); },
  };

  setTimeout(() => ac.abort(), 30);
  const start = Date.now();
  const result = await upload(cdp, 1, {
    ref: '1',
    path: '/tmp/file.txt',
    signal: ac.signal,
  });
  const elapsed = Date.now() - start;
  assert.deepEqual(result, { ok: false, reason: 'aborted' });
  assert.deepEqual(calls.filter(({ method }) => method === 'clearFileInput'), [{ method: 'clearFileInput', target: { tabId: 1 }, params: { nodeId: 10, objectId: 'input-1' } }]);
  assert.ok(elapsed < 1000, `expected quick abort, took ${elapsed}ms`);
});

test('parseSettingsFile rejects invalid maxTokens, broken placeholders, and malformed schedules', () => {
  setLocale('ko');
  assert.throws(
    () => parseSettingsFile(buildExport([{ command: '/a', prompt: 'run', maxTokens: -10 }])),
    /maxTokens/,
  );
  assert.throws(
    () => parseSettingsFile(buildExport([{ command: '/a', prompt: 'run {{}} now' }])),
    /1번 항목의 프롬프트/,
  );
  assert.throws(
    () => parseSettingsFile(buildExport([{ command: '/a', prompt: 'run {{x|}} now' }])),
    /1번 항목의 프롬프트/,
  );
  assert.throws(
    () => parseSettingsFile(buildExport([{ command: '/a', prompt: 'run', schedule: { enabled: true, type: 'once', date: 'bad', time: '09:00' } }])),
    /예약 형식/,
  );
  assert.throws(
    () => parseSettingsFile(buildExport([{ command: '/a', prompt: 'run', schedule: { enabled: true, type: 'watch', url: '', intervalMinutes: 5 } }])),
    /예약 형식/,
  );
  assert.throws(
    () => parseSettingsFile(buildExport([{ command: '/a', prompt: 'run', schedule: { enabled: true, type: 'interval', intervalHours: 0 } }])),
    /예약 형식/,
  );
});

test('renderDiagnosticRows adds inline copy buttons for npm start, token path, and extension id', () => {
  setLocale('ko');
  const extId = 'abcdefghijklmnopabcdefghijklmnop';
  const tbody = makeElement('tbody');
  renderDiagnosticRows(tbody, [{
    label: '브리지',
    state: 'fail',
    value: '연결 안 됨',
    guidance: `npm start 실행 후 bridge/secret.token 확인. ID: ${extId}`,
  }], makeDoc());

  assert.equal(tbody.children.length, 1);
  const detailCell = tbody.children[0].children[2];
  const actions = detailCell.children.find((node) => node.className === 'diag-copy-actions');
  assert.ok(actions, 'expected copy actions container');
  assert.equal(actions.children.length, 3);
  assert.equal(actions.children[0].textContent, t('diag.copyValue', { value: 'npm start' }));
  assert.equal(actions.children[1].textContent, t('diag.copyValue', { value: 'bridge/secret.token' }));
  assert.equal(actions.children[2].textContent, t('diag.copyValue', { value: extId }));
  assert.match(actions.children[0].attributes['aria-label'], /npm start/);
  assert.match(actions.children[1].attributes['aria-label'], /bridge\/secret\.token/);
  assert.match(actions.children[2].attributes['aria-label'], new RegExp(extId));
});

test('UI templates and handlers cover unverified confirmation, threshold toggle, delete confirm, empty states, and continue disable', () => {
  const turnRenderer = readFileSync(path.join(ROOT, 'extension/ui/turn-renderer.js'), 'utf8');
  assert.match(turnRenderer, /const isUnverified = info\.kind === 'unverified_destination'/);
  assert.match(turnRenderer, /const canAllow = !isUnverified/);
  assert.match(turnRenderer, /if \(continueBtn\.disabled\) return;\s*continueBtn\.disabled = true;/);

  const sidepanelHtml = readFileSync(path.join(ROOT, 'extension/sidepanel.html'), 'utf8');
  assert.match(sidepanelHtml, /id="schedWatchThresholdField" class="hidden"/);
  assert.match(sidepanelHtml, /id="btnAttachImage"/);
  assert.match(sidepanelHtml, /id="promptImageInput"/);

  const settingsController = readFileSync(path.join(ROOT, 'extension/settings/settings-controller.js'), 'utf8');
  assert.match(settingsController, /globalThis\.confirm\(t\('slash\.deleteConfirm'/);
  assert.match(settingsController, /dom\.schedWatchThresholdField\.classList\.toggle/);

  const siteNoteSettings = readFileSync(path.join(ROOT, 'extension/settings/site-note-settings.js'), 'utf8');
  assert.match(siteNoteSettings, /appendSettingsListEmpty\(list, t\('siteNote\.empty'\)\)/);

  const riskyHostSettings = readFileSync(path.join(ROOT, 'extension/settings/risky-host-settings.js'), 'utf8');
  assert.match(riskyHostSettings, /appendSettingsListEmpty\(list, t\('riskyHost\.empty'\)\)/);
});

test('normalizeUploadPath removes nested quotes and surrounding whitespace idempotently', () => {
  for (const [input, expected] of [
    [`" ' C:/tmp/a.txt ' "`, 'C:/tmp/a.txt'],
    [`' "/tmp/a b.txt" '`, '/tmp/a b.txt'],
    ['   ', ''],
    [`" '' "`, ''],
    ['"unmatched', '"unmatched'],
  ]) {
    assert.equal(normalizeUploadPath(input), expected);
    assert.equal(normalizeUploadPath(expected), expected);
  }
});

test('upload sends the same normalized path used for validation', async () => {
  const normalized = '/tmp/a b.txt';
  const calls = [];
  const cdp = {
    async withSession(tabId, fn) {
      return fn({ tabId });
    },
    async scopeStrict(target) {
      return { ok: true, scoped: { target } };
    },
    async sendCommand(_target, method, params) {
      if (method === 'Runtime.evaluate') return { result: { objectId: 'input-1' } };
      if (method === 'DOM.requestNode') return { nodeId: 10 };
      if (method === 'DOM.setFileInputFiles') calls.push(params.files);
      if (method === 'Runtime.callFunctionOn') {
        if (params.functionDeclaration.includes('const tracker')) return { result: { objectId: 'tracker-1' } };
        if (params.awaitPromise) return { result: { value: { count: 1, allReadable: true, changed: true } } };
        return { result: { value: { multiple: false, webkitdirectory: false, accept: '.txt', disabled: false } } };
      }
      return {};
    },
  };
  const result = await upload(cdp, 1, {
    ref: '1',
    path: `" ' ${normalized} ' "`,
    allowedContext: `Upload ${normalized}`,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [[normalized]]);
});
