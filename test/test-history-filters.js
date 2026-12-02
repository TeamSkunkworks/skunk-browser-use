import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentLoop } from '../extension/agent/agent-loop.js';
import { formatHistoryExport } from '../extension/history-export.js';
import { setLocale } from '../extension/i18n.js';
import { createSecretVault } from '../extension/secret-values.js';
import {
  HISTORY_INDEX_KEY,
  HISTORY_INDEX_VERSION,
  HISTORY_INDEX_VERSION_KEY,
  OUTCOME_LABELS,
  RunHistoryStore,
  buildTurnRecord,
  outcomeLabel,
  searchThreads,
  summarizeThread,
  threadStorageKey,
} from '../extension/run-history.js';

function withStorage(fn, seed = {}) {
  const previous = globalThis.chrome;
  const data = structuredClone(seed);
  const reads = [];
  const requests = [];
  globalThis.chrome = {
    storage: {
      local: {
        async get(keys) {
          requests.push([keys].flat());
          reads.push(...[keys].flat());
          return Object.fromEntries(
            [keys].flat().filter((key) => key in data).map((key) => [key, structuredClone(data[key])]),
          );
        },
        async set(items) {
          Object.assign(data, structuredClone(items));
        },
        async remove(keys) {
          for (const key of [keys].flat()) delete data[key];
        },
      },
    },
  };
  return fn(new RunHistoryStore(), data, reads, requests).finally(() => {
    globalThis.chrome = previous;
  });
}

test('summarizeThread keeps the last turn tokens next to the thread total', () => {
  const withTokens = (totalTokens) => ({ metrics: { totals: { tokenReports: 1, totalTokens } } });
  const multiTurn = summarizeThread({
    id: 't3',
    goal: '여러 턴',
    turns: [
      { goal: '여러 턴', outcome: 'done', steps: [], ...withTokens(6000) },
      { goal: '후속 질문', outcome: 'done', steps: [], ...withTokens(4000) },
    ],
  });
  assert.equal(multiTurn.totalTokens, 10000);
  assert.equal(multiTurn.lastTurnTokens, 4000);

  const unreported = summarizeThread({ id: 't4', goal: '토큰 없음', turns: [{ goal: '토큰 없음', outcome: 'done', steps: [] }] });
  assert.equal(unreported.lastTurnTokens, null);

  const batch = summarizeThread({
    id: 'b1',
    batch: {
      rows: [
        { index: 1, input: 'a', status: 'done', totalTokens: 500, hasTokens: true },
        { index: 2, input: 'b', status: 'done', totalTokens: 300, hasTokens: true },
      ],
    },
  });
  assert.equal(batch.lastTurnTokens, 300);
});

test('summarizeThread stores 80-char result head and up to 8 navigation hosts', () => {
  const longResult = `${'r'.repeat(79)}😀tail_hidden`;
  const navSteps = Array.from({ length: 10 }, (_, i) => ({
    step: i + 1,
    action: `${i % 2 === 0 ? 'navigate' : 'new_tab'} https://Site${i}.Example.com/path/${i}`,
  }));
  navSteps.push(
    { step: 11, action: 'navigate https://site0.example.com/duplicate' },
    { step: 12, action: 'click [Ref 1]' },
    { step: 13, action: 'navigate about:blank' },
    { step: 14, action: 'navigate chrome://settings' },
  );
  const summary = summarizeThread({
    id: 't1',
    goal: '도메인 수집',
    turns: [{ goal: '도메인 수집', outcome: 'done', result: longResult, steps: navSteps }],
  });

  assert.equal(summary.result, 'r'.repeat(79));
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(summary.result));
  assert.deepEqual(summary.domains, Array.from({ length: 8 }, (_, i) => `site${i}.example.com`));
  assert.deepEqual(searchThreads([summary], 'rrrr'), [summary]);
  assert.deepEqual(searchThreads([summary], 'tail_hidden'), []);
  assert.deepEqual(searchThreads([summary], 'site7.example.com'), [summary]);
  assert.deepEqual(searchThreads([summary], 'site8.example.com'), []);
});

