import assert from 'node:assert/strict';
import test from 'node:test';
import { formatExtractedTable } from '../extension/agent/cdp/cdp-controller.js';
import { buildExtractTableScript } from '../extension/agent/page-scripts/read.js';

function makeCell(tag, { textContent, innerText, colSpan = 1, rowSpan = 1 }) {
  return {
    tagName: tag,
    textContent,
    innerText,
    colSpan,
    rowSpan,
    getAttribute: () => null,
  };
}

function makeRow(cells, group = null) {
  return {
    tagName: 'TR',
    cells,
    getAttribute: () => null,
    closest: (selector) => (group && String(selector).includes('tbody') ? group : null),
  };
}

function makeTableContext(rows) {
  const body = { tagName: 'BODY', parentElement: null, childNodes: [] };
  const table = {
    tagName: 'TABLE',
    parentElement: body,
    rows,
    getAttribute: () => null,
    matches: (selector) => String(selector).includes('table'),
    querySelectorAll: () => [],
  };
  for (const row of rows) row.parentElement = table;
  const document = {
    body,
    documentElement: body,
    defaultView: { getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) },
    querySelectorAll: (selector) => (String(selector).includes('dialog') ? [] : [table]),
  };
  const observers = [];
  class Observer {
    constructor(callback) {
      this.callback = callback;
      this.targets = [];
      observers.push(this);
    }

    observe(target) {
      this.targets.push(target);
    }

    disconnect() {
      this.targets = [];
    }
  }
  const cacheWindow = {};
  const run = (options = {}) => new Function(
    'document', 'window', 'getComputedStyle', 'MutationObserver', 'setTimeout', 'clearTimeout',
    `return ${buildExtractTableScript(null, options)}`,
  )(document, cacheWindow, () => ({ display: 'block', visibility: 'visible' }), Observer, (callback, delay) => ({
    callback, delay, cleared: false, unref: () => {},
  }), (timer) => { if (timer) timer.cleared = true; });
  return { table, observers, run, cacheWindow };
}

function cursorFrom(detail) {
  const match = /cursor=(\d+\.[0-9a-f]{8})/.exec(detail);
  return match ? match[1] : '';
}

test('visible cell text change with unchanged textContent invalidates cursor even without DOM mutation', () => {
  const rows = [
    makeRow([makeCell('TH', { textContent: 'Item', innerText: 'Item' }), makeCell('TH', { textContent: 'Price', innerText: 'Price' })]),
    makeRow([makeCell('TD', { textContent: 'Apple', innerText: 'Apple' }), makeCell('TD', { textContent: '$10 / ₩13,000', innerText: '$10' })]),
    makeRow([makeCell('TD', { textContent: 'Pear', innerText: 'Pear' }), makeCell('TD', { textContent: '$20 / ₩26,000', innerText: '$20' })]),
  ];
  const context = makeTableContext(rows);

  const firstRaw = context.run({ start: 0, maxRows: 1 });
  const firstPage = formatExtractedTable(firstRaw, { maxRows: 1 });
  const cursor = cursorFrom(firstPage.detail);
  assert.ok(cursor);
  assert.equal(firstPage.download.body, 'Item\tPrice\nApple\t$10');

  rows[1].cells[1].innerText = '₩13,000';
  rows[2].cells[1].innerText = '₩26,000';

  const secondRaw = context.run({ start: 1, maxRows: 1 });
  assert.notEqual(secondRaw.paging.digest, firstRaw.paging.digest);
  const secondPage = formatExtractedTable(secondRaw, { maxRows: 1, cursor });
  assert.match(secondPage.detail, /^stale:/);
  assert.equal(secondPage.download, undefined);
});

