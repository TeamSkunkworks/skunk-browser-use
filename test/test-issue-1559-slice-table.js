import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clampInt, clipText, sliceTable } from '../extension/agent/page-tools.js';

function referenceSlice(table, { maxRows, maxLength = 8000, format = 'tsv' } = {}) {
  const json = format === 'json';
  const headers = Array.isArray(table?.headers) ? table.headers : null;
  const rows = Array.isArray(table?.rows) ? table.rows : [];
  const budget = clampInt(maxLength, 200, 20000, 8000);
  const limit = maxRows == null ? Infinity : clampInt(maxRows, 1, 1000, Infinity);
  const encode = (headRow, list) => (json
    ? JSON.stringify({ headers: headRow, rows: list })
    : [headRow, ...list].filter(Boolean).map((row) => row.join('\t')).join('\n'));
  const fitCells = (row, fits) => {
    if (fits(row)) return row;
    const shownAt = (cap) => row.map((cell) => (cell.length <= cap ? cell : `${clipText(cell, cap)}…`));
    if (!fits(shownAt(0))) return null;
    let lo = 0;
    let hi = Math.max(...row.map((cell) => cell.length));
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (fits(shownAt(mid))) lo = mid;
      else hi = mid;
    }
    return shownAt(lo);
  };
  const first = rows[0] || null;
  const reserved = first ? [first.map((cell) => (cell ? '…' : ''))] : [];
  const minimal = encode(headers ? headers.map((cell) => (cell ? '…' : '')) : null, reserved).length;
  if (minimal > budget) return { tooWide: true, budget, minLength: minimal, total: rows.length };
  const head = headers ? fitCells(headers, (shown) => encode(shown, reserved).length <= budget) : null;
  let clipped = head !== headers;
  const picked = [];
  let end = 0;
  while (end < rows.length && picked.length < limit) {
    const whole = rows[end];
    if (encode(head, [...picked, whole]).length <= budget) {
      picked.push(whole);
      end += 1;
      continue;
    }
    if (picked.length) break;
    picked.push(fitCells(whole, (shown) => encode(head, [shown]).length <= budget));
    clipped = true;
    end += 1;
    break;
  }
  return {
    content: encode(head, picked),
    offset: 0,
    count: picked.length,
    total: rows.length,
    clipped,
    truncated: end < rows.length,
  };
}

function columnTable(count, cell) {
  return {
    headers: ['c'],
    rows: Array.from({ length: count }, (_, index) => [cell(index)]),
  };
}

test('sliceTable page splits match the previous JSON and TSV encoder', () => {
  const cases = [];
  for (const count of [100, 500, 1000]) {
    cases.push(columnTable(count, (index) => `r${index}`));
  }
  cases.push({
    headers: ['h'],
    rows: [['short'], ['y'.repeat(400)], ['after']],
  });
  cases.push({
    headers: ['h'],
    rows: [[], ['a'], ['']],
  });
  cases.push({
    headers: ['h'],
    rows: [undefined, ['a']],
  });
  cases.push({
    headers: ['say'],
    rows: [['he said "hi" \\path'], ['line1\nline2\tmore'], ['ok']],
  });
  for (const table of cases) {
    for (const format of ['json', 'tsv']) {
      assert.deepEqual(
        sliceTable(table, { maxLength: 240, format }),
        referenceSlice(table, { maxLength: 240, format }),
      );
      assert.deepEqual(sliceTable(table, { format }), referenceSlice(table, { format }));
    }
  }
});

