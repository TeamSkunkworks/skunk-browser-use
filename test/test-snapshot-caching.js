import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import * as domSnapshot from '../extension/agent/snapshot/dom-snapshot.js';
import { interactionScopeSource } from '../extension/agent/snapshot/interaction-scope.js';

const { ancestorClippingHelpersSource, clearAgyRefs, composePageText, getSnapshotScript } = domSnapshot;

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
      if (selector.includes('button') && selector.includes('input')) {
        return elements.filter((el) => el.tagName === 'BUTTON' || el.tagName === 'INPUT');
      }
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

test('createAncestorClipping caches ownClipOf across 500 siblings and invalidates newly collapsed panels', () => {
  const ctx = vm.createContext({});
  vm.runInContext(ancestorClippingHelpersSource(), ctx);

  let containerStyleCalls = 0;
  let containerRectCalls = 0;
  const containerLayoutReads = {
    offsetWidth: 0,
    offsetHeight: 0,
    clientLeft: 0,
    clientTop: 0,
    clientWidth: 0,
    clientHeight: 0,
  };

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
    get offsetWidth() { containerLayoutReads.offsetWidth += 1; return 300; },
    get offsetHeight() { containerLayoutReads.offsetHeight += 1; return 200; },
    get clientLeft() { containerLayoutReads.clientLeft += 1; return 0; },
    get clientTop() { containerLayoutReads.clientTop += 1; return 0; },
    get clientWidth() { containerLayoutReads.clientWidth += 1; return 300; },
    get clientHeight() { containerLayoutReads.clientHeight += 1; return 200; },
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

  const expectedContainerStyleCalls = {
    ancestorClipOf: 1,
    ownClipOf: 1,
  };
  assert.equal(
    containerStyleCalls,
    expectedContainerStyleCalls.ancestorClipOf + expectedContainerStyleCalls.ownClipOf,
  );
  assert.equal(containerRectCalls, 1);
  assert.deepEqual(containerLayoutReads, {
    offsetWidth: 1,
    offsetHeight: 1,
    clientLeft: 1,
    clientTop: 1,
    clientWidth: 1,
    clientHeight: 1,
  });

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

  const expectedWildcardScans = {
    discoverDocRoots: 1,
    composeFrameTexts: 1,
  };
  assert.equal(env.queryCounts.get('button, input[type="submit" i], input[type="image" i]'), 1);
  assert.equal(env.getActiveElementReads(), 1);
  assert.equal(
    env.queryCounts.get('*'),
    expectedWildcardScans.discoverDocRoots + expectedWildcardScans.composeFrameTexts,
  );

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

  queries.length = 0;
  const fallbackText = composePageText(doc, { roots: [] });
  assert.equal(fallbackText, 'Modal content');

  const shadowText = createMockElement('p', { id: 'shadow-p', text: 'Shadow body text', doc });
  const shadowRoot = {
    nodeType: 11,
    childNodes: [shadowText],
    querySelectorAll: () => [],
  };
  const shadowHost = createMockElement('div', { id: 'shadow-host', doc });
  shadowHost.shadowRoot = shadowRoot;
  shadowHost.childNodes = [];
  shadowText.parentElement = null;
  shadowText.parentNode = shadowRoot;

  let shadowBodyChildReads = 0;
  const shadowDoc = {
    nodeType: 9,
    defaultView: {
      innerWidth: 1280,
      innerHeight: 800,
      getComputedStyle: (node) => node?._style || { display: 'block', visibility: 'visible', opacity: '1' },
    },
    body: {
      nodeType: 1,
      tagName: 'BODY',
      _style: { display: 'block', visibility: 'visible', opacity: '1' },
      matches: () => false,
      get childNodes() {
        shadowBodyChildReads += 1;
        return [shadowHost];
      },
    },
    querySelectorAll: () => [],
  };
  shadowHost.ownerDocument = shadowDoc;
  shadowHost.parentElement = shadowDoc.body;
  shadowHost.parentNode = shadowDoc.body;
  shadowText.ownerDocument = shadowDoc;

  const shadowComposed = composePageText(shadowDoc, { roots: [shadowDoc, shadowRoot] });
  const readsWithKnownRoots = shadowBodyChildReads;
  shadowBodyChildReads = 0;
  const shadowComposedWithoutRoots = composePageText(shadowDoc);
  const readsWithoutKnownRoots = shadowBodyChildReads;
  assert.equal(shadowComposed, 'Shadow body text');
  assert.equal(shadowComposedWithoutRoots, 'Shadow body text');
  assert.ok(readsWithKnownRoots < readsWithoutKnownRoots);
});