test('visible cell text change with unchanged textContent invalidates cursor after DOM mutation', () => {
  const rows = [
    makeRow([makeCell('TH', { textContent: 'Item', innerText: 'Item' }), makeCell('TH', { textContent: 'Mode', innerText: 'Mode' })]),
    makeRow([makeCell('TD', { textContent: 'Row1', innerText: 'Row1' }), makeCell('TD', { textContent: 'Compact Full', innerText: 'Compact' })]),
    makeRow([makeCell('TD', { textContent: 'Row2', innerText: 'Row2' }), makeCell('TD', { textContent: 'Compact Full', innerText: 'Compact' })]),
  ];
  const context = makeTableContext(rows);

  const firstRaw = context.run({ start: 0, maxRows: 1 });
  const firstPage = formatExtractedTable(firstRaw, { maxRows: 1 });
  const cursor = cursorFrom(firstPage.detail);
  assert.ok(cursor);

  rows[1].cells[1].innerText = 'Full';
  rows[2].cells[1].innerText = 'Full';
  context.observers[0].callback([{ type: 'attributes', attributeName: 'class' }]);

  const secondRaw = context.run({ start: 1, maxRows: 1 });
  assert.notEqual(secondRaw.paging.digest, firstRaw.paging.digest);
  const secondPage = formatExtractedTable(secondRaw, { maxRows: 1, cursor });
  assert.match(secondPage.detail, /^stale:/);
  assert.equal(secondPage.download, undefined);
});

test('unchanged visible display state continues paging and reuses cache', () => {
  const rows = [
    makeRow([makeCell('TH', { textContent: 'Item', innerText: 'Item' }), makeCell('TH', { textContent: 'Price', innerText: 'Price' })]),
    makeRow([makeCell('TD', { textContent: 'Apple', innerText: 'Apple' }), makeCell('TD', { textContent: '$10 / ₩13,000', innerText: '$10' })]),
    makeRow([makeCell('TD', { textContent: 'Pear', innerText: 'Pear' }), makeCell('TD', { textContent: '$20 / ₩26,000', innerText: '$20' })]),
  ];
  const context = makeTableContext(rows);

  const firstRaw = context.run({ start: 0, maxRows: 1 });
  const firstPage = formatExtractedTable(firstRaw, { maxRows: 1 });
  const cursor = cursorFrom(firstPage.detail);
  assert.ok(cursor);
  assert.equal(context.observers.length, 1);

  const secondRaw = context.run({ start: 1, maxRows: 1 });
  assert.equal(context.observers.length, 1);
  assert.equal(secondRaw.paging.digest, firstRaw.paging.digest);
  const secondPage = formatExtractedTable(secondRaw, { maxRows: 1, cursor });
  assert.doesNotMatch(secondPage.detail, /^stale:/);
  assert.equal(secondPage.download.body, 'Item\tPrice\nPear\t$20');
});

test('rowSpan and colSpan changes still invalidate cursor', () => {
  const rows = [
    makeRow([makeCell('TH', { textContent: 'A', innerText: 'A' }), makeCell('TH', { textContent: 'B', innerText: 'B' })]),
    makeRow([makeCell('TD', { textContent: '1', innerText: '1', colSpan: 1 }), makeCell('TD', { textContent: '2', innerText: '2' })]),
    makeRow([makeCell('TD', { textContent: '3', innerText: '3' }), makeCell('TD', { textContent: '4', innerText: '4' })]),
  ];
  const context = makeTableContext(rows);

  const firstRaw = context.run({ start: 0, maxRows: 1 });
  const firstPage = formatExtractedTable(firstRaw, { maxRows: 1 });
  const cursor = cursorFrom(firstPage.detail);
  assert.ok(cursor);

  rows[1].cells[0].colSpan = 2;
  context.observers[0].callback([{ type: 'attributes', attributeName: 'colspan' }]);

  const secondRaw = context.run({ start: 1, maxRows: 1 });
  assert.notEqual(secondRaw.paging.digest, firstRaw.paging.digest);
  const secondPage = formatExtractedTable(secondRaw, { maxRows: 1, cursor });
  assert.match(secondPage.detail, /^stale:/);
});

