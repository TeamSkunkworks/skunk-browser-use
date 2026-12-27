import assert from 'node:assert/strict';
import test from 'node:test';
import { ariaModalNode, hasAriaModal, inertNode } from '../extension/agent/snapshot/dom-traversal.js';
import { interactionScopeSource } from '../extension/agent/snapshot/interaction-scope.js';

test('inertNode는 name="inert" 입력으로 가려진 form을 inert로 보지 않는다', () => {
  const clobberedInput = { tagName: 'INPUT', name: 'inert' };
  const form = {
    tagName: 'FORM',
    inert: clobberedInput,
    hasAttribute: () => false,
  };
  assert.equal(inertNode(form), false);
});

test('inertNode는 inert 속성이 있거나 hasAttribute 없이 inert가 true일 때만 true를 반환한다', () => {
  const withAttr = {
    tagName: 'FORM',
    inert: { tagName: 'INPUT', name: 'inert' },
    hasAttribute: (name) => name === 'inert',
  };
  assert.equal(inertNode(withAttr), true);
  assert.equal(inertNode({ inert: true }), true);
  assert.equal(inertNode({ inert: { tagName: 'INPUT', name: 'inert' } }), false);
  assert.equal(inertNode({ inert: false }), false);
  assert.equal(inertNode(null), false);
});

test('interaction-scope는 name="inert" 입력을 가진 form 안의 버튼을 차단하지 않고 실제 inert 속성은 차단한다', () => {
  const createScope = new Function('document', `return ${interactionScopeSource()}`);
  const clobberedForm = {
    nodeType: 1,
    tagName: 'FORM',
    inert: { tagName: 'INPUT', name: 'inert' },
    hasAttribute: () => false,
    parentElement: null,
  };
  const clobberedButton = {
    nodeType: 1,
    tagName: 'BUTTON',
    hasAttribute: () => false,
    parentElement: clobberedForm,
  };
  const clobberedDoc = {
    documentElement: clobberedForm,
    querySelectorAll: () => [],
  };
  clobberedForm.ownerDocument = clobberedDoc;
  clobberedButton.ownerDocument = clobberedDoc;
  const clobberedScope = createScope(clobberedDoc)();
  assert.equal(clobberedScope(clobberedButton), '');

  const inertForm = {
    nodeType: 1,
    tagName: 'FORM',
    inert: { tagName: 'INPUT', name: 'inert' },
    hasAttribute: (name) => name === 'inert',
    parentElement: null,
  };
  const inertButton = {
    nodeType: 1,
    tagName: 'BUTTON',
    hasAttribute: () => false,
    parentElement: inertForm,
  };
  const inertDoc = {
    documentElement: inertForm,
    querySelectorAll: () => [],
  };
  inertForm.ownerDocument = inertDoc;
  inertButton.ownerDocument = inertDoc;
  const inertScope = createScope(inertDoc)();
  assert.equal(inertScope(inertButton), 'inert');
});

test('inertNode는 hasAttribute도 가려졌을 때 프로토타입에서 메서드를 찾는다', () => {
  const prototype = { hasAttribute(name) { return this.attributes.includes(name); } };
  const form = Object.assign(Object.create(prototype), {
    inert: { name: 'inert' },
    hasAttribute: { name: 'hasAttribute' },
    attributes: ['inert'],
  });
  assert.equal(inertNode(form), true);
  form.attributes = [];
  assert.equal(inertNode(form), false);
});

test('interaction-scope는 inert와 hasAttribute가 모두 가려진 form에서도 실제 속성만 확인한다', () => {
  const prototype = { hasAttribute(name) { return this.attributes.includes(name); } };
  const form = Object.assign(Object.create(prototype), {
    nodeType: 1,
    tagName: 'FORM',
    inert: { name: 'inert' },
    hasAttribute: { name: 'hasAttribute' },
    attributes: [],
  });
  const button = { nodeType: 1, tagName: 'BUTTON', parentElement: form };
  const doc = { documentElement: form, querySelectorAll: () => [] };
  form.ownerDocument = doc;
  button.ownerDocument = doc;
  const scope = new Function('document', `return ${interactionScopeSource()}`)(doc)();
  assert.equal(scope(button), '');
  form.attributes = ['inert'];
  assert.equal(scope(button), 'inert');
});

test('ARIA 모달은 matches와 getAttribute가 가려져도 실제 속성과 역할을 확인한다', () => {
  const prototype = {
    matches(selector) { return selector === '[aria-modal="true"]' && this.attributes['aria-modal'] === 'true'; },
    getAttribute(name) { return this.attributes[name] ?? null; },
  };
  const form = Object.assign(Object.create(prototype), {
    tagName: 'FORM',
    matches: { name: 'matches' },
    getAttribute: { name: 'getAttribute' },
    attributes: { 'aria-modal': 'true', role: 'dialog' },
  });
  assert.equal(hasAriaModal(form), true);
  assert.equal(ariaModalNode(form), true);
  form.attributes.role = 'alertdialog';
  assert.equal(ariaModalNode(form), true);
  form.attributes.role = 'form';
  assert.equal(ariaModalNode(form), false);
  form.attributes['aria-modal'] = 'false';
  assert.equal(hasAriaModal(form), false);
  assert.equal(ariaModalNode(form), false);
  assert.equal(hasAriaModal({ matches: {}, getAttribute: {} }), false);
});
