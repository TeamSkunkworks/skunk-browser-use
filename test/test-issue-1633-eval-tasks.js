import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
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

const SCRIPT = fileURLToPath(new URL('../scripts/evaluate-tasks.js', import.meta.url));
const EXPECTED_FILTER_IDS = ['sku-001', 'sku-002', 'sku-005'];
const EXPECTED_TABLE_TSV = [
  'id\titem\tqty',
  'row-01\talpha\t3',
  'row-02\tbeta\t1',
  'row-03\tgamma\t2',
  'row-04\tdelta\t5',
  'row-05\tomega\t4',
].join('\n') + '\n';

function runCli(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', timeout: 20000 });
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
  assert.deepEqual(TASKS.map((task) => task.id), ['filter-find', 'form-confirm', 'table-pages']);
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
  assert.equal(runs.length, 9);
  const summary = summarizeRuns(runs);
  assert.equal(summary.overall.successes, 3);
  assert.equal(summary.overall.falseCompletions, 6);
  assert.equal(summary.overall.tokens.reportedRuns, 6);
  assert.equal(summary.overall.tokens.confirmedTotal, 4500);

  const text = formatSummary(summary, { provider: 'mock', build: 'abc123' });
  assert.match(text, /공급자: mock/);
  assert.match(text, /모델 품질 지표가 아닙니다/);
  assert.match(text, /빌드: abc123/);
  assert.match(text, /완수율 33\.3% \(3\/9\)/);
  assert.match(text, /잘못된 완료율 66\.7% \(6\/9\)/);
  assert.match(text, /재시도 3회 \(보고 9\/9건\)/);
  assert.match(text, /토큰 4500 \(보고 6\/9건\)/);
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
  assert.match(result.stdout, /잘못된 완료율 66\.7% \(6\/9\)/);
  assert.match(result.stdout, /시간 p50 1000ms p90 2500ms/);
  assert.match(result.stdout, /토큰 4500 \(보고 6\/9건\)/);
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

  const unknownProvider = runCli(['--provider', 'other']);
  assert.equal(unknownProvider.status, 1);
  assert.match(unknownProvider.stderr, /알 수 없는 공급자: other/);

  const unknownOption = runCli(['--nothing', 'x']);
  assert.equal(unknownOption.status, 1);
  assert.match(unknownOption.stderr, /unknown option: --nothing/);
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
