import assert from 'node:assert/strict';
import test from 'node:test';
import { inertNode } from '../extension/agent/snapshot/dom-traversal.js';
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

test('inertNode checks the prototype when hasAttribute is also clobbered', () => {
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
