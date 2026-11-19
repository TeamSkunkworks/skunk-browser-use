import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { setLocale, t } from '../extension/i18n.js';
import {
  MAX_BATCH_ROWS,
  formatBatchRefusalReason,
  parseBatchRows,
  prepareBatchRuns,
  runBatchSequentially,
  summarizeBatchOutcome,
} from '../extension/shortcut-batch.js';
import {
  HISTORY_INDEX_KEY,
  HISTORY_INDEX_VERSION,
  HISTORY_INDEX_VERSION_KEY,
  RunHistoryStore,
  searchThreads,
  summarizeThread,
  threadStorageKey,
} from '../extension/run-history.js';
import { formatHistoryExport } from '../extension/history-export.js';

afterEach(() => setLocale('ko'));

function createMockChromeStorage(initial = {}) {
  const backing = { ...initial };
  return {
    storage: {
      local: {
        async get(keys) {
          if (Array.isArray(keys)) {
            return Object.fromEntries(keys.filter((k) => k in backing).map((k) => [k, structuredClone(backing[k])]));
          }
          if (typeof keys === 'string') {
            return keys in backing ? { [keys]: structuredClone(backing[keys]) } : {};
          }
          return structuredClone(backing);
        },
        async set(items) {
          for (const [k, v] of Object.entries(items)) backing[k] = structuredClone(v);
        },
        async remove(keys) {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) delete backing[k];
        },
      },
    },
  };
}

test('parseBatchRows trims lines and drops empty lines', () => {
  assert.deepEqual(parseBatchRows(''), []);
  assert.deepEqual(parseBatchRows('  \n\r\n\t '), []);
  assert.deepEqual(parseBatchRows('  apple \r\n\n banana \n  cherry\r\n'), ['apple', 'banana', 'cherry']);
});

test('prepareBatchRuns enforces 1..50 row limit and resolves multi-slot templates', () => {
  const empty = prepareBatchRuns({
    template: '{{url}} 요약해줘',
    batchSlotName: 'url',
    rawRowsText: '   \n\n',
  });
  assert.equal(empty.ok, false);
  assert.match(empty.error, /1줄 이상/);

  const tooManyLines = Array.from({ length: MAX_BATCH_ROWS + 1 }, (_, i) => `item-${i + 1}`).join('\n');
  const overLimit = prepareBatchRuns({
    template: '{{url}} 요약해줘',
    batchSlotName: 'url',
    rawRowsText: tooManyLines,
  });
  assert.equal(overLimit.ok, false);
  assert.match(overLimit.error, /50/);
  assert.match(overLimit.error, /51/);

  const exactLimitLines = Array.from({ length: MAX_BATCH_ROWS }, (_, i) => `item-${i + 1}`).join('\n');
  const atLimit = prepareBatchRuns({
    template: '{{url}} 요약해줘',
    batchSlotName: 'url',
    rawRowsText: exactLimitLines,
  });
  assert.equal(atLimit.ok, true);
  assert.equal(atLimit.rows.length, MAX_BATCH_ROWS);

  const single = prepareBatchRuns({
    template: '{{city}} {{when|오늘}} 날씨',
    batchSlotName: 'city',
    rawRowsText: '서울',
    sharedValues: { when: '내일' },
  });
  assert.equal(single.ok, true);
  assert.deepEqual(single.rows, [{ index: 1, input: '서울', prompt: '서울 내일 날씨' }]);

  const tooLongRow = prepareBatchRuns({
    template: '{{q}}',
    batchSlotName: 'q',
    rawRowsText: `ok\n${'가'.repeat(501)}`,
  });
  assert.equal(tooLongRow.ok, false);
  assert.match(tooLongRow.error, /2행/);
});