test('summarizeThread falls back to earlier non-empty turn result and ignores non-http steps', () => {
  const summary = summarizeThread({
    id: 't2',
    goal: '다중 턴',
    turns: [
      {
        goal: '다중 턴',
        outcome: 'done',
        result: '첫 번째 응답 요약입니다',
        steps: [
          { step: 1, action: 'navigate about:blank' },
          { step: 2, action: 'navigate chrome://extensions' },
          { step: 3, action: 'navigate https://Docs.GitHub.com/ko' },
        ],
      },
      { goal: '후속 질문', outcome: 'stopped', result: '', steps: [] },
    ],
  });

  assert.equal(summary.result, '첫 번째 응답 요약입니다');
  assert.deepEqual(summary.domains, ['docs.github.com']);
  assert.deepEqual(searchThreads([summary], '응답 docs.github.com'), [summary]);
  assert.deepEqual(searchThreads([summary], 'extensions'), []);
});

test('searchThreads filters by outcome, scheduled flag, preset period, and local custom dates', () => {
  const day = 86400000;
  const now = new Date(2026, 10, 12, 15, 0, 0, 0).getTime();
  const make = (id, { outcome, scheduled = false, startedAt, goal = id, result = '', domains = [] }) => ({
    id, goal, scheduled, startedAt, updatedAt: startedAt + 1000, outcome, result, domains, searchText: '',
  });
  const entries = [
    make('today_done', {
      outcome: 'done',
      startedAt: new Date(2026, 10, 12, 9, 0, 0).getTime(),
      result: '성공 결과',
      domains: ['example.com'],
    }),
    make('week_err_sched', {
      outcome: 'error',
      scheduled: true,
      startedAt: now - 7 * day,
      result: '예약 실패',
      domains: ['shop.example.org'],
    }),
    make('month_stopped', {
      outcome: 'stopped',
      startedAt: now - 10 * day,
    }),
    make('month_paused_sched', {
      outcome: 'paused',
      scheduled: true,
      startedAt: now - 30 * day,
    }),
    make('old_done', {
      outcome: 'done',
      startedAt: now - 40 * day,
    }),
    make('missing_start', {
      outcome: 'done',
      startedAt: 0,
    }),
  ];

  assert.deepEqual(searchThreads(entries, '', { outcome: 'done' }).map((e) => e.id), ['today_done', 'old_done', 'missing_start']);
  assert.deepEqual(searchThreads(entries, '', { outcome: 'error' }).map((e) => e.id), ['week_err_sched']);
  assert.deepEqual(searchThreads(entries, '', { outcome: 'stopped' }).map((e) => e.id), ['month_stopped']);
  assert.deepEqual(searchThreads(entries, '', { outcome: 'paused' }).map((e) => e.id), ['month_paused_sched']);
  assert.deepEqual(searchThreads(entries, '', { outcome: 'scheduled' }).map((e) => e.id), ['week_err_sched', 'month_paused_sched']);

  assert.deepEqual(searchThreads(entries, '', { period: '7d', now }).map((e) => e.id), ['today_done', 'week_err_sched']);
  assert.deepEqual(
    searchThreads(entries, '', { period: '30d', now }).map((e) => e.id),
    ['today_done', 'week_err_sched', 'month_stopped', 'month_paused_sched'],
  );

  assert.deepEqual(
    searchThreads(entries, '', { period: 'custom', dateFrom: '2026-11-12', dateTo: '2026-11-12' }).map((e) => e.id),
    ['today_done'],
  );
  assert.deepEqual(
    searchThreads(entries, '', { period: 'custom', dateFrom: '2026-11-01', dateTo: '2026-11-05' }).map((e) => e.id),
    ['week_err_sched', 'month_stopped'],
  );
  assert.deepEqual(
    searchThreads(entries, '', { period: 'custom', dateTo: '2026-10-15' }).map((e) => e.id),
    ['month_paused_sched', 'old_done'],
  );
  assert.deepEqual(
    searchThreads(entries, 'shop.example.org', { outcome: 'scheduled', period: '7d', now }).map((e) => e.id),
    ['week_err_sched'],
  );
});

