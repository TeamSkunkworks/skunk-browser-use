import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { ancestorClippingHelpersSource, composePageText, getSnapshotScript } from '../extension/agent/snapshot/dom-snapshot.js';
import { interactionScopeSource } from '../extension/agent/snapshot/interaction-scope.js';

function createMockElement(tagName, { id = '', attrs = {}, text = '', rect = null, style = null, form = null, parent = null, doc = null, onRead = null, onWrite = null } = {}) {
  const attributes = new Map(Object.entries(attrs));
  const resolvedRect = rect || { x: 10, y: 10, left: 10, top: 10, right: 110, bottom: 40, width: 100, height: 30 };
  const resolvedStyle = style || {
    display: 'inline-block',
    visibility: 'visible',
    opacity: '1',
    position: 'static',
    overflow: 'visible',
    overflowX: 'visible',
    overflowY: 'visible',
    contain: 'none',
    clipPath: 'none',
    clip: 'auto',
    pointerEvents: 'auto',
    whiteSpace: 'normal',
  };
  const el = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    localName: tagName.toLowerCase(),
    namespaceURI: 'http://www.w3.org/1999/xhtml',
    id,
    type: attrs.type || (tagName.toLowerCase() === 'button' ? 'submit' : ''),
    value: attrs.value || '',
    textContent: text,
    innerText: text,
    childNodes: text ? [{ nodeType: 3, textContent: text, parentElement: null }] : [],
    children: [],
    parentElement: parent,
    parentNode: parent || doc,
    ownerDocument: doc,
    baseURI: 'https://example.test/page',
    form,
    disabled: Boolean(attrs.disabled),
    readOnly: false,
    required: false,
    selected: false,
    maxLength: -1,
    offsetWidth: resolvedRect.width,
    offsetHeight: resolvedRect.height,
    clientLeft: 0,
    clientTop: 0,
    clientWidth: resolvedRect.width,
    clientHeight: resolvedRect.height,
    _style: resolvedStyle,
    getAttribute(name) {
      return attributes.has(name) ? attributes.get(name) : null;
    },
    hasAttribute(name) {
      return attributes.has(name);
    },
    setAttribute(name, value) {
      onWrite?.(`setAttribute:${name}`);
      attributes.set(name, String(value));
    },
    removeAttribute(name) {
      onWrite?.(`removeAttribute:${name}`);
      attributes.delete(name);
    },
    getBoundingClientRect() {
      onRead?.('getBoundingClientRect');
      return resolvedRect;
    },
    checkVisibility() {
      onRead?.('checkVisibility');
      return true;
    },
    matches(selector) {
      if (selector === ':disabled') return Boolean(el.disabled);
      if (selector === 'dialog:modal') return el.tagName === 'DIALOG' && attributes.has('data-modal');
      if (selector === '[aria-modal="true"]') return attributes.get('aria-modal') === 'true';
      if (selector === ':popover-open') return attributes.has('data-popover-open');
      return false;
    },
    closest() {
      return null;
    },
    contains(other) {
      return other === el;
    },
    getRootNode() {
      return el.ownerDocument;
    },
    querySelectorAll() {
      return [];
    },
    querySelector() {
      return null;
    },
  };
  if (el.childNodes[0]) el.childNodes[0].parentElement = el;
  return el;
}

