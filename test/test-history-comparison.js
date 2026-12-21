import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  RunHistoryStore, HISTORY_INDEX_KEY, HISTORY_INDEX_VERSION_KEY, HISTORY_INDEX_VERSION,
  compareScheduledResults, summarizeThread, threadStorageKey,
} from '../extension/history/run-history.js';

const base = Date.now();

async function withStorage(callback, seed = {}) {
  const previous = globalThis.chrome;
  const data = { [HISTORY_INDEX_VERSION_KEY]: HISTORY_INDEX_VERSION, ...structuredClone(seed) };
  globalThis.chrome = { storage: { local: {
    async get(keys) {
      return Object.fromEntries([keys].flat().filter((key) => key in data).map((key) => [key, structuredClone(data[key])]));
    },
    async set(items) { Object.assign(data, structuredClone(items)); },
    async remove(keys) { for (const key of [keys].flat()) delete data[key]; },
  } } };
  try {
    await callback(new RunHistoryStore(), data);
  } finally {
    globalThis.chrome = previous;
  }
}

function save(store, offset, result, options = {}) {
  const { startedAt = base + offset - 1, outcome = 'done', ...rest } = options;
  return store.recordTurn({
    scheduled: true,
    shortcutId: 'daily',
    now: base + offset,
    turn: { goal: '가격 확인', startedAt, endedAt: base + offset, outcome, result, steps: [] },
    ...rest,
  });
}

test('line comparison keeps only additions and removals in result order', () => {
  assert.deepEqual(compareScheduledResults('공통\n옛 가격\n끝', '공통\n새 가격\n끝'), {
    status: 'changed',
    lines: [{ type: 'removed', text: '옛 가격' }, { type: 'added', text: '새 가격' }],
  });
  assert.deepEqual(compareScheduledResults('a\nb\na', 'a\na\nc'), {
    status: 'changed', lines: [{ type: 'removed', text: 'b' }, { type: 'added', text: 'c' }],
  });
  assert.deepEqual(compareScheduledResults('a\r\nb', 'a\nb'), { status: 'unchanged', lines: [] });
  assert.deepEqual(compareScheduledResults('', ''), { status: 'unchanged', lines: [] });
  assert.deepEqual(compareScheduledResults('', '추가'), { status: 'changed', lines: [{ type: 'added', text: '추가' }] });
  assert.deepEqual(compareScheduledResults('삭제', ''), { status: 'changed', lines: [{ type: 'removed', text: '삭제' }] });
  assert.deepEqual(compareScheduledResults(null, '처음'), { status: 'unavailable', lines: [] });
});

test('comparison is bounded by the saved 4000 characters even with many lines', () => {
  const unchanged = 'x'.repeat(4000);
  assert.deepEqual(compareScheduledResults(`${unchanged}old`, `${unchanged}new`), { status: 'unchanged', lines: [] });
  const comparison = compareScheduledResults('a\n'.repeat(1999), 'b\n'.repeat(1999));
  assert.equal(comparison.status, 'changed');
  assert.equal(comparison.lines.length, 3998);
  assert.equal(comparison.lines.filter((line) => line.type === 'removed' && line.text === 'a').length, 1999);
  assert.equal(comparison.lines.filter((line) => line.type === 'added' && line.text === 'b').length, 1999);
});

test('line alignment produces minimal edits for repeated and reordered lines', () => {
  const sequences = [[], ['a'], ['b'], ['a', 'a'], ['a', 'b'], ['b', 'a'], ['a', 'b', 'a'], ['b', 'a', 'b']];
  for (const before of sequences) {
    for (const after of sequences) {
      const lengths = Array.from({ length: before.length + 1 }, () => Array(after.length + 1).fill(0));
      for (let i = 1; i <= before.length; i++) {
        for (let j = 1; j <= after.length; j++) {
          lengths[i][j] = before[i - 1] === after[j - 1]
            ? lengths[i - 1][j - 1] + 1 : Math.max(lengths[i - 1][j], lengths[i][j - 1]);
        }
      }
      const comparison = compareScheduledResults(before.join('\n'), after.join('\n'));
      assert.equal(comparison.lines.length, before.length + after.length - 2 * lengths[before.length][after.length]);
    }
  }
});