test('a run that reads the current tab is searchable by hostname without saving the page URL or text', async () => {
  await withStorage(async (store) => {
    const tab = { id: 102, url: 'https://Read.Example.com/private-path?privateQuery=yes' };
    globalThis.chrome.tabs = { get: async () => tab, query: async () => [tab] };
    const loop = new AgentLoop({
      cdpController: {
        async takeSnapshot() {
          return { url: tab.url, visibleText: 'private page text', interactiveElements: [] };
        },
        hasBlockingDialog() { return false; },
      },
    });
    const result = await loop.start({
      goal: 'summarize',
      targetTabId: tab.id,
      bridgeClient: {
        async queryAction() { return { success: true, action: { action: 'done', message: 'summary' } }; },
      },
    });
    assert.equal(result.success, true);
    const thread = await store.recordTurn({ turn: {
      goal: 'summarize',
      result: 'summary',
      outcome: 'done',
      observedHosts: [...loop.observedHosts],
    } });
    const [summary] = await store.list();
    assert.deepEqual(summary.domains, ['read.example.com']);
    assert.deepEqual(searchThreads([summary], 'read.example.com'), [summary]);
    assert.doesNotMatch(JSON.stringify(thread), /private-path|privateQuery|private page text/);
  });
});

test('version 3 indexes are rebuilt once to populate result and domains, and searches read only the index', async () => {
  const thread = {
    id: 'v3_thread',
    goal: '가격 조회',
    scheduled: false,
    shortcutId: null,
    createdAt: 1000,
    updatedAt: 2000,
    turns: [{
      goal: '가격 조회',
      startedAt: 1000,
      endedAt: 2000,
      outcome: 'done',
      result: '현재 가격은 12,000원입니다.',
      steps: [{ step: 1, action: 'navigate https://shop.example.com/item' }],
    }],
  };
  const legacySummary = summarizeThread(thread);
  delete legacySummary.result;
  delete legacySummary.domains;

  await withStorage(async (store, data, reads) => {
    const listed = await store.list();
    assert.equal(data[HISTORY_INDEX_VERSION_KEY], HISTORY_INDEX_VERSION);
    assert.equal(listed[0].result, '현재 가격은 12,000원입니다.');
    assert.deepEqual(listed[0].domains, ['shop.example.com']);

    reads.length = 0;
    const secondList = await store.list();
    assert.ok(reads.every((key) => key !== threadStorageKey(thread.id)));
    assert.deepEqual(searchThreads(secondList, '12,000원 shop.example.com').map((e) => e.id), [thread.id]);
  }, {
    [HISTORY_INDEX_VERSION_KEY]: 3,
    [HISTORY_INDEX_KEY]: [legacySummary],
    [threadStorageKey(thread.id)]: thread,
  });
});

test('needs_confirm outcome is labeled 확인 필요 and filtered separately from error and paused', () => {
  const entries = [{
    id: 'confirm_1',
    goal: '위험 작업 확인',
    scheduled: false,
    startedAt: Date.UTC(2026, 10, 12, 14, 0, 0),
    updatedAt: Date.UTC(2026, 10, 12, 14, 1, 0),
    outcome: 'needs_confirm',
    result: '',
    domains: [],
    searchText: '',
  }];
  assert.equal(OUTCOME_LABELS.needs_confirm, '확인 필요');
  assert.equal(outcomeLabel('needs_confirm'), '확인 필요');
  setLocale('en');
  try {
    assert.equal(outcomeLabel('needs_confirm'), 'Needs confirmation');
  } finally {
    setLocale('ko');
  }
  assert.deepEqual(searchThreads(entries, '', { outcome: 'error' }), []);
  assert.deepEqual(searchThreads(entries, '', { outcome: 'paused' }), []);
  assert.deepEqual(searchThreads(entries, '', { outcome: 'needs_confirm' }).map((e) => e.id), ['confirm_1']);
});

