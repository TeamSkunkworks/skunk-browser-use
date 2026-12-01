import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { slashQuery } from '../extension/slash-query.js';

const source = readFileSync(new URL('../extension/sidepanel.js', import.meta.url), 'utf8');
function makeElement(id) {
  const attributes = new Map();
  const classes = new Set(['hidden']);
  const children = [];
  return {
    id,
    attributes,
    setAttribute: (name, value) => attributes.set(name, value),
    getAttribute: (name) => attributes.get(name) ?? null,
    removeAttribute: (name) => attributes.delete(name),
    classList: {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
      toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
    },
    appendChild: (child) => children.push(child),
    get firstElementChild() { return children[0]; },
    set innerHTML(value) { if (!value) children.length = 0; },
    querySelectorAll: () => children,
    scrollIntoView() {},
  };
}

function setup({ sendKey = 'enter', isMac = false } = {}) {
  const promptCombobox = makeElement('promptCombobox');
  const promptInput = makeElement('promptInput');
  const slashPopup = makeElement('slashPopup');
  const slashPopupList = makeElement('slashPopupList');
  const announcements = [];
  const slashPopupStatus = {
    ...makeElement('slashPopupStatus'),
    set textContent(text) { announcements.push(text); },
    get textContent() { return announcements.at(-1); },
  };
  const submitted = [];
  const selected = [];
  const pending = new Map();
  const names = [
    'handlePromptInput', 'renderSlashPopup', 'selectSlashItem', 'updateSlashSelection',
    'hideSlashPopup', 'resetSlashPopup', 'setSlashListStatus', 'restoreSlashPopupChrome', 'handlePromptKeydown',
  ];
  const functions = names.map((name) => source.match(new RegExp(`^(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?^\\}`, 'm'))[0]);
  const { handlePromptInput, handlePromptKeydown } = runInNewContext(`
    let slashSearchSeq = 0, slashSelectedIndex = -1, slashCurrentItems = [], slashCurrentQuery = null;
    ${functions.join('\n')}
    ({ handlePromptInput, handlePromptKeydown });
  `, {
    sendKey, isMac, promptCombobox, promptInput, slashPopup, slashPopupList, slashPopupStatus, slashQuery,
    slashPopupLabel: makeElement('slashPopupLabel'),
    slashPopupHints: makeElement('slashPopupHints'),
    slashFillOpen: false,
    composerShortcut: null,
    runActive: false,
    currentAgentLoop: null,
    resizePromptInput() {},
    maybePrepareSession() {},
    document: { createElement: () => makeElement() },
    escapeHtml: String,
    t: (key) => key,
    scheduler: { searchShortcuts: (query) => new Promise((resolve) => pending.set(query, resolve)) },
    parseShortcutTemplate: () => ({ slots: [] }),
    insertSlashPrompt: (text) => selected.push(text),
    handleUserSubmit: () => submitted.push(promptInput.value),
  });
  return {
    promptCombobox, promptInput, slashPopup, slashPopupList, slashPopupStatus, announcements, submitted, selected,
    input(value) {
      promptInput.value = value;
      promptInput.selectionStart = value.length;
      return handlePromptInput();
    },
    resolve(query, ...prompts) {
      pending.get(query)(prompts.map((prompt) => ({ command: query, title: prompt, prompt })));
    },
    key(key, modifiers) {
      let prevented = false;
      handlePromptKeydown({ key, ...modifiers, preventDefault() { prevented = true; } });
      return prevented;
    },
  };
}

for (const isMac of [false, true]) {
  test(`${isMac ? 'Cmd' : 'Ctrl'}+Enter sends the typed goal with slash suggestions open; Enter selects the suggestion`, async () => {
    const ui = setup({ isMac, sendKey: 'mod-enter' });
    const search = ui.input('/da');
    ui.resolve('/da', 'Daily report');
    await search;

    assert.equal(ui.key('Enter', { ctrlKey: !isMac, metaKey: isMac }), true);
    assert.deepEqual(ui.submitted, ['/da']);
    assert.deepEqual(ui.selected, []);
    assert.equal(ui.key('Enter'), true);
    assert.deepEqual(ui.selected, ['Daily report']);
  });
}

