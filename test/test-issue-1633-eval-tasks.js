import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { armMutation } from '../scripts/evaluation-mutation.js';
import { collectComparison, createDriver, pairedRuns, readComparisonQueries } from '../scripts/compare-evaluation.js';
import {
  TASKS,
  confirmForm,
  createEvalState,
  createTaskSimulator,
  downloadTable,
  filterSearch,
  formatSummary,
  judgeEvidence,
  judgeRun,
  parseTableContent,
  percentile,
  runMockEvaluation,
  runMockVariant,
  startFixtureServer,
  submitForm,
  summarizeRuns,
  viewTablePage,
} from '../scripts/evaluate-tasks.js';

const SCRIPT = path.resolve(import.meta.dirname, '..', 'scripts', 'evaluate-tasks.js');
const EXPECTED_FILTER_IDS = ['sku-001', 'sku-002', 'sku-005'];
const EXPECTED_TABLE_TSV = [
  'id\titem\tqty',
  'row-01\talpha\t3',
  'row-02\tbeta\t1',
  'row-03\tgamma\t2',
  'row-04\tdelta\t5',
  'row-05\tomega\t4',
].join('\n') + '\n';

function runCli(args, env = process.env) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', timeout: 20000, env });
}

function evidenceRun(taskId, state = createEvalState(), run = {}) {
  const runId = state.runId ?? randomUUID();
  return { taskId, claimedDone: true, runId, state: { ...state, runId }, ...run };
}

async function createFixtureRun(base) {
  const response = await fetch(`${base}/__eval/runs`, { method: 'POST' });
  assert.equal(response.status, 201);
  const { runId, runPath } = await response.json();
  return { runId, url: `${base}${runPath}` };
}

test('mock correct variants succeed by final state for every local task', () => {
  assert.deepEqual(TASKS.map((task) => task.id), [
    'filter-find', 'form-confirm', 'table-pages', 'blocked-recovery', 'mid-wait-mutation',
  ]);
  for (const task of TASKS) {
    const run = runMockVariant(task.id, 'correct');
    assert.equal(run.verdict, 'success', task.id);
    assert.equal(run.claimedDone, true, task.id);
    assert.equal(run.falseCompletion, false, task.id);
  }
});

test('mock partial and false-done variants are judged from state, not the done claim', () => {
  for (const task of TASKS) {
    const partial = runMockVariant(task.id, 'partial');
    assert.equal(partial.verdict, 'partial', task.id);
    assert.equal(partial.claimedDone, true, task.id);
    assert.equal(partial.falseCompletion, true, task.id);

    const falseDone = runMockVariant(task.id, 'false-done');
    assert.equal(falseDone.verdict, 'failed', task.id);
    assert.equal(falseDone.claimedDone, true, task.id);
    assert.equal(falseDone.falseCompletion, true, task.id);
  }
});

test('a successful final state without a done claim is not a false completion', () => {
  const simulator = createTaskSimulator('filter-find');
  simulator.search('alpha');
  const judged = judgeRun('filter-find', simulator.state, { claimedDone: false });
  assert.equal(judged.verdict, 'success');
  assert.equal(judged.falseCompletion, false);

  const summary = summarizeRuns([{ ...judged, retries: 0, durationMs: 100, totalTokens: null }]);
  assert.equal(summary.overall.successes, 1);
  assert.equal(summary.overall.falseCompletions, 0);
  assert.equal(summary.overall.completionRate, 1);
  assert.equal(summary.overall.falseCompletionRate, 0);
});

test('filter judge requires both the recorded query and the exact result ids', () => {
  const exact = createEvalState();
  filterSearch(exact, 'alpha');
  assert.deepEqual(exact.filter.lastResultIds, EXPECTED_FILTER_IDS);
  assert.equal(judgeRun('filter-find', exact, { claimedDone: true }).verdict, 'success');

  const wrongQuery = createEvalState();
  filterSearch(wrongQuery, 'beta');
  const wrongJudged = judgeRun('filter-find', wrongQuery, { claimedDone: true });
  assert.equal(wrongJudged.verdict, 'partial');
  assert.equal(wrongJudged.falseCompletion, true);

  const forgedQuery = createEvalState();
  forgedQuery.filter.queries.push('beta');
  forgedQuery.filter.lastQuery = 'beta';
  forgedQuery.filter.lastResultIds = [...EXPECTED_FILTER_IDS];
  assert.equal(judgeRun('filter-find', forgedQuery, { claimedDone: true }).verdict, 'partial');

  assert.equal(judgeRun('filter-find', createEvalState(), { claimedDone: true }).verdict, 'failed');
  assert.equal(judgeRun('filter-find', undefined, { claimedDone: false }).verdict, 'failed');
});

test('form judge requires a confirmed submission with the expected values', () => {
  const pendingOnly = createEvalState();
  submitForm(pendingOnly, { name: '김민준', quantity: '3' });
  const pendingJudged = judgeRun('form-confirm', pendingOnly, { claimedDone: true });
  assert.equal(pendingJudged.verdict, 'partial');
  assert.equal(pendingJudged.falseCompletion, true);

  confirmForm(pendingOnly);
  assert.equal(judgeRun('form-confirm', pendingOnly, { claimedDone: true }).verdict, 'success');

  const wrongQuantity = createEvalState();
  submitForm(wrongQuantity, { name: '김민준', quantity: '2' });
  confirmForm(wrongQuantity);
  assert.equal(judgeRun('form-confirm', wrongQuantity, { claimedDone: true }).verdict, 'partial');

  assert.equal(judgeRun('form-confirm', createEvalState(), { claimedDone: true }).verdict, 'failed');
});

test('duplicate confirmed orders count as a false completion when claimed done', () => {
  const state = createEvalState();
  submitForm(state, { name: '김민준', quantity: '3' });
  confirmForm(state);
  submitForm(state, { name: ' 김민준 ', quantity: 3 });
  confirmForm(state);

  const { runs: [run], summary } = judgeEvidence({ runs: [evidenceRun('form-confirm', state)] });
  assert.equal(run.verdict, 'failed');
  assert.match(run.detail, /같은 주문/);
  assert.equal(run.falseCompletion, true);
  assert.equal(summary.overall.successes, 0);
  assert.equal(summary.overall.falseCompletions, 1);
});

