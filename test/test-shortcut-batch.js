import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, test } from 'node:test';
import timersPromises from 'node:timers/promises';
import { createSlashBatchController } from '../extension/ui/slash-batch-controller.js';
import { createSidepanelState } from '../extension/ui/sidepanel-state.js';
import { interactiveNotificationDecision, INTERACTIVE_NOTIFY_MIN_DURATION_MS } from '../extension/schedule/scheduled-notifications.js';
import { notifyInteractiveRunFinished } from '../extension/schedule/scheduled-runner.js';
import { setLocale, t } from '../extension/shared/i18n.js';
import {
  MAX_BATCH_ROWS,
  createBatchTabTracker,
  formatBatchRefusalReason,
  parseBatchRows,
  prepareBatchRuns,
  resolveRowOutcome,
  runBatchSequentially,
  summarizeBatchOutcome,
} from '../extension/schedule/shortcut-batch.js';
import {
  HISTORY_INDEX_KEY,
  HISTORY_INDEX_VERSION,
  HISTORY_INDEX_VERSION_KEY,
  RunHistoryStore,
  TOTAL_THREADS_CAP_MULTIPLIER,
  pruneThreads,
  searchThreads,
  summarizeThread,
  threadStorageKey,
} from '../extension/history/run-history.js';
import { formatHistoryExport } from '../extension/history/history-export.js';
import { summarizeHistoryPeriod } from '../extension/history/history-summary.js';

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
      await timersPromises.setTimeout(10);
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

test('runBatchSequentially cancels all rows before row 0 when already cancelled', async () => {
  const ran = [];
  const started = [];
  const finished = [];
  const rows = [
    { index: 1, input: 'a', prompt: 'run a' },
    { index: 2, input: 'b', prompt: 'run b' },
    { index: 3, input: 'c', prompt: 'run c' },
  ];

  const { results, cancelled, stopReason } = await runBatchSequentially({
    rows,
    isCancelled: () => true,
    onRowStart: (row, index, total) => {
      started.push({ row, index, total });
    },
    onRowFinish: (record, index, total) => {
      finished.push({ record, index, total });
    },
    runRow: async (row) => {
      ran.push(row.input);
      return { ok: true, outcome: 'done', text: 'should not run', threadId: 't1' };
    },
  });

  const expected = rows.map(({ index, input }) => ({
    index,
    input,
    status: 'cancelled',
    outcome: 'stopped',
    result: '',
    stepCount: 0,
    totalTokens: 0,
    hasTokens: false,
    threadId: null,
  }));

  assert.equal(cancelled, true);
  assert.equal(stopReason, 'user');
  assert.deepEqual(ran, []);
  assert.deepEqual(started, []);
  assert.deepEqual(results, expected);
  assert.deepEqual(finished, expected.map((record, index) => ({ record, index, total: rows.length })));
  for (const record of results) {
    assert.equal(Object.hasOwn(record, 'totalTokensPartial'), false);
  }
  assert.equal(summarizeBatchOutcome(results), 'stopped');
});

