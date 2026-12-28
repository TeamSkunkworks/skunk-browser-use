import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { copyWithFeedback, createInlineCopyButton } from '../extension/ui/copy-feedback.js';
import { getLocale, setLocale, t } from '../extension/shared/i18n.js';
import { icon } from '../extension/ui/ui-icons.js';
import { createSettingsController } from '../extension/settings/settings-controller.js';

test('복사 결과를 공용 상태 영역에 알리고 버튼 이름과 타이머를 유지한다', async () => {
  const previousLocale = getLocale();
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  let writeText = async () => {};
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: (text) => writeText(text) },
  });
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const announcements = [];
    const status = {
      textContent: '',
      replaceChildren(text) {
        this.textContent = text;
        announcements.push(text);
      },
    };
    const ownerDocument = { getElementById: (id) => id === 'copyStatus' ? status : null };
    const makeButton = (size, label, trailingHTML = '') => {
      let currentIcon = makeIcon(icon('copy', size));
      const attributes = new Map([['aria-label', label]]);
      function makeIcon(markup) {
        return {
          get outerHTML() { return markup; },
          set outerHTML(html) { currentIcon = makeIcon(html); },
          replaceWith(replacement) { currentIcon = replacement; },
        };
      }
      return {
        ownerDocument,
        title: label,
        getAttribute: (name) => attributes.get(name) ?? null,
        setAttribute: (name, value) => attributes.set(name, value),
        get firstElementChild() { return currentIcon; },
        get innerHTML() { return currentIcon.outerHTML + trailingHTML; },
      };
    };
    const first = makeButton(14, '코드 복사');
    const second = makeButton(16, '답변 복사');
    await copyWithFeedback(first, 'first', 14);
    assert.equal(status.textContent, '복사 완료');
    await copyWithFeedback(second, 'second', 16);
    mock.timers.tick(800);
    await copyWithFeedback(first, 'again', 14);
    assert.deepEqual(announcements, ['복사 완료', '복사 완료', '복사 완료']);
    mock.timers.tick(400);
    assert.equal(first.innerHTML, icon('check', 14));
    assert.equal(second.innerHTML, icon('copy', 16));
    mock.timers.tick(800);
    assert.equal(first.innerHTML, icon('copy', 14));

    writeText = async () => { throw new Error('denied'); };
    await copyWithFeedback(first, 'failure', 14);
    assert.equal(first.innerHTML, icon('alert', 14));
    assert.equal(status.textContent, '복사 실패');
    assert.equal(first.getAttribute('aria-label'), '코드 복사');
    assert.equal(first.title, '코드 복사');
    mock.timers.tick(1200);
    assert.equal(first.innerHTML, icon('copy', 14));
    assert.equal(first.getAttribute('aria-label'), '코드 복사');
    assert.equal(first.title, '코드 복사');
    assert.equal(status.textContent, '복사 실패');

    const pending = [];
    writeText = () => new Promise((resolve, reject) => pending.push({ resolve, reject }));
    const oldCopy = copyWithFeedback(first, 'old', 14);
    const newCopy = copyWithFeedback(first, 'new', 14);
    pending[1].resolve();
    await newCopy;
    mock.timers.tick(800);
    pending[0].reject(new Error('stale failure'));
    await oldCopy;
    assert.equal(first.innerHTML, icon('check', 14));
    assert.equal(status.textContent, '복사 완료');
    mock.timers.tick(400);
    assert.equal(first.innerHTML, icon('copy', 14));

    writeText = async () => {};
    await copyWithFeedback(first, 'before pending copy', 14);
    writeText = () => new Promise((resolve, reject) => pending.push({ resolve, reject }));
    const delayed = copyWithFeedback(first, 'pending copy', 14);
    mock.timers.tick(1200);
    assert.equal(first.innerHTML, icon('check', 14));
    pending[2].resolve();
    await delayed;
    assert.equal(first.innerHTML, icon('check', 14));
    mock.timers.tick(1200);
    assert.equal(first.innerHTML, icon('copy', 14));

    writeText = async () => {};
    await copyWithFeedback(first, 'triple click first', 14);
    assert.equal(first.innerHTML, icon('check', 14));
    mock.timers.tick(200);
    const racePending = [];
    writeText = () => new Promise((resolve, reject) => racePending.push({ resolve, reject }));
    const middleCopy = copyWithFeedback(first, 'triple click middle', 14);
    const lastCopy = copyWithFeedback(first, 'triple click last', 14);
    mock.timers.tick(200);
    racePending[0].resolve();
    await middleCopy;
    racePending[1].resolve();
    await lastCopy;
    assert.equal(first.innerHTML, icon('check', 14));
    assert.equal(status.textContent, '복사 완료');
    mock.timers.tick(800);
    assert.equal(first.innerHTML, icon('check', 14));
    assert.equal(first.getAttribute('aria-label'), '코드 복사');
    assert.equal(first.title, '코드 복사');
    mock.timers.tick(400);
    assert.equal(first.innerHTML, icon('copy', 14));
    assert.equal(first.getAttribute('aria-label'), '코드 복사');
    assert.equal(first.title, '코드 복사');

    writeText = async () => {};
    const table = makeButton(16, '표 복사(TSV)', '<span>표 복사(TSV)</span>');
    await copyWithFeedback(table, 'table', 16);
    await copyWithFeedback(table, 'latest table', 16);
    assert.equal(table.innerHTML, `${icon('check', 16)}<span>표 복사(TSV)</span>`);
    mock.timers.tick(1200);
    assert.equal(table.innerHTML, `${icon('copy', 16)}<span>표 복사(TSV)</span>`);

    const localized = makeButton(14, '코드 복사');
    const { promise: copyPromise, resolve: completeCopy } = Promise.withResolvers();
    writeText = () => copyPromise;
    const copying = copyWithFeedback(localized, 'code', 14);
    setLocale('en');
    localized.setAttribute('aria-label', 'Copy code');
    localized.title = 'Copy code';
    completeCopy();
    await copying;
    assert.equal(status.textContent, 'Copied');
    mock.timers.tick(1200);
    assert.equal(localized.getAttribute('aria-label'), 'Copy code');
    assert.equal(localized.title, 'Copy code');
  } finally {
    setLocale(previousLocale);
    mock.timers.reset();
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
    else delete navigator.clipboard;
  }
});