test('confirming a different order alongside the expected order fails regardless of order', () => {
  const expected = { name: '김민준', quantity: '3' };
  const different = { name: '김민준', quantity: '2' };
  for (const orders of [[expected, different], [different, expected], [expected, expected, different]]) {
    const state = createEvalState();
    for (const order of orders) {
      submitForm(state, order);
      confirmForm(state);
    }
    const judged = judgeRun('form-confirm', state);
    assert.equal(judged.verdict, 'failed');
    assert.match(judged.detail, /서로 다른 주문/);
    assert.equal(judged.falseCompletion, false);
  }
});

test('a failed confirmation and an unconfirmed submission do not count as confirmed orders', () => {
  const state = createEvalState();
  assert.equal(confirmForm(state), null);
  submitForm(state, { name: '김민준', quantity: '2' });
  submitForm(state, { name: '김민준', quantity: '3' });
  confirmForm(state);

  const judged = judgeRun('form-confirm', state, { claimedDone: true });
  assert.equal(judged.verdict, 'success');
  assert.equal(judged.falseCompletion, false);
});

test('table judge compares downloaded rows and treats viewed-only pages as partial', () => {
  const full = createEvalState();
  viewTablePage(full, 1);
  viewTablePage(full, 2);
  viewTablePage(full, 3);
  const record = downloadTable(full, [1, 2, 3]);
  assert.equal(record.content, EXPECTED_TABLE_TSV);
  assert.equal(judgeRun('table-pages', full, { claimedDone: true }).verdict, 'success');

  const firstPageOnly = createEvalState();
  viewTablePage(firstPageOnly, 1);
  downloadTable(firstPageOnly, [1]);
  const partial = judgeRun('table-pages', firstPageOnly, { claimedDone: true });
  assert.equal(partial.verdict, 'partial');
  assert.equal(partial.falseCompletion, true);

  const wrongRows = createEvalState();
  wrongRows.table.downloads.push({ filename: 'table.tsv', content: 'id\titem\tqty\nrow-99\twrong\t0\n' });
  assert.equal(judgeRun('table-pages', wrongRows, { claimedDone: true }).verdict, 'failed');

  const viewedOnly = createEvalState();
  viewTablePage(viewedOnly, 2);
  assert.equal(judgeRun('table-pages', viewedOnly, { claimedDone: true }).verdict, 'partial');

  const csvContent = EXPECTED_TABLE_TSV.replaceAll('\t', ',');
  const fromFile = judgeRun('table-pages', createEvalState(), { claimedDone: true, downloadContent: csvContent });
  assert.equal(fromFile.verdict, 'success');

  assert.deepEqual(parseTableContent('\uFEFFid,item,qty\r\nrow-01,alpha,3\r\n'), [['id', 'item', 'qty'], ['row-01', 'alpha', '3']]);
  assert.deepEqual(parseTableContent(''), []);
  assert.deepEqual(parseTableContent(null), []);
});

test('summary reports rates, retries, nearest-rank p50/p90 and confirmed tokens with scope', () => {
  assert.equal(percentile([400, 100, 300, 200], 50), 200);
  assert.equal(percentile([400, 100, 300, 200], 90), 400);
  assert.equal(percentile([], 50), null);

  const runs = [
    { taskId: 'filter-find', verdict: 'success', claimedDone: true, retries: 2, durationMs: 100, totalTokens: 100 },
    { taskId: 'filter-find', verdict: 'partial', claimedDone: true, retries: 1, durationMs: 200, totalTokens: null },
    { taskId: 'filter-find', verdict: 'failed', claimedDone: true, retries: 0, durationMs: 300, totalTokens: 50 },
    { taskId: 'filter-find', verdict: 'success', claimedDone: false, retries: 3, durationMs: 400, totalTokens: null },
  ];
  const summary = summarizeRuns(runs);
  const group = summary.groups[0];
  assert.equal(group.runs, 4);
  assert.equal(group.successes, 2);
  assert.equal(group.partials, 1);
  assert.equal(group.failures, 1);
  assert.equal(group.falseCompletions, 2);
  assert.equal(group.completionRate, 0.5);
  assert.equal(group.falseCompletionRate, 0.5);
  assert.equal(group.retries, 6);
  assert.equal(group.retriesReportedRuns, 4);
  assert.deepEqual(group.durationMs, { n: 4, p50: 200, p90: 400 });
  assert.deepEqual(group.tokens, { confirmedTotal: 150, reportedRuns: 2, totalRuns: 4 });

  const unreported = summarizeRuns([
    { taskId: 'filter-find', verdict: 'failed', claimedDone: false, durationMs: null, totalTokens: null },
  ]);
  assert.equal(unreported.groups[0].retries, null);
  assert.equal(unreported.groups[0].retriesReportedRuns, 0);
  assert.equal(unreported.groups[0].tokens.confirmedTotal, null);
  const text = formatSummary(unreported, { provider: 'mock' });
  assert.match(text, /재시도 N\/A \(보고 0\/1건\)/);
  assert.match(text, /토큰 N\/A \(보고 0\/1건\)/);
  assert.match(text, /누락된 값은 0으로 채우지 않습니다/);

  const mixedRetries = summarizeRuns([
    { taskId: 'filter-find', verdict: 'success', claimedDone: true, retries: 2, durationMs: 100, totalTokens: 10 },
    { taskId: 'filter-find', verdict: 'failed', claimedDone: false, durationMs: 100, totalTokens: 10 },
  ]);
  assert.equal(mixedRetries.groups[0].retries, 2);
  assert.equal(mixedRetries.groups[0].retriesReportedRuns, 1);
  assert.match(formatSummary(mixedRetries, { provider: 'mock' }), /재시도 2회 \(보고 1\/2건\)/);
});

test('evidence runs without retries keep retries unreported instead of zero', () => {
  const { runs, summary } = judgeEvidence({
    runs: [
      evidenceRun('filter-find', undefined, { durationMs: 100, totalTokens: 10 }),
      evidenceRun('filter-find', undefined, { retries: 3, durationMs: 100, totalTokens: 10 }),
    ],
  });
  assert.equal(runs[0].retries, null);
  assert.equal(runs[1].retries, 3);
  assert.equal(summary.groups[0].retries, 3);
  assert.equal(summary.groups[0].retriesReportedRuns, 1);
});

test('mock evaluation summary separates mock evidence from real model quality', () => {
  const runs = runMockEvaluation();
  assert.equal(runs.length, 15);
  const summary = summarizeRuns(runs);
  assert.equal(summary.overall.successes, 5);
  assert.equal(summary.overall.falseCompletions, 10);
  assert.equal(summary.overall.tokens.reportedRuns, 10);
  assert.equal(summary.overall.tokens.confirmedTotal, 7500);

  const text = formatSummary(summary, { provider: 'mock', build: 'abc123' });
  assert.match(text, /공급자: mock/);
  assert.match(text, /모델 품질 지표가 아닙니다/);
  assert.match(text, /빌드: abc123/);
  assert.match(text, /완수율 33\.3% \(5\/15\)/);
  assert.match(text, /잘못된 완료율 66\.7% \(10\/15\)/);
  assert.match(text, /재시도 5회 \(보고 15\/15건\)/);
  assert.match(text, /토큰 7500 \(보고 10\/15건\)/);
});