function createMockSnapshotEnv({ elements = [], form = null, activeEl = null, extraQueryNodes = {} } = {}) {
  const events = [];
  const queryCounts = new Map();
  let activeElementReads = 0;

  const doc = {
    nodeType: 9,
    URL: 'https://example.test/page',
    title: 'Snapshot Test',
    contentType: 'text/html',
    visibilityState: 'visible',
    designMode: 'off',
    defaultView: null,
    documentElement: null,
    body: null,
    scrollingElement: null,
    get activeElement() {
      activeElementReads += 1;
      return activeEl;
    },
    getElementById(id) {
      return elements.find((el) => el.id === id) || null;
    },
    querySelector() {
      return null;
    },
    querySelectorAll(selector) {
      queryCounts.set(selector, (queryCounts.get(selector) || 0) + 1);
      if (selector in extraQueryNodes) return extraQueryNodes[selector];
      if (selector === '*') return [doc.documentElement, doc.body, ...(form ? [form] : []), ...elements];
      if (selector === '[data-agy-ref],[data-agy-found]') {
        return elements.filter((el) => el.hasAttribute('data-agy-ref') || el.hasAttribute('data-agy-found'));
      }
      if (selector === 'button, input[type="submit" i], input[type="image" i]') {
        return elements.filter((el) => el.tagName === 'BUTTON' || (el.tagName === 'INPUT' && ['submit', 'image'].includes(el.type)));
      }
      if (selector.includes('button') && selector.includes('input')) return elements;
      return [];
    },
    createTreeWalker() {
      return { nextNode: () => null };
    },
  };

  const html = createMockElement('html', {
    doc,
    style: { display: 'block', visibility: 'visible', opacity: '1', position: 'static', overflow: 'visible', overflowX: 'visible', overflowY: 'visible', contain: 'none' },
  });
  const body = createMockElement('body', {
    doc,
    parent: html,
    style: { display: 'block', visibility: 'visible', opacity: '1', position: 'static', overflow: 'visible', overflowX: 'visible', overflowY: 'visible', contain: 'none' },
  });
  body.childNodes = elements;
  doc.documentElement = html;
  doc.body = body;
  doc.scrollingElement = {
    get scrollTop() {
      events.push({ kind: 'read', op: 'scrollTop' });
      return 42;
    },
  };

  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    scrollY: 0,
    location: { href: 'https://example.test/page', origin: 'https://example.test' },
    getComputedStyle(node) {
      events.push({ kind: 'read', op: 'getComputedStyle' });
      return node?._style || body._style;
    },
  };
  doc.defaultView = win;

  for (const el of elements) {
    el.ownerDocument = doc;
    if (!el.parentElement) {
      el.parentElement = form || body;
      el.parentNode = form || body;
    }
  }
  if (form) {
    form.ownerDocument = doc;
    form.parentElement = body;
    form.parentNode = body;
  }

  return {
    doc,
    win,
    events,
    queryCounts,
    getActiveElementReads: () => activeElementReads,
    recordRead: (op) => events.push({ kind: 'read', op }),
    recordWrite: (op) => events.push({ kind: 'write', op }),
  };
}

