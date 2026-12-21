import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentLoop } from '../extension/agent/loop/agent-loop.js';
import { formatHistoryExport } from '../extension/history/history-export.js';
import { createHistoryView } from '../extension/history/history-view.js';
import { setLocale, t } from '../extension/shared/i18n.js';
import { createSecretVault } from '../extension/settings/secret-values.js';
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
} from '../extension/history/run-history.js';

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
  assert.equal(multiTurn.totalTokensPartial, true);
  assert.equal(multiTurn.lastTurnTokensPartial, true);

  const unreported = summarizeThread({ id: 't4', goal: '토큰 없음', turns: [{ goal: '토큰 없음', outcome: 'done', steps: [] }] });
  assert.equal(unreported.lastTurnTokens, null);
  assert.equal(unreported.totalTokensPartial, false);
  assert.equal(unreported.lastTurnTokensPartial, false);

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

test('summarizeThread keeps the last executed batch row tokens when later rows never start', () => {
  const summary = summarizeThread({
    batch: {
      rows: [
        { index: 1, input: 'a', status: 'done', totalTokens: 300, hasTokens: true },
        { index: 2, input: 'b', status: 'not_started', hasTokens: false },
        { index: 3, input: 'c', status: 'cancelled', hasTokens: false },
      ],
    },
  });
  assert.equal(summary.lastTurnTokens, 300);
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

test('version 8 indexes recover partial token totals from saved batch children', async () => {
  const child = {
    id: 'partial-child',
    batchMeta: { batchId: 'parent' },
    turns: [{ metrics: { totals: { totalTokens: 0, tokenReports: 1, tokenTotalReports: 1, steps: 2 } } }],
  };
  const parent = {
    id: 'parent',
    batch: {
      rows: [
        { index: 1, status: 'done', threadId: child.id, totalTokens: 0, hasTokens: true },
        { index: 2, status: 'done', totalTokens: 20, hasTokens: true },
      ],
    },
  };
  await withStorage(async (store, data) => {
    const [summary] = await store.list();
    assert.equal(data[HISTORY_INDEX_VERSION_KEY], HISTORY_INDEX_VERSION);
    assert.equal(summary.totalTokens, 20);
    assert.equal(summary.totalTokensPartial, true);
    assert.equal(summary.lastTurnTokens, 20);
    assert.equal(summary.lastTurnTokensPartial, false);
    const saved = await store.get(parent.id);
    assert.equal(summarizeThread(saved).totalTokensPartial, true);
  }, {
    [HISTORY_INDEX_VERSION_KEY]: 8,
    [HISTORY_INDEX_KEY]: [{ id: parent.id }, { id: child.id }],
    [threadStorageKey(parent.id)]: parent,
    [threadStorageKey(child.id)]: child,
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

function createHistoryViewHarness(store, { confirmExport = () => true, confirmSaveScript = () => true } = {}) {
  class FakeClassList {
    constructor(node) {
      this.node = node;
      this.set = new Set();
    }
    sync() {
      this.node._className = [...this.set].join(' ');
    }
    add(...tokens) {
      for (const token of tokens) if (token) this.set.add(token);
      this.sync();
    }
    remove(...tokens) {
      for (const token of tokens) this.set.delete(token);
      this.sync();
    }
    toggle(token, force) {
      const next = force === undefined ? !this.set.has(token) : Boolean(force);
      if (next) this.set.add(token);
      else this.set.delete(token);
      this.sync();
      return next;
    }
    contains(token) {
      return this.set.has(token);
    }
  }

  class FakeElement {
    constructor(tagName, ownerDocument) {
      this.tagName = tagName.toUpperCase();
      this.ownerDocument = ownerDocument;
      this.children = [];
      this.parentElement = null;
      this.dataset = {};
      this.attributes = new Map();
      this.listeners = new Map();
      this.classList = new FakeClassList(this);
      this._className = '';
      this.textContent = '';
      this.innerHTML = '';
      this.value = '';
      this.disabled = false;
      this.type = '';
      this.title = '';
      this.inert = false;
      this.onclick = null;
    }
    get className() {
      return this._className;
    }
    set className(value) {
      this._className = String(value || '');
      this.classList.set = new Set(this._className.split(/\s+/).filter(Boolean));
    }
    get isConnected() {
      let cur = this;
      while (cur.parentElement) cur = cur.parentElement;
      return cur === doc.root;
    }
    setAttribute(name, value) {
      this.attributes.set(name, String(value));
    }
    removeAttribute(name) {
      this.attributes.delete(name);
    }
    getAttribute(name) {
      return this.attributes.get(name) ?? null;
    }
    append(...nodes) {
      for (const node of nodes) {
        if (!node) continue;
        node.parentElement?.removeChild?.(node);
        node.parentElement = this;
        this.children.push(node);
      }
    }
    appendChild(node) {
      this.append(node);
      return node;
    }
    prepend(...nodes) {
      for (const node of [...nodes].reverse()) {
        node.parentElement?.removeChild?.(node);
        node.parentElement = this;
        this.children.unshift(node);
      }
    }
    removeChild(node) {
      const index = this.children.indexOf(node);
      if (index >= 0) {
        this.children.splice(index, 1);
        node.parentElement = null;
      }
    }
    insertBefore(node, ref) {
      node.parentElement?.removeChild?.(node);
      node.parentElement = this;
      const index = ref ? this.children.indexOf(ref) : -1;
      if (index >= 0) this.children.splice(index, 0, node);
      else this.children.push(node);
      return node;
    }
    replaceChildren(...nodes) {
      for (const child of this.children) child.parentElement = null;
      this.children = [];
      this.append(...nodes);
    }
    replaceWith(node) {
      if (!this.parentElement) return;
      const siblings = this.parentElement.children;
      const index = siblings.indexOf(this);
      if (index < 0) return;
      node.parentElement?.removeChild?.(node);
      node.parentElement = this.parentElement;
      siblings.splice(index, 1, node);
      this.parentElement = null;
    }
    contains(node) {
      if (node === this) return true;
      return this.children.some((child) => child.contains(node));
    }
    matches(selector) {
      if (selector === '.settings:not(.hidden)') {
        return this.classList.contains('settings') && !this.classList.contains('hidden');
      }
      if (selector === 'button[data-outcome]') {
        return this.tagName === 'BUTTON' && Object.hasOwn(this.dataset, 'outcome');
      }
      if (selector === 'button[data-period]') {
        return this.tagName === 'BUTTON' && Object.hasOwn(this.dataset, 'period');
      }
      if (selector.startsWith('.')) {
        return this.classList.contains(selector.slice(1));
      }
      return this.tagName.toLowerCase() === selector.toLowerCase();
    }
    closest(selector) {
      let cur = this;
      while (cur) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(selector) {
      const results = [];
      const visit = (node) => {
        for (const child of node.children) {
          if (child.matches(selector)) results.push(child);
          visit(child);
        }
      };
      visit(this);
      return results;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null;
    }
    addEventListener(type, listener) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(listener);
    }
    dispatchEvent(event) {
      const evt = { target: this, preventDefault() {}, ...event };
      for (const listener of this.listeners.get(evt.type) || []) listener(evt);
    }
    focus() {
      this.ownerDocument.activeElement = this;
    }
    getClientRects() {
      return [{}];
    }
  }

  const doc = {
    activeElement: null,
    root: null,
    createElement(tagName) {
      return new FakeElement(tagName, doc);
    },
    createTextNode(text) {
      const node = new FakeElement('#text', doc);
      node.textContent = String(text);
      return node;
    },
    createDocumentFragment() {
      return new FakeElement('#document-fragment', doc);
    },
    getElementById() {
      return null;
    },
  };
  const app = doc.createElement('div');
  doc.root = app;
  const el = (tag, className = '') => {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    return node;
  };
  const drawer = el('aside', 'settings hidden');
  const title = el('h2');
  const btnBack = el('button');
  const btnClear = el('button');
  const search = el('input');
  const listView = el('div');
  const list = el('ul');
  const openNotice = el('p', 'hidden');
  const detailView = el('div', 'hidden');
  const detailScroll = el('div');
  const opener = el('button');
  const outcomeFilter = el('div');
  for (const outcome of ['all', 'done', 'error']) {
    const chip = el('button');
    chip.dataset.outcome = outcome;
    chip.setAttribute('aria-pressed', String(outcome === 'all'));
    outcomeFilter.appendChild(chip);
  }
  const periodFilter = el('div');
  for (const period of ['all', '7d', '30d', 'custom']) {
    const chip = el('button');
    chip.dataset.period = period;
    chip.setAttribute('aria-pressed', String(period === 'all'));
    periodFilter.appendChild(chip);
  }
  const dateRange = el('div', 'hidden');
  const dateFrom = el('input');
  const dateTo = el('input');
  const dateError = el('p', 'hidden');

  listView.append(list);
  drawer.append(title, btnBack, btnClear, search, outcomeFilter, periodFilter, dateRange, dateFrom, dateTo, dateError, openNotice, listView, detailView, detailScroll);
  app.append(opener, drawer);

  const downloads = [];
  const pendingDownloads = [];
  const view = createHistoryView({
    store,
    elements: {
      drawer, title, btnBack, btnClear, search, listView, list, openNotice, detailView, detailScroll, opener,
      outcomeFilter, periodFilter, dateRange, dateFrom, dateTo, dateError,
    },
    renderStep: () => el('li'),
    downloadBlob: (blob, filename) => {
      const entry = { filename, text: '' };
      downloads.push(entry);
      pendingDownloads.push(blob.text().then((text) => { entry.text = text; }));
    },
    confirmExport,
    confirmSaveScript,
    doc,
  });

  return {
    view,
    doc,
    search,
    outcomeFilter,
    periodFilter,
    dateFrom,
    dateTo,
    listView,
    list,
    detailView,
    downloads,
    async flushDownloads() {
      await Promise.all(pendingDownloads.splice(0));
    },
    clickChip(container, attr, value) {
      const target = container.querySelectorAll('button').find((btn) => btn.dataset[attr] === value);
      container.dispatchEvent({ type: 'click', target });
    },
    exportButtons() {
      return listView.querySelector('.history-detail-actions').querySelectorAll('button');
    },
    exportStatus() {
      return listView.querySelector('.history-detail-actions').querySelector('.history-note');
    },
  };
}

test('createHistoryView export keeps approved search query, outcome, and period filters during delayed storage lookup', async (context) => {
  setLocale('ko');
  context.after(() => setLocale('ko'));
  const now = Date.now();
  const day = 86_400_000;
  const makeThread = (id, goal, outcome, updatedAt) => ({
    id,
    goal,
    createdAt: updatedAt - 1000,
    updatedAt,
    turns: [{
      goal,
      startedAt: updatedAt - 1000,
      endedAt: updatedAt,
      durationMs: 1000,
      outcome,
      result: `${goal} 결과`,
      stepCount: 1,
      steps: [],
    }],
  });
  const matching = makeThread('match_recent', '예약 확인', 'done', now - day);
  const wrongQuery = makeThread('wrong_query', '쇼핑 검색', 'done', now - day);
  const wrongOutcome = makeThread('wrong_outcome', '예약 실패', 'error', now - day);
  const wrongPeriod = makeThread('wrong_period', '예약 이전 기록', 'done', now - 15 * day);
  const allThreads = [matching, wrongQuery, wrongOutcome, wrongPeriod];

  await withStorage(async (store) => {
    const harness = createHistoryViewHarness(store);
    await harness.view.open();

    const applyApprovedFilters = () => {
      harness.search.value = '예약';
      harness.search.dispatchEvent({ type: 'input' });
      harness.clickChip(harness.outcomeFilter, 'outcome', 'done');
      harness.clickChip(harness.periodFilter, 'period', '7d');
    };

    const baseGet = globalThis.chrome.storage.local.get;
    let releaseLookup = null;
    const gateStorageOnce = () => {
      let blocked = false;
      globalThis.chrome.storage.local.get = async (keys) => {
        let gate = null;
        if (!blocked) {
          blocked = true;
          gate = new Promise((resolve) => { releaseLookup = resolve; });
        }
        const result = await baseGet(keys);
        if (gate) await gate;
        return result;
      };
    };

    applyApprovedFilters();
    gateStorageOnce();
    const [mdBtn] = harness.exportButtons();
    const mdExport = mdBtn.onclick();
    assert.equal(mdBtn.disabled, true);

    harness.search.value = '';
    harness.search.dispatchEvent({ type: 'input' });
    harness.clickChip(harness.outcomeFilter, 'outcome', 'all');
    harness.clickChip(harness.periodFilter, 'period', 'all');
    releaseLookup();
    await mdExport;
    await harness.flushDownloads();

    assert.equal(harness.downloads.length, 1);
    assert.match(harness.downloads[0].filename, /\.md$/);
    assert.match(harness.downloads[0].text, /예약 확인/);
    assert.doesNotMatch(harness.downloads[0].text, /쇼핑 검색|예약 실패|예약 이전 기록/);

    applyApprovedFilters();
    const customDate = new Date(matching.createdAt);
    const yyyy = customDate.getFullYear();
    const mm = String(customDate.getMonth() + 1).padStart(2, '0');
    const dd = String(customDate.getDate()).padStart(2, '0');
    const dayStr = `${yyyy}-${mm}-${dd}`;
    harness.clickChip(harness.periodFilter, 'period', 'custom');
    harness.dateFrom.value = dayStr;
    harness.dateTo.value = dayStr;
    harness.dateFrom.dispatchEvent({ type: 'change' });

    gateStorageOnce();
    const [, jsonBtn] = harness.exportButtons();
    const jsonExport = jsonBtn.onclick();
    assert.equal(jsonBtn.disabled, true);

    harness.search.value = '';
    harness.search.dispatchEvent({ type: 'input' });
    harness.clickChip(harness.outcomeFilter, 'outcome', 'all');
    harness.clickChip(harness.periodFilter, 'period', 'all');
    harness.dateFrom.value = '';
    harness.dateTo.value = '';
    releaseLookup();
    await jsonExport;
    await harness.flushDownloads();

    assert.equal(harness.downloads.length, 2);
    assert.match(harness.downloads[1].filename, /\.json$/);
    const exportedIds = JSON.parse(harness.downloads[1].text).threads.map((entry) => entry.id);
    assert.deepEqual(exportedIds, [matching.id]);
    harness.view.close();
  }, {
    [HISTORY_INDEX_VERSION_KEY]: HISTORY_INDEX_VERSION,
    [HISTORY_INDEX_KEY]: allThreads.map(summarizeThread),
    ...Object.fromEntries(allThreads.map((entry) => [threadStorageKey(entry.id), entry])),
  });
});

test('createHistoryView export excludes deleted and expired threads even if they matched approved filters', async (context) => {
  setLocale('ko');
  context.after(() => setLocale('ko'));
  const now = Date.now();
  const day = 86_400_000;
  const makeThread = (id, goal, updatedAt) => ({
    id,
    goal,
    createdAt: updatedAt - 1000,
    updatedAt,
    turns: [{
      goal,
      startedAt: updatedAt - 1000,
      endedAt: updatedAt,
      durationMs: 1000,
      outcome: 'done',
      result: `${goal} 결과`,
      stepCount: 1,
      steps: [],
    }],
  });
  const active = makeThread('active', '점검 유지', now - day);
  const deleted = makeThread('deleted', '점검 삭제', now - day);
  const expired = makeThread('expired', '점검 만료', now - 40 * day);

  await withStorage(async (store, data) => {
    const harness = createHistoryViewHarness(store);
    await harness.view.open();
    harness.search.value = '점검';

    delete data[threadStorageKey(deleted.id)];
    data[HISTORY_INDEX_KEY] = data[HISTORY_INDEX_KEY].filter((entry) => entry.id !== deleted.id);

    const [mdBtn, jsonBtn] = harness.exportButtons();
    await mdBtn.onclick();
    await jsonBtn.onclick();
    await harness.flushDownloads();

    assert.equal(harness.downloads.length, 2);
    assert.match(harness.downloads[0].text, /점검 유지/);
    assert.doesNotMatch(harness.downloads[0].text, /점검 삭제|점검 만료/);
    assert.deepEqual(JSON.parse(harness.downloads[1].text).threads.map((entry) => entry.id), [active.id]);

    delete data[threadStorageKey(active.id)];
    data[HISTORY_INDEX_KEY] = [];
    await mdBtn.onclick();
    await harness.flushDownloads();
    assert.equal(harness.downloads.length, 2);
    assert.equal(harness.exportStatus().textContent, t('history.exportEmpty'));
    harness.view.close();
  }, {
    historyMaxDays: 30,
    [HISTORY_INDEX_VERSION_KEY]: HISTORY_INDEX_VERSION,
    [HISTORY_INDEX_KEY]: [active, deleted, expired].map(summarizeThread),
    ...Object.fromEntries([active, deleted, expired].map((entry) => [threadStorageKey(entry.id), entry])),
  });
});

test('createHistoryView warns before saving a scaffold that stops at a step', async (context) => {
  setLocale('ko');
  context.after(() => setLocale('ko'));
  const now = Date.now();
  const guard = { url: 'https://example.com/task', digest: 'a'.repeat(64) };
  const target = (name, context) => ({ role: 'button', name, label: '', region: JSON.stringify(['', context]), type: '', href: '' });
  const replayPath = { version: 2, steps: [
    { before: guard, after: guard, action: { action: 'click' }, target: target('확인', null) },
    { before: guard, after: guard, action: { action: 'click' }, target: target('상세 보기', { kind: 'in', text: '' }) },
  ] };
  const thread = {
    id: 'scaffold-stop',
    goal: '멈추는 스캐폴드',
    createdAt: now - 1000,
    updatedAt: now,
    turns: [{
      goal: '멈추는 스캐폴드',
      startedAt: now - 1000,
      endedAt: now,
      durationMs: 1000,
      outcome: 'done',
      result: '',
      stepCount: 2,
      steps: [],
      replayPath,
    }],
  };
  const messages = [];
  let allow = false;
  await withStorage(async (store) => {
    const harness = createHistoryViewHarness(store, {
      confirmSaveScript: (message) => { messages.push(message); return allow; },
    });
    await harness.view.open();
    const openButton = harness.listView.querySelector('.history-open');
    assert.ok(openButton);
    await openButton.onclick();
    const saveButton = harness.detailView.querySelector('.history-save-script');
    assert.ok(saveButton);
    saveButton.onclick();
    assert.deepEqual(messages, [t('history.saveScriptStopped', { step: 1, role: 'button', name: '상세 보기' })]);
    assert.equal(harness.downloads.length, 0);
    allow = true;
    saveButton.onclick();
    await harness.flushDownloads();
    assert.equal(harness.downloads.length, 1);
    assert.match(harness.downloads[0].text, /Replay step 1에서 멈춥니다\(role: button, name: 상세 보기\)/);
    harness.view.close();
  }, {
    [HISTORY_INDEX_VERSION_KEY]: HISTORY_INDEX_VERSION,
    [HISTORY_INDEX_KEY]: [summarizeThread(thread)],
    [threadStorageKey(thread.id)]: thread,
  });
});

test('history detail keeps the schema failure badge and passed validation in turn metadata', async (context) => {
  setLocale('ko');
  context.after(() => setLocale('ko'));
  const now = Date.now();
  const schema = { fields: { title: { type: 'string', required: true } } };
  const baseTurn = {
    startedAt: now - 2000,
    endedAt: now - 1000,
    durationMs: 1000,
    outcome: 'done',
    stepCount: 1,
    steps: [],
    resultSchema: schema,
  };
  const thread = {
    id: 'schema-thread',
    goal: '스키마 점검',
    createdAt: now - 2000,
    updatedAt: now,
    turns: [
      {
        ...baseTurn,
        goal: '검증 실패 점검',
        result: '{"title":456}',
        structured: {
          ok: false,
          reason: '필드 "title"의 타입은 string이어야 합니다.',
          errors: ['필드 "title"의 타입은 string이어야 합니다.'],
        },
      },
      {
        ...baseTurn,
        goal: '검증 통과 점검',
        startedAt: now - 1000,
        endedAt: now,
        result: '{"title":"ok"}',
        structured: { ok: true },
      },
    ],
  };
  await withStorage(async (store) => {
    const harness = createHistoryViewHarness(store);
    try {
      await harness.view.open();
      const openButton = harness.listView.querySelector('.history-open');
      assert.ok(openButton);
      await openButton.onclick();

      const badges = harness.detailView.querySelectorAll('.turn-schema-error');
      assert.equal(badges.length, 1);
      assert.equal(badges[0].textContent, '형식 검증 실패: 필드 "title"의 타입은 string이어야 합니다.');
      assert.equal(badges[0].getAttribute('role'), 'status');

      const metas = harness.detailView.querySelectorAll('.history-turn-meta');
      assert.equal(metas.length, 2);
      assert.match(metas[1].children[1].textContent, /형식 검증: 통과/);
    } finally {
      harness.view.close();
    }
  }, {
    [HISTORY_INDEX_VERSION_KEY]: HISTORY_INDEX_VERSION,
    [HISTORY_INDEX_KEY]: [summarizeThread(thread)],
    [threadStorageKey(thread.id)]: thread,
  });
});

test('createHistoryView keeps focus on the same delete button across storage refreshes and falls back only when removed', async (context) => {
  setLocale('ko');
  context.after(() => setLocale('ko'));
  const now = Date.now();
  const makeThread = (id, goal, updatedAt) => ({
    id,
    goal,
    createdAt: updatedAt - 1000,
    updatedAt,
    turns: [{
      goal,
      startedAt: updatedAt - 1000,
      endedAt: updatedAt,
      durationMs: 1000,
      outcome: 'done',
      result: `${goal} 결과`,
      stepCount: 1,
      steps: [],
    }],
  });
  const first = makeThread('first', '첫 번째 기록', now - 1000);
  const second = makeThread('second', '두 번째 기록', now - 2000);
  const third = makeThread('third', '세 번째 기록', now - 3000);
  const added = makeThread('added', '다른 패널 추가 기록', now);

  await withStorage(async (store, data) => {
    const storageListeners = [];
    globalThis.chrome.storage.onChanged = {
      addListener(listener) {
        storageListeners.push(listener);
      },
    };
    const triggerHistoryChange = async () => {
      for (const listener of storageListeners) {
        listener({ [HISTORY_INDEX_KEY]: { newValue: data[HISTORY_INDEX_KEY] } }, 'local');
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    };

    const harness = createHistoryViewHarness(store);
    try {
      await harness.view.open();

      const deleteSecond = harness.list.querySelectorAll('.history-delete')
        .find((btn) => btn.dataset.threadId === second.id);
      assert.ok(deleteSecond);
      deleteSecond.focus();
      assert.equal(harness.doc.activeElement, deleteSecond);

      data[threadStorageKey(added.id)] = added;
      data[HISTORY_INDEX_KEY] = [added, first, second, third].map(summarizeThread);
      await triggerHistoryChange();

      const refreshedDeleteSecond = harness.list.querySelectorAll('.history-delete')
        .find((btn) => btn.dataset.threadId === second.id);
      assert.ok(refreshedDeleteSecond);
      assert.notEqual(refreshedDeleteSecond, deleteSecond);
      assert.equal(harness.doc.activeElement, refreshedDeleteSecond);

      const openFirst = harness.list.querySelectorAll('.history-open')
        .find((btn) => btn.dataset.threadId === first.id);
      openFirst.focus();
      await triggerHistoryChange();
      assert.equal(harness.doc.activeElement.classList.contains('history-open'), true);
      assert.equal(harness.doc.activeElement.dataset.threadId, first.id);

      const currentDeleteSecond = harness.list.querySelectorAll('.history-delete')
        .find((btn) => btn.dataset.threadId === second.id);
      currentDeleteSecond.focus();
      delete data[threadStorageKey(second.id)];
      data[HISTORY_INDEX_KEY] = [added, first, third].map(summarizeThread);
      await triggerHistoryChange();

      assert.equal(harness.doc.activeElement.classList.contains('history-open'), true);
      assert.equal(harness.doc.activeElement.dataset.threadId, third.id);

      const deleteThird = harness.list.querySelectorAll('.history-delete')
        .find((btn) => btn.dataset.threadId === third.id);
      deleteThird.focus();
      delete data[threadStorageKey(third.id)];
      data[HISTORY_INDEX_KEY] = [added, first].map(summarizeThread);
      await triggerHistoryChange();

      assert.equal(harness.doc.activeElement, harness.search);
    } finally {
      harness.view.close();
    }
  }, {
    [HISTORY_INDEX_VERSION_KEY]: HISTORY_INDEX_VERSION,
    [HISTORY_INDEX_KEY]: [first, second, third].map(summarizeThread),
    ...Object.fromEntries([first, second, third].map((entry) => [threadStorageKey(entry.id), entry])),
  });
});

test('history view and exports normalize paused_* limit outcomes to paused identically across batch and detail', async () => {
  const limitOutcomes = ['paused_budget', 'paused_steps', 'paused_time', 'paused_read_chunks', 'paused_stall'];
  const now = Date.now();
  const batchThread = {
    id: 'batch_limit_1',
    goal: '/check 일괄 실행 (5건)',
    scheduled: false,
    createdAt: now - 1000,
    updatedAt: now,
    turns: [],
    batch: {
      command: '/check',
      totalRows: limitOutcomes.length,
      outcome: 'paused_budget',
      rows: limitOutcomes.map((outcome, index) => ({
        index: index + 1,
        input: `item-${index + 1}`,
        status: 'error',
        outcome,
        result: `${outcome} reached`,
        stepCount: 2,
        threadId: `child_${index + 1}`,
        thread: {
          id: `child_${index + 1}`,
          goal: `item-${index + 1}`,
          turns: [
            {
              goal: `item-${index + 1}`,
              startedAt: now - 500,
              endedAt: now - 100,
              durationMs: 400,
              outcome,
              label: '',
              result: `${outcome} reached`,
              stepCount: 2,
              steps: [],
              masked: true,
            },
          ],
        },
      })),
    },
  };
  const childThreads = batchThread.batch.rows.map((row) => row.thread);
  const seed = {
    [HISTORY_INDEX_VERSION_KEY]: HISTORY_INDEX_VERSION,
    [HISTORY_INDEX_KEY]: [batchThread, ...childThreads].map(summarizeThread),
    [threadStorageKey(batchThread.id)]: batchThread,
    ...Object.fromEntries(childThreads.map((entry) => [threadStorageKey(entry.id), entry])),
  };

  setLocale('ko');
  await withStorage(async (store) => {
    const harness = createHistoryViewHarness(store);
    try {
      await harness.view.open();
      const openBatch = harness.list.querySelectorAll('.history-open')
        .find((btn) => btn.dataset.threadId === batchThread.id);
      assert.ok(openBatch);
      await openBatch.onclick();
      const batchRows = harness.detailView.querySelectorAll('.history-batch-row');
      assert.equal(batchRows.length, limitOutcomes.length);
      for (const row of batchRows) {
        const pill = row.querySelector('.history-outcome');
        assert.ok(pill);
        assert.equal(pill.textContent, t('outcome.paused'));
        assert.equal(pill.dataset.tone, 'paused');
      }

      const openFirstChild = batchRows[0].querySelector('.history-batch-open');
      assert.ok(openFirstChild);
      await openFirstChild.onclick();
      const detailPill = harness.detailView.querySelector('.history-turn-meta')?.querySelector('.history-outcome');
      assert.ok(detailPill);
      assert.equal(detailPill.textContent, t('outcome.paused'));
      assert.equal(detailPill.dataset.tone, 'paused');
    } finally {
      harness.view.close();
    }
  }, seed);

  const markdown = formatHistoryExport([batchThread], 'markdown');
  for (const outcome of limitOutcomes) {
    assert.equal(markdown.includes(`결과: ${outcome}`), false);
  }
  const resultMatches = markdown.match(new RegExp(`- 결과: ${t('outcome.paused')}`, 'g')) || [];
  assert.equal(resultMatches.length, limitOutcomes.length * 2);

  const exported = JSON.parse(formatHistoryExport([batchThread], 'json'));
  assert.equal(exported.threads[0].batch.outcome, 'paused');
  for (const row of exported.threads[0].batch.rows) {
    assert.equal(row.outcome, 'paused');
    assert.equal(row.thread.turns[0].outcome, 'paused');
  }
});

test('JSON export normalizes a nested batch beneath an unchanged parent row', () => {
  const nestedBatch = {
    outcome: 'paused_time',
    rows: [{ outcome: 'paused_steps', thread: { turns: [{ outcome: 'paused_stall' }] } }],
  };
  const threads = [{ batch: { rows: [{ outcome: 'done', thread: { batch: nestedBatch } }] } }];
  const exported = JSON.parse(formatHistoryExport(threads, 'json'));
  const row = exported.threads[0].batch.rows[0];

  assert.equal(row.outcome, 'done');
  assert.deepEqual(row.thread.batch, {
    outcome: 'paused',
    rows: [{ outcome: 'paused', thread: { turns: [{ outcome: 'paused' }] } }],
  });
  assert.equal(nestedBatch.rows[0].thread.turns[0].outcome, 'paused_stall');
});

test('history view renders already-paused outcomes and falls back to error tone for unknown outcomes', async () => {
  const now = Date.now();
  const batchThread = {
    id: 'batch_outcome_fallback',
    goal: '/check 일괄 실행 (2건)',
    scheduled: false,
    createdAt: now - 1000,
    updatedAt: now,
    turns: [],
    batch: {
      command: '/check',
      totalRows: 2,
      outcome: 'paused',
      rows: [
        {
          index: 1,
          input: 'already-paused',
          status: 'error',
          outcome: 'paused',
          result: 'limit reached',
          stepCount: 1,
          threadId: null,
        },
        {
          index: 2,
          input: 'unknown-outcome',
          status: 'error',
          outcome: 'unexpected_status',
          result: 'unknown',
          stepCount: 1,
          threadId: null,
        },
      ],
    },
  };
  const seed = {
    [HISTORY_INDEX_VERSION_KEY]: HISTORY_INDEX_VERSION,
    [HISTORY_INDEX_KEY]: [summarizeThread(batchThread)],
    [threadStorageKey(batchThread.id)]: batchThread,
  };

  setLocale('ko');
  await withStorage(async (store) => {
    const harness = createHistoryViewHarness(store);
    try {
      await harness.view.open();
      const openBatch = harness.list.querySelectorAll('.history-open')
        .find((btn) => btn.dataset.threadId === batchThread.id);
      assert.ok(openBatch);
      await openBatch.onclick();
      const batchRows = harness.detailView.querySelectorAll('.history-batch-row');
      assert.equal(batchRows.length, 2);

      const pausedPill = batchRows[0].querySelector('.history-outcome');
      assert.ok(pausedPill);
      assert.equal(pausedPill.textContent, t('outcome.paused'));
      assert.equal(pausedPill.dataset.tone, 'paused');

      const unknownPill = batchRows[1].querySelector('.history-outcome');
      assert.ok(unknownPill);
      assert.equal(unknownPill.textContent, t('outcome.error'));
      assert.equal(unknownPill.dataset.tone, 'error');
    } finally {
      harness.view.close();
    }
  }, seed);
});

test('formatHistoryExport treats non-array threads input as an empty export', () => {
  setLocale('ko');
  for (const input of [null, undefined]) {
    assert.deepEqual(JSON.parse(formatHistoryExport(input, 'json')), { version: 1, threads: [] });
    assert.equal(formatHistoryExport(input, 'markdown'), `# ${t('history.markdown.title')}\n`);
  }
});