test('runBatchSequentially runs one row at a time and continues on failure', async () => {
  let active = 0;
  let maxActive = 0;
  const order = [];

  const { results, cancelled } = await runBatchSequentially({
    rows: [
      { index: 1, input: 'a', prompt: 'run a' },
      { index: 2, input: 'b', prompt: 'run b' },
      { index: 3, input: 'c', prompt: 'run c' },
    ],
    runRow: async (row) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push(row.input);
      await new Promise((r) => setTimeout(r, 10));
      active -= 1;
      if (row.input === 'b') return { ok: false, outcome: 'error', text: 'failed b', threadId: 't2' };
      return { ok: true, outcome: 'done', text: `ok ${row.input}`, threadId: `t${row.index}` };
    },
  });

  assert.equal(maxActive, 1);
  assert.equal(cancelled, false);
  assert.deepEqual(order, ['a', 'b', 'c']);
  assert.deepEqual(results.map((r) => r.status), ['done', 'error', 'done']);
  assert.equal(summarizeBatchOutcome(results), 'error');
});

test('runBatchSequentially stops remaining rows when cancelled', async () => {
  let stopRequested = false;
  const ran = [];

  const { results, cancelled } = await runBatchSequentially({
    rows: [
      { index: 1, input: 'a', prompt: 'run a' },
      { index: 2, input: 'b', prompt: 'run b' },
      { index: 3, input: 'c', prompt: 'run c' },
    ],
    isCancelled: () => stopRequested,
    runRow: async (row) => {
      ran.push(row.input);
      if (row.input === 'b') {
        stopRequested = true;
        return { ok: false, outcome: 'stopped', text: 'stopped', threadId: 't2' };
      }
      return { ok: true, outcome: 'done', text: 'ok', threadId: 't1' };
    },
  });

  assert.equal(cancelled, true);
  assert.deepEqual(ran, ['a', 'b']);
  assert.deepEqual(results.map((r) => r.status), ['done', 'stopped', 'cancelled']);
  assert.equal(results[2].threadId, null);
  assert.equal(summarizeBatchOutcome(results), 'stopped');
});

test('formatBatchRefusalReason maps refusal keys to localized refuse.* messages', () => {
  setLocale('ko');
  assert.equal(formatBatchRefusalReason('bridge_offline'), t('refuse.bridgeOffline'));
  assert.equal(formatBatchRefusalReason('agy_not_ready'), t('refuse.agyNotReady'));
  assert.equal(formatBatchRefusalReason('no_tab'), t('refuse.noTab'));
  assert.equal(formatBatchRefusalReason('busy'), t('refuse.busy'));
  assert.equal(formatBatchRefusalReason('stopped'), '');
  assert.equal(formatBatchRefusalReason(''), '');

  setLocale('en');
  assert.equal(formatBatchRefusalReason('bridge_offline'), t('refuse.bridgeOffline'));
  assert.match(formatBatchRefusalReason('bridge_offline'), /bridge server/i);
});

test('runBatchSequentially aborts remaining rows when a row is refused with abortBatch', async () => {
  const ran = [];
  const { results, cancelled } = await runBatchSequentially({
    rows: [
      { index: 1, input: 'a', prompt: 'run a' },
      { index: 2, input: 'b', prompt: 'run b' },
      { index: 3, input: 'c', prompt: 'run c' },
    ],
    runRow: async (row) => {
      ran.push(row.input);
      if (row.input === 'b') {
        return {
          ok: false,
          outcome: 'error',
          text: formatBatchRefusalReason('bridge_offline'),
          threadId: null,
          abortBatch: true,
        };
      }
      return { ok: true, outcome: 'done', text: 'ok', threadId: 't1' };
    },
  });

  assert.equal(cancelled, true);
  assert.deepEqual(ran, ['a', 'b']);
  assert.deepEqual(results.map((r) => r.status), ['done', 'error', 'cancelled']);
  assert.equal(results[1].result, t('refuse.bridgeOffline'));
  assert.equal(results[2].outcome, 'stopped');
  assert.equal(results[2].threadId, null);
  assert.equal(summarizeBatchOutcome(results), 'stopped');
});

