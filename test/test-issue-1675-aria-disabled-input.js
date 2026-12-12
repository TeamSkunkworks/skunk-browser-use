import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCommitValueScript, buildFocusAndSelectScript, buildFormInputScript } from '../extension/agent/page-scripts/input.js';
import { buildFindSearchScript } from '../extension/agent/page-scripts/read.js';

function makeNode({ tagName = 'INPUT', attrs = {}, parentElement = null, type = 'text', value = '' } = {}) {
  const attrMap = new Map(Object.entries(attrs));
  let focused = false;
  const node = {
    nodeType: 1,
    tagName,
    type,
    value,
    checked: false,
    disabled: false,
    readOnly: false,
    isContentEditable: false,
    style: {},
    parentElement,
    getAttribute(name) {
      return attrMap.has(name) ? attrMap.get(name) : null;
    },
    hasAttribute(name) {
      return attrMap.has(name);
    },
    matches() {
      return false;
    },
    getRootNode() {
      return doc;
    },
    scrollIntoView() {},
    focus() {
      focused = true;
      doc.activeElement = node;
    },
    select() {},
    get focused() {
      return focused;
    },
    ownerDocument: null,
  };
  const doc = {
    activeElement: null,
    defaultView: { getSelection: () => null, getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }) },
    createElement: () => ({ value: '', type: '', setAttribute() {} }),
    querySelector: () => node,
    querySelectorAll: () => [],
  };
  node.ownerDocument = doc;
  return { node, doc };
}

function runScript(script, { doc, node }) {
  const fn = new Function(
    'document',
    'window',
    'getComputedStyle',
    'requestAnimationFrame',
    `return ${script};`,
  );
  return fn(
    doc,
    { location: { href: 'https://example.com/' }, getComputedStyle: doc.defaultView.getComputedStyle },
    doc.defaultView.getComputedStyle,
    (cb) => setTimeout(cb, 0),
  );
}

test('조상 aria-disabled=true 그룹 안의 입력칸은 focus/type 준비 단계에서 not_editable로 거부된다', () => {
  const group = makeNode({ tagName: 'DIV', attrs: { 'aria-disabled': 'true' } }).node;
  const { node, doc } = makeNode({ tagName: 'INPUT', parentElement: group });
  const result = runScript(buildFocusAndSelectScript('1'), { doc, node });
  assert.deepEqual(result, { ok: false, reason: 'not_editable' });
  assert.equal(node.focused, false);
});

test('focus 핸들러가 조상에 aria-disabled=true를 설정하면 type 준비 단계에서 not_editable로 거부된다', () => {
  let disabled = false;
  const group = makeNode({ tagName: 'DIV' }).node;
  group.getAttribute = (name) => (disabled && name === 'aria-disabled' ? 'true' : null);
  const { node, doc } = makeNode({ tagName: 'INPUT', parentElement: group });
  node.focus = () => {
    disabled = true;
    doc.activeElement = node;
  };
  const result = runScript(buildFocusAndSelectScript('1'), { doc, node });
  assert.deepEqual(result, { ok: false, reason: 'not_editable' });
});

test('조상 aria-disabled=true 그룹 안의 입력칸은 직접 대입 경로에서도 not_editable로 거부된다', async () => {
  const group = makeNode({ tagName: 'DIV', attrs: { 'aria-disabled': 'true' } }).node;
  const { node, doc } = makeNode({ tagName: 'INPUT', parentElement: group, value: 'before' });
  const origInputEvent = globalThis.InputEvent;
  globalThis.InputEvent = class { constructor(type, init) { this.type = type; Object.assign(this, init); } };
  try {
    const result = await runScript(buildCommitValueScript('1', 'after'), { doc, node });
    assert.deepEqual(result, { ok: false, reason: 'not_editable' });
    assert.equal(node.value, 'before');
  } finally {
    globalThis.InputEvent = origInputEvent;
  }
});

test('직접 대입 경로에서 beforeinput 핸들러가 조상을 aria-disabled=true로 바꾸면 not_editable로 거부된다', async () => {
  let disabled = false;
  const group = makeNode({ tagName: 'DIV' }).node;
  group.getAttribute = (name) => (disabled && name === 'aria-disabled' ? 'true' : null);
  const { node, doc } = makeNode({ tagName: 'INPUT', parentElement: group, value: 'before' });
  const origDispatch = node.dispatchEvent?.bind(node);
  node.dispatchEvent = (event) => {
    if (event.type === 'beforeinput') disabled = true;
    return origDispatch ? origDispatch(event) : true;
  };
  const origInputEvent = globalThis.InputEvent;
  globalThis.InputEvent = class { constructor(type, init) { this.type = type; Object.assign(this, init); } };
  try {
    const result = await runScript(buildCommitValueScript('1', 'after'), { doc, node });
    assert.deepEqual(result, { ok: false, reason: 'not_editable' });
    assert.equal(node.value, 'before');
  } finally {
    globalThis.InputEvent = origInputEvent;
  }
});