test('interactionScope detects open popovers via :popover-open and falls back to [popover] when unsupported', () => {
  const createPopoverEnv = ({ failPopoverOpenSelector = false } = {}) => {
    const queries = [];
    const popover = createMockElement('div', {
      id: 'menu-popover',
      attrs: { popover: '', 'data-popover-open': '1' },
      rect: { x: 0, y: 0, left: 0, top: 0, right: 300, bottom: 200, width: 300, height: 200 },
    });
    const popoverButton = createMockElement('button', {
      id: 'popover-btn',
      text: 'Inside Popover',
      parent: popover,
      rect: { x: 20, y: 20, left: 20, top: 20, right: 120, bottom: 50, width: 100, height: 30 },
    });
    const backgroundButton = createMockElement('button', {
      id: 'bg-popover-btn',
      text: 'Behind Popover',
      rect: { x: 20, y: 20, left: 20, top: 20, right: 120, bottom: 50, width: 100, height: 30 },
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
        childNodes: [backgroundButton, popover],
      },
      elementFromPoint: () => popover,
      querySelectorAll(selector) {
        queries.push(selector);
        if (failPopoverOpenSelector && selector.includes(':popover-open')) {
          throw new SyntaxError('Unsupported selector :popover-open');
        }
        if (selector.includes(':popover-open') || selector.includes('[popover]')) {
          return [popover];
        }
        return [];
      },
    };
    popover.ownerDocument = doc;
    popover.parentElement = doc.body;
    popover.parentNode = doc.body;
    popoverButton.ownerDocument = doc;
    popoverButton.parentElement = popover;
    popoverButton.parentNode = popover;
    backgroundButton.ownerDocument = doc;
    backgroundButton.parentElement = doc.body;
    backgroundButton.parentNode = doc.body;

    return { doc, queries, popoverButton, backgroundButton };
  };

  const createInteractionScope = vm.runInNewContext(interactionScopeSource(), {});

  const modern = createPopoverEnv();
  const modernBlockedBy = createInteractionScope({ rootsOf: () => [modern.doc] });
  assert.equal(modernBlockedBy(modern.backgroundButton), 'modal');
  assert.equal(modernBlockedBy(modern.popoverButton), '');
  assert.deepEqual(modern.queries, ['dialog, [aria-modal="true"], :popover-open']);

  const legacy = createPopoverEnv({ failPopoverOpenSelector: true });
  const legacyBlockedBy = createInteractionScope({ rootsOf: () => [legacy.doc] });
  assert.equal(legacyBlockedBy(legacy.backgroundButton), 'modal');
  assert.equal(legacyBlockedBy(legacy.popoverButton), '');
  assert.deepEqual(legacy.queries, [
    'dialog, [aria-modal="true"], :popover-open',
    'dialog, [aria-modal="true"], [popover]',
  ]);
});

