import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { messages as panelMessages } from '../extension/locales/panel.js';
import { parseShortcutTemplate } from '../extension/schedule/shortcut-template.js';

const slashSource = readFileSync(new URL('../extension/ui/slash-batch-controller.js', import.meta.url), 'utf8');
const settingsSource = readFileSync(new URL('../extension/settings/settings-controller.js', import.meta.url), 'utf8');

function makeDocument() {
  const documentFake = {
    activeElement: null,
    createElement(tag) {
      return makeElement(documentFake, tag);
    },
  };
  return documentFake;
}

function makeElement(doc, tag = 'div') {
  const classes = new Set();
  const attributes = new Map();
  const element = {
    tagName: String(tag).toUpperCase(),
    children: [],
    parent: null,
    dataset: {},
    attributes,
    value: '',
    textContent: '',
    placeholder: '',
    checked: false,
    type: '',
    selectionStart: null,
    selectionEnd: null,
    classList: {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      contains: (name) => classes.has(name),
      toggle: (name, force) => {
        const next = force === undefined ? !classes.has(name) : Boolean(force);
        if (next) classes.add(name);
        else classes.delete(name);
        return next;
      },
    },
    setAttribute: (name, value) => attributes.set(name, String(value)),
    getAttribute: (name) => attributes.get(name) ?? null,
    removeAttribute: (name) => attributes.delete(name),
    appendChild(child) {
      child.parent = element;
      element.children.push(child);
      return child;
    },
    append(...children) {
      for (const child of children) element.appendChild(child);
    },
    replaceWith(next) {
      const parent = element.parent;
      if (!parent) return;
      parent.children[parent.children.indexOf(element)] = next;
      next.parent = parent;
      element.parent = null;
    },
    focus() {
      doc.activeElement = element;
    },
    scrollIntoView() {},
    setRangeText() {},
    querySelectorAll: () => [],
    get firstElementChild() {
      return element.children[0];
    },
  };
  Object.defineProperty(element, 'className', {
    get: () => [...classes].join(' '),
    set: (value) => {
      classes.clear();
      for (const name of String(value).split(/\s+/).filter(Boolean)) classes.add(name);
    },
  });
  Object.defineProperty(element, 'innerHTML', {
    get: () => '',
    set: (value) => {
      if (!value) {
        for (const child of element.children) child.parent = null;
        element.children.length = 0;
      }
    },
  });
  return element;
}

function findAll(root, predicate, found = []) {
  if (predicate(root)) found.push(root);
  for (const child of root.children) findAll(child, predicate, found);
  return found;
}

function findOne(root, predicate) {
  return findAll(root, predicate)[0];
}