test('Markdown export follows the locale while keeping saved text and JSON unchanged', (context) => {
  setLocale('ko');
  context.after(() => setLocale('ko'));
  const threads = [{
    goal: '결제 확인',
    createdAt: Date.UTC(2026, 10, 12, 14, 0, 0),
    updatedAt: Date.UTC(2026, 10, 12, 14, 1, 0),
    scheduled: false,
    turns: [{
      goal: '결제 확인',
      startedAt: Date.UTC(2026, 10, 12, 14, 0, 0),
      endedAt: Date.UTC(2026, 10, 12, 14, 1, 0),
      durationMs: 60000,
      outcome: 'needs_confirm',
      stepCount: 4,
      masked: false,
      result: '확인이 필요합니다.',
      effort: 'high',
      metrics: { steps: [{ step: 1, usage: { totalTokens: 17 } }] },
      steps: [
        { step: 2, action: 'click', reason: '결제 진행', badge: 'blocked', status: '확인 필요' },
        { step: 3, action: 'read', reason: '완료', badge: 'done', status: '완료' },
        { step: 4, action: 'read', reason: '원문', badge: 'constructor', status: '사용자 지정 상태' },
      ],
    }],
  }];
  const koJson = formatHistoryExport(threads, 'json');
  const korean = formatHistoryExport(threads, 'markdown');
  assert.match(korean, /^- 결과: 확인 필요$/m);
  assert.match(korean, /^#### 추론 강도\n\n```\nhigh\n```$/m);
  assert.match(korean, /^\| 스텝 \| 전체 토큰 \| 토큰 보고 여부 \|$/m);
  assert.match(korean, /^차단됨 · 확인 필요$/m);
  assert.match(korean, /^완료 · 완료$/m);
  setLocale('en');
  const markdown = formatHistoryExport(threads, 'markdown');
  assert.match(markdown, /^# Conversation and run history$/m);
  assert.match(markdown, /^- Result: Needs confirmation$/m);
  assert.match(markdown, /Only the most recently saved steps are included \(3 of 4\)\./);
  assert.match(markdown, /^Blocked · Needs confirmation$/m);
  assert.match(markdown, /^Done · Done$/m);
  assert.match(markdown, /^constructor · 사용자 지정 상태$/m);
  assert.match(markdown, /Reason:\n\n```\n완료\n```/);
  assert.match(markdown, /### Goal\n\n```\n결제 확인\n```/);
  assert.match(markdown, /#### Answer or error\n\n```\n확인이 필요합니다\.\n```/);
  assert.match(markdown, /^#### Effort\n\n```\nhigh\n```$/m);
  assert.match(markdown, /^\| Step \| Total tokens \| Tokens reported \|$/m);
  assert.equal(formatHistoryExport(threads, 'json'), koJson);
});

test('Markdown export localizes saved step status codes and token reporting', (context) => {
  context.after(() => setLocale('ko'));
  const turn = buildTurnRecord({
    goal: 'Check history',
    stepCount: 5,
    steps: [
      { step: 1, action: 'click', reason: 'Open details', status: 'success' },
      { step: 2, action: 'click', reason: 'Missing target', status: 'failed' },
      { step: 3, action: 'replay', reason: 'Page changed', status: 'interrupted' },
      { step: 4, action: 'click', reason: 'Skip target', status: 'skipped' },
      { step: 5, action: 'read', reason: 'Custom result', status: 'custom_status' },
    ],
    metrics: { steps: [{ step: 1, usage: { totalTokens: 17 } }, { step: 2 }] },
  });
  const threads = [{ goal: turn.goal, turns: [turn] }];

  setLocale('ko');
  const korean = formatHistoryExport(threads, 'markdown');
  assert.deepEqual([...korean.matchAll(/^결과:\n\n```\n(.+)\n```$/gm)].map((match) => match[1]),
    ['완료', '실패', '중지됨', '건너뜀', 'custom_status']);
  assert.match(korean, /^\| 1 \| 17 \| 예 \|\n\| 2 \| — \| 아니요 \|$/m);

  setLocale('en');
  const english = formatHistoryExport(threads, 'markdown');
  assert.deepEqual([...english.matchAll(/^Result:\n\n```\n(.+)\n```$/gm)].map((match) => match[1]),
    ['Done', 'Failed', 'Stopped', 'Skipped', 'custom_status']);
  assert.match(english, /^\| 1 \| 17 \| Yes \|\n\| 2 \| — \| No \|$/m);
});

test('batch export loads retained row details in one body read and marks missing rows in both formats', async () => {
  const now = Date.now();
  const turn = {
    goal: '행 목표',
    startedAt: now - 100,
    endedAt: now,
    durationMs: 100,
    outcome: 'done',
    masked: true,
    stepCount: 1,
    steps: [{ step: 1, action: 'type •••', reason: 'marker-sensitive', badge: 'OK', status: '완료' }],
    metrics: { totals: { totalTokens: 17 }, steps: [{ step: 1, durationMs: 80, usage: { totalTokens: 17 } }] },
  };
  const thread = (id, goal, updatedAt = now) => ({
    id, goal, createdAt: now - 100, updatedAt, turns: [{ ...turn, goal, endedAt: updatedAt }],
  });
  const child = { ...thread('child', '행 목표'), batchMeta: { batchId: 'batch', rowIndex: 1 } };
  const missing = { ...thread('missing', '누락 행'), batchMeta: { batchId: 'batch', rowIndex: 2 } };
  const parent = {
    ...thread('parent', '점검 일괄'),
    turns: [],
    batch: { outcome: 'done', totalRows: 3, rows: [
      { index: 1, input: '첫 행', status: 'done', threadId: child.id },
      { index: 2, input: '둘째 행', status: 'done', threadId: missing.id },
      { index: 3, input: '셋째 행', status: 'cancelled', threadId: null },
    ] },
  };
  const normal = thread('normal', '점검 단일', now - 1);
  const excluded = { ...thread('excluded', '점검 실패'), turns: [{ ...turn, outcome: 'error' }] };
  const vault = createSecretVault([{ name: 'marker', value: 'marker-sensitive', domains: ['example.com'] }]);
  await withStorage(async (store, data, reads, requests) => {
    for (const mode of ['list', 'detail']) {
      reads.length = 0;
      requests.length = 0;
      const index = await store.prune(now);
      const selection = mode === 'list'
        ? searchThreads(index, '점검', { outcome: 'done', period: '7d', now })
        : index.filter(({ id }) => id === parent.id);
      const threads = vault.redact(await store.readExportThreads(index, selection));
      const json = formatHistoryExport(threads, 'json');
      const markdown = formatHistoryExport(threads, 'markdown');
      const exported = JSON.parse(json).threads;
      assert.deepEqual(exported.map(({ id }) => id), mode === 'list' ? [parent.id, normal.id] : [parent.id]);
      const [saved, deleted, cancelled] = exported[0].batch.rows;
      assert.equal(saved.thread.turns[0].steps[0].action, 'type •••');
      assert.equal(saved.thread.turns[0].steps[0].reason, '{{secret:marker}}');
      assert.deepEqual(saved.thread.turns[0].metrics, turn.metrics);
      assert.equal(deleted.thread, null);
      assert.equal(Object.hasOwn(cancelled, 'thread'), false);
      assert.match(markdown, /#### 행 #1[\s\S]*type •••[\s\S]*전체 토큰[\s\S]*\| 17 \|/);
      assert.match(markdown, /#### 행 #2[\s\S]*저장된 행 기록을 찾을 수 없습니다\.[\s\S]*#### 행 #3/);
      assert.doesNotMatch(json + markdown, /marker-sensitive/);
      setLocale('en');
      try {
        const english = formatHistoryExport(threads, 'markdown');
        assert.match(english, /#### Row #1[\s\S]*##### Turn 1[\s\S]*Token and timing metrics/);
        assert.match(english, /#### Row #2[\s\S]*The saved history for this row could not be found\.[\s\S]*#### Row #3[\s\S]*- Result: Not run/);
      } finally {
        setLocale('ko');
      }
      assert.equal(reads.filter((key) => key === HISTORY_INDEX_KEY).length, 1);
      assert.deepEqual(requests.filter((keys) => keys.some((key) => key.startsWith(threadStorageKey('')))), [
        [parent, child, missing, ...(mode === 'list' ? [normal] : [])].map(({ id }) => threadStorageKey(id)),
      ]);
      assert.equal(Object.hasOwn(data[threadStorageKey(parent.id)].batch.rows[0], 'thread'), false);
    }
  }, {
    [HISTORY_INDEX_VERSION_KEY]: HISTORY_INDEX_VERSION,
    [HISTORY_INDEX_KEY]: [parent, child, missing, excluded, normal].map(summarizeThread),
    ...Object.fromEntries([parent, child, excluded, normal].map((entry) => [threadStorageKey(entry.id), entry])),
  });
});