test('scheduled successes persist shortcut identity and compare the last eligible run', async () => {
  await withStorage(async (store, data) => {
    const first = await save(store, 100, '공통\n이전');
    assert.deepEqual(first.comparison, { status: 'unavailable', lines: [] });
    assert.equal(first.shortcutId, 'daily');
    await save(store, 200, '실패', { outcome: 'error' });
    await save(store, 300, '중지', { outcome: 'stopped' });
    await save(store, 400, '상한', { outcome: 'paused' });
    await save(store, 500, '수동', { scheduled: false });
    await save(store, 600, '다른 단축키', { shortcutId: 'another' });
    await save(store, 700, '이전 형식', { shortcutId: null });
    const current = await save(store, 800, '공통\n현재');
    assert.deepEqual(current.comparison, {
      status: 'changed', lines: [{ type: 'removed', text: '이전' }, { type: 'added', text: '현재' }],
    });
    assert.deepEqual(data[threadStorageKey(current.id)].comparison, current.comparison);
    assert.equal((await store.list()).find((entry) => entry.id === current.id).shortcutId, 'daily');
    assert.deepEqual((await save(store, 900, '공통\n현재')).comparison, { status: 'unchanged', lines: [] });
  });
});

test('prior lookup is chronological rather than insertion or index order', async () => {
  await withStorage(async (store) => {
    await save(store, 900, '미래', { startedAt: base + 800 });
    await save(store, 600, '직전', { startedAt: base + 400 });
    await save(store, 500, '더 오래된 실행', { startedAt: base + 100 });
    await save(store, 700, '같은 시작 시각', { startedAt: base + 650 });
    const current = await save(store, 750, '직전', { startedAt: base + 650 });
    assert.deepEqual(current.comparison, { status: 'unchanged', lines: [] });
  });
});

test('completion must be strictly earlier and the current thread is never its own baseline', async () => {
  await withStorage(async (store) => {
    await save(store, 500, '동시 완료', { startedAt: base + 100 });
    const current = await save(store, 500, '현재', { startedAt: base + 300 });
    assert.equal(current.comparison.status, 'unavailable');
    const isolated = await save(store, 600, '첫 실행', { shortcutId: 'isolated' });
    const updated = await save(store, 700, '첫 실행', { threadId: isolated.id, shortcutId: 'isolated' });
    assert.equal(updated.comparison.status, 'unavailable');
  });
});

test('empty successful results are valid baselines and non-success/manual runs have no comparison', async () => {
  await withStorage(async (store) => {
    await save(store, 100, '');
    assert.deepEqual((await save(store, 200, '')).comparison, { status: 'unchanged', lines: [] });
    assert.deepEqual((await save(store, 300, '추가')).comparison.lines, [{ type: 'added', text: '추가' }]);
    for (const outcome of ['error', 'stopped', 'paused']) {
      assert.equal((await save(store, 400, '오류', { outcome })).comparison, undefined);
    }
    assert.equal((await save(store, 500, '수동', { scheduled: false })).comparison, undefined);
    assert.equal((await save(store, 600, 'id 없음', { shortcutId: null })).comparison.status, 'unavailable');
  });
});

test('comparison uses clipped saved results rather than discarded answer tails', async () => {
  await withStorage(async (store) => {
    const first = await save(store, 100, `${'x'.repeat(4000)}old`);
    const current = await save(store, 200, `${'x'.repeat(4000)}new`);
    assert.equal(first.turns[0].result.length, 4000);
    assert.equal(current.turns[0].result, first.turns[0].result);
    assert.equal(current.comparison.status, 'unchanged');
  });
});

test('version 2 indexes are rebuilt with shortcut ids while legacy records remain readable', async () => {
  const identified = {
    id: 'identified', goal: '예약', scheduled: true, shortcutId: 'daily',
    createdAt: base + 100, updatedAt: base + 200,
    turns: [{ goal: '예약', outcome: 'done', result: '저장된 결과', steps: [], startedAt: base + 100, endedAt: base + 200 }],
  };
  const legacy = { ...identified, id: 'legacy', shortcutId: undefined };
  const summaries = [identified, legacy].map((thread) => {
    const summary = summarizeThread(thread);
    delete summary.shortcutId;
    return summary;
  });
  await withStorage(async (store, data) => {
    const index = await store.list();
    assert.equal(data[HISTORY_INDEX_VERSION_KEY], HISTORY_INDEX_VERSION);
    assert.equal(index.find((entry) => entry.id === 'identified').shortcutId, 'daily');
    assert.equal(index.find((entry) => entry.id === 'legacy').shortcutId, null);
    assert.equal((await store.get('legacy')).turns[0].result, '저장된 결과');
    assert.equal((await save(store, 300, '저장된 결과')).comparison.status, 'unchanged');
  }, {
    [HISTORY_INDEX_VERSION_KEY]: 2,
    [HISTORY_INDEX_KEY]: summaries,
    [threadStorageKey(identified.id)]: identified,
    [threadStorageKey(legacy.id)]: legacy,
  });
});

