import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentLoop, describeRunResult } from '../extension/agent/loop/agent-loop.js';
import { formatHistoryExport } from '../extension/history/history-export.js';
import { setLocale } from '../extension/shared/i18n.js';
import { formatHistoryThread } from '../extension/mcp/mcp-panel.js';
import { buildTurnRecord } from '../extension/history/run-history.js';
import { saveScheduledRunResult } from '../extension/schedule/scheduled-runner.js';

const SCHEMA = { fields: { title: { type: 'string', required: true } } };
const fakeCdp = {
  async beginSession() { return 'token'; },
  async endSession() {},
  async takeSnapshot() {
    return { url: 'https://example.com', title: 'Ex', visibleText: 'hi', interactiveElements: [] };
  },
  async waitForSettle() {},
};

function withChrome(fn) {
  const previous = globalThis.chrome;
  const store = {};
  globalThis.chrome = {
    storage: {
      local: {
        async get(keys) {
          return Object.fromEntries([keys].flat().filter((key) => key in store).map((key) => [key, structuredClone(store[key])]));
        },
        async set(items) { Object.assign(store, structuredClone(items)); },
        async remove(keys) { for (const key of [keys].flat()) delete store[key]; },
        async clear() { for (const key of Object.keys(store)) delete store[key]; },
      },
    },
    tabs: {
      get: async (id) => ({ id, url: 'https://example.com', title: 'Ex' }),
      query: async () => [{ id: 1, url: 'https://example.com', active: true }],
    },
    tabGroups: {
      get: async () => ({ id: 1 }),
      update: async () => {},
    },
  };
  return Promise.resolve()
    .then(fn)
    .finally(() => { globalThis.chrome = previous; });
}

async function runLoop(actions) {
  const stepLogs = [];
  let index = 0;
  const loop = new AgentLoop({
    cdpController: fakeCdp,
    onStepLog: (entry) => stepLogs.push(entry),
    onStatusChange: () => {},
  });
  const result = await loop.start({
    goal: 'Extract title',
    targetTabId: 1,
    resultSchema: SCHEMA,
    bridgeClient: {
      async queryAction() {
        const action = actions[index];
        index += 1;
        if (typeof action === 'function') return action();
        return { success: true, action };
      },
    },
  });
  return { result, stepLogs, calls: index };
}

function recordFromResult(result) {
  const reply = describeRunResult(result);
  assert.equal(reply.ok, true);
  const record = buildTurnRecord({
    goal: 'Extract title',
    startedAt: 1000,
    endedAt: 2000,
    outcome: 'done',
    result: reply.text,
    steps: [],
    resultSchema: SCHEMA,
    structured: reply.structured,
  });
  const thread = {
    id: 'thread-1642',
    goal: 'Extract title',
    createdAt: 1000,
    updatedAt: 2000,
    scheduled: true,
    turns: [record],
  };
  return { reply, record, thread };
}

test('correction returning valid JSON is stored as passed without duplicating its value', async () => {
  await withChrome(async () => {
    const { result, calls } = await runLoop([
      { action: 'done', message: { title: 123 } },
      { action: 'done', message: '{"title":"ok"}' },
    ]);
    assert.equal(calls, 2);
    assert.equal(result.success, true);

    const { reply, record, thread } = recordFromResult(result);
    assert.deepEqual(reply.structured, { ok: true, value: { title: 'ok' } });
    assert.deepEqual(JSON.parse(record.result), { title: 'ok' });
    assert.deepEqual(record.structured, { ok: true });
    assert.equal('value' in record.structured, false);

    const markdown = formatHistoryExport([thread], 'markdown');
    assert.match(markdown, /^- 형식 검증: 통과$/m);
    assert.doesNotMatch(markdown, /형식 검증 실패/);

    const json = JSON.parse(formatHistoryExport([thread], 'json'));
    assert.deepEqual(json.threads[0].turns[0].structured, { ok: true });

    const detail = formatHistoryThread(thread);
    assert.deepEqual(detail.turns[0].structured, { ok: true });
  });
});

test('correction failing again keeps the last answer and stores the failure without its wrong values', async () => {
  await withChrome(async () => {
    const { result, calls } = await runLoop([
      { action: 'done', message: '{"title":123}' },
      { action: 'done', message: '{"title":456}' },
    ]);
    assert.equal(calls, 2);
    assert.equal(result.success, true);
    assert.equal(result.message, '{"title":456}');

    const { reply, record, thread } = recordFromResult(result);
    assert.equal(reply.ok, true);
    assert.equal(reply.structured.ok, false);
    assert.equal(record.result, '{"title":456}');
    assert.equal(record.structured.ok, false);
    assert.equal(record.structured.reason, reply.structured.reason);
    assert.deepEqual(record.structured.errors, reply.structured.errors);
    assert.equal('value' in record.structured, false);
    assert.doesNotMatch(JSON.stringify(record.structured), /123|456/);

    const markdown = formatHistoryExport([thread], 'markdown');
    assert.match(markdown, /^- 형식 검증 실패: 필드 "title"의 타입은 string이어야 합니다\.$/m);
    assert.match(markdown, /```\n\{"title":456\}\n```/);

    const downloads = [];
    const saved = saveScheduledRunResult({
      shortcut: { command: 'check-title', saveOnComplete: true },
      outcome: 'done',
      thread,
      downloadBlob: (blob) => downloads.push(blob),
    });
    assert.equal(saved, true);
    assert.equal(downloads.length, 1);
    assert.match(await downloads[0].text(), /^- 형식 검증 실패:/m);

    const detail = formatHistoryThread(thread);
    assert.equal(detail.turns[0].structured.ok, false);
    assert.equal(detail.turns[0].structured.reason, record.structured.reason);
  });
});