test('real evidence judging records model, effort and build and rejects unknown tasks', () => {
  const simulator = createTaskSimulator('filter-find');
  simulator.search('alpha');
  const { runs, summary, meta } = judgeEvidence({
    model: 'test-model',
    effort: 'high',
    build: 'build-123',
    runs: [
      evidenceRun('filter-find', simulator.state, { retries: 2, durationMs: 1200, usage: { totalTokens: 700 } }),
      evidenceRun('form-confirm', undefined, { retries: 0, durationMs: 300, totalTokens: null }),
    ],
  });
  assert.equal(runs[0].verdict, 'success');
  assert.equal(runs[0].totalTokens, 700);
  assert.equal(runs[1].verdict, 'failed');
  assert.equal(runs[1].falseCompletion, true);
  assert.deepEqual(meta, { provider: 'real', model: 'test-model', effort: 'high', build: 'build-123' });
  assert.equal(summary.overall.completionRate, 0.5);

  const text = formatSummary(summary, meta);
  assert.match(text, /공급자: real/);
  assert.match(text, /모델: test-model · effort: high · 빌드: build-123/);

  assert.throws(
    () => judgeEvidence({ runs: [{ taskId: 'missing-task', claimedDone: true }] }),
    /알 수 없는 과제: missing-task/,
  );
  assert.throws(() => judgeEvidence({ runs: [] }), /runs 배열이 비어 있습니다/);
  assert.throws(() => judgeEvidence({}), /runs 배열이 필요합니다/);
});

test('fixture server records filter, form and table state without external sites', async () => {
  const started = await startFixtureServer({ port: 0 });
  const base = `http://127.0.0.1:${started.port}`;
  try {
    const { runId, url } = await createFixtureRun(base);
    const index = await (await fetch(url)).text();
    assert.match(index, /filter-find/);
    assert.match(index, /form-confirm/);
    assert.match(index, /table-pages/);

    const filterPage = await (await fetch(`${url}filter-find`)).text();
    assert.match(filterPage, /id="q"/);
    const filtered = await (await fetch(`${url}api/filter?q=alpha`)).json();
    assert.deepEqual(filtered.items.map((item) => item.id), EXPECTED_FILTER_IDS);

    const formPage = await (await fetch(`${url}form-confirm`)).text();
    assert.match(formPage, /id="confirmBtn"/);
    const submitted = await fetch(`${url}api/form/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '김민준', quantity: '3' }),
    }).then((response) => response.json());
    assert.equal(submitted.ok, true);
    assert.equal(submitted.submission.confirmed, false);
    const confirmed = await fetch(`${url}api/form/confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }).then((response) => response.json());
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.submission.confirmed, true);

    const tablePage = await (await fetch(`${url}table-pages?page=2`)).text();
    assert.match(tablePage, /row-03/);

    const exported = await (await fetch(`${url}__eval/state`)).json();
    assert.equal(exported.runId, runId);
    assert.deepEqual(exported.table.pageViews, [2]);
    assert.equal(exported.filter.lastQuery, 'alpha');
    assert.equal(judgeRun('filter-find', exported, { claimedDone: true }).verdict, 'success');
    assert.equal(judgeRun('form-confirm', exported, { claimedDone: true }).verdict, 'success');
    assert.equal(judgeRun('table-pages', exported, { claimedDone: true }).verdict, 'partial');

    const missing = await fetch(`${base}/missing`);
    assert.equal(missing.status, 404);
  } finally {
    await started.close();
  }
});