test('rendered empty string on cache hit invalidates cursor without falling back to textContent', () => {
  const rows = [
    makeRow([makeCell('TH', { textContent: 'Item', innerText: 'Item' }), makeCell('TH', { textContent: 'Note', innerText: 'Note' })]),
    makeRow([makeCell('TD', { textContent: 'Apple', innerText: 'Apple' }), makeCell('TD', { textContent: 'Secret', innerText: 'Secret' })]),
    makeRow([makeCell('TD', { textContent: 'Pear', innerText: 'Pear' }), makeCell('TD', { textContent: 'Visible', innerText: 'Visible' })]),
  ];
  const context = makeTableContext(rows);

  const firstRaw = context.run({ start: 0, maxRows: 1 });
  const firstPage = formatExtractedTable(firstRaw, { maxRows: 1 });
  const cursor = cursorFrom(firstPage.detail);
  assert.ok(cursor);

  rows[1].cells[1].innerText = '';

  const secondRaw = context.run({ start: 1, maxRows: 1 });
  assert.notEqual(secondRaw.paging.digest, firstRaw.paging.digest);
  const secondPage = formatExtractedTable(secondRaw, { maxRows: 1, cursor });
  assert.match(secondPage.detail, /^stale:/);
  assert.equal(secondPage.download, undefined);
});

test('positive rowSpan overflowing a tbody does not shift columns in the next tbody', () => {
  const thead = { tagName: 'THEAD' };
  const tbody1 = { tagName: 'TBODY' };
  const tbody2 = { tagName: 'TBODY' };
  const rows = [
    makeRow([
      makeCell('TH', { textContent: 'Group', innerText: 'Group', rowSpan: 3 }),
      makeCell('TH', { textContent: 'Item', innerText: 'Item' }),
    ], thead),
    makeRow([
      makeCell('TD', { textContent: 'A', innerText: 'A', rowSpan: 4 }),
      makeCell('TD', { textContent: 'Apple', innerText: 'Apple' }),
    ], tbody1),
    makeRow([
      makeCell('TD', { textContent: 'Apricot', innerText: 'Apricot', rowSpan: 3 }),
    ], tbody1),
    makeRow([
      makeCell('TD', { textContent: 'B', innerText: 'B' }),
      makeCell('TD', { textContent: 'Banana', innerText: 'Banana' }),
    ], tbody2),
  ];
  const context = makeTableContext(rows);

  const raw = context.run();
  assert.deepEqual(raw.table.headers, ['Group', 'Item']);
  assert.deepEqual(raw.table.rows, [
    ['A', 'Apple'],
    ['A', 'Apricot'],
    ['B', 'Banana'],
  ]);
});

test('rowSpan 0 and paged extraction stay bounded to each tbody section', () => {
  const thead = { tagName: 'THEAD' };
  const tbody1 = { tagName: 'TBODY' };
  const tbody2 = { tagName: 'TBODY' };
  const rows = [
    makeRow([
      makeCell('TH', { textContent: 'Category', innerText: 'Category' }),
      makeCell('TH', { textContent: 'Name', innerText: 'Name' }),
    ], thead),
    makeRow([
      makeCell('TD', { textContent: 'Fruit', innerText: 'Fruit', rowSpan: 0 }),
      makeCell('TD', { textContent: 'Apple', innerText: 'Apple' }),
    ], tbody1),
    makeRow([
      makeCell('TD', { textContent: 'Pear', innerText: 'Pear', rowSpan: 5 }),
    ], tbody1),
    makeRow([
      makeCell('TD', { textContent: 'Grain', innerText: 'Grain' }),
      makeCell('TD', { textContent: 'Rice', innerText: 'Rice' }),
    ], tbody2),
  ];
  const context = makeTableContext(rows);

  const firstRaw = context.run({ start: 0, maxRows: 2 });
  const firstPage = formatExtractedTable(firstRaw, { maxRows: 2 });
  const cursor = cursorFrom(firstPage.detail);
  assert.ok(cursor);
  assert.equal(firstPage.download.body, 'Category\tName\nFruit\tApple\nFruit\tPear');

  const secondRaw = context.run({ start: 2, maxRows: 2 });
  assert.equal(secondRaw.paging.digest, firstRaw.paging.digest);
  const secondPage = formatExtractedTable(secondRaw, { maxRows: 2, cursor });
  assert.doesNotMatch(secondPage.detail, /^stale:/);
  assert.equal(secondPage.download.body, 'Category\tName\nGrain\tRice');
});