test('조상 aria-disabled=true 그룹 안의 입력칸·select·checkbox는 form_input에서 not_editable로 거부된다', async () => {
  const group = makeNode({ tagName: 'DIV', attrs: { 'aria-disabled': 'true' } }).node;

  const input = makeNode({ tagName: 'INPUT', parentElement: group });
  assert.deepEqual(await runScript(buildFormInputScript('1', 'abc'), input), { ok: false, reason: 'not_editable' });
  assert.equal(input.node.focused, false);

  const select = makeNode({ tagName: 'SELECT', parentElement: group });
  assert.deepEqual(await runScript(buildFormInputScript('1', '', 'opt1'), select), { ok: false, reason: 'not_editable' });
  assert.equal(select.node.focused, false);

  const checkbox = makeNode({ tagName: 'INPUT', attrs: { type: 'checkbox' }, type: 'checkbox', parentElement: group });
  assert.deepEqual(await runScript(buildFormInputScript('1', '', null, true), checkbox), { ok: false, reason: 'not_editable' });
  assert.equal(checkbox.node.focused, false);
});

test('aria-disabled=true 입력칸은 focus 핸들러가 속성을 지우더라도 포커스·스크롤 전에 거부된다', async () => {
  let focusCount = 0;
  let scrollCount = 0;
  const { node, doc } = makeNode({ tagName: 'INPUT', attrs: { 'aria-disabled': 'true' } });
  const baseGetAttribute = node.getAttribute.bind(node);
  let removed = false;
  node.getAttribute = (name) => (removed && name === 'aria-disabled' ? null : baseGetAttribute(name));
  node.scrollIntoView = () => {
    scrollCount += 1;
  };
  node.focus = () => {
    focusCount += 1;
    removed = true;
    doc.activeElement = node;
  };

  const result = await runScript(buildFormInputScript('1', 'abc'), { doc, node });
  assert.deepEqual(result, { ok: false, reason: 'not_editable' });
  assert.equal(focusCount, 0);
  assert.equal(scrollCount, 0);
  assert.equal(node.focused, false);
});

test('안쪽 aria-disabled=false가 바깥 그룹 aria-disabled=true보다 우선한다', async () => {
  const outer = makeNode({ tagName: 'DIV', attrs: { 'aria-disabled': 'true' } }).node;
  const inner = makeNode({ tagName: 'DIV', attrs: { 'aria-disabled': 'false' }, parentElement: outer }).node;
  const { node, doc } = makeNode({ tagName: 'INPUT', parentElement: inner });

  const focusResult = runScript(buildFocusAndSelectScript('1'), { doc, node });
  assert.equal(focusResult.ok, true);
  assert.equal(node.focused, true);

  const formResult = await runScript(buildFormInputScript('1', 'hello'), { doc, node });
  assert.deepEqual(formResult, { ok: true, editable: true });
});

test('검색 후보 탐색은 조상 aria-disabled=true를 거르고 안쪽 aria-disabled=false는 허용한다', () => {
  const outer = makeNode({ tagName: 'DIV', attrs: { 'aria-disabled': 'true' } }).node;
  const disabledSearch = makeNode({
    tagName: 'INPUT',
    type: 'search',
    attrs: { type: 'search', 'aria-label': '검색', 'data-agy-ref': 'e1' },
    parentElement: outer,
  }).node;
  const disabledToggle = makeNode({
    tagName: 'BUTTON',
    attrs: { 'aria-label': '검색 열기', 'data-agy-ref': 'e2' },
    parentElement: outer,
  }).node;
  const inner = makeNode({ tagName: 'DIV', attrs: { 'aria-disabled': 'false' }, parentElement: outer }).node;
  const enabledSearch = makeNode({
    tagName: 'INPUT',
    type: 'search',
    attrs: { type: 'search', 'aria-label': '활성 검색', 'data-agy-ref': 'e3' },
    parentElement: inner,
  }).node;
  const enabledToggle = makeNode({
    tagName: 'BUTTON',
    attrs: { 'aria-label': '활성 검색 열기', 'data-agy-ref': 'e4' },
    parentElement: inner,
  }).node;

  const elements = [disabledSearch, disabledToggle, enabledSearch, enabledToggle];
  for (const el of elements) {
    el.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 30, right: 100, bottom: 30 });
    el.getClientRects = () => [el.getBoundingClientRect()];
    el.closest = () => null;
    el.innerText = el.getAttribute('aria-label') || '';
    el.textContent = el.innerText;
  }

  const doc = {
    body: {},
    documentElement: {},
    defaultView: {
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    },
    querySelectorAll() {
      return [disabledSearch, disabledToggle, enabledSearch, enabledToggle];
    },
  };

  const result = runScript(buildFindSearchScript(), { doc, node: enabledSearch });
  assert.equal(result.ok, true);
  assert.deepEqual(result.fields.map((f) => f.label), ['활성 검색']);

  const toggleDoc = {
    ...doc,
    querySelectorAll() {
      return [disabledSearch, disabledToggle, enabledToggle];
    },
  };
  const toggleResult = runScript(buildFindSearchScript(), { doc: toggleDoc, node: enabledToggle });
  assert.equal(toggleResult.ok, true);
  assert.deepEqual(toggleResult.fields, []);
  assert.deepEqual(toggleResult.toggles.map((t) => t.text), ['활성 검색 열기']);
});