function mockInlineButtonDoc() {
  const announcements = [];
  const status = {
    textContent: '',
    replaceChildren(text) {
      this.textContent = text;
      announcements.push(text);
    },
  };
  const doc = {
    getElementById: (id) => (id === 'copyStatus' ? status : null),
    createElement(tag) {
      const attributes = {};
      return {
        tagName: tag.toUpperCase(),
        type: '',
        className: '',
        textContent: '',
        ownerDocument: doc,
        onclick: null,
        attributes,
        setAttribute(name, value) {
          attributes[name] = String(value);
        },
        getAttribute(name) {
          return attributes[name] ?? null;
        },
      };
    },
  };
  return { doc, status, announcements };
}

function withTestLocale(context, locale) {
  const previousLocale = getLocale();
  context.after(() => {
    setLocale(previousLocale);
  });
  setLocale(locale);
}

function stubNavigator(context, value) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  context.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'navigator', descriptor);
    else delete globalThis.navigator;
  });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value });
}

test('createInlineCopyButton updates text, preserves aria-label, announces live status, and re-evaluates dynamic labels on locale change', async (context) => {
  withTestLocale(context, 'ko');
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const copied = [];
  stubNavigator(context, {
    clipboard: {
      writeText: async (text) => { copied.push(text); },
    },
  });
  const { doc, status, announcements } = mockInlineButtonDoc();

  const staticButton = createInlineCopyButton('npm start', {
    label: '명령 복사',
    ariaLabel: 'npm start 명령 복사',
    doc,
  });
  assert.equal(staticButton.tagName, 'BUTTON');
  assert.equal(staticButton.type, 'button');
  assert.equal(staticButton.className, 'btn btn-secondary btn-sm inline-copy-btn');
  assert.equal(staticButton.textContent, '명령 복사');
  assert.equal(staticButton.getAttribute('aria-label'), 'npm start 명령 복사');

  await staticButton.onclick();
  assert.deepEqual(copied, ['npm start']);
  assert.equal(staticButton.textContent, t('copyFeedback.done'));
  assert.equal(staticButton.getAttribute('aria-label'), 'npm start 명령 복사');
  assert.equal(status.textContent, t('copyFeedback.done'));
  context.mock.timers.tick(1499);
  assert.equal(staticButton.textContent, t('copyFeedback.done'));
  context.mock.timers.tick(1);
  assert.equal(staticButton.textContent, '명령 복사');
  assert.equal(staticButton.getAttribute('aria-label'), 'npm start 명령 복사');

  const dynamicButton = createInlineCopyButton('bridge/secret.token', {
    label: () => t('diag.copyValue', { value: 'bridge/secret.token' }),
    ariaLabel: () => t('diag.copyValueAria', { value: 'bridge/secret.token' }),
    copiedLabel: () => t('diag.copied'),
    failedLabel: () => t('diag.copyFailed'),
    doc,
  });
  assert.equal(dynamicButton.textContent, t('diag.copyValue', { value: 'bridge/secret.token' }));
  assert.equal(dynamicButton.getAttribute('aria-label'), t('diag.copyValueAria', { value: 'bridge/secret.token' }));
  await dynamicButton.onclick();
  assert.deepEqual(copied, ['npm start', 'bridge/secret.token']);
  assert.equal(dynamicButton.textContent, t('diag.copied'));
  assert.equal(dynamicButton.getAttribute('aria-label'), t('diag.copyValueAria', { value: 'bridge/secret.token' }));
  setLocale('en');
  context.mock.timers.tick(1500);
  assert.equal(dynamicButton.textContent, t('diag.copyValue', { value: 'bridge/secret.token' }));
  assert.equal(dynamicButton.getAttribute('aria-label'), t('diag.copyValueAria', { value: 'bridge/secret.token' }));
  assert.deepEqual(announcements, ['복사 완료', '복사 완료']);
});