function setup() {
  const messages = { ko: panelMessages.ko, en: panelMessages.en };
  let locale = 'ko';
  const t = (key, params) => {
    let text = messages[locale][key] ?? messages.ko[key] ?? key;
    if (params) text = text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match));
    return text;
  };
  const doc = makeDocument();
  const slashPopup = makeElement(doc);
  slashPopup.classList.add('hidden');
  const slashPopupList = makeElement(doc);
  const slashPopupLabel = makeElement(doc);
  const slashPopupHints = makeElement(doc);
  const slashPopupStatus = makeElement(doc);
  const promptInput = makeElement(doc, 'textarea');
  const promptCombobox = makeElement(doc);
  const settingsDrawer = makeElement(doc);
  settingsDrawer.classList.add('hidden');
  const diagResult = makeElement(doc);
  diagResult.classList.add('hidden');
  const inserted = [];
  let submittedValues = null;
  let submitControlRenders = 0;
  const context = {
    document: doc,
    t,
    parseShortcutTemplate,
    slashPopup,
    slashPopupList,
    slashPopupLabel,
    slashPopupHints,
    slashPopupStatus,
    promptInput,
    promptCombobox,
    slashFillOpen: false,
    sendKey: 'enter',
    slashFillLocaleRefresh: null,
    slashSearchSeq: 0,
    slashSelectedIndex: -1,
    slashCurrentItems: [],
    slashCurrentQuery: null,
    confirmRiskyActions: true,
    diagnostics: null,
    diagResult,
    messageStream: makeElement(doc),
    turnsByLogs: new Map(),
    currentConnectionState: 'ready',
    agyBadgeKey: null,
    agyBadgeTone: '',
    secretSettings: { refresh() {} },
    siteNoteSettings: { refresh() {} },
    riskyHostSettings: { refresh() {} },
    historyView: { refresh() {} },
    composerRetry: null,
    settingsDrawer,
    applyTranslations() {
      slashPopupLabel.textContent = t('slash.savedShortcuts');
      slashPopupList.setAttribute('aria-label', t('slash.savedShortcuts'));
    },
    renderConfirmRiskyActionsUI() {},
    renderPromptPlaceholder() {},
    renderSendKeyHints() {},
    setRadioValue() {},
    renderSubmitControls: () => { submitControlRenders += 1; },
    renderDefaultModelOption() {},
    renderEffortOptions() {},
    renderGrokAvailability() {},
    renderModelScreenAvailability() {},
    setConnectionState() {},
    setAgyBadge() {},
    setAttachmentHint() {},
    renderAttachmentStrip() {},
    closeTabPicker() {},
    renderShortcutsList() {},
    syncShortcutFormMode() {},
    renderConfirmationPendingBanner() {},
    refreshHistorySummary() {},
    refreshActiveTab() {},
    resizePromptInput() {},
    resolveShortcutPrompt: (_template, values) => {
      submittedValues = values;
      return { ok: true, text: 'resolved' };
    },
    shortcutReplayInputs: () => ({}),
    resolveShortcutReplayPath: () => null,
    replayInputSlots: () => [],
    insertSlashPrompt: (text) => inserted.push(text),
    prepareBatchRuns: () => ({ ok: false, error: 'unused' }),
    parseAllowedHosts: () => [],
    runBatchShortcut: async () => {},
    activeBatch: null,
    runActive: false,
    currentAgentLoop: null,
    activeSubmit: null,
    allowedHostsInput: null,
  };
  const names = [
    ['renderLocale', settingsSource],
    ['applySendKey', settingsSource],
    ['hideSlashPopup', slashSource],
    ['resetSlashPopup', slashSource],
    ['setSlashListStatus', slashSource],
    ['restoreSlashPopupChrome', slashSource],
    ['openSlashFill', slashSource],
    ['closeSlashFill', slashSource],
  ];
  const functions = names.map(([name, fileSource]) => {
    const matched = fileSource.match(new RegExp(`^  (?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?^  \\}`, 'm'));
    assert.ok(matched, `${name} missing`);
    return matched[0]
      .replaceAll('state.', '')
      .replaceAll('dom.', '')
      .replaceAll('api.', '')
      .replaceAll('services.', '');
  });
  const api = runInNewContext(
    `${functions.join('\n')}\n({ renderLocale, applySendKey, openSlashFill, closeSlashFill });`,
    context,
  );
  return {
    ...api,
    context,
    doc,
    slashPopup,
    slashPopupList,
    slashPopupLabel,
    slashPopupHints,
    promptInput,
    inserted,
    setLocale: (next) => { locale = next; },
    submittedValues: () => submittedValues,
    submitControlRenders: () => submitControlRenders,
  };
}

