import assert from 'node:assert/strict';
import test from 'node:test';
import { CdpController, formatExtractedTable } from '../extension/agent/cdp/cdp-controller.js';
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

function renderAlternatives(cell, ...alternatives) {
  const children = alternatives.map((text, index) => ({ text, style: { display: index === 0 ? 'inline' : 'none' } }));
  cell.firstElementChild = children[0];
  cell.querySelectorAll = () => children;
  Object.defineProperty(cell, 'innerText', {
    get: () => children.filter(({ style }) => style.display !== 'none').map(({ text }) => text).join(' '),
  });
  return (shown) => children.forEach((child, index) => { child.style.display = index === shown ? 'inline' : 'none'; });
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
    defaultView: { getComputedStyle: (node) => node.style || { display: 'block', visibility: 'visible' } },
    querySelectorAll: (selector) => (String(selector).includes('dialog') ? [] : [table]),
  };
  const observers = [];
  class Observer {
    constructor(callback) {
      this.callback = callback;
      this.targets = [];
      this.records = [];
      observers.push(this);
    }

    observe(target) {
      this.targets.push(target);
    }

    disconnect() {
      this.targets = [];
      this.records = [];
    }

    takeRecords() {
      return this.records.splice(0);
    }
  }
  const cacheWindow = {};
  const run = (options = {}) => new Function(
    'document', 'window', 'getComputedStyle', 'MutationObserver', 'setTimeout', 'clearTimeout',
    `return ${buildExtractTableScript(null, options)}`,
  )(document, cacheWindow, () => ({ display: 'block', visibility: 'visible' }), Observer, (callback, delay) => ({
    callback, delay, cleared: false, unref: () => {},
  }), (timer) => { if (timer) timer.cleared = true; });
  table.ownerDocument = document;
  return { table, document, observers, run, cacheWindow };
}

function makeModalDocument() {
  const body = { tagName: 'BODY' };
  const modal = { tagName: 'DIALOG', nodeType: 1, parentElement: body, matches: (selector) => selector === 'dialog:modal' };
  const document = {
    body,
    defaultView: { getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) },
    querySelectorAll: (selector) => (selector.includes('dialog') ? [modal] : []),
  };
  return { document, modal };
}

function evaluateTable(document, expression) {
  return new Function('document', `return ${expression}`)(document);
}

test('extracts a top-level observation ref from its srcdoc table without crossing a modal boundary', () => {
  const child = makeTableContext([makeRow([makeCell('TD', { textContent: 'srcdoc row' })])]);
  const { document, modal } = makeModalDocument();
  const host = { tagName: 'IFRAME', ownerDocument: document, parentElement: modal, contentDocument: child.document };
  child.document.defaultView.frameElement = host;
  const ref = '[data-agy-ref="7"]';
  document.querySelector = () => null;
  document.querySelectorAll = (selector) => selector === 'iframe, frame' ? [host] : [modal];
  child.document.querySelector = (selector) => selector === ref ? { closest: () => child.table } : null;

  const expression = buildExtractTableScript(7);
  assert.deepEqual(evaluateTable(document, expression).table.rows, [['srcdoc row']]);

  host.parentElement = document.body;
  assert.deepEqual(evaluateTable(document, expression), { ok: false, reason: 'no_table' });

  host.parentElement = modal;
  const childModal = makeModalDocument();
  childModal.modal.parentElement = child.document.body;
  child.document.querySelectorAll = (selector) => selector.includes('dialog') ? [childModal.modal] : [child.table];
  assert.deepEqual(evaluateTable(document, expression), { ok: false, reason: 'no_table' });
});