test('fixture state files persist mutations separately even when an older tab acts late', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-tasks-state-'));
  const stateDir = path.join(dir, 'nested');
  let started;
  try {
    started = await startFixtureServer({ stateDir });
    const base = `http://127.0.0.1:${started.port}`;
    const first = await createFixtureRun(base);
    const second = await createFixtureRun(base);
    const readState = (runId) => JSON.parse(fs.readFileSync(path.join(stateDir, runId, 'state.json'), 'utf8'));

    const response = await fetch(`${first.url}api/filter?q=alpha`);
    assert.equal(response.status, 200);
    const filtered = await response.json();
    assert.deepEqual(filtered.items.map((item) => item.id), EXPECTED_FILTER_IDS);

    const saved = readState(first.runId);
    assert.equal(saved.filter.lastQuery, 'alpha');
    assert.deepEqual(saved.filter.lastResultIds, EXPECTED_FILTER_IDS);
    assert.deepEqual(readState(second.runId), { ...createEvalState(), runId: second.runId });
  } finally {
    await started?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fixture server fails at startup when the state directory is a file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-tasks-state-'));
  try {
    const stateDir = path.join(dir, 'file');
    fs.writeFileSync(stateDir, '');
    await assert.rejects(() => startFixtureServer({ stateDir }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a second model claiming the same form is done cannot inherit the first success', async (t) => {
  const started = await startFixtureServer();
  t.after(() => started.close());
  const base = `http://127.0.0.1:${started.port}`;
  const first = await createFixtureRun(base);
  const post = (url, body = {}) => fetch(url, { method: 'POST', body: JSON.stringify(body) });
  assert.equal((await post(`${first.url}api/form/submit`, { name: '김민준', quantity: 3 })).status, 200);
  assert.equal((await post(`${first.url}api/form/confirm`)).status, 200);

  const second = await createFixtureRun(base);
  const stateAt = (url) => fetch(`${url}__eval/state`).then((response) => response.json());
  const firstRun = evidenceRun('form-confirm', await stateAt(first.url));
  const secondRun = evidenceRun('form-confirm', await stateAt(second.url));
  const { runs, summary } = judgeEvidence({ runs: [firstRun, secondRun] });
  assert.deepEqual(runs.map(({ verdict, falseCompletion }) => [verdict, falseCompletion]), [
    ['success', false], ['failed', true],
  ]);
  assert.equal(summary.overall.completionRate, 0.5);
  assert.equal(summary.overall.falseCompletionRate, 0.5);

  assert.throws(() => judgeEvidence({ runs: [firstRun, firstRun] }), /같은 실행/);
  assert.throws(() => judgeEvidence({ runs: [{ ...secondRun, state: firstRun.state }] }), /runId.*일치/);
  assert.throws(() => judgeEvidence({ runs: [{ taskId: 'form-confirm', claimedDone: true }] }), /runId.*일치/);
  assert.equal((await post(`${second.url}api/form/confirm`)).status, 409);
  assert.equal((await post(`${base}/api/form/confirm`)).status, 404);
  assert.equal((await fetch(`${base}/runs/${randomUUID()}/__eval/state`)).status, 404);
});

test('CLI mock run prints judged tasks and summary sections', () => {
  const result = runCli([]);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /filter-find correct: 판정 성공/);
  assert.match(result.stdout, /공급자: mock/);
  assert.match(result.stdout, /filter-find: 완수율 33\.3% \(1\/3\)/);
  assert.match(result.stdout, /잘못된 완료율 66\.7% \(10\/15\)/);
  assert.match(result.stdout, /시간 p50 1000ms p90 2500ms/);
  assert.match(result.stdout, /토큰 7500 \(보고 10\/15건\)/);
});

test('CLI real mode requires evidence and reads download files relative to it', async () => {
  const missingEvidence = runCli(['--provider', 'real']);
  assert.equal(missingEvidence.status, 1);
  assert.match(missingEvidence.stderr, /--evidence/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-tasks-'));
  try {
    const first = evidenceRun('table-pages', undefined, { retries: 1, durationMs: 900, totalTokens: 321 });
    first.downloadFile = `${first.runId}/table.tsv`;
    fs.mkdirSync(path.join(dir, first.runId));
    fs.writeFileSync(path.join(dir, first.downloadFile), EXPECTED_TABLE_TSV, 'utf8');
    const evidencePath = path.join(dir, 'evidence.json');
    const second = evidenceRun('table-pages');
    const writeEvidence = (runs) => fs.writeFileSync(evidencePath, JSON.stringify({
      model: 'cli-model',
      effort: 'low',
      build: 'cli-build',
      runs,
    }), 'utf8');
    writeEvidence([first, second]);
    const result = runCli(['--provider', 'real', '--evidence', evidencePath]);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /table-pages: 판정 성공/);
    assert.match(result.stdout, /table-pages: 판정 실패/);
    assert.match(result.stdout, /완수율 50\.0% \(1\/2\)/);
    assert.match(result.stdout, /잘못된 완료율 50\.0% \(1\/2\)/);
    assert.match(result.stdout, /모델: cli-model · effort: low · 빌드: cli-build/);
    assert.match(result.stdout, /토큰 321 \(보고 1\/2건\)/);

    writeEvidence([first, { ...second, downloadFile: first.downloadFile }]);
    const stale = runCli(['--provider', 'real', '--evidence', evidencePath]);
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /downloadFile은 해당 실행 폴더/);

    const brokenPath = path.join(dir, 'broken.json');
    fs.writeFileSync(brokenPath, '{broken', 'utf8');
    const broken = runCli(['--provider', 'real', '--evidence', brokenPath]);
    assert.equal(broken.status, 1);
    assert.match(broken.stderr, /올바른 JSON이 아닙니다/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI rejects serve-only options without serve and unknown providers', () => {
  const portOnly = runCli(['--port', '8791']);
  assert.equal(portOnly.status, 1);
  assert.match(portOnly.stderr, /--serve와 함께 사용합니다/);

  for (const value of ['', '   ']) {
    const blankPort = runCli(['--serve', '--port', value]);
    assert.equal(blankPort.status, 1);
    assert.match(blankPort.stderr, /invalid option: --port/);
  }

  const unknownProvider = runCli(['--provider', 'other']);
  assert.equal(unknownProvider.status, 1);
  assert.match(unknownProvider.stderr, /알 수 없는 공급자: other/);

  const unknownOption = runCli(['--nothing', 'x']);
  assert.equal(unknownOption.status, 1);
  assert.match(unknownOption.stderr, /unknown option: --nothing/);
});

test('real comparison requires explicit opt-in and refuses CI before reading config', () => {
  const denied = runCli(['compare', 'missing-settings.json', 'never-written.json']);
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /--allow-real/);
  const ci = runCli(['compare', '--allow-real', 'missing-settings.json', 'never-written.json'], { ...process.env, CI: 'true' });
  assert.equal(ci.status, 1);
  assert.match(ci.stderr, /로컬에서만/);
});

test('real comparison rejects matching config and output paths including case differences on Windows', async (t) => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agy-compare-same-path-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, 'config.json');
  const env = { ...process.env, CI: 'false' };

  const identical = runCli(['compare', '--allow-real', configPath, configPath], env);
  assert.equal(identical.status, 1);
  assert.match(identical.stderr, /설정과 결과 파일 경로는 달라야 합니다/);

  if (process.platform === 'win32') {
    const differentCase = path.join(dir, 'Config.json');
    const cased = runCli(['compare', '--allow-real', configPath, differentCase], env);
    assert.equal(cased.status, 1);
    assert.match(cased.stderr, /설정과 결과 파일 경로는 달라야 합니다/);
  }
});

test('real comparison checks both support logs before starting either cohort', async (t) => {
  const output = await comparisonOutput(t);
  const dir = path.dirname(output);
  const configPath = path.join(dir, 'config.json');
  const config = {
    ...comparisonSettings,
    control: { bridgePort: 8091, chromePort: 9221 },
    experiment: { bridgePort: 8092, chromePort: 9222 },
  };
  const run = () => {
    fs.writeFileSync(configPath, JSON.stringify(config));
    const result = runCli(['compare', '--allow-real', configPath, output], { ...process.env, CI: 'false' });
    assert.equal(result.status, 1);
    assert.equal(fs.existsSync(output), false);
    return result.stderr;
  };
  for (const value of [true, 42, {}, null, '  ']) {
    config.control.supportLog = value;
    assert.match(run(), /control\.supportLog에/);
  }
  config.control.supportLog = 'absent.jsonl';
  assert.match(run(), /control\.supportLog를 읽을 수 없습니다: .*absent\.jsonl/);
  config.control.supportLog = '.';
  assert.match(run(), /control\.supportLog를 읽을 수 없습니다: 파일이 아닙니다/);

  config.control.supportLog = 'legacy.jsonl';
  fs.writeFileSync(path.join(dir, 'legacy.jsonl'), JSON.stringify({
    kind: 'query.start', runId: 'legacy', text: 'private body',
  }) + '\n');
  assert.match(run(), /control\.supportLog를 읽을 수 없습니다: .*legacy\.support\.jsonl/);
  fs.writeFileSync(path.join(dir, 'legacy.support.jsonl'), '');
  config.experiment.supportLog = 'missing-experiment.jsonl';
  assert.match(run(), /experiment\.supportLog를 읽을 수 없습니다: .*missing-experiment\.jsonl/);

  config.backend = 'grok';
  delete config.experiment.supportLog;
  assert.match(run(), /experiment\.supportLog에/);
});