test('inPageSnapshot clearAgyRefs cleans stale refs across closed details iframes and shadow-root iframes', () => {
  function createSubRoot({ nodeType, url = '', elements = [], frames = [], hosts = [], refCounterValue = null }) {
    const win = nodeType === 9
      ? {
          innerWidth: 400,
          innerHeight: 300,
          location: { href: url, origin: 'https://example.test' },
          getComputedStyle: (node) => node?._style || { display: 'block', visibility: 'visible', opacity: '1', position: 'static', overflow: 'visible', overflowX: 'visible', overflowY: 'visible', contain: 'none' },
        }
      : null;
    if (win && refCounterValue !== null) {
      win[Symbol.for('agy.refCounter')] = refCounterValue;
    }
    const allNodes = [...hosts, ...frames, ...elements];
    const root = {
      nodeType,
      URL: url,
      title: '',
      contentType: 'text/html',
      visibilityState: 'visible',
      designMode: 'off',
      defaultView: win,
      documentElement: null,
      body: null,
      scrollingElement: null,
      activeElement: null,
      childNodes: allNodes,
      getElementById: (id) => allNodes.find((el) => el.id === id) || null,
      querySelector: () => null,
      querySelectorAll(selector) {
        if (selector === '*') return allNodes;
        if (selector === 'iframe, frame') return frames;
        if (selector === '[data-agy-ref],[data-agy-found]') {
          return elements.filter((el) => el.hasAttribute('data-agy-ref') || el.hasAttribute('data-agy-found'));
        }
        if (selector.includes('button') && selector.includes('input')) {
          return elements.filter((el) => el.tagName === 'BUTTON' || el.tagName === 'INPUT');
        }
        return [];
      },
      createTreeWalker: () => ({ nextNode: () => null }),
    };
    if (nodeType === 9) {
      const html = createMockElement('html', { doc: root });
      const body = createMockElement('body', { doc: root, parent: html });
      body.childNodes = allNodes;
      root.documentElement = html;
      root.body = body;
      for (const node of allNodes) {
        node.ownerDocument = root;
        if (!node.parentElement) {
          node.parentElement = body;
          node.parentNode = body;
        }
      }
    }
    return root;
  }

  const hiddenNestedShadowStale = createMockElement('span', {
    id: 'hidden-iframe-shadow-stale',
    attrs: { 'data-agy-ref': '501', 'data-agy-found': '1' },
  });
  const hiddenNestedShadow = createSubRoot({
    nodeType: 11,
    elements: [hiddenNestedShadowStale],
  });
  const hiddenIframeShadowHost = createMockElement('div', { id: 'hidden-iframe-shadow-host' });
  hiddenIframeShadowHost.shadowRoot = hiddenNestedShadow;

  const hiddenIframeStale = createMockElement('span', {
    id: 'hidden-iframe-stale',
    attrs: { 'data-agy-ref': '500', 'data-agy-found': '1' },
  });
  const hiddenIframeDoc = createSubRoot({
    nodeType: 9,
    url: 'https://example.test/hidden-frame',
    elements: [hiddenIframeStale],
    hosts: [hiddenIframeShadowHost],
    refCounterValue: 777,
  });
  hiddenNestedShadowStale.ownerDocument = hiddenIframeDoc;
  hiddenNestedShadowStale.parentNode = hiddenNestedShadow;

  const closedDetails = createMockElement('details', { id: 'closed-details' });
  closedDetails.open = false;
  const hiddenIframe = createMockElement('iframe', {
    id: 'closed-details-iframe',
    parent: closedDetails,
    rect: { x: 0, y: 0, left: 0, top: 0, right: 200, bottom: 100, width: 200, height: 100 },
  });
  hiddenIframe.contentDocument = hiddenIframeDoc;

  const shadowIframeButton = createMockElement('button', {
    id: 'shadow-iframe-btn',
    text: 'Frame Action',
    attrs: { 'data-agy-ref': '2', 'data-agy-found': '1' },
    rect: { x: 15, y: 15, left: 15, top: 15, right: 115, bottom: 45, width: 100, height: 30 },
  });
  const shadowIframeStale = createMockElement('span', {
    id: 'shadow-iframe-stale',
    attrs: { 'data-agy-ref': '600', 'data-agy-found': '1' },
  });
  const shadowIframeDoc = createSubRoot({
    nodeType: 9,
    url: 'https://example.test/shadow-frame',
    elements: [shadowIframeButton, shadowIframeStale],
  });
  const shadowIframe = createMockElement('iframe', {
    id: 'shadow-iframe',
    rect: { x: 20, y: 20, left: 20, top: 20, right: 320, bottom: 220, width: 300, height: 200 },
  });
  shadowIframe.contentDocument = shadowIframeDoc;

  const shadowStale = createMockElement('span', {
    id: 'shadow-stale',
    attrs: { 'data-agy-ref': '601', 'data-agy-found': '1' },
  });
  const mainShadow = createSubRoot({
    nodeType: 11,
    elements: [shadowStale],
    frames: [shadowIframe],
  });
  const mainShadowHost = createMockElement('div', { id: 'main-shadow-host' });
  mainShadowHost.shadowRoot = mainShadow;

  const mainButton = createMockElement('button', {
    id: 'main-btn',
    text: 'Main Action',
    attrs: { 'data-agy-ref': '1' },
  });
  const mainStale = createMockElement('span', {
    id: 'main-stale',
    attrs: { 'data-agy-ref': '700', 'data-agy-found': '1' },
  });

  const env = createMockSnapshotEnv({
    elements: [mainButton, mainStale, closedDetails, hiddenIframe, mainShadowHost],
    extraQueryNodes: {
      'iframe, frame': [hiddenIframe],
    },
  });
  shadowStale.ownerDocument = env.doc;
  shadowStale.parentNode = mainShadow;
  shadowIframe.ownerDocument = env.doc;
  shadowIframe.parentNode = mainShadow;
  closedDetails.parentElement = env.doc.body;
  closedDetails.parentNode = env.doc.body;
  hiddenIframe.parentElement = closedDetails;
  hiddenIframe.parentNode = closedDetails;

  const sandbox = vm.createContext({
    window: env.win,
    document: env.doc,
    URL,
    getComputedStyle: env.win.getComputedStyle,
  });

  const snapshot = vm.runInContext(getSnapshotScript(), sandbox);
  assert.equal(snapshot.interactiveElements.length, 2);
  assert.equal(snapshot.interactiveElements[0].id, 'main-btn');
  assert.equal(snapshot.interactiveElements[1].id, 'shadow-iframe-btn');
  assert.equal(snapshot.interactiveElements[1].found, true);

  for (const stale of [mainStale, shadowStale, shadowIframeStale, hiddenIframeStale, hiddenNestedShadowStale]) {
    assert.equal(stale.getAttribute('data-agy-ref'), null, `expected stale ref cleared on ${stale.id}`);
    assert.equal(stale.getAttribute('data-agy-found'), null, `expected stale found cleared on ${stale.id}`);
  }
  assert.equal(shadowIframeButton.getAttribute('data-agy-ref'), '2');
  assert.equal(shadowIframeButton.getAttribute('data-agy-found'), null);
  assert.equal(hiddenIframeDoc.defaultView[Symbol.for('agy.refCounter')], undefined);

  hiddenIframeStale.setAttribute('data-agy-ref', '800');
  hiddenIframeStale.setAttribute('data-agy-found', '1');
  shadowIframeStale.setAttribute('data-agy-ref', '801');
  shadowIframeStale.setAttribute('data-agy-found', '1');
  const stableSnapshot = vm.runInContext(getSnapshotScript({ stableRefs: true, refBase: 1000, refBases: [1000] }), sandbox);
  assert.equal(stableSnapshot.interactiveElements.length, 2);
  assert.equal(hiddenIframeStale.getAttribute('data-agy-ref'), null);
  assert.equal(hiddenIframeStale.getAttribute('data-agy-found'), null);
  assert.equal(shadowIframeStale.getAttribute('data-agy-ref'), null);
  assert.equal(shadowIframeStale.getAttribute('data-agy-found'), null);

  mainStale.setAttribute('data-agy-ref', '900');
  mainStale.setAttribute('data-agy-found', '1');
  clearAgyRefs(env.doc, undefined, []);
  assert.equal(mainStale.getAttribute('data-agy-ref'), null);
  assert.equal(mainStale.getAttribute('data-agy-found'), null);
});