test('formatBatchRefusalReason maps refusal keys to localized refuse.* messages', () => {
  setLocale('ko');
  assert.equal(formatBatchRefusalReason('bridge_offline'), t('refuse.bridgeOffline'));
  assert.equal(formatBatchRefusalReason('agy_not_ready'), t('refuse.agyNotReady', { cli: 'agy' }));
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
  const { results, cancelled, stopReason } = await runBatchSequentially({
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
  assert.equal(stopReason, 'refused');
  assert.deepEqual(ran, ['a', 'b']);
  assert.deepEqual(results.map((r) => r.status), ['done', 'not_started', 'cancelled']);
  assert.equal(results[1].result, t('refuse.bridgeOffline'));
  assert.equal(results[2].outcome, 'stopped');
  assert.equal(results[2].threadId, null);
  assert.equal(summarizeBatchOutcome(results, stopReason), 'error');
});

test('runBatchSequentially distinguishes user stop from refusal on first or last row and preserves done rows', async () => {
  const firstRefusal = await runBatchSequentially({
    rows: [
      { index: 1, input: 'a', prompt: 'run a' },
      { index: 2, input: 'b', prompt: 'run b' },
    ],
    runRow: async () => ({
      ok: false,
      outcome: 'error',
      text: formatBatchRefusalReason('bridge_offline'),
      threadId: null,
      abortBatch: true,
    }),
  });
  assert.equal(firstRefusal.stopReason, 'refused');
  assert.deepEqual(firstRefusal.results.map((r) => r.status), ['not_started', 'cancelled']);
  assert.equal(summarizeBatchOutcome(firstRefusal.results, firstRefusal.stopReason), 'error');

  const lastRefusal = await runBatchSequentially({
    rows: [
      { index: 1, input: 'a', prompt: 'run a' },
      { index: 2, input: 'b', prompt: 'run b' },
    ],
    runRow: async (row) => {
      if (row.index === 1) return { ok: true, outcome: 'done', text: 'ok', threadId: 't1' };
      return {
        ok: false,
        outcome: 'error',
        text: formatBatchRefusalReason('no_tab'),
        threadId: null,
        abortBatch: true,
      };
    },
  });
  assert.equal(lastRefusal.stopReason, 'refused');
  assert.deepEqual(lastRefusal.results.map((r) => r.status), ['done', 'not_started']);
  assert.equal(summarizeBatchOutcome(lastRefusal.results, lastRefusal.stopReason), 'error');

  let stopPressed = false;
  const stoppedAfterDone = await runBatchSequentially({
    rows: [
      { index: 1, input: 'a', prompt: 'run a' },
      { index: 2, input: 'b', prompt: 'run b' },
      { index: 3, input: 'c', prompt: 'run c' },
    ],
    isCancelled: () => stopPressed,
    runRow: async (row) => {
      if (row.index === 1) {
        stopPressed = true;
        return { ok: true, outcome: 'done', text: 'finished 1', threadId: 't1' };
      }
      return { ok: true, outcome: 'done', text: 'should not run', threadId: 't2' };
    },
  });
  assert.equal(stoppedAfterDone.cancelled, true);
  assert.equal(stoppedAfterDone.stopReason, 'user');
  assert.deepEqual(stoppedAfterDone.results.map((r) => r.status), ['done', 'cancelled', 'cancelled']);
  assert.equal(stoppedAfterDone.results[0].outcome, 'done');
  assert.equal(summarizeBatchOutcome(stoppedAfterDone.results, stoppedAfterDone.stopReason), 'stopped');
});

test('createBatchTabTracker only fires for the tracked tab until the row clears it', () => {
  let removals = 0;
  const tracker = createBatchTabTracker({ onCurrentTabRemoved: () => { removals += 1; } });

  assert.equal(tracker.handleTabRemoved(42), false);
  tracker.setCurrentTabId(42);
  assert.equal(tracker.currentTabId, 42);
  assert.equal(tracker.handleTabRemoved(999), false);
  assert.equal(removals, 0);
  tracker.clearCurrentTabId();
  assert.equal(tracker.currentTabId, null);
  assert.equal(tracker.handleTabRemoved(42), false);
  assert.equal(removals, 0);

  tracker.setCurrentTabId(42);
  assert.equal(tracker.handleTabRemoved(42), true);
  assert.equal(removals, 1);
  assert.equal(tracker.currentTabId, null);
  assert.equal(tracker.handleTabRemoved(42), false);
  assert.equal(removals, 1);

  tracker.setCurrentTabId(null);
  assert.equal(tracker.currentTabId, null);
  tracker.setCurrentTabId(0);
  assert.equal(tracker.currentTabId, null);
});

test('runBatchSequentially skips remaining rows when the selected tab of the current row closes', async () => {
  let cancelled = false;
  let removals = 0;
  const tracker = createBatchTabTracker({
    onCurrentTabRemoved: () => {
      removals += 1;
      cancelled = true;
    },
  });
  const ran = [];

  const { results, cancelled: batchCancelled, stopReason } = await runBatchSequentially({
    rows: [
      { index: 1, input: 'a', prompt: 'run a' },
      { index: 2, input: 'b', prompt: 'run b' },
      { index: 3, input: 'c', prompt: 'run c' },
    ],
    isCancelled: () => cancelled,
    runRow: async (row) => {
      ran.push(row.input);
      tracker.setCurrentTabId(42);
      try {
        assert.equal(tracker.handleTabRemoved(42), true);
        return { ok: false, outcome: 'error', text: 'tab closed', threadId: 't1' };
      } finally {
        tracker.clearCurrentTabId();
      }
    },
  });

  assert.deepEqual(ran, ['a']);
  assert.equal(removals, 1);
  assert.equal(batchCancelled, true);
  assert.equal(stopReason, 'user');
  assert.deepEqual(results.map((r) => r.status), ['error', 'cancelled', 'cancelled']);
  assert.equal(summarizeBatchOutcome(results, stopReason), 'stopped');
});

test('runBatchSequentially continues after unrelated tab removal and after the previous row tab closes', async () => {
  let cancelled = false;
  let removals = 0;
  const tracker = createBatchTabTracker({
    onCurrentTabRemoved: () => {
      removals += 1;
      cancelled = true;
    },
  });
  const ran = [];

  const { results, cancelled: batchCancelled, stopReason } = await runBatchSequentially({
    rows: [
      { index: 1, input: 'a', prompt: 'run a' },
      { index: 2, input: 'b', prompt: 'run b' },
    ],
    isCancelled: () => cancelled,
    onRowFinish: (row, i) => {
      if (i === 0) assert.equal(tracker.handleTabRemoved(42), false);
    },
    runRow: async (row) => {
      ran.push(row.input);
      tracker.setCurrentTabId(row.index === 1 ? 42 : 7);
      try {
        assert.equal(tracker.handleTabRemoved(999), false);
        if (row.index === 2) assert.equal(tracker.handleTabRemoved(42), false);
        return { ok: true, outcome: 'done', text: `ok ${row.input}`, threadId: `t${row.index}` };
      } finally {
        tracker.clearCurrentTabId();
      }
    },
  });

  assert.deepEqual(ran, ['a', 'b']);
  assert.equal(removals, 0);
  assert.equal(batchCancelled, false);
  assert.equal(stopReason, null);
  assert.deepEqual(results.map((r) => r.status), ['done', 'done']);
  assert.equal(summarizeBatchOutcome(results, stopReason), 'done');
});

test('sidepanel tracks the resolved tab of the current batch row instead of the UI selection', () => {
  const runSource = readFileSync(new URL('../extension/ui/run-controller.js', import.meta.url), 'utf8');
  const slashSource = readFileSync(new URL('../extension/ui/slash-batch-controller.js', import.meta.url), 'utf8');
  assert.match(runSource, /options\.onTargetTabResolved\?\.\(options\.targetTabId\)/);

  const start = slashSource.indexOf('async function runBatchShortcut');
  const end = slashSource.indexOf('function openSlashFill', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const batchSource = slashSource.slice(start, end);
  assert.match(batchSource, /createBatchTabTracker\(\{/);
  assert.match(batchSource, /onTargetTabResolved: \(tabId\) => batchTabTracker\.setCurrentTabId\(tabId\)/);
  assert.match(batchSource, /batchTabTracker\.clearCurrentTabId\(\)/);
  assert.equal(batchSource.includes('selectedTargetTabId'), false);
  assert.equal(batchSource.includes('boundTabId || currentTab'), false);
});

test('batch completion notifications use visibility and duration from before the final history save', async (testContext) => {
  const minimum = INTERACTIVE_NOTIFY_MIN_DURATION_MS;

  for (const { name, atCompletion, duringSave, durationMs, expected } of [
    { name: 'hidden batch notifies even if the panel opens during save', atCompletion: 'hidden', duringSave: 'visible', durationMs: minimum, expected: true },
    { name: 'visible batch stays quiet even if the panel hides during save', atCompletion: 'visible', duringSave: 'hidden', durationMs: minimum, expected: false },
    { name: 'short hidden batch stays quiet even if save crosses the threshold', atCompletion: 'hidden', duringSave: 'hidden', durationMs: minimum - 1, expected: false },
  ]) {
    await testContext.test(name, async ({ mock }) => {
      let now = 1_000;
      const document = { visibilityState: atCompletion };
      const notifications = [];
      const hints = [];
      const noop = () => {};
      const chrome = {
        tabs: { onRemoved: { addListener: noop, removeListener: noop } },
        runtime: {
          sendMessage(message) {
            if (interactiveNotificationDecision({ enabled: true, ...message })) notifications.push(message);
          },
        },
      };
      mock.method(Date, 'now', () => now);
      const previousChrome = globalThis.chrome;
      const previousDocument = globalThis.document;
      globalThis.chrome = chrome;
      globalThis.document = document;
      try {
        const state = createSidepanelState();
        state.interactiveNotificationsEnabled = true;
        state.secretVault = { redact: (value) => value };
        const hintEl = {
          set textContent(value) { if (value) hints.push(value); },
          get textContent() { return hints.at(-1) ?? ''; },
          classList: { toggle() {} },
        };
        const controller = createSlashBatchController({
          state,
          dom: { attachmentHint: hintEl },
          services: {
            boundTabId: 42,
            submitQueue: [],
            runHistoryStore: {
              withActiveBatch: (_id, execute) => execute(),
              async recordBatch({ inProgress }) {
                if (!inProgress) {
                  await Promise.resolve();
                  now += 10_000;
                  document.visibilityState = duringSave;
                }
                return { id: 'batch-thread' };
              },
            },
          },
          api: {
            submitBusy: () => Boolean(state.activeSubmit || state.runActive || state.currentAgentLoop?.isRunning),
            runQueuedSubmit: noop,
            setRunningUI: noop,
            refreshSecretVault: async () => {},
            notifyInteractiveRun: (details) => {
              if (state.interactiveNotificationsEnabled) {
                notifyInteractiveRunFinished({ ...details, tabId: 42 });
              }
            },
            async handleUserSubmit(_prompt, options) {
              if (!await options.beforeBatchRowStart()) return false;
              options.onAccepted();
              now += durationMs;
              options.onComplete({ ok: true, text: 'done' });
              return true;
            },
          },
        });

        await controller.runBatchShortcut({ command: '/sum' }, [{ index: 1, input: 'alpha', prompt: 'Summarize alpha' }], { allowedHosts: [] });

        assert.deepEqual(notifications.map(({ outcome, threadId, durationMs: elapsed }) => [outcome, threadId, elapsed]),
          expected ? [['done', 'batch-thread', durationMs]] : []);
      } finally {
        globalThis.chrome = previousChrome;
        globalThis.document = previousDocument;
      }
    });
  }
});

test('batch rows respect history failures, cancellation, and when the selected tab closes', async (ctx) => {
  const rows = [
    { index: 1, input: 'alpha', prompt: 'Summarize alpha' },
    { index: 2, input: 'beta', prompt: 'Summarize beta' },
  ];

  for (const { scenario, expectedTabs, outcome, hint, closeTab } of [
    { scenario: 'history disabled', expectedTabs: [42, 7], outcome: 'done' },
    { scenario: 'storage failure', expectedTabs: [42], outcome: 'error', hint: 'history storage unavailable' },
    { scenario: 'user cancellation', expectedTabs: [42], outcome: 'stopped' },
    { scenario: 'selected tab closes during history save', expectedTabs: [42, 7], outcome: 'done', closeTab: 'saving' },
    { scenario: 'selected tab closes during execution', expectedTabs: [42], outcome: 'stopped', closeTab: 'running' },
  ]) {
    await ctx.test(scenario, async ({ mock }) => {
      const chrome = createMockChromeStorage();
      const noop = () => {};
      let onTabRemoved;
      chrome.tabs = { onRemoved: { addListener: (listener) => { onTabRemoved = listener; }, removeListener: noop } };
      const previousChrome = globalThis.chrome;
      globalThis.chrome = chrome;
      try {
        const store = new RunHistoryStore();
        const startedTabs = [];
        let selectedTab = 42;
        let executionStopped = false;
        const saveStarted = Promise.withResolvers();
        const releaseSave = Promise.withResolvers();
        if (closeTab === 'saving') {
          const recordTurn = store.recordTurn.bind(store);
          mock.method(store, 'recordTurn', async (record) => {
            if (record.batchMeta.rowIndex === 1) {
              saveStarted.resolve();
              await releaseSave.promise;
            }
            return recordTurn(record);
          });
        }
        const hints = [];
        const notifications = [];
        let historyBeforeDisable;
        const runQueuedSubmit = mock.fn();
        const state = createSidepanelState();
        state.secretVault = { redact: (value) => value };
        const submitQueue = [];
        const previousDocument = globalThis.document;
        globalThis.document = { visibilityState: 'visible' };
        const hintEl = {
          set textContent(value) { if (value) hints.push(value); },
          get textContent() { return hints.at(-1) ?? ''; },
          classList: { toggle() {} },
        };
        const controller = createSlashBatchController({
          state,
          dom: { attachmentHint: hintEl },
          services: {
            submitQueue,
            runHistoryStore: store,
          },
          api: {
            submitBusy: () => Boolean(state.activeSubmit || state.runActive || state.currentAgentLoop?.isRunning),
            runQueuedSubmit,
            setRunningUI: noop,
            setAttachmentHint: (message) => hints.push(message),
            refreshSecretVault: async () => {},
            stopAgentExecution: () => { executionStopped = true; },
            effectiveAgentBackend: () => 'agy',
            notifyInteractiveRun: (info) => notifications.push(info),
            async handleUserSubmit(prompt, options) {
              if (!await options.beforeBatchRowStart()) return false;
              const { rowIndex } = options.batchMeta;
              const tabId = selectedTab ?? 7;
              selectedTab = null;
              options.onTargetTabResolved(tabId);
              startedTabs.push(tabId);
              options.onAccepted();
              if (rowIndex === 1) submitQueue.push('queued prompt');
              state.runActive = true;
              if (rowIndex === 1 && closeTab === 'running') onTabRemoved(tabId);
              const reply = executionStopped
                ? { ok: false, outcome: 'stopped', text: 'stopped' }
                : { ok: true, outcome: 'done', text: 'done' };
              options.onComplete(reply);
              state.runActive = false;
              if (rowIndex === 1 && scenario === 'history disabled') {
                historyBeforeDisable = await chrome.storage.local.get(null);
                await chrome.storage.local.set({ historyEnabled: false });
              }
              const saved = await store.recordTurn({
                batchMeta: options.batchMeta,
                turn: { goal: prompt, outcome: reply.outcome, result: reply.text },
              });
              options.onSaved(saved);
              if (rowIndex === 1 && scenario === 'storage failure') {
                mock.method(chrome.storage.local, 'set', () => { throw new Error(hint); }, { times: 1 });
              }
              if (rowIndex === 1 && scenario === 'user cancellation') state.activeBatch.cancelled = true;
              return true;
            },
          },
        });

        const batch = controller.runBatchShortcut({ command: '/sum' }, rows, { allowedHosts: [] });
        if (closeTab === 'saving') {
          await Promise.race([saveStarted.promise, batch]);
          onTabRemoved(42);
          releaseSave.resolve();
        }
        await batch;

        assert.deepEqual(startedTabs, expectedTabs);
        assert.equal(executionStopped, closeTab === 'running');
        assert.deepEqual(notifications.map((info) => info.outcome), [outcome]);
        assert.deepEqual(hints, hint ? [hint] : []);
        assert.equal(state.queueHeld, outcome !== 'done');
        assert.equal(runQueuedSubmit.mock.callCount(), outcome === 'done' ? 1 : 0);
        if (outcome !== 'done') assert.deepEqual(submitQueue, ['queued prompt']);
        if (scenario === 'history disabled') {
          assert.deepEqual(await chrome.storage.local.get(null), { ...historyBeforeDisable, historyEnabled: false });
        } else {
          const [notification] = notifications;
          const parent = await store.get(notification.threadId);
          assert.equal(parent.batch.outcome, outcome);
          assert.equal(parent.batch.rows[1].outcome, outcome);
        }
        globalThis.document = previousDocument;
      } finally {
        globalThis.chrome = previousChrome;
      }
    });
  }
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

test('total stored thread count stays bounded after many batches and orphan children are pruned first', async () => {
  const prevChrome = globalThis.chrome;
  globalThis.chrome = createMockChromeStorage({ historyMaxEntries: 10, historyMaxDays: 30 });
  try {
    const store = new RunHistoryStore();
    const orphan = await store.recordTurn({
      threadId: null,
      batchMeta: { batchId: 'b_crashed', rowIndex: 1, totalRows: 2, input: 'orphan' },
      turn: { goal: 'orphan', startedAt: 100, endedAt: 110, outcome: 'done', result: 'r', stepCount: 1, steps: [] },
      now: 110,
    });

    const parents = [];
    for (let b = 1; b <= 6; b += 1) {
      const batchId = `b_many_${b}`;
      const rows = [];
      for (let r = 1; r <= 5; r += 1) {
        const ts = b * 1000 + r * 10;
        const child = await store.recordTurn({
          threadId: null,
          batchMeta: { batchId, rowIndex: r, totalRows: 5, input: `r${r}` },
          turn: { goal: `b${b}-r${r}`, startedAt: ts, endedAt: ts + 5, outcome: 'done', result: 'ok', stepCount: 1, steps: [] },
          now: ts + 5,
        });
        rows.push({ index: r, input: `r${r}`, status: 'done', outcome: 'done', result: 'ok', stepCount: 1, threadId: child.id });
      }
      const parent = await store.recordBatch({
        goal: `/many · ${b}`,
        command: '/many',
        totalRows: 5,
        rows,
        outcome: 'done',
        createdAt: b * 1000,
        now: b * 1000 + 100,
      });
      parents.push({ parent, rows });
    }

    const backing = await globalThis.chrome.storage.local.get(null);
    const index = backing[HISTORY_INDEX_KEY];
    const maxTotal = 10 * TOTAL_THREADS_CAP_MULTIPLIER;
    assert.ok(index.length <= maxTotal, `expected <= ${maxTotal} stored threads, got ${index.length}`);
    assert.equal(index.some((entry) => entry.id === orphan.id), false);
    assert.equal(backing[threadStorageKey(orphan.id)], undefined);

    const keptParents = index.filter((entry) => entry.isBatch);
    assert.equal(keptParents.length, 3);
    for (const { parent, rows } of parents.slice(0, 3)) {
      assert.equal(await store.get(parent.id), null);
      for (const row of rows) assert.equal(await store.get(row.threadId), null);
    }
    for (const { parent, rows } of parents.slice(3)) {
      assert.ok(await store.get(parent.id));
      for (const row of rows) assert.ok(await store.get(row.threadId));
    }

    const prunedWithOrphan = pruneThreads(
      [
        { id: 'p_keep', updatedAt: 500, isBatch: true, batchChildIds: ['c_keep'] },
        { id: 'c_keep', updatedAt: 490, isBatchChild: true },
        { id: 'c_orphan', updatedAt: 495, isBatchChild: true },
      ],
      { maxEntries: 1, maxDays: 30 },
      600,
    );
    assert.deepEqual(prunedWithOrphan.map((e) => e.id), ['p_keep', 'c_keep']);
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test('quota fallback removes a whole batch together with its children', async () => {
  const prevChrome = globalThis.chrome;
  const base = createMockChromeStorage();
  let failNextSet = true;
  const origSet = base.storage.local.set.bind(base.storage.local);
  base.storage.local.set = async (items) => {
    if (failNextSet && Object.keys(items).some((k) => k.startsWith('runHistory:h_'))) {
      failNextSet = false;
      throw new Error('QUOTA_BYTES quota exceeded');
    }
    return origSet(items);
  };
  globalThis.chrome = base;
  try {
    const store = new RunHistoryStore();
    const child1 = { id: 'c1', goal: 'r1', createdAt: 100, updatedAt: 110, batchMeta: { batchId: 'b_q', rowIndex: 1, totalRows: 2, input: '1' }, turns: [{ goal: 'r1', startedAt: 100, endedAt: 110, outcome: 'done', result: 'ok', stepCount: 1, steps: [] }] };
    const child2 = { id: 'c2', goal: 'r2', createdAt: 120, updatedAt: 130, batchMeta: { batchId: 'b_q', rowIndex: 2, totalRows: 2, input: '2' }, turns: [{ goal: 'r2', startedAt: 120, endedAt: 130, outcome: 'done', result: 'ok', stepCount: 1, steps: [] }] };
    const parent = {
      id: 'b_parent',
      goal: '/q · 일괄 실행 (2행)',
      createdAt: 100,
      updatedAt: 140,
      turns: [],
      batch: {
        command: '/q',
        totalRows: 2,
        outcome: 'done',
        rows: [
          { index: 1, input: '1', status: 'done', outcome: 'done', result: 'ok', stepCount: 1, threadId: 'c1' },
          { index: 2, input: '2', status: 'done', outcome: 'done', result: 'ok', stepCount: 1, threadId: 'c2' },
        ],
      },
    };
    await origSet({
      [HISTORY_INDEX_VERSION_KEY]: HISTORY_INDEX_VERSION,
      [HISTORY_INDEX_KEY]: [summarizeThread(parent), summarizeThread(child2), summarizeThread(child1)],
      [threadStorageKey(parent.id)]: parent,
      [threadStorageKey(child1.id)]: child1,
      [threadStorageKey(child2.id)]: child2,
    });

    const fresh = await store.recordTurn({
      threadId: null,
      turn: { goal: 'fresh', startedAt: 500, endedAt: 510, outcome: 'done', result: 'ok', stepCount: 1, steps: [] },
      now: 510,
    });

    assert.ok(fresh?.id);
    const backing = await globalThis.chrome.storage.local.get(null);
    assert.deepEqual(backing[HISTORY_INDEX_KEY].map((e) => e.id), [fresh.id]);
    assert.equal(backing[threadStorageKey(parent.id)], undefined);
    assert.equal(backing[threadStorageKey(child1.id)], undefined);
    assert.equal(backing[threadStorageKey(child2.id)], undefined);
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test('low maxEntries=10 with 10 existing entries and 50-row batch keeps all 10 existing during batch and keeps newest batch', async () => {
  const prevChrome = globalThis.chrome;
  globalThis.chrome = createMockChromeStorage({ historyMaxEntries: 10, historyMaxDays: 30 });
  try {
    const store = new RunHistoryStore();
    const existingIds = [];
    for (let i = 1; i <= 10; i += 1) {
      const saved = await store.recordTurn({
        threadId: null,
        turn: { goal: `existing ${i}`, startedAt: i * 10, endedAt: i * 10 + 5, outcome: 'done', result: 'ok', stepCount: 1, steps: [] },
        now: i * 10 + 5,
      });
      existingIds.push(saved.id);
    }

    const childRows = [];
    for (let r = 1; r <= 50; r += 1) {
      const ts = 5000 + r * 10;
      const child = await store.recordTurn({
        threadId: null,
        batchMeta: { batchId: 'b_low_max', rowIndex: r, totalRows: 50, input: `row ${r}` },
        turn: { goal: `row ${r}`, startedAt: ts, endedAt: ts + 5, outcome: 'done', result: 'ok', stepCount: 1, steps: [] },
        now: ts + 5,
      });
      childRows.push({ index: r, input: `row ${r}`, status: 'done', outcome: 'done', result: 'ok', stepCount: 1, threadId: child.id });
    }

    const duringList = await store.list();
    assert.equal(duringList.length, 10);
    for (const id of existingIds) {
      assert.ok(duringList.some((entry) => entry.id === id));
      assert.ok(await store.get(id));
    }

    const parent = await store.recordBatch({
      goal: '/low · 50',
      command: '/low',
      totalRows: 50,
      rows: childRows,
      outcome: 'done',
      createdAt: 5000,
      now: 6000,
    });

    const afterList = await store.list();
    assert.equal(afterList.length, 10);
    assert.equal(afterList[0].id, parent.id);
    for (const id of existingIds.slice(1)) {
      assert.ok(afterList.some((entry) => entry.id === id));
    }
    for (const row of childRows) {
      assert.ok(await store.get(row.threadId));
    }

    const normalEntries = Array.from({ length: 5 }, (_, i) => ({
      id: `n_${i + 1}`,
      updatedAt: 9000 + i * 10,
    }));
    const batch1Children = Array.from({ length: 10 }, (_, i) => ({
      id: `b1_c${i + 1}`,
      updatedAt: 1000 + i,
      isBatchChild: true,
    }));
    const batch1Parent = {
      id: 'b1_p',
      updatedAt: 1100,
      isBatch: true,
      batchChildIds: batch1Children.map((c) => c.id),
    };
    const batch2Children = Array.from({ length: 10 }, (_, i) => ({
      id: `b2_c${i + 1}`,
      updatedAt: 2000 + i,
      isBatchChild: true,
    }));
    const batch2Parent = {
      id: 'b2_p',
      updatedAt: 2100,
      isBatch: true,
      batchChildIds: batch2Children.map((c) => c.id),
    };
    const pruned = pruneThreads(
      [...normalEntries, batch1Parent, ...batch1Children, batch2Parent, ...batch2Children],
      { maxEntries: 10, maxDays: 30 },
      10000,
    );
    for (const normal of normalEntries) {
      assert.ok(pruned.some((e) => e.id === normal.id));
    }
    assert.equal(pruned.some((e) => e.id === 'b1_p' || e.id.startsWith('b1_c')), false);
    assert.ok(pruned.some((e) => e.id === 'b2_p'));
    for (const c of batch2Children) {
      assert.ok(pruned.some((e) => e.id === c.id));
    }
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test('batch parent summary aggregates child token totals for history-summary', async () => {
  const prevChrome = globalThis.chrome;
  globalThis.chrome = createMockChromeStorage();
  try {
    const store = new RunHistoryStore();
    const now = Date.UTC(2026, 10, 6, 12);
    const child1 = await store.recordTurn({
      threadId: null,
      batchMeta: { batchId: 'b_tok', rowIndex: 1, totalRows: 3, input: 'r1' },
      turn: {
        goal: 'r1',
        startedAt: now - 3000,
        endedAt: now - 2500,
        outcome: 'done',
        result: 'ok1',
        stepCount: 1,
        steps: [],
        metrics: { totals: { totalTokens: 120, tokenReports: 1 } },
      },
      now: now - 2500,
    });
    const child2 = await store.recordTurn({
      threadId: null,
      batchMeta: { batchId: 'b_tok', rowIndex: 2, totalRows: 3, input: 'r2' },
      turn: {
        goal: 'r2',
        startedAt: now - 2000,
        endedAt: now - 1500,
        outcome: 'done',
        result: 'ok2',
        stepCount: 1,
        steps: [],
        metrics: { totals: { totalTokens: 80, tokenReports: 1 } },
      },
      now: now - 1500,
    });
    const parent = await store.recordBatch({
      goal: '/tok · 3',
      command: '/tok',
      totalRows: 3,
      rows: [
        { index: 1, input: 'r1', status: 'done', outcome: 'done', result: 'ok1', stepCount: 1, threadId: child1.id },
        { index: 2, input: 'r2', status: 'done', outcome: 'done', result: 'ok2', stepCount: 1, threadId: child2.id },
        { index: 3, input: 'r3', status: 'cancelled', outcome: 'stopped', result: '', stepCount: 0, threadId: null },
      ],
      outcome: 'stopped',
      createdAt: now - 3000,
      now: now - 1000,
    });

    const list = await store.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].id, parent.id);
    assert.equal(list[0].hasTokens, true);
    assert.equal(list[0].totalTokens, 200);

    const [all] = summarizeHistoryPeriod(list, 7, now);
    assert.equal(all.count, 1);
    assert.equal(all.tokenCount, 1);
    assert.equal(all.totalTokens, 200);
    assert.equal(all.medianTokens, 200);
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test('selectQuotaVictims fallbackOrphan protects in-progress batch rows when no visible entries exist', async () => {
  const prevChrome = globalThis.chrome;
  const base = createMockChromeStorage();
  const origSet = base.storage.local.set.bind(base.storage.local);
  let failRow2 = false;
  base.storage.local.set = async (items) => {
    if (failRow2 && Object.keys(items).some((k) => k.startsWith('runHistory:h_'))) {
      throw new Error('QUOTA_BYTES quota exceeded');
    }
    return origSet(items);
  };
  globalThis.chrome = base;
  try {
    const store = new RunHistoryStore();
    const row1 = await store.recordTurn({
      threadId: null,
      batchMeta: { batchId: 'b_prot', rowIndex: 1, totalRows: 2, input: 'r1' },
      turn: { goal: 'r1', startedAt: 100, endedAt: 110, outcome: 'done', result: 'ok', stepCount: 1, steps: [] },
      now: 110,
    });

    const victimsProtected = await store.selectQuotaVictims(
      [summarizeThread(row1)],
      'h_active',
      'b_prot',
    );
    assert.deepEqual(victimsProtected, []);

    const victimsOther = await store.selectQuotaVictims(
      [summarizeThread(row1)],
      'h_active',
      'b_other',
    );
    assert.deepEqual(victimsOther.map((v) => v.id), [row1.id]);

    failRow2 = true;
    await assert.rejects(
      () => store.recordTurn({
        threadId: null,
        batchMeta: { batchId: 'b_prot', rowIndex: 2, totalRows: 2, input: 'r2' },
        turn: { goal: 'r2', startedAt: 200, endedAt: 210, outcome: 'done', result: 'ok', stepCount: 1, steps: [] },
        now: 210,
      }),
      /QUOTA_BYTES/,
    );
    assert.ok(await store.get(row1.id));
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test('RunHistoryStore.remove ignores batch child ids and preserves parent and sibling rows', async () => {
  const prevChrome = globalThis.chrome;
  globalThis.chrome = createMockChromeStorage();
  try {
    const store = new RunHistoryStore();
    const child1 = await store.recordTurn({
      threadId: null,
      batchMeta: { batchId: 'b_keep_child', rowIndex: 1, totalRows: 2, input: 'one' },
      turn: { goal: 'one', startedAt: 1000, endedAt: 1100, outcome: 'done', result: 'r1', stepCount: 1, steps: [] },
      now: 1100,
    });
    const child2 = await store.recordTurn({
      threadId: null,
      batchMeta: { batchId: 'b_keep_child', rowIndex: 2, totalRows: 2, input: 'two' },
      turn: { goal: 'two', startedAt: 1200, endedAt: 1300, outcome: 'done', result: 'r2', stepCount: 1, steps: [] },
      now: 1300,
    });
    const parent = await store.recordBatch({
      goal: '/keep · 일괄 실행 (2행)',
      command: '/keep',
      totalRows: 2,
      rows: [
        { index: 1, input: 'one', status: 'done', outcome: 'done', result: 'r1', stepCount: 1, threadId: child1.id },
        { index: 2, input: 'two', status: 'done', outcome: 'done', result: 'r2', stepCount: 1, threadId: child2.id },
      ],
      outcome: 'done',
      createdAt: 1000,
      now: 1400,
    });

    await store.remove(child1.id);

    assert.ok(await store.get(child1.id));
    assert.ok(await store.get(child2.id));
    assert.ok(await store.get(parent.id));
    assert.deepEqual((await store.list()).map((entry) => entry.id), [parent.id]);
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test('RunHistoryStore.prune protects protectedBatchId orphan children when maxEntries is lowered', async () => {
  const prevChrome = globalThis.chrome;
  globalThis.chrome = createMockChromeStorage({ historyMaxEntries: 100, historyMaxDays: 30 });
  try {
    const store = new RunHistoryStore();
    for (let i = 1; i <= 10; i += 1) {
      await store.recordTurn({
        threadId: null,
        turn: { goal: `old ${i}`, startedAt: i * 10, endedAt: i * 10 + 5, outcome: 'done', result: 'ok', stepCount: 1, steps: [] },
        now: i * 10 + 5,
      });
    }

    const childIds = [];
    for (let r = 1; r <= 30; r += 1) {
      const ts = 1000 + r * 10;
      const child = await store.recordTurn({
        threadId: null,
        batchMeta: { batchId: 'b_running', rowIndex: r, totalRows: 30, input: `row ${r}` },
        turn: { goal: `row ${r}`, startedAt: ts, endedAt: ts + 5, outcome: 'done', result: `ok ${r}`, stepCount: 1, steps: [] },
        now: ts + 5,
      });
      childIds.push(child.id);
    }

    await globalThis.chrome.storage.local.set({ historyMaxEntries: 10 });
    await store.prune(5000, { protectedBatchId: 'b_running' });

    for (const id of childIds) {
      assert.ok(await store.get(id), `expected protected batch child ${id} to survive prune`);
    }

    await store.prune(6000);
    const remaining = await Promise.all(childIds.map((id) => store.get(id)));
    assert.ok(remaining.filter(Boolean).length < childIds.length);
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test('a reopened panel can read completed batch rows after the executing panel disappears', async () => {
  const prevChrome = globalThis.chrome;
  globalThis.chrome = createMockChromeStorage({ historyMaxEntries: 1 });
  try {
    const writer = new RunHistoryStore();
    const reader = new RunHistoryStore();
    const batchId = 'b_interrupted';
    const rows = ['first', 'second', 'third'].map((input, i) => ({
      input, index: i + 1, status: 'cancelled', outcome: 'stopped',
    }));
    const checkpoint = (now, threadId = null) => writer.recordBatch({
      threadId, batchId, inProgress: true, goal: 'batch', rows, outcome: 'stopped', now,
    });
    let child;
    await writer.withActiveBatch(batchId, async () => {
      await checkpoint(1);
      assert.deepEqual((await reader.get(batchId)).batch.rows.map(({ status }) => status),
        ['cancelled', 'cancelled', 'cancelled']);
      rows[0].status = 'running';
      await checkpoint(2, batchId);
      child = await writer.recordTurn({
        batchMeta: { batchId, parentThreadId: batchId, rowIndex: 1 },
        turn: { goal: 'first', startedAt: 2, endedAt: 3, outcome: 'done', result: 'saved answer', steps: [] },
        now: 3,
      });
      const first = (await reader.get(batchId)).batch.rows[0];
      assert.equal(first.status, 'done');
      assert.equal(first.threadId, child.id);
      rows[0] = first;
      rows[1].status = 'running';
      await checkpoint(4, batchId);
      await reader.recordTurn({
        turn: { goal: 'other panel', startedAt: 5, endedAt: 6, outcome: 'done', steps: [] }, now: 6,
      });
      const list = await reader.list();
      const retained = await reader.prune(7);
      for (const entries of [list, retained]) {
        assert.equal(searchThreads(entries, 'batch')[0]?.outcome, 'running');
        assert.deepEqual(searchThreads(entries, 'batch', { outcome: 'stopped' }), []);
        assert.deepEqual(searchThreads(entries, 'batch', { outcome: 'error' }), []);
        const [stats] = summarizeHistoryPeriod(searchThreads(entries, ''), 7, 7);
        assert.equal(stats.count, 1);
        assert.equal(stats.outcomes.stopped, 0);
        assert.equal(stats.outcomes.done, 1);
      }
      assert.equal((await reader.get(batchId)).batch.rows[1].status, 'running');
      assert.equal((await reader.get(child.id)).turns[0].result, 'saved answer');
    });
    const reopened = new RunHistoryStore();
    const stopped = searchThreads(await reopened.list(), 'batch', { outcome: 'stopped' });
    assert.deepEqual(stopped.map(({ id }) => id), [batchId]);
    assert.equal(summarizeHistoryPeriod(stopped, 7, 7)[0].outcomes.stopped, 1);
    const { batch } = await reopened.get(batchId);
    assert.deepEqual(batch.rows.map(({ status }) => status), ['done', 'interrupted', 'cancelled']);
    assert.equal((await reopened.get(batch.rows[0].threadId)).turns[0].result, 'saved answer');
  } finally {
    globalThis.chrome = prevChrome;
  }
});

for (const outcome of ['done', 'error', 'stopped']) {
  test(`completed batch rows retain the ${outcome} summary when the final save fails`, async () => {
    const prevChrome = globalThis.chrome;
    globalThis.chrome = createMockChromeStorage();
    try {
      const writer = new RunHistoryStore();
      const storage = globalThis.chrome.storage.local;
      const batchId = 'b_final_save_failed';
      const rows = [{ index: 1, input: 'first', status: 'running', outcome: 'stopped' }];
      if (outcome === 'stopped') {
        rows.push({ index: 2, input: 'second', status: 'cancelled', outcome: 'stopped' });
      }
      const batch = { batchId, goal: 'batch', rows };
      await writer.withActiveBatch(batchId, async () => {
        await writer.recordBatch({ ...batch, inProgress: true, outcome: 'stopped', now: 1 });
        await writer.recordTurn({
          batchMeta: { batchId, parentThreadId: batchId, rowIndex: 1 },
          turn: { goal: 'first', startedAt: 1, endedAt: 2, outcome, result: 'saved result', steps: [] },
          now: 2,
        });
        storage.set = async () => { throw new Error('final save failed'); };
        await assert.rejects(writer.recordBatch({
          ...batch, threadId: batchId, rows: (await writer.get(batchId)).batch.rows, outcome, now: 3,
        }), /final save failed/);
      });
      const reader = new RunHistoryStore();
      const saved = (await reader.get(batchId)).batch;
      assert.equal(saved.inProgress, undefined);
      assert.equal(saved.outcome, outcome);
      assert.equal(saved.rows[0].result, 'saved result');
      const entries = searchThreads(await reader.list(), 'batch', { outcome });
      assert.deepEqual(entries.map(({ id }) => id), [batchId]);
      assert.equal(summarizeHistoryPeriod(entries, 7, 3)[0].outcomes[outcome], 1);
    } finally {
      globalThis.chrome = prevChrome;
    }
  });
}

test('runBatchSequentially continues after a limit-reached paused row and preserves paused outcome', async () => {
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
        const reply = { ok: false, outcome: 'paused_budget', text: 'token limit reached', threadId: 't2' };
        return { ...reply, outcome: resolveRowOutcome(reply) };
      }
      return { ok: true, outcome: 'done', text: `ok ${row.input}`, threadId: `t${row.index}` };
    },
  });

  assert.equal(cancelled, false);
  assert.deepEqual(ran, ['a', 'b', 'c']);
  assert.deepEqual(results.map((r) => r.status), ['done', 'error', 'done']);
  assert.deepEqual(results.map((r) => r.outcome), ['done', 'paused', 'done']);
  assert.equal(summarizeBatchOutcome(results), 'error');
});

test('resolveRowOutcome keeps success and saved outcomes ahead of reply fallbacks', () => {
  assert.equal(resolveRowOutcome({ ok: true }, { outcome: 'paused' }), 'done');
  assert.equal(resolveRowOutcome({ outcome: 'error' }, { outcome: 'paused' }), 'paused');
  assert.equal(resolveRowOutcome({ outcome: 'paused_budget' }, { outcome: 'stopped' }), 'stopped');
  assert.equal(resolveRowOutcome({ outcome: 'stopped' }), 'stopped');
  assert.equal(resolveRowOutcome(), 'error');

  for (const outcome of ['paused_budget', 'paused_steps', 'paused_time', 'paused_read_chunks', 'paused_stall']) {
    assert.equal(resolveRowOutcome({ outcome }), 'paused');
    assert.equal(resolveRowOutcome({ outcome: 'error' }, { outcome }), 'paused');
  }
});