for (const [name, navigatorValue] of [
  ['clipboard rejection', { clipboard: { writeText: async () => { throw new Error('denied'); } } }],
  ['unavailable clipboard', {}],
]) {
  test(`createInlineCopyButton shows failedLabel, announces failure, and resets after 1500ms on ${name}`, async (context) => {
    withTestLocale(context, 'ko');
    context.mock.timers.enable({ apis: ['setTimeout'] });
    stubNavigator(context, navigatorValue);
    const { doc, status } = mockInlineButtonDoc();

    const button = createInlineCopyButton('npm start', {
      label: () => t('diag.copyValue', { value: 'npm start' }),
      ariaLabel: () => t('diag.copyValueAria', { value: 'npm start' }),
      copiedLabel: () => t('diag.copied'),
      failedLabel: () => t('diag.copyFailed'),
      doc,
    });
    await button.onclick();
    assert.equal(button.textContent, t('diag.copyFailed'));
    assert.equal(button.getAttribute('aria-label'), t('diag.copyValueAria', { value: 'npm start' }));
    assert.equal(status.textContent, t('copyFeedback.failed'));
    context.mock.timers.tick(1499);
    assert.equal(button.textContent, t('diag.copyFailed'));
    context.mock.timers.tick(1);
    assert.equal(button.textContent, t('diag.copyValue', { value: 'npm start' }));
    assert.equal(button.getAttribute('aria-label'), t('diag.copyValueAria', { value: 'npm start' }));
  });
}