test('createAncestorClipping caches styleOf and ownClipOf across 500 siblings and invalidates newly collapsed panels', () => {
  const ctx = vm.createContext({});
  vm.runInContext(ancestorClippingHelpersSource(), ctx);

  let containerStyleCalls = 0;
  let containerRectCalls = 0;
  let containerLayoutReads = 0;

  const doc = { documentElement: null, body: null, scrollingElement: null };
  const html = { tagName: 'HTML', ownerDocument: doc, parentElement: null, parentNode: doc };
  const body = { tagName: 'BODY', ownerDocument: doc, parentElement: html, parentNode: html };
  doc.documentElement = html;
  doc.body = body;
  doc.scrollingElement = html;

  const container = {
    tagName: 'DIV',
    id: 'scroll-panel',
    ownerDocument: doc,
    parentElement: body,
    parentNode: body,
    getBoundingClientRect() {
      containerRectCalls += 1;
      return { left: 10, top: 20, right: 310, bottom: 220, width: 300, height: 200 };
    },
    get offsetWidth() { containerLayoutReads += 1; return 300; },
    get offsetHeight() { containerLayoutReads += 1; return 200; },
    get clientLeft() { containerLayoutReads += 1; return 0; },
    get clientTop() { containerLayoutReads += 1; return 0; },
    get clientWidth() { containerLayoutReads += 1; return 300; },
    get clientHeight() { containerLayoutReads += 1; return 200; },
  };

  const siblings = Array.from({ length: 500 }, (_, i) => ({
    tagName: 'BUTTON',
    id: `btn-${i}`,
    ownerDocument: doc,
    parentElement: container,
    parentNode: container,
  }));

  const styles = new Map([
    [html, { display: 'block', position: 'static', overflow: 'visible', overflowX: 'visible', overflowY: 'visible', contain: 'none' }],
    [body, { display: 'block', position: 'static', overflow: 'visible', overflowX: 'visible', overflowY: 'visible', contain: 'none' }],
    [container, { display: 'block', position: 'relative', overflow: 'auto', overflowX: 'auto', overflowY: 'auto', contain: 'none' }],
  ]);
  const btnStyle = { display: 'inline-block', position: 'static', overflow: 'visible', overflowX: 'visible', overflowY: 'visible', contain: 'none' };

  const styleOf = (el) => {
    if (el === container) containerStyleCalls += 1;
    return styles.get(el) || btnStyle;
  };

  const { ancestorClipOf, registerCollapsedPanels } = ctx.createAncestorClipping(styleOf);
  for (const btn of siblings) {
    const clip = ancestorClipOf(btn);
    assert.equal(clip.left, 10);
    assert.equal(clip.right, 310);
    assert.equal(clip.top, 20);
    assert.equal(clip.bottom, 220);
    assert.equal(clip.collapsed, false);
  }

  assert.equal(containerStyleCalls, 1);
  assert.equal(containerRectCalls, 1);
  assert.equal(containerLayoutReads, 6);

  const mockRoot = {
    querySelectorAll: (selector) => selector === '[aria-expanded="false"][aria-controls]'
      ? [{ getAttribute: () => 'scroll-panel' }]
      : [],
    getElementById: (id) => (id === 'scroll-panel' ? container : null),
  };
  registerCollapsedPanels(mockRoot);

  const updatedClip = ancestorClipOf(siblings[0]);
  assert.equal(updatedClip.collapsed, true);
});

test('inPageSnapshot performs all layout reads before DOM attribute writes and preserves STABLE_REFS early return', () => {
  const events = [];
  const onRead = (op) => events.push({ kind: 'read', op });
  const onWrite = (op) => events.push({ kind: 'write', op });

  const btn1 = createMockElement('button', {
    id: 'btn1',
    text: 'Save',
    attrs: { 'data-agy-found': '1', 'data-agy-ref': '99' },
    onRead,
    onWrite,
  });
  const btn2 = createMockElement('button', {
    id: 'btn2',
    text: 'Cancel',
    attrs: { 'data-agy-ref': '100' },
    onRead,
    onWrite,
  });

  const env = createMockSnapshotEnv({ elements: [btn1, btn2], activeEl: btn1 });
  const sharedEvents = events;
  const origGetStyle = env.win.getComputedStyle;
  env.win.getComputedStyle = (node) => {
    sharedEvents.push({ kind: 'read', op: 'getComputedStyle' });
    return origGetStyle(node);
  };
  env.doc.scrollingElement = {
    get scrollTop() {
      sharedEvents.push({ kind: 'read', op: 'scrollTop' });
      return 12;
    },
  };

  const sandbox = vm.createContext({
    window: env.win,
    document: env.doc,
    URL,
    getComputedStyle: env.win.getComputedStyle,
  });
  const snapshot = vm.runInContext(getSnapshotScript(), sandbox);

  const lastReadIndex = sharedEvents.findLastIndex((entry) => entry.kind === 'read');
  const firstWriteIndex = sharedEvents.findIndex((entry) => entry.kind === 'write');
  assert.ok(lastReadIndex >= 0, 'expected layout/style reads');
  assert.ok(firstWriteIndex > lastReadIndex, `expected all reads (${lastReadIndex}) before first write (${firstWriteIndex})`);

  assert.equal(snapshot.interactiveElements.length, 2);
  assert.equal(snapshot.interactiveElements[0].found, true);
  assert.equal(snapshot.interactiveElements[0].ref, 1);
  assert.equal(snapshot.interactiveElements[1].ref, 2);
  assert.equal(btn1.getAttribute('data-agy-ref'), '1');
  assert.equal(btn1.getAttribute('data-agy-found'), null);

  sharedEvents.length = 0;
  const counterKey = Symbol.for('agy.refCounter');
  env.win[counterKey] = 1999;
  const retryResult = vm.runInContext(getSnapshotScript({ stableRefs: true, refBase: 1000, refBases: [1000] }), sandbox);
  assert.deepEqual({ ...retryResult }, { refBlocksRequired: 2 });
  assert.equal(sharedEvents.filter((entry) => entry.kind === 'write').length, 0);
  assert.equal(env.win[counterKey], 1999);
});