test('correction returning a different action keeps the first answer and does not store the raw retry response', async () => {
  await withChrome(async () => {
    const { result, calls } = await runLoop([
      { action: 'done', message: '{"title":123}' },
      { action: 'wait', seconds: 0.01, reason: 'raw-retry-marker' },
    ]);
    assert.equal(calls, 2);
    assert.equal(result.success, true);
    assert.equal(result.message, '{"title":123}');

    const { reply, record } = recordFromResult(result);
    assert.equal(reply.ok, true);
    assert.equal(reply.structured.ok, false);
    assert.equal(record.result, '{"title":123}');
    assert.equal(record.structured.reason, reply.structured.reason);
    assert.doesNotMatch(JSON.stringify(record), /raw-retry-marker/);
  });
});

test('correction query failure stores the retry failure reason with the first answer', async () => {
  await withChrome(async () => {
    const { result, calls } = await runLoop([
      { action: 'done', message: '{"title":123}' },
      () => { throw new Error('bridge down'); },
    ]);
    assert.equal(calls, 2);
    assert.equal(result.success, true);
    assert.equal(result.message, '{"title":123}');

    const { record } = recordFromResult(result);
    assert.equal(record.result, '{"title":123}');
    assert.equal(record.structured.ok, false);
    assert.equal(record.structured.reason, '재요청 실패: bridge down');
    assert.deepEqual(record.structured.errors, ['필드 "title"의 타입은 string이어야 합니다.']);
  });
});

test('buildTurnRecord distinguishes no schema, passed, and failed structured results', () => {
  const base = { goal: 'Extract title', outcome: 'done', result: 'answer', steps: [], startedAt: 1000, endedAt: 2000 };

  const noSchema = buildTurnRecord({ ...base, structured: { ok: false, reason: 'ignored' } });
  assert.equal('structured' in noSchema, false);

  const passed = buildTurnRecord({ ...base, resultSchema: SCHEMA, structured: { ok: true, value: { title: 'ok' } } });
  assert.deepEqual(passed.structured, { ok: true });
  assert.doesNotMatch(JSON.stringify(passed.structured), /"title"|"value"/);

  const failed = buildTurnRecord({
    ...base,
    resultSchema: SCHEMA,
    structured: { ok: false, reason: 'bad type', errors: ['first', 42, 'second'], value: { title: 123 } },
  });
  assert.deepEqual(failed.structured, { ok: false, reason: 'bad type', errors: ['first', 'second'] });
  assert.doesNotMatch(JSON.stringify(failed.structured), /123/);

  const errorOutcome = buildTurnRecord({ ...base, outcome: 'error', resultSchema: SCHEMA, structured: { ok: false, reason: 'ignored' } });
  assert.equal('structured' in errorOutcome, false);

  const malformed = buildTurnRecord({ ...base, resultSchema: SCHEMA, structured: { ok: 'false', reason: 'ignored' } });
  assert.equal('structured' in malformed, false);

  const manyErrors = buildTurnRecord({
    ...base,
    resultSchema: SCHEMA,
    structured: { ok: false, reason: 'bad', errors: Array.from({ length: 25 }, (_, index) => `error-${index}`) },
  });
  assert.equal(manyErrors.structured.errors.length, 20);
});

test('history detail keeps structured failure text within the requested length', () => {
  const record = buildTurnRecord({
    goal: 'Extract title',
    outcome: 'done',
    result: 'answer',
    steps: [],
    startedAt: 1000,
    endedAt: 2000,
    resultSchema: SCHEMA,
    structured: {
      ok: false,
      reason: 'r'.repeat(500),
      errors: Array.from({ length: 5 }, () => 'e'.repeat(300)),
    },
  });
  const thread = { id: 'thread-1642', goal: 'Extract title', turns: [record] };
  const detail = formatHistoryThread(thread, { maxLength: 1000 });
  assert.ok(JSON.stringify(detail, null, 2).length <= 1000);
  assert.equal(detail.pagination.clipped, true);
  assert.ok(detail.turns[0].structured.errors[0].length < 300);
});

test('Markdown export distinguishes legacy schema records, no-schema records, and English wording', () => {
  const legacy = buildTurnRecord({
    goal: 'Legacy', outcome: 'done', result: '{"title":"ok"}', steps: [], startedAt: 1000, endedAt: 2000, resultSchema: SCHEMA,
  });
  const plain = buildTurnRecord({
    goal: 'Plain', outcome: 'done', result: 'plain answer', steps: [], startedAt: 1000, endedAt: 2000,
  });
  const threads = [
    { goal: 'Legacy', turns: [legacy] },
    { goal: 'Plain', turns: [plain] },
  ];

  setLocale('ko');
  const korean = formatHistoryExport(threads, 'markdown');
  assert.match(korean, /^- 형식 검증: 미기록$/m);
  assert.match(korean, /^- 형식 검증: 스키마 없음$/m);

  setLocale('en');
  try {
    const english = formatHistoryExport(threads, 'markdown');
    assert.match(english, /^- Format validation: Not recorded$/m);
    assert.match(english, /^- Format validation: No schema$/m);
  } finally {
    setLocale('ko');
  }
});