test('Korean IME keys and modified keys do not select, dismiss, navigate, or submit', async () => {
  const ui = setup();
  const search = ui.input('/한');
  ui.resolve('/한', '첫 번째', '두 번째');
  await search;
  for (const [key, modifiers] of [
    ['Enter', { isComposing: true }],
    ['Enter', { keyCode: 229 }],
    ['Escape', { isComposing: true }],
    ['ArrowDown', { isComposing: true }],
    ['Enter', { shiftKey: true }],
    ['Tab', { shiftKey: true }],
    ['Enter', { altKey: true }],
    ['ArrowDown', { ctrlKey: true }],
  ]) {
    assert.equal(ui.key(key, modifiers), false, key);
  }
  assert.deepEqual(ui.submitted, []);
  assert.equal(ui.key('Tab'), true);
  assert.deepEqual(ui.selected, ['첫 번째']);
});

test('only the current query can be selected, and Escape cancels pending results', async () => {
  const ui = setup();
  const first = ui.input('/가');
  ui.resolve('/가', 'Old');
  await first;
  const oldOption = ui.slashPopupList.firstElementChild;
  const middle = ui.input('/나');
  const latest = ui.input('/다');
  assert.equal(ui.slashPopup.classList.contains('hidden'), true);
  assert.equal(ui.promptInput.attributes.has('aria-activedescendant'), false);
  assert.equal(ui.key('Tab'), false);
  oldOption.onclick();
  assert.deepEqual(ui.selected, []);

  ui.resolve('/다', 'Latest');
  await latest;
  ui.resolve('/나', 'Late');
  await middle;
  assert.equal(ui.key('Enter'), true);
  assert.deepEqual(ui.selected, ['Latest']);

  const cancelled = ui.input('/라');
  assert.equal(ui.key('Escape'), true);
  ui.resolve('/라', 'Cancelled');
  await cancelled;
  assert.equal(ui.slashPopup.classList.contains('hidden'), true);
  assert.equal(ui.key('Tab'), false);
});

test('the input points to the visible list and follows its active option until dismissal', async () => {
  const ui = setup();
  const search = ui.input('/a');
  ui.resolve('/a', 'First', 'Second');
  await search;
  const [first, second] = ui.slashPopupList.querySelectorAll();
  assert.equal(ui.promptCombobox.attributes.get('aria-expanded'), 'true');
  assert.equal(ui.promptCombobox.attributes.get('aria-controls'), ui.slashPopupList.id);
  assert.equal(ui.promptInput.attributes.get('aria-controls'), ui.slashPopupList.id);
  assert.equal(ui.slashPopupStatus.textContent, 'slash.listOpened');
  assert.equal(ui.promptInput.attributes.get('aria-activedescendant'), first.id);
  assert.equal(ui.key('ArrowDown'), true);
  assert.equal(ui.promptInput.attributes.get('aria-activedescendant'), second.id);
  assert.equal(first.attributes.get('aria-selected'), 'false');
  assert.equal(second.attributes.get('aria-selected'), 'true');
  assert.equal(ui.key('Escape'), true);
  assert.equal(ui.promptCombobox.attributes.get('aria-expanded'), 'false');
  assert.equal(ui.promptCombobox.attributes.has('aria-controls'), false);
  assert.equal(ui.promptInput.attributes.has('aria-activedescendant'), false);
  assert.equal(ui.promptInput.attributes.has('aria-controls'), false);
  assert.equal(ui.slashPopupStatus.textContent, 'slash.listClosed');

  const empty = ui.input('/missing');
  ui.resolve('/missing');
  await empty;
  assert.equal(ui.slashPopupStatus.textContent, 'slash.listClosed');
});

test('refining a slash search announces neither close nor reopen until the list actually closes', async () => {
  const ui = setup();
  ui.slashPopupStatus.setAttribute('data-i18n', 'slash.listClosed');
  const initial = ui.input('/a');
  ui.resolve('/a', 'First');
  await initial;

  const refined = ui.input('/ab');
  assert.equal(ui.slashPopup.classList.contains('hidden'), true);
  assert.equal(ui.promptCombobox.attributes.get('aria-expanded'), 'false');
  assert.deepEqual(ui.announcements, ['slash.listOpened']);
  ui.resolve('/ab', 'Refined');
  await refined;
  assert.equal(ui.slashPopup.classList.contains('hidden'), false);
  assert.equal(ui.promptCombobox.attributes.get('aria-expanded'), 'true');
  assert.deepEqual(ui.announcements, ['slash.listOpened']);

  const empty = ui.input('/abc');
  assert.deepEqual(ui.announcements, ['slash.listOpened']);
  ui.resolve('/abc');
  await empty;
  assert.equal(ui.slashPopup.classList.contains('hidden'), true);
  assert.equal(ui.promptCombobox.attributes.get('aria-expanded'), 'false');
  assert.deepEqual(ui.announcements, ['slash.listOpened', 'slash.listClosed']);
});
