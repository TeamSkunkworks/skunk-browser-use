import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { t } from '../extension/shared/i18n.js';
import { createRiskyHostSettings } from '../extension/settings/risky-host-settings.js';
import { RISKY_HOST_RULES_KEY, RISKY_HOST_RULES_MAX } from '../extension/settings/risky-host-rules.js';

class FakeElement {
  constructor(tagName) {
    this.tagName = tagName;
    this.value = '';
    this.checked = false;
    this.className = '';
    this.type = '';
    this.onclick = null;
    this.attributes = {};
    this.children = [];
    this.classes = new Set();
    this.classList = {
      toggle: (name, force) => {
        if (force) this.classes.add(name);
        else this.classes.delete(name);
      },
      contains: (name) => this.classes.has(name),
    };
    this.text = '';
  }

  get textContent() {
    return this.text;
  }

  set textContent(value) {
    this.text = String(value);
    this.children = [];
  }

  append(...nodes) {
    this.children.push(...nodes);
  }

  appendChild(node) {
    this.children.push(node);
    return node;
  }

  setAttribute(name, value) {
    this.attributes[name] = value;
  }
}

const previous = {
  chrome: globalThis.chrome,
  document: globalThis.document,
};

before(() => {
  globalThis.document = { createElement: (tagName) => new FakeElement(tagName) };
});

after(() => {
  globalThis.chrome = previous.chrome;
  globalThis.document = previous.document;
});

function installChrome(initialRules, { failSet = false } = {}) {
  const store = { [RISKY_HOST_RULES_KEY]: structuredClone(initialRules) };
  const writes = [];
  const listeners = [];
  globalThis.chrome = {
    storage: {
      local: {
        get: async (key) => ({ [key]: structuredClone(store[key]) }),
        set: async (values) => {
          if (failSet) throw new Error('quota');
          writes.push(structuredClone(values));
          Object.assign(store, structuredClone(values));
        },
      },
      onChanged: { addListener: (listener) => listeners.push(listener) },
    },
  };
  return { store, writes, listeners };
}

function buildElements() {
  return {
    list: new FakeElement('ul'),
    hostInput: new FakeElement('input'),
    modeInput: new FakeElement('select'),
    subdomainsInput: new FakeElement('input'),
    error: new FakeElement('p'),
    saveButton: new FakeElement('button'),
    cancelButton: new FakeElement('button'),
  };
}

async function submit(elements, { host, mode = 'confirm', subdomains = false }) {
  elements.hostInput.value = host;
  elements.modeInput.value = mode;
  elements.subdomainsInput.checked = subdomains;
  await elements.saveButton.onclick();
}

function rowTexts(list) {
  return list.children.map((row) => {
    const [main] = row.children;
    const [head] = main.children;
    const [hostEl, modeEl] = head.children;
    return { host: hostEl.textContent, mode: modeEl.textContent };
  });
}

function errorText(elements) {
  return elements.error.textContent;
}

function isErrorHidden(elements) {
  return elements.error.classList.contains('hidden');
}

test('saving a host stores the normalized rule, renders it, and resets the form', async () => {
  const { store } = installChrome([]);
  const elements = buildElements();
  const settings = createRiskyHostSettings({ elements });
  await settings.load();
  await submit(elements, { host: ' Shop.Example.com ', mode: 'block', subdomains: true });
  assert.deepEqual(store[RISKY_HOST_RULES_KEY], [{ host: 'shop.example.com', mode: 'block', includeSubdomains: true }]);
  assert.deepEqual(rowTexts(elements.list), [{
    host: 'shop.example.com',
    mode: `${t('riskyHost.mode.block')} · ${t('riskyHost.scopeSubdomains')}`,
  }]);
  assert.equal(elements.hostInput.value, '');
  assert.equal(elements.modeInput.value, 'confirm');
  assert.equal(elements.subdomainsInput.checked, false);
  assert.equal(isErrorHidden(elements), true);
});

test('saving the same host and scope replaces the rule, while a different scope adds a new one', async () => {
  const { store } = installChrome([]);
  const elements = buildElements();
  const settings = createRiskyHostSettings({ elements });
  await settings.load();
  await submit(elements, { host: 'shop.example.com', mode: 'allow' });
  await submit(elements, { host: 'shop.example.com', mode: 'confirm' });
  assert.deepEqual(store[RISKY_HOST_RULES_KEY], [{ host: 'shop.example.com', mode: 'confirm', includeSubdomains: false }]);
  await submit(elements, { host: 'shop.example.com', mode: 'allow', subdomains: true });
  assert.equal(store[RISKY_HOST_RULES_KEY].length, 2);
  assert.equal(elements.list.children.length, 2);
});