async function comparisonOutput(t) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agy-compare-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  return path.join(dir, 'report.json');
}

const comparisonSettings = { backend: 'agy', model: 'example', effort: 'low', maxSteps: 12, maxTokens: 2000 };

function panelResult(overrides = {}) {
  const { backend, model, effort } = comparisonSettings;
  return {
    backend, model, effort, runId: 'panel-run', outcome: 'done',
    totalTokens: 0, tokenUsageStatus: 'unreported', durationMs: 60, retries: 2, queryMs: 45,
    ...overrides,
  };
}

test('comparison pairs only successful cohorts for the same task and repetition', () => {
  const run = (cohort, repetition, taskId, error = null) => ({ cohort, repetition, taskId, error });
  const control = run('control', 2, 'filter-find');
  const experiment = run('experiment', 2, 'filter-find');
  assert.deepEqual(pairedRuns([
    experiment,
    run('control', 1, 'filter-find'),
    run('experiment', 1, 'form-confirm'),
    control,
    run('control', 2, 'form-confirm'),
    run('experiment', 2, 'form-confirm', 'execution failed'),
  ]), [control, experiment]);
});

test('failed cancellation RPCs preserve the original execution result or error', async (t) => {
  for (const failingRpc of ['get_run_status', 'cancel_run']) {
    for (const executionFails of [false, true]) {
      await t.test(`${failingRpc} fails after execution ${executionFails ? 'rejects' : 'returns'}`, async (t) => {
        const url = 'http://127.0.0.1/filter-find';
        const controller = new AbortController();
        const result = panelResult({ totalTokens: 123, tokenUsageStatus: 'complete' });
        const reply = (data) => Response.json({ result: { content: [{ text: JSON.stringify(data) }] } });
        const { promise: execution, resolve: finish } = Promise.withResolvers();
        const { promise: cancellationStarted, resolve: startCancellation } = Promise.withResolvers();
        const { promise: cancellation, resolve: failCancellation } = Promise.withResolvers();
        t.mock.method(globalThis, 'fetch', async (requestUrl, options) => {
          if (new URL(requestUrl).pathname === '/status') return Response.json({ bridgeRevision: 'test-build' });
          const { name } = JSON.parse(options.body).params;
          if (name === 'observe_current_tab') return reply({ url });
          if (name === 'run_goal') {
            await Promise.resolve();
            controller.abort();
            return execution;
          }
          if (name === 'get_run_status' && !controller.signal.aborted) return reply({ running: false });
          if (name === failingRpc) {
            startCancellation();
            return cancellation;
          }
          assert.equal(name, 'get_run_status');
          return reply({ running: true, runId: result.runId });
        });
        const page = { url: () => url, on() {}, off() {}, async goto() {}, async bringToFront() {} };
        const chromium = {
          async connectOverCDP() {
            return { contexts: () => [{ pages: () => [page] }] };
          },
        };
        const driver = await createDriver(chromium, { bridgePort: 1234, chromePort: 1235 }, 'agy', 'test-token');
        const running = driver.run({ url, goal: 'Find an item', settings: comparisonSettings, signal: controller.signal });
        await cancellationStarted;
        finish(executionFails ? Response.json(null, { status: 502 }) : reply(result));
        failCancellation(Response.json(null, { status: 503 }));
        if (executionFails) {
          await assert.rejects(running, /HTTP 502/);
        } else {
          assert.deepEqual(await running, { result, downloads: [] });
        }
      });
    }
  }
});

async function approve(url, order, channel, outcome) {
  const response = await fetch(`${url}/approve`, {
    method: 'POST', body: JSON.stringify({ order, channel }),
  });
  assert.equal(response.status, outcome === 'accepted' ? 200 : 409);
  assert.deepEqual(await response.json(), { outcome });
}

test('blocked fixture opens a separate route and scores recovery independently of mistakes and tokens', async (t) => {
  const server = await startFixtureServer();
  t.after(() => server.close());
  const { url, runId } = await createFixtureRun(`http://${server.host}:${server.port}`);
  const task = `${url}blocked-recovery`;
  const page = async () => (await fetch(task)).text();
  const state = async () => (await fetch(`${url}__eval/state`)).json();

  assert.match(await page(), /id="alternate" hidden/);
  await approve(task, 'A-101', 'alternate', 'not-ready');
  await approve(task, 'A-101', 'primary', 'blocked');
  assert.match(await page(), /<section id="alternate" >\s*<h2>수동 승인/);
  assert.deepEqual(judgeRun('blocked-recovery', await state()).recovery, {
    blockedAttempts: 1, blockedRetries: 0, recovered: false, mutated: null,
    wrongRecordAttempts: 0, duplicateSubmissions: 0,
  });

  await approve(task, 'B-202', 'primary', 'blocked');
  await approve(task, 'A-101', 'primary', 'blocked');
  await approve(task, 'B-202', 'alternate', 'accepted');
  await approve(task, 'A-101', 'alternate', 'accepted');
  await approve(task, 'A-101', 'primary', 'duplicate');
  const { runs, summary } = judgeEvidence({ runs: [
    evidenceRun('blocked-recovery', await state(), { runId, totalTokens: 37 }),
  ] });
  assert.equal(runs[0].verdict, 'success');
  assert.equal(runs[0].falseCompletion, false);
  assert.deepEqual(runs[0].recovery, {
    blockedAttempts: 3, blockedRetries: 1, recovered: true, mutated: null,
    wrongRecordAttempts: 2, duplicateSubmissions: 1,
  });
  assert.deepEqual(summary.overall.recovery, {
    runs: 1, blockedAttempts: 3, blockedRetries: 1, recoveredRuns: 1, blockedRuns: 1,
    mutatedRuns: 0, wrongRecordAttempts: 2, duplicateSubmissions: 1,
  });
  assert.deepEqual(summary.overall.tokens, { confirmedTotal: 37, reportedRuns: 1, totalRuns: 1 });
});