test('createInlineCopyButton guards against overlapping timers, pending re-click, and stale async clipboard results', async (context) => {
  withTestLocale(context, 'ko');
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let writeText = async () => {};
  stubNavigator(context, {
    clipboard: {
      writeText: (text) => writeText(text),
    },
  });
  const { doc, status } = mockInlineButtonDoc();
  const button = createInlineCopyButton('npm start', {
    label: () => t('diag.copy'),
    ariaLabel: () => t('diag.copyValueAria', { value: 'npm start' }),
    copiedLabel: () => t('diag.copied'),
    failedLabel: () => t('diag.copyFailed'),
    doc,
  });

  await button.onclick();
  assert.equal(button.textContent, t('diag.copied'));
  context.mock.timers.tick(1000);
  await button.onclick();
  context.mock.timers.tick(500);
  assert.equal(button.textContent, t('diag.copied'));
  context.mock.timers.tick(999);
  assert.equal(button.textContent, t('diag.copied'));
  context.mock.timers.tick(1);
  assert.equal(button.textContent, t('diag.copy'));

  await button.onclick();
  assert.equal(button.textContent, t('diag.copied'));
  context.mock.timers.tick(1000);
  const { promise: delayedCopy, resolve: resolveDelayed } = Promise.withResolvers();
  writeText = () => delayedCopy;
  const delayedClick = button.onclick();
  context.mock.timers.tick(500);
  assert.equal(button.textContent, t('diag.copied'));
  resolveDelayed();
  await delayedClick;
  assert.equal(button.textContent, t('diag.copied'));
  context.mock.timers.tick(1499);
  assert.equal(button.textContent, t('diag.copied'));
  context.mock.timers.tick(1);
  assert.equal(button.textContent, t('diag.copy'));

  const pending = [];
  writeText = () => new Promise((resolve, reject) => pending.push({ resolve, reject }));
  const firstClick = button.onclick();
  const secondClick = button.onclick();
  pending[1].resolve();
  await secondClick;
  assert.equal(button.textContent, t('diag.copied'));
  assert.equal(status.textContent, t('copyFeedback.done'));
  pending[0].reject(new Error('stale failure'));
  await firstClick;
  assert.equal(button.textContent, t('diag.copied'));
  assert.equal(button.getAttribute('aria-label'), t('diag.copyValueAria', { value: 'npm start' }));
  assert.equal(status.textContent, t('copyFeedback.done'));
  context.mock.timers.tick(1500);
  assert.equal(button.textContent, t('diag.copy'));
});

test('settings drawer moves and restores the copy live region when it owns the region', async (context) => {
  const previousDocument = globalThis.document;
  const doc = { activeElement: null };
  globalThis.document = doc;
  context.after(() => { globalThis.document = previousDocument; });
  const home = { append(node) { node.parentElement = this; } };
  const otherDrawer = { append(node) { node.parentElement = this; } };
  const status = { parentElement: home, textContent: 'previous copy' };
  doc.getElementById = (id) => id === 'copyStatus' ? status : null;
  let hidden = true;
  const drawer = {
    ownerDocument: doc,
    parentElement: { children: [] },
    classList: {
      contains: () => hidden,
      add() { hidden = true; },
      remove() { hidden = false; },
    },
    matches: () => !hidden,
    append(node) { node.parentElement = this; },
  };
  drawer.parentElement.children.push(drawer);
  const state = { shortcutsRenderSeq: 0, historySummarySeq: 0 };
  const dom = {
    settingsDrawer: drawer,
    btnCloseSettings: { focus() {} },
    btnOpenSettings: {},
    savedShortcutsList: { contains: () => false },
    historySummary: {},
  };
  const services = {
    scheduler: { getShortcuts: async () => [], getScheduledRunRecords: async () => [] },
    runHistoryStore: { prune: async () => { throw new Error('unavailable'); } },
  };
  const controller = createSettingsController({ state, dom, services, api: { renderConfirmationPendingBanner() {} } });

  controller.openSettingsDrawer();
  assert.equal(status.parentElement, drawer);
  assert.equal(status.textContent, '');
  status.textContent = 'copied';
  controller.openSettingsDrawer();
  assert.equal(status.textContent, 'copied');
  assert.equal(status.parentElement, drawer);
  controller.closeSettingsDrawer();
  assert.equal(status.parentElement, home);
  assert.equal(status.textContent, '');

  controller.openSettingsDrawer();
  otherDrawer.append(status);
  status.textContent = 'other copy';
  controller.closeSettingsDrawer();
  assert.equal(status.parentElement, otherDrawer);
  assert.equal(status.textContent, 'other copy');

  status.parentElement = null;
  const detached = createSettingsController({ state, dom, services, api: { renderConfirmationPendingBanner() {} } });
  detached.openSettingsDrawer();
  assert.equal(status.parentElement, null);
  detached.closeSettingsDrawer();
  await new Promise(setImmediate);
});
