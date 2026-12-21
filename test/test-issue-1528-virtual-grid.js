import assert from 'node:assert/strict';
import test from 'node:test';
import { formatExtractedTable } from '../extension/agent/cdp/cdp-controller.js';
import { buildExtractTableScript } from '../extension/agent/page-scripts/read.js';

function cell(text, role) {
  return {
    tagName: 'DIV',
    innerText: text,
    textContent: text,
    getAttribute: (attr) => (attr === 'role' ? role : null),
  };
}

function row(index, cells, grid) {
  return {
    tagName: 'DIV',
    children: cells,
    getAttribute: (attr) => {
      if (attr === 'role') return 'row';
      if (attr === 'aria-rowindex') return String(index);
      return null;
    },
    parentElement: { closest: () => grid },
  };
}

function gridWith(rowcount, colcount) {
  const grid = {
    tagName: 'DIV',
    parentElement: { tagName: 'BODY', parentElement: null, childNodes: [] },
    getAttribute: (attr) => {
      if (attr === 'role') return 'grid';
      if (attr === 'aria-rowcount' && rowcount != null) return String(rowcount);
      if (attr === 'aria-colcount' && colcount != null) return String(colcount);
      return null;
    },
  };
  const rows = [
    row(1, [cell('번호', 'columnheader'), cell('품목', 'columnheader')], grid),
    row(2, [cell('1', 'gridcell'), cell('사과', 'gridcell')], grid),
    row(3, [cell('2', 'gridcell'), cell('배', 'gridcell')], grid),
  ];
  grid.querySelectorAll = (selector) => (selector === '[role=row]' ? rows : []);
  return grid;
}

function makeContext(rowcount, colcount) {
  const grid = gridWith(rowcount, colcount);
  const body = grid.parentElement;
  const document = {
    body,
    documentElement: body,
    defaultView: { getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) },
    querySelectorAll: (selector) => (String(selector).includes('dialog') ? [] : [grid]),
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

    takeRecords() {
      return [];
    }
  }
  const cacheWindow = {};
  const run = () => new Function(
    'document', 'window', 'getComputedStyle', 'MutationObserver', 'setTimeout', 'clearTimeout',
    `return ${buildExtractTableScript()}`,
  )(document, cacheWindow, () => ({ display: 'block', visibility: 'visible' }), Observer, (callback, delay) => ({
    callback, delay, cleared: false, unref: () => {},
  }), (timer) => { if (timer) timer.cleared = true; });
  return { grid, observers, run, cacheWindow };
}

function extract(rowcount, colcount) {
  return makeContext(rowcount, colcount).run();
}

test('aria-rowcount -1 keeps a contiguous grid incomplete', () => {
  const raw = extract(-1);
  assert.strictEqual(raw.table.coverage.unknownTotal, true);
  assert.strictEqual(raw.table.coverage.renderedOnly, true);
  assert.notStrictEqual(raw.table.coverage.declaredRows, -1);
  assert.ok(!raw.table.coverage.missingColumns);
  const result = formatExtractedTable(raw);
  assert.strictEqual(result.download.exact, false);
  assert.match(result.detail, /total=unconfirmed/);
  assert.match(result.detail, /rendered_only/);
  assert.doesNotMatch(result.detail.split('\n')[0], / end$/);
});

test('aria-rowcount -1 stays incomplete on a cache hit', () => {
  const context = makeContext(-1);
  const first = context.run();
  assert.strictEqual(first.table.coverage.unknownTotal, true);
  const cached = context.cacheWindow[Symbol.for('agy.extractTableCache')]?.byTable.get(context.grid);
  assert.ok(cached, 'the first extract stores the grid in the table cache');
  assert.strictEqual(cached.unknownTotal, true);
  assert.strictEqual(context.observers.length, 1);
  const second = context.run();
  assert.strictEqual(context.observers.length, 1, 'the second extract reuses the cache instead of scanning again');
  assert.strictEqual(second.table.coverage.unknownTotal, true);
  assert.strictEqual(second.table.coverage.renderedOnly, true);
  const result = formatExtractedTable(second);
  assert.strictEqual(result.download.exact, false);
  assert.match(result.detail, /total=unconfirmed/);
  assert.match(result.detail, /warning=rendered_rows_only/);
  assert.doesNotMatch(result.detail.split('\n')[0], / end$/);
});

test('aria-rowcount and aria-colcount -1 together warn about rendered rows and columns only', () => {
  const raw = extract(-1, -1);
  assert.strictEqual(raw.table.coverage.unknownTotal, true);
  assert.strictEqual(raw.table.coverage.missingColumns, true);
  assert.strictEqual(raw.table.coverage.missingRows, true);
  const result = formatExtractedTable(raw);
  assert.strictEqual(result.download.exact, false);
  assert.match(result.detail, /coverage=rendered_only warning=rendered_rows_and_columns_only/);
  assert.match(result.detail, /total=unconfirmed/);
});

test('a positive aria-rowcount with contiguous indexes stays exact', () => {
  const raw = extract(3);
  const result = formatExtractedTable(raw);
  assert.strictEqual(result.download.exact, true);
  assert.strictEqual(result.ok, true);
  assert.ok(!raw.table.coverage.unknownTotal);
  assert.strictEqual(raw.table.coverage.renderedOnly, false);
  assert.match(result.detail.split('\n')[0], / end$/);
  assert.doesNotMatch(result.detail, /total=unconfirmed/);
});

test('a grid with no aria-rowcount stays exact', () => {
  const raw = extract(null);
  assert.ok(!raw.table.coverage?.unknownTotal);
  assert.ok(!raw.table.coverage?.renderedOnly);
  const result = formatExtractedTable(raw);
  assert.strictEqual(result.download.exact, true);
  assert.match(result.detail.split('\n')[0], / end$/);
  assert.doesNotMatch(result.detail, /total=unconfirmed/);
});