test('RunHistoryStore.recordBatch stores parent summary and stays compatible with search and export', async () => {
  const prevChrome = globalThis.chrome;
  globalThis.chrome = createMockChromeStorage();
  try {
    const store = new RunHistoryStore();
    const child = await store.recordTurn({
      threadId: null,
      batchMeta: { batchId: 'b1', rowIndex: 1, totalRows: 2, input: 'alpha' },
      turn: {
        goal: 'alpha 요약',
        startedAt: 1000,
        endedAt: 1500,
        outcome: 'done',
        result: 'alpha 결과',
        stepCount: 2,
        steps: [],
      },
      now: 1500,
    });
    assert.ok(child?.id);
    assert.equal(child.batchMeta.rowIndex, 1);

    const parent = await store.recordBatch({
      goal: '/sum · 일괄 실행 (2행)',
      command: '/sum',
      totalRows: 2,
      rows: [
        { index: 1, input: 'alpha', status: 'done', outcome: 'done', result: 'alpha 결과', stepCount: 2, threadId: child.id },
        { index: 2, input: 'beta', status: 'error', outcome: 'error', result: '실패', stepCount: 1, threadId: null },
      ],
      outcome: 'error',
      createdAt: 1000,
      now: 2000,
    });

    const list = await store.list();
    assert.equal(list.length, 1);
    assert.equal(list.some((item) => item.id === child.id), false);
    const parentSummary = list.find((item) => item.id === parent.id);
    assert.equal(parentSummary.isBatch, true);
    assert.equal(parentSummary.batchTotal, 2);
    assert.equal(parentSummary.outcome, 'error');
    assert.equal(searchThreads(list, 'beta').length, 1);
    const combined = [summarizeThread(child), summarizeThread(parent)];
    assert.deepEqual(searchThreads(combined, 'alpha').map((item) => item.id), [parent.id]);
    assert.equal((await store.get(child.id))?.id, child.id);
    assert.equal(summarizeThread(parent).isBatch, true);

    const backing = await globalThis.chrome.storage.local.get(null);
    assert.equal(backing[HISTORY_INDEX_VERSION_KEY], HISTORY_INDEX_VERSION);
    await globalThis.chrome.storage.local.set({ [HISTORY_INDEX_VERSION_KEY]: HISTORY_INDEX_VERSION - 1 });
    const migratedList = await store.list();
    assert.deepEqual(migratedList.map((item) => item.id), [parent.id]);

    const md = formatHistoryExport([parent], 'markdown');
    assert.match(md, /일괄 실행 행/);
    assert.match(md, /alpha/);
    assert.match(md, /beta/);

    const json = JSON.parse(formatHistoryExport([parent], 'json'));
    assert.equal(json.threads[0].batch.rows.length, 2);
    assert.ok(HISTORY_INDEX_KEY);
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test('50-row batch does not evict 100 existing visible entries and prunes children when parent is pruned', async () => {
  const prevChrome = globalThis.chrome;
  globalThis.chrome = createMockChromeStorage();
  try {
    const store = new RunHistoryStore();
    const existingIds = [];
    for (let i = 1; i <= 100; i += 1) {
      const saved = await store.recordTurn({
        threadId: null,
        turn: {
          goal: `existing ${i}`,
          startedAt: i * 10,
          endedAt: i * 10 + 5,
          outcome: 'done',
          result: `ok ${i}`,
          stepCount: 1,
          steps: [],
        },
        now: i * 10 + 5,
      });
      existingIds.push(saved.id);
    }

    const childRows = [];
    for (let r = 1; r <= 50; r += 1) {
      const ts = 10000 + r * 10;
      const child = await store.recordTurn({
        threadId: null,
        batchMeta: { batchId: 'b_cap', rowIndex: r, totalRows: 50, input: `row ${r}` },
        turn: {
          goal: `row ${r}`,
          startedAt: ts,
          endedAt: ts + 5,
          outcome: 'done',
          result: `res ${r}`,
          stepCount: 1,
          steps: [],
        },
        now: ts + 5,
      });
      childRows.push({
        index: r,
        input: `row ${r}`,
        status: 'done',
        outcome: 'done',
        result: `res ${r}`,
        stepCount: 1,
        threadId: child.id,
      });
    }

    const parent = await store.recordBatch({
      goal: '/batch · 일괄 실행 (50행)',
      command: '/batch',
      totalRows: 50,
      rows: childRows,
      outcome: 'done',
      createdAt: 10000,
      now: 11000,
    });

    const visibleList = await store.list();
    assert.equal(visibleList.length, 100);
    assert.equal(visibleList[0].id, parent.id);
    for (const oldId of existingIds.slice(1)) {
      assert.ok(visibleList.some((entry) => entry.id === oldId));
      assert.ok(await store.get(oldId));
    }
    assert.equal(await store.get(existingIds[0]), null);
    for (const row of childRows) {
      assert.ok(await store.get(row.threadId));
    }

    for (let j = 1; j <= 100; j += 1) {
      const ts = 20000 + j * 10;
      await store.recordTurn({
        threadId: null,
        turn: {
          goal: `newer ${j}`,
          startedAt: ts,
          endedAt: ts + 5,
          outcome: 'done',
          result: `ok ${j}`,
          stepCount: 1,
          steps: [],
        },
        now: ts + 5,
      });
    }

    assert.equal(await store.get(parent.id), null);
    const backing = await globalThis.chrome.storage.local.get(null);
    assert.equal(backing[threadStorageKey(parent.id)], undefined);
    for (const row of childRows) {
      assert.equal(await store.get(row.threadId), null);
      assert.equal(backing[threadStorageKey(row.threadId)], undefined);
    }
    assert.equal(backing[HISTORY_INDEX_KEY].some((entry) => entry.id === parent.id || entry.isBatchChild), false);
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test('RunHistoryStore.remove deletes batch parent along with all child threads and index entries', async () => {
  const prevChrome = globalThis.chrome;
  globalThis.chrome = createMockChromeStorage();
  try {
    const store = new RunHistoryStore();
    const keep = await store.recordTurn({
      threadId: null,
      turn: {
        goal: 'keep me',
        startedAt: 500,
        endedAt: 600,
        outcome: 'done',
        result: 'kept',
        stepCount: 1,
        steps: [],
      },
      now: 600,
    });
    const child1 = await store.recordTurn({
      threadId: null,
      batchMeta: { batchId: 'b_del', rowIndex: 1, totalRows: 2, input: 'one' },
      turn: { goal: 'one', startedAt: 1000, endedAt: 1100, outcome: 'done', result: 'r1', stepCount: 1, steps: [] },
      now: 1100,
    });
    const child2 = await store.recordTurn({
      threadId: null,
      batchMeta: { batchId: 'b_del', rowIndex: 2, totalRows: 2, input: 'two' },
      turn: { goal: 'two', startedAt: 1200, endedAt: 1300, outcome: 'done', result: 'r2', stepCount: 1, steps: [] },
      now: 1300,
    });
    const parent = await store.recordBatch({
      goal: '/del · 일괄 실행 (2행)',
      command: '/del',
      totalRows: 2,
      rows: [
        { index: 1, input: 'one', status: 'done', outcome: 'done', result: 'r1', stepCount: 1, threadId: child1.id },
        { index: 2, input: 'two', status: 'done', outcome: 'done', result: 'r2', stepCount: 1, threadId: child2.id },
      ],
      outcome: 'done',
      createdAt: 1000,
      now: 1400,
    });

    await store.remove(parent.id);

    const list = await store.list();
    assert.deepEqual(list.map((entry) => entry.id), [keep.id]);
    assert.equal(await store.get(parent.id), null);
    assert.equal(await store.get(child1.id), null);
    assert.equal(await store.get(child2.id), null);
    const backing = await globalThis.chrome.storage.local.get(null);
    assert.deepEqual(backing[HISTORY_INDEX_KEY].map((entry) => entry.id), [keep.id]);
    assert.equal(backing[threadStorageKey(parent.id)], undefined);
    assert.equal(backing[threadStorageKey(child1.id)], undefined);
    assert.equal(backing[threadStorageKey(child2.id)], undefined);
    assert.ok(backing[threadStorageKey(keep.id)]);
  } finally {
    globalThis.chrome = prevChrome;
  }
});