test('an invalid host shows the invalid-host error and writes nothing', async () => {
  const { writes } = installChrome([]);
  const elements = buildElements();
  const settings = createRiskyHostSettings({ elements });
  await settings.load();
  await submit(elements, { host: 'https://shop.example.com/cart', mode: 'block' });
  assert.equal(errorText(elements), t('riskyHost.invalidHost'));
  assert.equal(isErrorHidden(elements), false);
  assert.deepEqual(writes, []);
});

test('a new host past the maximum is refused, but an existing host can still be replaced', async () => {
  const seeded = Array.from({ length: RISKY_HOST_RULES_MAX }, (_, index) => ({ host: `h${index}.example.com`, mode: 'allow', includeSubdomains: false }));
  const { store } = installChrome(seeded);
  const elements = buildElements();
  const settings = createRiskyHostSettings({ elements });
  await settings.load();
  await submit(elements, { host: 'new.example.com', mode: 'block' });
  assert.equal(errorText(elements), t('riskyHost.limitReached', { max: RISKY_HOST_RULES_MAX }));
  assert.equal(store[RISKY_HOST_RULES_KEY].length, RISKY_HOST_RULES_MAX);
  assert.equal(store[RISKY_HOST_RULES_KEY].some((rule) => rule.host === 'new.example.com'), false);
  await submit(elements, { host: 'h5.example.com', mode: 'block' });
  assert.equal(store[RISKY_HOST_RULES_KEY].length, RISKY_HOST_RULES_MAX);
  assert.equal(store[RISKY_HOST_RULES_KEY].find((rule) => rule.host === 'h5.example.com').mode, 'block');
});

test('a failed save shows the save error', async () => {
  installChrome([], { failSet: true });
  const elements = buildElements();
  const settings = createRiskyHostSettings({ elements });
  await settings.load();
  await submit(elements, { host: 'shop.example.com', mode: 'block' });
  assert.equal(errorText(elements), t('riskyHost.saveFailed'));
});

test('delete removes only the selected rule and labels the button with its host', async () => {
  const { store } = installChrome([
    { host: 'shop.example.com', mode: 'block', includeSubdomains: false },
    { host: 'pay.example.com', mode: 'confirm', includeSubdomains: true },
  ]);
  const elements = buildElements();
  const settings = createRiskyHostSettings({ elements });
  await settings.load();
  const [firstRow] = elements.list.children;
  const deleteButton = firstRow.children[1];
  assert.equal(deleteButton.attributes['aria-label'], t('riskyHost.deleteLabel', { host: 'shop.example.com' }));
  await deleteButton.onclick();
  assert.deepEqual(store[RISKY_HOST_RULES_KEY], [{ host: 'pay.example.com', mode: 'confirm', includeSubdomains: true }]);
  assert.deepEqual(rowTexts(elements.list).map((row) => row.host), ['pay.example.com']);
});

test('load renders only stored entries that are valid rules', async () => {
  installChrome([
    { host: 'bad host', mode: 'allow' },
    { host: 'ok.example.com', mode: 'allow' },
    { host: 'x.example.com', mode: 'nope' },
  ]);
  const elements = buildElements();
  const settings = createRiskyHostSettings({ elements });
  await settings.load();
  assert.deepEqual(rowTexts(elements.list).map((row) => row.host), ['ok.example.com']);
});

test('a storage change from another window refreshes the list and other storage areas are ignored', async () => {
  const { listeners } = installChrome([]);
  const elements = buildElements();
  createRiskyHostSettings({ elements });
  const [listener] = listeners;
  listener({ [RISKY_HOST_RULES_KEY]: { newValue: [{ host: 'a.example.com', mode: 'block' }] } }, 'sync');
  assert.equal(elements.list.children.length, 0);
  listener({ [RISKY_HOST_RULES_KEY]: { newValue: [{ host: 'a.example.com', mode: 'block' }] } }, 'local');
  assert.deepEqual(rowTexts(elements.list).map((row) => row.host), ['a.example.com']);
});