test('언어를 바꿔도 작성 중인 단축어 변수와 일괄 모드, 포커스를 유지하고 문구만 새 언어로 바뀐다', () => {
  const ui = setup();
  ui.openSlashFill(
    { command: '/tpl', prompt: '{{도시}} 날씨 {{날짜|오늘}} 알려줘' },
    { start: 0, end: 3 },
  );
  const form = ui.slashPopupList.children[0];
  const bySlot = (slot) => findOne(form, (element) => element.dataset.slot === slot);
  const batchCheck = findOne(form, (element) => element.classList.contains('slash-fill-batch-check'));
  const batchText = findOne(form, (element) => element.tagName === 'SPAN' && element.parent?.classList.contains('slash-fill-toggle'));
  const slotSelect = findOne(form, (element) => element.classList.contains('slash-fill-slot-select'));
  const warning = findOne(form, (element) => element.classList.contains('slash-fill-warning'));
  const error = findOne(form, (element) => element.classList.contains('slash-fill-error'));
  const cancel = findOne(form, (element) => element.tagName === 'BUTTON' && element.type === 'button');
  const apply = findOne(form, (element) => element.tagName === 'BUTTON' && element.type === 'submit');

  assert.equal(bySlot('도시').placeholder, '값을 입력하세요');
  assert.equal(bySlot('날짜').value, '오늘');
  assert.equal(ui.doc.activeElement, bySlot('도시'));

  bySlot('도시').value = '서울';
  bySlot('날짜').value = '내일';
  batchCheck.checked = true;
  batchCheck.onchange();
  assert.equal(bySlot('도시').tagName, 'TEXTAREA');
  assert.equal(bySlot('도시').value, '서울');
  bySlot('도시').value = '서울\n부산';
  slotSelect.value = '날짜';
  slotSelect.onchange();
  assert.equal(bySlot('도시').tagName, 'INPUT');
  assert.equal(bySlot('도시').value, '서울');
  const dateRows = bySlot('날짜');
  assert.equal(dateRows.tagName, 'TEXTAREA');
  assert.equal(dateRows.value, '내일');
  dateRows.value = '오늘\n내일';
  dateRows.focus();
  dateRows.selectionStart = 2;
  dateRows.selectionEnd = 4;
  error.textContent = '기존 오류';

  ui.setLocale('en');
  ui.renderLocale();

  assert.equal(ui.slashPopup.classList.contains('hidden'), false);
  assert.equal(ui.context.slashFillOpen, true);
  assert.equal(typeof ui.context.slashFillLocaleRefresh, 'function');
  assert.equal(ui.doc.activeElement, dateRows);
  assert.equal(dateRows.selectionStart, 2);
  assert.equal(dateRows.selectionEnd, 4);
  assert.equal(bySlot('도시').value, '서울');
  assert.equal(bySlot('날짜'), dateRows);
  assert.equal(dateRows.value, '오늘\n내일');
  assert.equal(batchCheck.checked, true);
  assert.equal(slotSelect.value, '날짜');
  assert.equal(slotSelect.classList.contains('hidden'), false);
  assert.equal(error.textContent, '기존 오류');
  assert.equal(ui.slashPopupLabel.textContent, 'Fill placeholders · /tpl');
  assert.equal(ui.slashPopupList.getAttribute('aria-label'), 'Fill placeholders · /tpl');
  assert.equal(batchText.textContent, 'Multi-line input (batch)');
  assert.equal(slotSelect.getAttribute('aria-label'), 'Placeholder to repeat');
  assert.equal(bySlot('도시').placeholder, 'Enter a value');
  assert.equal(dateRows.placeholder, 'Enter one value per line (max 50)');
  assert.equal(warning.textContent, 'Risky action confirmation is enabled; confirmation cards may appear per row.');
  assert.equal(warning.classList.contains('hidden'), false);
  assert.equal(cancel.textContent, 'Cancel');
  assert.equal(apply.textContent, 'Run batch');
  assert.equal(ui.slashPopupHints.classList.contains('hidden'), true);

  ui.setLocale('ko');
  ui.renderLocale();
  assert.equal(ui.slashPopupLabel.textContent, '자리표시자 입력 · /tpl');
  assert.equal(ui.doc.activeElement, dateRows);
  assert.equal(dateRows.value, '오늘\n내일');
  assert.equal(dateRows.placeholder, '한 줄에 하나씩 입력하세요 (최대 50줄)');
  assert.equal(apply.textContent, '일괄 실행');

  batchCheck.checked = false;
  batchCheck.onchange();
  assert.equal(bySlot('도시').value, '서울');
  assert.equal(bySlot('날짜').value, '내일');
  bySlot('날짜').focus();
  bySlot('날짜').selectionStart = 1;
  ui.setLocale('en');
  ui.renderLocale();
  assert.equal(apply.textContent, 'Insert');
  assert.equal(bySlot('도시').placeholder, 'Enter a value');
  assert.equal(bySlot('날짜').placeholder, '');
  assert.equal(bySlot('도시').value, '서울');
  assert.equal(bySlot('날짜').value, '내일');
  assert.equal(ui.doc.activeElement, bySlot('날짜'));
  assert.equal(bySlot('날짜').selectionStart, 1);
  form.onsubmit({ preventDefault() {} });
  assert.deepEqual({ ...ui.submittedValues() }, { 도시: '서울', 날짜: '내일' });
  assert.deepEqual(ui.inserted, ['resolved']);

  ui.closeSlashFill();
  assert.equal(ui.context.slashFillOpen, false);
  assert.equal(ui.context.slashFillLocaleRefresh, null);
  assert.equal(ui.doc.activeElement, ui.promptInput);
  assert.equal(ui.slashPopup.classList.contains('hidden'), true);
});