test('sliceTable keeps budget, clipping, paging, and empty-header behavior', () => {
  const wideHeaders = Array.from({ length: 80 }, (_, index) => `h${index}-name`);
  const wideRow = Array.from({ length: 80 }, (_, index) => `v${index}`);
  for (const format of ['json', 'tsv']) {
    const tooWide = sliceTable({ headers: wideHeaders, rows: [wideRow] }, { maxLength: 50, format });
    assert.deepEqual(tooWide, referenceSlice({ headers: wideHeaders, rows: [wideRow] }, { maxLength: 50, format }));
    assert.equal(tooWide.tooWide, true);
    assert.equal(tooWide.budget, 200);
    assert.equal(typeof tooWide.minLength, 'number');
    assert.equal(tooWide.content, undefined);
    const advised = sliceTable({ headers: wideHeaders, rows: [wideRow] }, { maxLength: tooWide.minLength, format });
    assert.deepEqual(advised, referenceSlice({ headers: wideHeaders, rows: [wideRow] }, { maxLength: tooWide.minLength, format }));
    assert.equal(advised.tooWide, undefined);
    assert.ok(advised.content.length <= tooWide.minLength);
  }
  const clippedHeaders = {
    headers: Array.from({ length: 6 }, (_, index) => `col${index}-${'h'.repeat(80)}`),
    rows: [['a', 'b', 'c', 'd', 'e', 'f'], ['g', 'h', 'i', 'j', 'k', 'l']],
  };
  const headerPage = sliceTable(clippedHeaders, { maxLength: 220, format: 'json' });
  assert.deepEqual(headerPage, referenceSlice(clippedHeaders, { maxLength: 220, format: 'json' }));
  assert.equal(headerPage.clipped, true);
  assert.ok(JSON.parse(headerPage.content).headers.some((cell) => cell.endsWith('…')));
  const firstFit = {
    headers: ['a'],
    rows: [['z'.repeat(5000)], ['next']],
  };
  for (const format of ['json', 'tsv']) {
    const fitted = sliceTable(firstFit, { maxLength: 280, format });
    assert.deepEqual(fitted, referenceSlice(firstFit, { maxLength: 280, format }));
    assert.equal(fitted.count, 1);
    assert.equal(fitted.clipped, true);
    assert.equal(fitted.truncated, true);
    assert.ok(fitted.content.length <= 280);
  }
  const paged = columnTable(6, (index) => `r${index}`);
  const page = sliceTable(paged, { maxRows: 2 });
  assert.deepEqual(page, referenceSlice(paged, { maxRows: 2 }));
  assert.equal(page.count, 2);
  assert.equal(page.offset, 0);
  assert.equal(page.total, 6);
  assert.equal(page.truncated, true);
  assert.deepEqual(Object.keys(page).sort(), ['clipped', 'content', 'count', 'offset', 'total', 'truncated']);
  for (const headers of [[], null]) {
    const bare = { headers, rows: [['only'], []] };
    assert.deepEqual(sliceTable(bare, { format: 'tsv' }), referenceSlice(bare, { format: 'tsv' }));
    assert.deepEqual(sliceTable(bare, { format: 'json' }), referenceSlice(bare, { format: 'json' }));
  }
  const clamped = columnTable(30, () => 'm'.repeat(40));
  assert.deepEqual(sliceTable(clamped, { maxLength: 10, format: 'json' }), referenceSlice(clamped, { maxLength: 10, format: 'json' }));
  assert.deepEqual(sliceTable(clamped, { maxLength: 99999, format: 'tsv' }), referenceSlice(clamped, { maxLength: 99999, format: 'tsv' }));
  assert.deepEqual(sliceTable(clamped), referenceSlice(clamped));
});

test('sliceTable encodes each considered row once instead of the accumulated body', () => {
  const count = 1000;
  const table = columnTable(count, () => 'x');
  for (const format of ['json', 'tsv']) {
    const profile = {};
    const page = sliceTable(table, { format, profile });
    assert.equal(page.count, count);
    assert.equal(page.truncated, false);
    assert.equal(Object.hasOwn(page, 'encodedRows'), false);
    assert.ok(profile.encodedRows > count);
    assert.ok(profile.encodedRows <= count * 4, `${format} encodedRows=${profile.encodedRows}`);
    assert.ok(profile.encodedRows * 20 < count * count);
  }
});