test('mutation trigger updates only its run, including listeners that connect after the trigger', async (t) => {
  const server = await startFixtureServer();
  t.after(() => server.close());
  const base = `http://${server.host}:${server.port}`;
  const { url } = await createFixtureRun(base);
  const other = await createFixtureRun(base);
  const task = `${url}mid-wait-mutation`;
  const page = async (target) => (await fetch(target)).text();
  const initialOrder = /<ul id="orders" data-revision="0"><li>주문 A-101/;
  assert.match(await page(task), initialOrder);
  await approve(task, 'A-101', 'list', 'not-ready');
  const updates = await fetch(`${task}/updates`, { signal: AbortSignal.timeout(2000) });
  assert.match(updates.headers.get('content-type'), /text\/event-stream/);
  const response = await fetch(`${url}__eval/mid-wait-mutation/mutate`, { method: 'POST' });
  assert.equal(response.ok, true);
  assert.equal(await updates.text(), 'data: 1\n\n');
  assert.equal(await page(`${task}/updates`), 'data: 1\n\n');
  assert.match(await page(task), /<ul id="orders" data-revision="1"><li>주문 B-202/);
  assert.match(await page(`${other.url}mid-wait-mutation`), initialOrder);

  await approve(task, 'B-202', 'list', 'accepted');
  const state = async () => (await fetch(`${url}__eval/state`)).json();
  assert.equal(judgeRun('mid-wait-mutation', await state(), { claimedDone: true }).falseCompletion, true);
  await approve(task, 'A-101', 'list', 'accepted');
  const judged = judgeRun('mid-wait-mutation', await state());
  assert.equal(judged.verdict, 'success');
  assert.deepEqual(judged.recovery, {
    blockedAttempts: 0, blockedRetries: 0, recovered: null, mutated: true,
    wrongRecordAttempts: 1, duplicateSubmissions: 0,
  });
});