test('변수 하나인 폼도 언어를 바꿔도 일괄 행과 포커스를 유지한다', () => {
  const ui = setup();
  ui.openSlashFill({ command: '/one', prompt: '{{도시}} 뉴스 요약' }, { start: 0, end: 4 });
  const form = ui.slashPopupList.children[0];
  const bySlot = (slot) => findOne(form, (element) => element.dataset.slot === slot);
  const batchCheck = findOne(form, (element) => element.classList.contains('slash-fill-batch-check'));
  const apply = findOne(form, (element) => element.tagName === 'BUTTON' && element.type === 'submit');
  assert.equal(findOne(form, (element) => element.classList.contains('slash-fill-slot-select')), undefined);

  bySlot('도시').value = '서울';
  batchCheck.checked = true;
  batchCheck.onchange();
  const rows = bySlot('도시');
  assert.equal(rows.tagName, 'TEXTAREA');
  assert.equal(rows.value, '서울');
  rows.value = '서울\n부산';
  rows.focus();
  rows.selectionStart = 3;

  ui.setLocale('en');
  ui.renderLocale();

  assert.equal(ui.slashPopup.classList.contains('hidden'), false);
  assert.equal(bySlot('도시'), rows);
  assert.equal(rows.value, '서울\n부산');
  assert.equal(rows.selectionStart, 3);
  assert.equal(rows.placeholder, 'Enter one value per line (max 50)');
  assert.equal(ui.doc.activeElement, rows);
  assert.equal(ui.slashPopupLabel.textContent, 'Fill placeholders · /one');
  assert.equal(apply.textContent, 'Run batch');
});

test('작성 중인 폼이 없으면 언어 변경 때 슬래시 목록을 닫는다', () => {
  const ui = setup();
  ui.slashPopup.classList.remove('hidden');
  ui.setLocale('en');
  ui.renderLocale();
  assert.equal(ui.slashPopup.classList.contains('hidden'), true);
  assert.equal(ui.context.slashFillOpen, false);
});

test('자리표시자 폼에서 IME 조합 중 Escape를 눌러도 폼이 닫히지 않고, 일반 Escape만 폼을 닫는다', () => {
  const ui = setup();
  ui.openSlashFill({ command: '/tpl', prompt: '{{도시}} 날씨 알려줘' }, { start: 0, end: 4 });
  const form = ui.slashPopupList.children[0];
  const city = findOne(form, (element) => element.dataset.slot === '도시');
  city.value = '서';

  let prevented = false;
  form.onkeydown({
    key: 'Escape',
    isComposing: true,
    preventDefault() { prevented = true; },
  });
  assert.equal(prevented, false);
  assert.equal(ui.slashPopup.classList.contains('hidden'), false);
  assert.equal(ui.context.slashFillOpen, true);
  assert.equal(city.value, '서');

  form.onkeydown({
    key: 'Escape',
    isComposing: false,
    keyCode: 229,
    preventDefault() { prevented = true; },
  });
  assert.equal(prevented, false);
  assert.equal(ui.slashPopup.classList.contains('hidden'), false);
  assert.equal(ui.context.slashFillOpen, true);
  assert.equal(city.value, '서');

  form.onkeydown({
    key: 'Escape',
    isComposing: false,
    keyCode: 27,
    preventDefault() { prevented = true; },
  });
  assert.equal(prevented, true);
  assert.equal(ui.slashPopup.classList.contains('hidden'), true);
  assert.equal(ui.context.slashFillOpen, false);
  assert.equal(ui.doc.activeElement, ui.promptInput);
});

test('언어 또는 제출 키 설정을 바꾸면 제출 버튼과 대기열을 다시 렌더링한다', () => {
  const ui = setup();
  assert.equal(ui.submitControlRenders(), 0);
  ui.setLocale('en');
  ui.renderLocale();
  assert.equal(ui.submitControlRenders(), 1);
  ui.applySendKey('mod-enter');
  assert.equal(ui.context.sendKey, 'mod-enter');
  assert.equal(ui.submitControlRenders(), 2);
  ui.applySendKey('enter');
  assert.equal(ui.context.sendKey, 'enter');
  assert.equal(ui.submitControlRenders(), 3);
});
