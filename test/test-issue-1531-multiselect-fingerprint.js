import assert from 'node:assert/strict';
import test from 'node:test';
import { getPageFingerprintScript } from '../extension/agent/snapshot/page-fingerprint.js';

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

function fingerprintOf(elements) {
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
  const run = new Function('document', 'location', 'window', 'NodeFilter', `return ${getPageFingerprintScript()}`);
  return run(doc, { href: 'https://example.com/filter' }, { innerHeight: 800 }, { SHOW_TEXT: 4 });
}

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

test('a non-multiple select fingerprint follows its single value', () => {
  const before = fingerprintOf([makeSelect({ multiple: false, value: 'open', selected: ['open', 'closed'] })]);
  const sameValue = fingerprintOf([makeSelect({ multiple: false, value: 'open', selected: ['open'] })]);
  const changed = fingerprintOf([makeSelect({ multiple: false, value: 'closed', selected: ['closed'] })]);
  assert.strictEqual(sameValue, before);
  assert.notStrictEqual(changed, before);
});