test('dom-snapshot.js export surface excludes removed unused exports', () => {
  assert.deepEqual(Object.keys(domSnapshot).sort(), [
    'CLIPPED_ELEMENTS_NOTE',
    'COLLAPSED_ELEMENTS_NOTE',
    'CONTEXT_ROW_TEXT_LIMIT',
    'CUSTOM_GRID_ROLES',
    'CUSTOM_INTERACTIVE_ROLES',
    'FRAME_TEXT_LIMIT',
    'INTERACTIVE_QUERY',
    'MAX_FRAME_PROBES',
    'MAX_FRAME_TEXTS',
    'PDF_VIEWER_NOTE',
    'SECRET_INPUT_ATTRIBUTE',
    'SRCDOC_FRAME_LABEL',
    'ancestorClippingHelpersSource',
    'areaLayoutHelpersSource',
    'clearAgyRefs',
    'collectCustomElements',
    'composePageText',
    'composePageTextSource',
    'controlCheckedState',
    'controlDisabled',
    'customRoleCountExpression',
    'customRolePagePrelude',
    'describedCustomRole',
    'escapeObservationText',
    'formatObservationEntries',
    'formatObservationLine',
    'formatObservationLines',
    'formatUnreadFrameLabels',
    'frameLabelHelpersSource',
    'frameTextBlock',
    'freezeSnapshotTree',
    'getFrameContextScript',
    'getSnapshotScript',
    'iconAltTextOf',
    'isNonEmptyFrameDoc',
    'isObservationEntry',
    'labelHelpersSource',
    'maskSensitivePlainText',
    'maskSensitiveText',
    'observationEntries',
    'pageModalHelpersSource',
    'redactFrameLabel',
    'redactSensitiveBodyText',
    'secretFieldIdentity',
    'sensitiveFieldFlags',
    'sensitiveValueFlags',
    'uncheckedBlankFramesNote',
    'unreadFramesNote',
    'viewportGapOf',
  ]);
});