test('inPageSnapshot caches enterFormActionOf per form and deepActiveElement per document, and reuses discovered roots', () => {
  const form = createMockElement('form', {
    id: 'checkout-form',
    attrs: { action: '/submit' },
  });
  const submitBtn = createMockElement('button', {
    id: 'submit-btn',
    text: 'Submit',
    attrs: { type: 'submit', formaction: '/custom-submit' },
    form,
  });
  const inputs = Array.from({ length: 8 }, (_, index) => createMockElement('input', {
    id: `field-${index}`,
    attrs: { type: 'text', name: `field_${index}` },
    form,
  }));

  const env = createMockSnapshotEnv({
    elements: [...inputs, submitBtn],
    form,
    activeEl: inputs[2],
  });

  const sandbox = vm.createContext({
    window: env.win,
    document: env.doc,
    URL,
    getComputedStyle: env.win.getComputedStyle,
  });
  const snapshot = vm.runInContext(getSnapshotScript(), sandbox);

  assert.equal(env.queryCounts.get('button, input[type="submit" i], input[type="image" i]'), 1);
  assert.equal(env.getActiveElementReads(), 1);
  assert.equal(env.queryCounts.get('*'), 2);

  for (let i = 0; i < inputs.length; i += 1) {
    assert.equal(snapshot.interactiveElements[i].enterFormAction, 'https://example.test/custom-submit');
  }
  assert.match(snapshot.interactiveElements[2].state, /\bfocused\b/);
  assert.doesNotMatch(snapshot.interactiveElements[0].state, /\bfocused\b/);
});

test('interactionScope modalsOf avoids wildcard scans and composePageText reuses provided roots', () => {
  const queries = [];
  let bodyChildReads = 0;

  const dialog = createMockElement('dialog', {
    id: 'modal-1',
    attrs: { 'data-modal': '1' },
    text: 'Modal content',
  });
  const button = createMockElement('button', {
    id: 'bg-btn',
    text: 'Background',
  });

  const doc = {
    nodeType: 9,
    defaultView: {
      innerWidth: 1280,
      innerHeight: 800,
      getComputedStyle: (node) => node._style,
    },
    body: {
      nodeType: 1,
      tagName: 'BODY',
      _style: { display: 'block', visibility: 'visible', opacity: '1' },
      get childNodes() {
        bodyChildReads += 1;
        return [button];
      },
    },
    querySelectorAll(selector) {
      queries.push(selector);
      if (selector.includes('dialog')) return [dialog];
      return [];
    },
  };
  dialog.ownerDocument = doc;
  dialog.parentElement = doc.body;
  dialog.parentNode = doc.body;
  button.ownerDocument = doc;
  button.parentElement = doc.body;
  button.parentNode = doc.body;

  const createInteractionScope = vm.runInNewContext(interactionScopeSource(), {});
  const blockedBy = createInteractionScope({ rootsOf: () => [doc] });
  assert.equal(blockedBy(button), 'modal');
  assert.equal(queries.filter((selector) => selector === '*').length, 0);

  queries.length = 0;
  bodyChildReads = 0;
  const text = composePageText(doc, { roots: [doc] });
  assert.equal(text, 'Modal content');
  assert.equal(queries.filter((selector) => selector === '*').length, 0);
  assert.equal(bodyChildReads, 1);
});
