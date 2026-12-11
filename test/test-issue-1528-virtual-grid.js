import assert from 'node:assert/strict';
import test from 'node:test';
import { formatExtractedTable } from '../extension/agent/cdp-controller.js';
import { buildExtractTableScript } from '../extension/agent/page-scripts/read.js';

function cell(text, role) {
  return {
    tagName: 'DIV',
    innerText: text,
    textContent: text,
    getAttribute: (attr) => (attr === 'role' ? role : null),
  };
}

function row(index, cells) {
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

function gridWith(rowcount) {
  const grid = {
    tagName: 'DIV',
    parentElement: { tagName: 'BODY', parentElement: null, childNodes: [] },
    getAttribute: (attr) => {
      if (attr === 'role') return 'grid';
      if (attr === 'aria-rowcount' && rowcount != null) return String(rowcount);
      return null;
    },
  };
  const rows = [
    row(1, [cell('번호', 'columnheader'), cell('품목', 'columnheader')]),
    row(2, [cell('1', 'gridcell'), cell('사과', 'gridcell')]),
    row(3, [cell('2', 'gridcell'), cell('배', 'gridcell')]),
  ];
  for (const item of rows) item.parentElement = { closest: () => grid };
  grid.querySelectorAll = (selector) => (selector === '[role=row]' ? rows : []);
  return grid;
}

let grid;

function extract(rowcount) {
  grid = gridWith(rowcount);
  const body = grid.parentElement;
  const document = {
    body,
    documentElement: body,
    defaultView: { getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) },
    querySelectorAll: (selector) => (String(selector).includes('dialog') ? [] : [grid]),
  };
  return new Function('document', 'window', 'getComputedStyle', `return ${buildExtractTableScript()}`)(
    document,
    {},
    () => ({ display: 'block', visibility: 'visible' }),
  );
}

function formatted(rowcount) {
  return formatExtractedTable(extract(rowcount));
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

test('a positive aria-rowcount with contiguous indexes stays exact', () => {
  const result = formatted(3);
  assert.strictEqual(result.download.exact, true);
  assert.strictEqual(result.ok, true);
  assert.ok(!extract(3).table.coverage.unknownTotal);
  assert.strictEqual(extract(3).table.coverage.renderedOnly, false);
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
