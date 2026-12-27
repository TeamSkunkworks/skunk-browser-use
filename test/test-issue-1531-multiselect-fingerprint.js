import assert from 'node:assert/strict';
import test from 'node:test';
import { getPageFingerprintScript, stallSignature } from '../extension/agent/snapshot/page-fingerprint.js';

function makeSelect({ multiple = false, value = '', selected = [] } = {}) {
  return {
    tagName: 'SELECT',
    multiple,
    value,
    selectedOptions: selected.map((optionValue) => ({ value: optionValue })),
    ownerDocument: { querySelectorAll: () => [], defaultView: { getComputedStyle: () => ({ position: 'static' }) } },
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 80, height: 24, top: 10, left: 5, bottom: 34, right: 85 }),
  };
}

function fingerprintOf(elements, externalFrames = false) {
  const doc = {
    title: 'T',
    scrollingElement: { scrollTop: 0 },
    body: { textContent: 'page', innerText: 'page' },
    createTreeWalker() {
      let done = false;
      return { nextNode: () => (done ? null : ((done = true), { nodeValue: 'page' })) };
    },
    querySelectorAll: () => elements,
  };
  const run = new Function('document', 'location', 'window', 'NodeFilter', `return ${getPageFingerprintScript({ externalFrames })}`);
  const result = run(doc, { href: 'https://example.com/filter' }, { innerHeight: 800 }, { SHOW_TEXT: 4 });
  return externalFrames ? result.fingerprint : result;
}

test('stall detection sees current page, collapsed controls, and mixed toggle states', () => {
  const signature = (...states) => stallSignature({
    url: 'https://example.com/wizard',
    interactiveElements: states.map((state, i) => ({ tag: 'button', text: ['Previous', 'Next'][i], state })),
  });
  assert.notEqual(signature('current=page', ''), signature('', 'current=page'));
  assert.notEqual(signature('current=page'), signature('current=step'));
  assert.notEqual(signature('current'), signature(''));
  assert.notEqual(signature('collapsed'), signature(''));
  assert.notEqual(signature('expanded'), signature('collapsed'));
  assert.notEqual(signature('pressed=mixed'), signature('pressed'));
  assert.notEqual(signature('pressed=mixed'), signature('pressed=false'));
  assert.notEqual(signature('pressed=false'), signature(''));
  assert.notEqual(signature('pressed=false'), signature('pressed'));
});

test('live fingerprint distinguishes a mixed toggle from pressed and unpressed', () => {
  const fingerprint = (pressed) => fingerprintOf([{
    ...makeSelect(),
    tagName: 'BUTTON',
    getAttribute: (name) => name === 'aria-pressed' ? pressed : null,
  }]);
  assert.notEqual(fingerprint('mixed'), fingerprint('true'));
  assert.notEqual(fingerprint('mixed'), fingerprint('false'));
  assert.notEqual(fingerprint('false'), fingerprint(null));
  assert.notEqual(fingerprint('false'), fingerprint('true'));
  assert.equal(fingerprint(null), fingerprint('invalid'));
});

test('a multiple select fingerprint includes later selected option values', () => {
  const firstOnly = fingerprintOf([makeSelect({ multiple: true, value: 'open', selected: ['open'] })]);
  const added = fingerprintOf([makeSelect({ multiple: true, value: 'open', selected: ['open', 'closed'] })]);
  const removed = fingerprintOf([makeSelect({ multiple: true, value: 'open', selected: ['open'] })]);
  const unchanged = fingerprintOf([makeSelect({ multiple: true, value: 'open', selected: ['open', 'closed'] })]);
  assert.notStrictEqual(added, firstOnly, 'keeping the first option and selecting a later one must change the fingerprint');
  assert.strictEqual(removed, firstOnly, 'deselecting that later option must restore the fingerprint');
  assert.strictEqual(unchanged, added, 'an unchanged selected set must keep the fingerprint');
});

test('an empty multiple selection differs from one selected empty option value', () => {
  const none = fingerprintOf([makeSelect({ multiple: true, value: '', selected: [] })]);
  const emptyValue = fingerprintOf([makeSelect({ multiple: true, value: '', selected: [''] })]);
  assert.notStrictEqual(emptyValue, none);
});

test('live fingerprints omit large raw action URLs but distinguish their changes', () => {
  const action = `https://example.com/update/${'private-segment'.repeat(100)}`;
  for (const externalFrames of [false, true]) {
    const fingerprint = (change) => fingerprintOf(Array.from({ length: 100 }, (_, index) => ({
      ...makeSelect(),
      tagName: 'BUTTON',
      getAttribute: (name) => name === 'formaction' ? `${action}/${index}${index === 99 ? change : ''}` : null,
    })), externalFrames);
    const initial = fingerprint('');
    assert.ok(initial.length < 500);
    assert.doesNotMatch(initial, /private-segment/);
    assert.equal(fingerprint(''), initial);
    assert.notEqual(fingerprint('/new'), initial);
  }
});

test('a non-multiple select fingerprint follows its single value', () => {
  const before = fingerprintOf([makeSelect({ multiple: false, value: 'open', selected: ['open', 'closed'] })]);
  const sameValue = fingerprintOf([makeSelect({ multiple: false, value: 'open', selected: ['open'] })]);
  const changed = fingerprintOf([makeSelect({ multiple: false, value: 'closed', selected: ['closed'] })]);
  assert.strictEqual(sameValue, before);
  assert.notStrictEqual(changed, before);
});