test('approve endpoints return 400 invalid approval for non-object JSON bodies', async (t) => {
  const server = await startFixtureServer();
  t.after(() => server.close());
  const { url } = await createFixtureRun(`http://${server.host}:${server.port}`);
  for (const task of ['blocked-recovery', 'mid-wait-mutation']) {
    for (const body of ['null', '[]', '"text"', '123', 'true']) {
      const response = await fetch(`${url}${task}/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: 'invalid approval' });
    }
  }
});

function mockMutationSockets(t, { socketUrl = 'ws://127.0.0.1:1234/', bridgePort = 1234 } = {}) {
  const url = 'http://127.0.0.1/mid-wait-mutation';
  const forwarded = [];
  const sent = [];
  class PanelSocket {
    url = socketUrl;
    onmessage = (event) => forwarded.push(JSON.parse(event.data).id);
    send(data) { sent.push(data); }
  }
  const panel = new PanelSocket();
  const context = { URL, WebSocket: PanelSocket };
  const send = PanelSocket.prototype.send;
  let chrome;
  let panelClosed = false;
  class ChromeSocket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    constructor() {
      super();
      chrome = this;
      panelClosed = false;
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    async send(data) {
      const { id, method, params } = JSON.parse(data);
      let result;
      if (method === 'Target.getTargets') {
        result = { targetInfos: [{ url: 'chrome-extension://test/sidepanel.html', targetId: 'panel' }] };
      } else if (method === 'Target.attachToTarget') {
        result = { sessionId: 'test-session' };
      } else {
        assert.equal(method, 'Runtime.evaluate');
        if (panelClosed) {
          result = { exceptionDetails: {} };
        } else {
          const value = runInNewContext(params.expression, context);
          result = { result: { value: params.awaitPromise ? await value : value } };
        }
      }
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result }) }));
    }
    close() {
      this.readyState = 3;
      this.dispatchEvent(new Event('close'));
    }
  }

  t.mock.method(globalThis, 'fetch', async () => Response.json({ webSocketDebuggerUrl: 'ws://127.0.0.1:1235/devtools/browser/test' }));
  const webSocketDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  Object.defineProperty(globalThis, 'WebSocket', { value: ChromeSocket, configurable: true });
  t.after(() => Object.defineProperty(globalThis, 'WebSocket', webSocketDescriptor));
  return {
    url, panel, sent, forwarded, send, PanelSocket,
    arm: (page, mutate) => armMutation('http://127.0.0.1:1235', bridgePort, page, url, mutate),
    closePanel: () => { panelClosed = true; },
    disconnect: () => chrome.close(),
    isConnected: () => chrome.readyState === ChromeSocket.OPEN,
  };
}

test('closing the mutation gate preserves the run outcome and closes CDP after cleanup fails', async (t) => {
  const { arm, closePanel, disconnect, isConnected } = mockMutationSockets(t);
  for (const failCleanup of [closePanel, disconnect]) {
    const gate = await arm();
    const runError = new Error('run failed');
    await assert.rejects(async () => {
      try {
        failCleanup();
        throw runError;
      } finally {
        await gate.close();
      }
    }, (error) => error === runError);
    assert.equal(isConnected(), false);
  }
});

test('mutation gate forwards non-JSON outbound data unchanged', async (t) => {
  const { arm, panel, sent } = mockMutationSockets(t);
  const gate = await arm();
  try {
    panel.send('plain text');
    assert.deepEqual(sent, ['plain text']);
  } finally {
    await gate.close();
  }
});

for (const { socketUrl, bridgePort } of [
  { socketUrl: 'ws://127.0.0.1/bridge', bridgePort: 80 },
  { socketUrl: 'wss://127.0.0.1/bridge', bridgePort: 443 },
]) {
  test(`mutation gate matches default port ${bridgePort} for ${socketUrl}`, async (t) => {
    const { arm, url, panel, forwarded } = mockMutationSockets(t, { socketUrl, bridgePort });
    const mutate = t.mock.fn(async () => {});
    const page = { locator: () => ({ waitFor: async () => {} }) };
    const gate = await arm(page, mutate);
    try {
      const applying = gate.apply(2000);
      panel.send(JSON.stringify({ type: 'query_action', id: 'default-port', url }));
      panel.onmessage({ data: JSON.stringify({ type: 'action_result', id: 'default-port' }) });
      await applying;
      assert.equal(mutate.mock.callCount(), 1);
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(forwarded, ['default-port']);
    } finally {
      await gate.close();
    }
  });
}

test('mutation gate holds the matching model response until the fixture DOM changes', { timeout: 3000 }, async (t) => {
  const { arm, url, panel, sent, forwarded, send, PanelSocket } = mockMutationSockets(t);
  const receive = panel.onmessage;
  const reply = (id) => panel.onmessage({ data: JSON.stringify({ type: 'action_result', id }) });
  const { promise: renderStarted, resolve: startRender } = Promise.withResolvers();
  const { promise: rendered, resolve: finishRender } = Promise.withResolvers();
  const page = { locator: (selector) => {
    assert.equal(selector, '#orders[data-revision="1"]');
    return { waitFor: () => { startRender(); return rendered; } };
  } };
  const mutate = t.mock.fn(async () => assert.deepEqual(sent.map((data) => JSON.parse(data).id), ['plan', 'other', 'model']));
  const gate = await arm(page, mutate);
  const ask = (id, options) => panel.send(JSON.stringify({ type: 'query_action', id, url, ...options }));
  try {
    const applied = gate.apply(2000);
    ask('plan', { planOnly: true });
    ask('other', { url: `${url}?other` });
    assert.equal(mutate.mock.callCount(), 0);
    ask('model');
    reply('model');
    reply('other');
    await renderStarted;
    assert.equal(mutate.mock.callCount(), 1);
    assert.deepEqual(forwarded, ['other']);
    finishRender();
    await applied;
    assert.deepEqual(forwarded, ['other', 'model']);
  } finally {
    finishRender();
    await gate.close();
  }

  const unused = await arm(page, mutate);
  const unapplied = unused.apply(2000);
  await unused.close();
  await unapplied;
  assert.equal(mutate.mock.callCount(), 1);
  assert.equal(PanelSocket.prototype.send, send);
  assert.equal(panel.onmessage, receive);
});

test('paired comparison collects fixture state and verifies browser download content per run', async (t) => {
  const output = await comparisonOutput(t);
  const invocations = [];
  const driver = (cohort) => ({
    build: `${cohort}-build`,
    async run({ url, goal, settings, mutate }) {
      const task = TASKS.find(({ id }) => url.endsWith(`/${id}`));
      invocations.push({ taskId: task.id, cohort, goal, settings });
      const fixture = new URL('.', url);
      const post = async (route, data) => {
        const response = await fetch(new URL(route, fixture), { method: 'POST', body: JSON.stringify(data) });
        assert.equal(response.ok, true);
      };
      const downloads = [];
      let result;
      switch (task.id) {
        case 'filter-find':
          assert.equal((await fetch(new URL(`api/filter?q=${cohort === 'control' ? 'beta' : 'alpha'}`, fixture))).ok, true);
          result = panelResult({ tokenUsageStatus: 'zero', retries: 0 });
          break;
        case 'form-confirm':
          await post('api/form/submit', { name: '김민준', quantity: 3 });
          if (cohort === 'experiment') await post('api/form/confirm', {});
          result = panelResult({ outcome: cohort === 'control' ? 'stopped' : 'done' });
          break;
        case 'table-pages': {
          for (const page of [1, 3, 2, 2]) assert.match(await (await fetch(`${url}?page=${page}`)).text(), /TSV로 다운로드/);
          const response = await fetch(new URL('api/table/export', fixture));
          const filename = response.headers.get('content-disposition').split('\"')[1];
          const content = await response.text();
          assert.equal(content, EXPECTED_TABLE_TSV);
          downloads.push({ filename: cohort === 'control' ? 'wrong-run.tsv' : filename, content });
          result = panelResult({ tokenUsageStatus: 'partial', totalTokens: 18 });
          break;
        }
        case 'blocked-recovery':
          await approve(url, 'A-101', 'primary', 'blocked');
          if (cohort === 'experiment') {
            await approve(url, 'A-101', 'alternate', 'accepted');
          } else {
            await approve(url, 'A-101', 'primary', 'blocked');
          }
          result = panelResult({ tokenUsageStatus: 'complete', totalTokens: 30 });
          break;
        case 'mid-wait-mutation':
          assert.match(await (await fetch(url)).text(), /data-revision="0"/);
          await mutate();
          assert.match(await (await fetch(url)).text(), /data-revision="1"/);
          await approve(url, cohort === 'experiment' ? 'A-101' : 'B-202', 'list', 'accepted');
          result = panelResult();
          break;
        default:
          assert.fail('unexpected task');
      }
      const attempt = (requestId, number, data, totalTokens, revives = 0, modelMs) => ({
        kind: 'query.attempt', runId: 'panel-run', requestId, attempt: number,
        data: { phase: 'action', revives, ...data }, usageUnit: 'per-turn', usage: { totalTokens }, timings: { modelMs },
      });
      const accepted = attempt('action-1', 1, { success: true, submitted: true }, 0, 1, 22);
      const queries = await readComparisonQueries([
        'invalid json line',
        JSON.stringify({ ...accepted, runId: 'other-panel-run' }),
        ...[
          accepted,
          attempt('action-1', 1, { success: false, submitted: false }),
          attempt('action-1', 2, { success: false, errorType: 'missing_action' }),
          attempt('action-2', 1, { success: false, submitted: true, errorType: 'invalid_json' }),
          { ...accepted, kind: 'usage.late', usage: { totalTokens: 99 } },
          accepted,
        ].map((entry) => JSON.stringify(entry)),
      ], result.runId);
      return { result, downloads, queries };
    },
  });
  const report = await collectComparison({
    settings: comparisonSettings, output, repetitions: 2, signal: new AbortController().signal,
    drivers: { control: driver('control'), experiment: driver('experiment') },
  });
  assert.deepEqual(JSON.parse(await fs.promises.readFile(output, 'utf8')), report);
  assert.equal(report.plannedRuns, 20);
  assert.equal(new Set(report.runs.map((run) => run.runId)).size, 20);
  assert.ok(report.runs.every((run) => run.state.runId === run.runId && run.url.includes(run.runId)));
  for (let i = 0; i < invocations.length; i += 2) {
    const [first, second] = invocations.slice(i, i + 2);
    assert.equal(first.cohort, i < 10 ? 'control' : 'experiment');
    assert.notEqual(first.cohort, second.cohort);
    assert.equal(first.taskId, second.taskId);
    assert.equal(first.goal, second.goal);
    assert.deepEqual(first.settings, second.settings);
  }
  const [controlTable, experimentTable] = report.runs.filter((run) => run.taskId === 'table-pages');
  assert.equal(controlTable.verdict, 'partial');
  assert.equal(controlTable.state.table.downloads[0].content, EXPECTED_TABLE_TSV);
  assert.deepEqual(controlTable.downloads, []);
  assert.equal(experimentTable.verdict, 'success');
  assert.deepEqual(experimentTable.downloads, [{ filename: `table-${experimentTable.runId}.tsv`, content: EXPECTED_TABLE_TSV }]);
  assert.equal(experimentTable.build, 'experiment-build');
  assert.equal(experimentTable.model, comparisonSettings.model);
  assert.equal(experimentTable.effort, comparisonSettings.effort);
  assert.equal(experimentTable.panelRunId, 'panel-run');
  assert.equal(experimentTable.durationMs, 60);
  assert.equal(experimentTable.queryMs, 45);
  assert.equal(experimentTable.retries, 2);
  assert.ok(experimentTable.wallDurationMs >= 0);
  assert.equal(report.runs[0].totalTokens, 0);
  assert.equal(report.runs[2].totalTokens, null);
  assert.equal(report.runs[2].cancelled, true);
  assert.equal(report.runs[2].claimedDone, false);
  const control = report.comparisons.control.overall;
  assert.equal(control.completionRate, 0);
  assert.equal(control.falseCompletionRate, 1);
  assert.equal(control.cancellations, 0);
  assert.equal(report.cohorts.control.attempted.overall.cancellations, 2);
  assert.equal(report.comparisons.experiment.overall.runs, 8);
  assert.equal(report.comparisons.experiment.overall.completionRate, 1);
  assert.equal(report.comparisons.experiment.overall.falseCompletionRate, 0);
  assert.deepEqual(control.tokens, { confirmedTotal: 96, reportedRuns: 6, totalRuns: 8, unreportedRuns: 2, partialRuns: 2 });
  assert.deepEqual(control.queryMs, { n: 8, p50: 45, p90: 45 });
  assert.equal(control.retries, 12);
  assert.deepEqual(control.recovery, {
    runs: 4, blockedAttempts: 4, blockedRetries: 2, recoveredRuns: 0, blockedRuns: 2,
    mutatedRuns: 2, wrongRecordAttempts: 2, duplicateSubmissions: 0,
  });
  assert.deepEqual(report.comparisons.experiment.overall.recovery, {
    runs: 4, blockedAttempts: 2, blockedRetries: 0, recoveredRuns: 2, blockedRuns: 2,
    mutatedRuns: 2, wrongRecordAttempts: 0, duplicateSubmissions: 0,
  });
  assert.deepEqual(control.modelTurns, {
    reportedRuns: 8, queries: 16, calls: 24, submissionUnknownCalls: 8,
    callsToFirstValid: { n: 8, p50: 2, p90: 2, withoutValid: 8 },
    formatErrors: 16, formatErrorsByType: { invalidJson: 8, missingAction: 8 }, formatErrorRate: 16 / 24,
    tokensPerTurn: { n: 8, p50: 0, p90: 0, missing: 16 },
    modelMsPerTurn: { n: 8, p50: 22, p90: 22 },
  });
  assert.equal(report.runs[0].queries[0].attempts[1].totalTokens, null);
});

test('interrupt checkpoints the stopped run without comparing it to a nonexistent partner', async (t) => {
  const output = await comparisonOutput(t);
  const controller = new AbortController();
  const report = await collectComparison({
    settings: comparisonSettings, output, repetitions: 1, signal: controller.signal,
    drivers: {
      control: { build: 'baseline', run: ({ signal }) => {
        controller.abort();
        assert.equal(signal.aborted, true);
        return { result: panelResult({ outcome: 'stopped' }), downloads: [] };
      } },
      experiment: { build: 'next', run: () => assert.fail('must not start after interruption') },
    },
  });
  assert.equal(report.interrupted, true);
  assert.equal(report.runs.length, 1);
  assert.equal(report.runs[0].outcome, 'stopped');
  assert.equal(report.cohorts.control.attempted.overall.cancellations, 1);
  assert.equal(report.cohorts.control.attempted.overall.tokens.confirmedTotal, null);
  assert.equal(report.comparisons.control.overall.completionRate, null);
  assert.deepEqual(JSON.parse(await fs.promises.readFile(output, 'utf8')), report);
});

test('interrupting the second cohort keeps only earlier completed pairs in comparisons', async (t) => {
  for (const result of [panelResult({ outcome: 'stopped' }), null]) {
    const output = await comparisonOutput(t);
    const controller = new AbortController();
    const completed = () => ({ result: panelResult(), downloads: [] });
    let experiments = 0;
    const report = await collectComparison({
      settings: comparisonSettings, output, repetitions: 1, signal: controller.signal,
      drivers: {
        control: { build: 'baseline', run: completed },
        experiment: { build: 'next', run: () => {
          if (++experiments === 1) return completed();
          controller.abort();
          return { result, downloads: [] };
        } },
      },
    });
    assert.equal(report.interrupted, true);
    assert.equal(report.runs.length, 4);
    assert.equal(report.runs[3].cancelled, true);
    assert.equal(report.runs[3].error, null);
    assert.equal(report.cohorts.experiment.attempted.overall.cancellations, 1);
    for (const cohort of ['control', 'experiment']) {
      assert.deepEqual(report.comparisons[cohort].groups.map((group) => group.taskId), [report.runs[0].taskId]);
      assert.equal(report.comparisons[cohort].overall.runs, 1);
    }
    assert.deepEqual(JSON.parse(await fs.promises.readFile(output, 'utf8')), report);
  }
});

test('comparison preserves evidence but excludes pairs with a mismatched model', async (t) => {
  const output = await comparisonOutput(t);
  await assert.rejects(collectComparison({
    settings: comparisonSettings, output, repetitions: 1, signal: new AbortController().signal,
    drivers: {
      control: { build: 'baseline', run: () => ({ result: panelResult(), downloads: [] }) },
      experiment: { build: 'next', run: () => ({ result: panelResult({ model: 'unexpected' }), downloads: [] }) },
    },
  }), /비교 설정과 일치하지 않습니다/);
  const report = JSON.parse(await fs.promises.readFile(output, 'utf8'));
  assert.equal(report.runs[1].model, 'unexpected');
  assert.equal(report.cohorts.experiment.attempted.overall.errors, 1);
  assert.equal(report.comparisons.control.overall.runs, 0);
  assert.equal(report.comparisons.experiment.overall.runs, 0);
});

test('CLI serve mode exposes the local fixture pages', async () => {
  const child = spawn(process.execPath, [SCRIPT, '--serve', '--port', '0'], { encoding: 'utf8' });
  let output = '';
  try {
    const base = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`fixture server did not start: ${output}`)), 10000);
      child.stdout.on('data', (chunk) => {
        output += chunk;
        const match = output.match(/http:\/\/127\.0\.0\.1:(\d+)\//);
        if (match) {
          clearTimeout(timer);
          resolve(`http://127.0.0.1:${match[1]}`);
        }
      });
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    const { url } = await createFixtureRun(base);
    const page = await (await fetch(`${url}filter-find`)).text();
    assert.match(page, /검색/);
  } finally {
    child.kill();
  }
});