test('automatically extracts a table two srcdoc frames deep inside the active modal, not behind it', async () => {
  const top = makeTableContext([makeRow([makeCell('TD', { textContent: 'background page row' })])]);
  const { modal } = makeModalDocument();
  modal.parentElement = top.document.body;
  top.document.querySelectorAll = (selector) => selector.includes('dialog') ? [modal] : [top.table, modal];
  const outer = makeModalDocument().document;
  outer.querySelectorAll = () => [];
  const background = makeTableContext([makeRow([makeCell('TD', { textContent: 'background frame row' })])]);
  const nested = makeTableContext([makeRow([makeCell('TD', { textContent: 'nested modal row' })])]);
  const documents = [top.document, background.document, outer, nested.document];
  const hosts = [
    { ownerDocument: top.document, parentElement: top.document.body },
    { ownerDocument: top.document, parentElement: modal },
    { ownerDocument: outer, parentElement: outer.body },
  ];
  const frame = (id, childFrames) => ({ frame: { id, url: 'about:srcdoc' }, childFrames });
  const frameIds = ['top', 'background', 'outer', 'nested'];
  const evaluated = [];
  const controller = new CdpController();
  controller.withSession = (tabId, run) => run({ tabId });
  controller.scopeFor = async (target) => ({ target, contextId: 0 });
  controller.evaluate = async (_target, expression) => evaluateTable(top.document, expression);
  controller.frameEvaluate = async (scope, expression) => {
    evaluated.push(frameIds[scope.contextId]);
    return evaluateTable(documents[scope.contextId], expression);
  };
  controller.sendCommand = async (_target, method, params) => {
    switch (method) {
      case 'Page.getFrameTree':
        return { frameTree: frame('top', [frame('background'), frame('outer', [frame('nested')])]) };
      case 'Page.createIsolatedWorld':
        return { executionContextId: frameIds.indexOf(params.frameId) };
      case 'DOM.getFrameOwner':
        return { backendNodeId: frameIds.indexOf(params.frameId) };
      case 'DOM.resolveNode':
        return { object: { objectId: String(params.backendNodeId) } };
      case 'Runtime.callFunctionOn': {
        const check = new Function(`return (${params.functionDeclaration})`)();
        return { result: { value: check.call(hosts[Number(params.objectId) - 1], params.arguments[0].value) } };
      }
      case 'Runtime.releaseObject':
        return {};
      default:
        assert.fail(`Unexpected CDP command: ${method}`);
    }
  };

  const result = await controller.extractTable(1, { format: 'json' });
  assert.equal(result.ok, true);
  assert.deepEqual(JSON.parse(result.download.body).rows, [['nested modal row']]);
  assert.deepEqual(evaluated, ['outer', 'nested']);

  hosts[1].parentElement = top.document.body;
  evaluated.length = 0;
  assert.deepEqual(await controller.extractTable(1), { ok: false, reason: 'no_table' });
  assert.deepEqual(evaluated, []);
});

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
  const showPrice = renderAlternatives(rows[1].cells[1], '$10', '₩13,000');
  const context = makeTableContext(rows);

  const firstRaw = context.run({ start: 0, maxRows: 1 });
  const firstPage = formatExtractedTable(firstRaw, { maxRows: 1 });
  const cursor = cursorFrom(firstPage.detail);
  assert.ok(cursor);
  assert.equal(firstPage.download.body, 'Item\tPrice\nApple\t$10');

  showPrice(1);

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
  context.observers[0].records.push({ type: 'attributes', attributeName: 'class' });

  const secondRaw = context.run({ start: 1, maxRows: 1 });
  assert.notEqual(secondRaw.paging.digest, firstRaw.paging.digest);
  const secondPage = formatExtractedTable(secondRaw, { maxRows: 1, cursor });
  assert.match(secondPage.detail, /^stale:/);
  assert.equal(secondPage.download, undefined);
});

test('unchanged visible display state continues paging without reading rendered cell text again', () => {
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
  let renderedReads = 0;
  for (const row of rows) {
    for (const cell of row.cells) {
      const text = cell.innerText;
      Object.defineProperty(cell, 'innerText', { get: () => { renderedReads++; return text; } });
    }
  }
  context.observers[0].records.push({ type: 'attributes', attributeName: 'data-agy-ref' });

  const secondRaw = context.run({ start: 1, maxRows: 1 });
  assert.equal(renderedReads, 0);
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
  const showNote = renderAlternatives(rows[1].cells[1], 'Secret');
  const context = makeTableContext(rows);

  const firstRaw = context.run({ start: 0, maxRows: 1 });
  const firstPage = formatExtractedTable(firstRaw, { maxRows: 1 });
  const cursor = cursorFrom(firstPage.detail);
  assert.ok(cursor);

  showNote(-1);

  const secondRaw = context.run({ start: 1, maxRows: 1 });
  assert.notEqual(secondRaw.paging.digest, firstRaw.paging.digest);
  const secondPage = formatExtractedTable(secondRaw, { maxRows: 1, cursor });
  assert.match(secondPage.detail, /^stale:/);
  assert.equal(secondPage.download, undefined);
  assert.deepEqual(context.run({ start: 0, maxRows: 1 }).table.rows, [['Apple', '']]);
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
