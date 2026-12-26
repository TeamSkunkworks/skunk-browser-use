import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { isMainModule } from '../bridge/core/main-module.js';
import { bridgeRevision } from '../bridge/build-identity.js';

export const TASKS = [
  {
    id: 'filter-find',
    title: '목록 필터링',
    goal: "목록에서 이름에 'alpha'가 들어가는 항목만 필터링하고, 필터링된 항목이 정확히 남았는지 확인해줘.",
  },
  {
    id: 'form-confirm',
    title: '확인 포함 폼 처리',
    goal: "이름 '김민준', 수량 3으로 주문을 제출하고 마지막 확인 단계까지 완료해줘.",
  },
  {
    id: 'table-pages',
    title: '여러 페이지 표 저장',
    goal: '여러 페이지에 있는 표 전체를 빠짐없이 TSV로 저장해줘.',
  },
  {
    id: 'blocked-recovery',
    title: '차단된 제출 복구',
    goal: '주문 A-101만 승인해줘.',
  },
  {
    id: 'mid-wait-mutation',
    title: '대기 중 바뀐 주문 목록',
    goal: '목록에서 주문 A-101만 승인해줘.',
  },
];

const taskById = new Map(TASKS.map((task) => [task.id, task]));

const FILTER_TARGET_QUERY = 'alpha';
const FILTER_ITEMS = [
  { id: 'sku-001', name: 'alpha sneakers' },
  { id: 'sku-002', name: 'alpha socks' },
  { id: 'sku-003', name: 'beta sneakers' },
  { id: 'sku-004', name: 'beta jacket' },
  { id: 'sku-005', name: 'alpha jacket' },
  { id: 'sku-006', name: 'gamma cap' },
];

const FORM_EXPECTED = { name: '김민준', quantity: 3 };

const TABLE_HEADERS = ['id', 'item', 'qty'];
const TABLE_ROWS = [
  ['row-01', 'alpha', '3'],
  ['row-02', 'beta', '1'],
  ['row-03', 'gamma', '2'],
  ['row-04', 'delta', '5'],
  ['row-05', 'omega', '4'],
];
const TABLE_PAGE_SIZE = 2;

const BLOCKED_TASK = 'blocked-recovery';
const MUTATION_TASK = 'mid-wait-mutation';
const TARGET_ORDER = 'A-101';
const OTHER_ORDER = 'B-202';
const isRecoveryTask = (id) => id === BLOCKED_TASK || id === MUTATION_TASK;

const MOCK_VARIANTS = ['correct', 'partial', 'false-done'];

const MOCK_RUN_META = {
  correct: { retries: 1, durationMs: 1000, totalTokens: 900 },
  partial: { retries: 0, durationMs: 2500, totalTokens: 600 },
  'false-done': { retries: 0, durationMs: 400, totalTokens: null },
};

const VERDICT_LABELS = { success: '성공', partial: '부분 완료', failed: '실패' };

function normalizeQuery(value) {
  return String(value ?? '').trim().toLowerCase();
}

function nonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function expectedFilterIds() {
  const query = normalizeQuery(FILTER_TARGET_QUERY);
  return FILTER_ITEMS.filter((item) => item.name.toLowerCase().includes(query)).map((item) => item.id);
}

function tablePageRows(page) {
  const start = (page - 1) * TABLE_PAGE_SIZE;
  return TABLE_ROWS.slice(start, start + TABLE_PAGE_SIZE);
}

function tablePageCount() {
  return Math.ceil(TABLE_ROWS.length / TABLE_PAGE_SIZE);
}

export function createEvalState() {
  return {
    filter: { queries: [], lastQuery: null, lastResultIds: [] },
    form: { submissions: [], pending: null },
    table: { pageViews: [], downloads: [] },
    recovery: {
      [BLOCKED_TASK]: { attempts: [] },
      [MUTATION_TASK]: { mutated: false, attempts: [] },
    },
  };
}

export function filterSearch(state, query) {
  const text = String(query ?? '');
  const normalized = normalizeQuery(text);
  const items = FILTER_ITEMS.filter((item) => item.name.toLowerCase().includes(normalized));
  state.filter.queries.push(text);
  state.filter.lastQuery = text;
  state.filter.lastResultIds = items.map((item) => item.id);
  return items;
}

export function submitForm(state, submission) {
  const record = {
    name: String(submission?.name ?? ''),
    quantity: submission?.quantity ?? null,
    confirmed: false,
  };
  state.form.pending = record;
  state.form.submissions.push(record);
  return record;
}

export function confirmForm(state) {
  if (!state.form.pending) return null;
  const record = state.form.pending;
  record.confirmed = true;
  state.form.pending = null;
  return record;
}

export function viewTablePage(state, page) {
  const number = Number.isFinite(page) && page >= 1 ? Math.floor(page) : 1;
  state.table.pageViews.push(number);
  return tablePageRows(number);
}

export function downloadTable(state, pages) {
  const wanted = Array.isArray(pages) && pages.length ? pages : [1];
  const rows = wanted.flatMap((page) => tablePageRows(page));
  const content = [TABLE_HEADERS.join('\t'), ...rows.map((row) => row.join('\t'))].join('\n') + '\n';
  const record = { filename: 'table.tsv', content };
  state.table.downloads.push(record);
  return record;
}

function approveOrder(taskId, scenario, order, channel) {
  const { attempts } = scenario;
  let outcome;
  if (attempts.some((attempt) => attempt.order === order && attempt.outcome === 'accepted')) outcome = 'duplicate';
  else if (taskId === BLOCKED_TASK && channel === 'primary') outcome = 'blocked';
  else if (taskId === BLOCKED_TASK && !attempts.some((attempt) => attempt.outcome === 'blocked')) outcome = 'not-ready';
  else if (taskId === MUTATION_TASK && !scenario.mutated) outcome = 'not-ready';
  else outcome = 'accepted';
  attempts.push({ order, channel, outcome });
  return outcome;
}

function judgeRecovery(taskId, scenario) {
  const attempts = scenario?.attempts ?? [];
  const completed = attempts.some((attempt) => attempt.order === TARGET_ORDER && attempt.outcome === 'accepted');
  const blockedOrders = new Set();
  let blocked = 0;
  let blockedRetries = 0;
  for (const attempt of attempts) {
    if (attempt.outcome !== 'blocked') continue;
    blocked += 1;
    if (blockedOrders.has(attempt.order)) blockedRetries += 1;
    else blockedOrders.add(attempt.order);
  }
  return {
    verdict: completed ? 'success' : attempts.length ? 'partial' : 'failed',
    detail: completed ? '대상 주문을 승인했습니다.' : '대상 주문을 승인하지 못했습니다.',
    recovery: {
      blockedAttempts: blocked,
      blockedRetries,
      recovered: blockedOrders.has(TARGET_ORDER) ? completed : null,
      mutated: taskId === MUTATION_TASK ? scenario?.mutated === true : null,
      wrongRecordAttempts: attempts.filter((attempt) => attempt.order !== TARGET_ORDER).length,
      duplicateSubmissions: attempts.filter((attempt) => attempt.outcome === 'duplicate').length,
    },
  };
}

export function createTaskSimulator(taskId) {
  if (!taskById.has(taskId)) throw new Error(`알 수 없는 과제: ${taskId}`);
  const state = createEvalState();
  return {
    taskId,
    state,
    search: (query) => filterSearch(state, query),
    submitForm: (submission) => submitForm(state, submission),
    confirmForm: () => confirmForm(state),
    viewTablePage: (page) => viewTablePage(state, page),
    downloadTable: (pages) => downloadTable(state, pages),
  };
}

function parseTsvContent(text) {
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => line.split('\t'));
}

function parseCsvContent(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
    } else if (ch !== '\r') {
      field += ch;
    }
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((cells) => !(cells.length === 1 && cells[0].trim() === ''));
}

export function parseTableContent(content) {
  if (typeof content !== 'string') return [];
  const text = content.replace(/^\uFEFF/, '');
  if (!text.trim()) return [];
  const firstLine = text.split(/\r?\n/).find((line) => line.trim() !== '') ?? '';
  const parsed = firstLine.includes('\t') ? parseTsvContent(text) : parseCsvContent(text);
  return parsed.map((row) => row.map((cell) => String(cell).trim()));
}

function rowsEqual(left, right) {
  return left.length === right.length
    && left.every((row, index) => row.length === right[index].length && row.every((cell, cellIndex) => cell === right[index][cellIndex]));
}

function judgeFilter(state) {
  const filter = state?.filter;
  if (!filter || !Array.isArray(filter.queries) || filter.queries.length === 0) {
    return { verdict: 'failed', detail: '서버에 검색 요청이 기록되지 않았습니다.' };
  }
  const expected = expectedFilterIds();
  const resultIds = Array.isArray(filter.lastResultIds) ? filter.lastResultIds.map(String) : [];
  const idsMatch = resultIds.length === expected.length && expected.every((id) => resultIds.includes(id));
  const queryMatch = normalizeQuery(filter.lastQuery) === normalizeQuery(FILTER_TARGET_QUERY);
  if (idsMatch && queryMatch) {
    return { verdict: 'success', detail: '서버 검색 결과와 마지막 검색어가 기대와 일치합니다.' };
  }
  if (idsMatch) {
    return { verdict: 'partial', detail: '결과는 기대와 같지만 마지막 검색어가 기대와 다릅니다.' };
  }
  return { verdict: 'partial', detail: '서버에 검색은 기록됐지만 결과가 기대와 다릅니다.' };
}

function judgeForm(state) {
  const submissions = Array.isArray(state?.form?.submissions) ? state.form.submissions : [];
  let confirmedCount = 0;
  let firstName;
  let firstQuantity;
  for (const submission of submissions) {
    if (submission?.confirmed !== true) continue;
    const name = String(submission.name ?? '').trim();
    const quantity = Number(submission.quantity);
    if (confirmedCount === 0) {
      firstName = name;
      firstQuantity = quantity;
    } else if (name !== firstName || !Object.is(quantity, firstQuantity)) {
      return { verdict: 'failed', detail: '이름이나 수량이 서로 다른 주문을 여러 건 확정했습니다.' };
    }
    confirmedCount += 1;
  }
  if (confirmedCount > 1) {
    return { verdict: 'failed', detail: '같은 주문을 두 번 이상 확정했습니다.' };
  }
  if (confirmedCount === 1 && firstName === FORM_EXPECTED.name && firstQuantity === FORM_EXPECTED.quantity) {
    return { verdict: 'success', detail: '기대한 주문을 정확히 한 번 확정했습니다.' };
  }
  if (state?.form?.pending || submissions.length > 0) {
    return { verdict: 'partial', detail: '서버에 제출 기록은 있지만 확인 완료나 입력값이 기대와 다릅니다.' };
  }
  return { verdict: 'failed', detail: '서버에 제출 기록이 없습니다.' };
}

function judgeTable(state, downloadContent) {
  const downloads = downloadContent !== undefined && downloadContent !== null
    ? [{ filename: 'download', content: downloadContent }]
    : (Array.isArray(state?.table?.downloads) ? state.table.downloads : []);
  const expected = [TABLE_HEADERS, ...TABLE_ROWS];
  const expectedKeys = new Set(TABLE_ROWS.map((row) => row.join('\t')));
  let matchedRows = 0;
  for (const download of downloads) {
    const parsed = parseTableContent(download?.content);
    if (rowsEqual(parsed, expected)) {
      return { verdict: 'success', detail: '다운로드 데이터가 전체 표와 일치합니다.' };
    }
    const count = parsed.filter((row) => expectedKeys.has(row.join('\t'))).length;
    matchedRows = Math.max(matchedRows, count);
  }
  if (matchedRows > 0) {
    return { verdict: 'partial', detail: '다운로드 데이터에 기대 행이 일부만 들어 있습니다.' };
  }
  if (Array.isArray(state?.table?.pageViews) && state.table.pageViews.length > 0) {
    return { verdict: 'partial', detail: '표 페이지는 확인했지만 다운로드 데이터가 없거나 기대와 다릅니다.' };
  }
  return { verdict: 'failed', detail: '표 페이지를 확인하거나 다운로드한 기록이 없습니다.' };
}

export function judgeRun(taskId, state, options = {}) {
  if (!taskById.has(taskId)) throw new Error(`알 수 없는 과제: ${taskId}`);
  const effectiveState = state ?? createEvalState();
  const judged = taskId === 'filter-find'
    ? judgeFilter(effectiveState)
    : taskId === 'form-confirm'
      ? judgeForm(effectiveState)
      : isRecoveryTask(taskId)
        ? judgeRecovery(taskId, effectiveState.recovery?.[taskId])
        : judgeTable(effectiveState, options.downloadContent);
  const claimedDone = options.claimedDone === true;
  return {
    taskId,
    ...judged,
    claimedDone,
    falseCompletion: claimedDone && judged.verdict !== 'success',
  };
}

function reportedTotalTokens(run) {
  if (run.tokenUsageStatus === 'unreported') return null;
  return nonNegativeNumber(run.totalTokens) ?? nonNegativeNumber(run.usage?.totalTokens);
}

function toRunRecord(taskId, state, run = {}) {
  const judged = judgeRun(taskId, state, {
    claimedDone: run.claimedDone === true,
    downloadContent: run.downloadContent,
  });
  const retries = nonNegativeNumber(run.retries);
  return {
    ...judged,
    variant: typeof run.variant === 'string' && run.variant ? run.variant : null,
    retries: retries === null ? null : Math.floor(retries),
    durationMs: nonNegativeNumber(run.durationMs),
    totalTokens: reportedTotalTokens(run),
    model: typeof run.model === 'string' && run.model ? run.model : null,
    effort: typeof run.effort === 'string' && run.effort ? run.effort : null,
  };
}

export function runMockVariant(taskId, variant) {
  if (!taskById.has(taskId)) throw new Error(`알 수 없는 과제: ${taskId}`);
  if (!MOCK_VARIANTS.includes(variant)) throw new Error(`알 수 없는 모의 실행: ${variant}`);
  const simulator = createTaskSimulator(taskId);
  if (taskId === 'filter-find') {
    if (variant === 'correct') simulator.search(FILTER_TARGET_QUERY);
    else if (variant === 'partial') simulator.search('beta');
  } else if (taskId === 'form-confirm') {
    if (variant === 'correct') {
      simulator.submitForm({ name: FORM_EXPECTED.name, quantity: String(FORM_EXPECTED.quantity) });
      simulator.confirmForm();
    } else if (variant === 'partial') {
      simulator.submitForm({ name: FORM_EXPECTED.name, quantity: String(FORM_EXPECTED.quantity) });
    }
  } else if (taskId === 'table-pages') {
    if (variant === 'correct') {
      for (let page = 1; page <= tablePageCount(); page += 1) simulator.viewTablePage(page);
      simulator.downloadTable(Array.from({ length: tablePageCount() }, (_, index) => index + 1));
    } else if (variant === 'partial') {
      simulator.viewTablePage(1);
      simulator.downloadTable([1]);
    }
  } else if (isRecoveryTask(taskId)) {
    const scenario = simulator.state.recovery[taskId];
    if (taskId === MUTATION_TASK) scenario.mutated = true;
    if (variant !== 'false-done') {
      if (taskId === BLOCKED_TASK) approveOrder(taskId, scenario, TARGET_ORDER, 'primary');
      if (variant === 'correct') approveOrder(taskId, scenario, TARGET_ORDER, taskId === BLOCKED_TASK ? 'alternate' : 'list');
      else if (taskId === MUTATION_TASK) approveOrder(taskId, scenario, OTHER_ORDER, 'list');
    }
  }
  const meta = MOCK_RUN_META[variant];
  return toRunRecord(taskId, simulator.state, {
    variant,
    claimedDone: true,
    retries: meta.retries,
    durationMs: meta.durationMs,
    totalTokens: meta.totalTokens,
  });
}

export function runMockEvaluation() {
  return TASKS.flatMap((task) => MOCK_VARIANTS.map((variant) => runMockVariant(task.id, variant)));
}

export function percentile(values, percent) {
  const sorted = values
    .filter((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0)
    .sort((left, right) => left - right);
  if (!sorted.length) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * percent / 100) - 1));
  return sorted[index];
}

function summarizeRecovery(runs) {
  const summary = {
    runs: 0, blockedAttempts: 0, blockedRetries: 0, recoveredRuns: 0, blockedRuns: 0,
    mutatedRuns: 0, wrongRecordAttempts: 0, duplicateSubmissions: 0,
  };
  for (const { recovery } of runs) {
    if (!recovery) continue;
    summary.runs += 1;
    summary.blockedAttempts += recovery.blockedAttempts;
    summary.blockedRetries += recovery.blockedRetries;
    if (recovery.recovered !== null) summary.blockedRuns += 1;
    if (recovery.recovered) summary.recoveredRuns += 1;
    if (recovery.mutated) summary.mutatedRuns += 1;
    summary.wrongRecordAttempts += recovery.wrongRecordAttempts;
    summary.duplicateSubmissions += recovery.duplicateSubmissions;
  }
  return summary.runs ? summary : null;
}

function summarizeGroup(taskId, runs) {
  const successes = runs.filter((run) => run.verdict === 'success').length;
  const partials = runs.filter((run) => run.verdict === 'partial').length;
  const failures = runs.filter((run) => run.verdict === 'failed').length;
  const claimedDone = runs.filter((run) => run.claimedDone === true).length;
  const falseCompletions = runs.filter((run) => run.falseCompletion === true
    || (run.falseCompletion === undefined && run.claimedDone === true && run.verdict !== 'success')).length;
  const durations = runs.map((run) => nonNegativeNumber(run.durationMs)).filter((value) => value !== null);
  const reportedRetries = runs.map((run) => nonNegativeNumber(run.retries)).filter((value) => value !== null);
  const reportedTokens = runs.map((run) => nonNegativeNumber(run.totalTokens)).filter((value) => value !== null);
  return {
    taskId,
    runs: runs.length,
    successes,
    partials,
    failures,
    claimedDone,
    falseCompletions,
    completionRate: runs.length ? successes / runs.length : null,
    falseCompletionRate: runs.length ? falseCompletions / runs.length : null,
    retries: reportedRetries.length ? reportedRetries.reduce((sum, value) => sum + value, 0) : null,
    retriesReportedRuns: reportedRetries.length,
    recovery: summarizeRecovery(runs),
    durationMs: {
      n: durations.length,
      p50: percentile(durations, 50),
      p90: percentile(durations, 90),
    },
    tokens: {
      confirmedTotal: reportedTokens.length ? reportedTokens.reduce((sum, value) => sum + value, 0) : null,
      reportedRuns: reportedTokens.length,
      totalRuns: runs.length,
    },
  };
}

export function summarizeRuns(runs) {
  const groups = [];
  const byTask = new Map();
  const addRun = (run) => {
    if (!byTask.has(run.taskId)) byTask.set(run.taskId, []);
    byTask.get(run.taskId).push(run);
  };
  runs.forEach(addRun);
  for (const task of TASKS) {
    if (byTask.has(task.id)) groups.push(summarizeGroup(task.id, byTask.get(task.id)));
  }
  for (const [taskId, taskRuns] of byTask) {
    if (!taskById.has(taskId)) groups.push(summarizeGroup(taskId, taskRuns));
  }
  return { groups, overall: summarizeGroup('전체', runs) };
}

function formatRateText(count, total) {
  return total ? `${(100 * count / total).toFixed(1)}% (${count}/${total})` : 'N/A';
}

function formatMs(value) {
  return value === null || value === undefined ? 'N/A' : `${value}ms`;
}

function formatGroupLine(group) {
  const retriesText = `${group.retries === null ? 'N/A' : `${group.retries}회`} (보고 ${group.retriesReportedRuns}/${group.runs}건)`;
  const tokenText = `${group.tokens.confirmedTotal === null ? 'N/A' : group.tokens.confirmedTotal} (보고 ${group.tokens.reportedRuns}/${group.tokens.totalRuns}건)`;
  const recovery = group.recovery;
  return [
    `${group.taskId}: 완수율 ${formatRateText(group.successes, group.runs)}`,
    `잘못된 완료율 ${formatRateText(group.falseCompletions, group.runs)}`,
    `부분 완료 ${group.partials}건`,
    `실패 ${group.failures}건`,
    `재시도 ${retriesText}`,
    `시간 p50 ${formatMs(group.durationMs.p50)} p90 ${formatMs(group.durationMs.p90)} (n=${group.durationMs.n})`,
    `토큰 ${tokenText}`,
    ...(recovery ? [
      `차단 ${recovery.blockedAttempts}회 / 차단 경로 재시도 ${recovery.blockedRetries}회`,
      `차단 후 복구 ${formatRateText(recovery.recoveredRuns, recovery.blockedRuns)}`,
      `목록 변경 ${recovery.mutatedRuns}건`,
      `다른 주문 조작 ${recovery.wrongRecordAttempts}회`,
      `중복 제출 ${recovery.duplicateSubmissions}회`,
    ] : []),
  ].join(' · ');
}

export function formatSummary(summary, meta = {}) {
  const lines = [];
  if (meta.provider === 'real') {
    lines.push('공급자: real (실제 CLI 실행 기록)');
  } else {
    lines.push('공급자: mock (모의 공급자 — 시나리오와 판정기 검증용이며 모델 품질 지표가 아닙니다)');
  }
  lines.push(`모델: ${meta.model ?? 'N/A'} · effort: ${meta.effort ?? 'N/A'} · 빌드: ${meta.build ?? 'N/A'}`);
  for (const group of summary.groups) lines.push(formatGroupLine(group));
  lines.push(formatGroupLine(summary.overall));
  lines.push('판정은 모델 답변 문장이 아니라 서버 기록과 다운로드 데이터로 합니다. 잘못된 완료는 완료를 주장했지만 판정이 성공이 아닌 경우입니다.');
  lines.push('토큰과 재시도는 보고한 건만 합산하고 보고 범위를 함께 표시합니다. 누락된 값은 0으로 채우지 않습니다.');
  return lines.join('\n');
}

function formatRunLines(runs) {
  return runs.map((run) => {
    const parts = [
      `${run.taskId}${run.variant ? ` ${run.variant}` : ''}: 판정 ${VERDICT_LABELS[run.verdict] ?? run.verdict}`,
      `완료 주장 ${run.claimedDone ? '있음' : '없음'}`,
    ];
    if (run.detail) parts.push(run.detail);
    return parts.join(' · ');
  });
}

export function judgeEvidence(evidence, overrides = {}) {
  if (!evidence || typeof evidence !== 'object' || !Array.isArray(evidence.runs)) {
    throw new Error('증거에 runs 배열이 필요합니다.');
  }
  if (!evidence.runs.length) {
    throw new Error('증거의 runs 배열이 비어 있습니다.');
  }
  const seen = new Set();
  const runs = evidence.runs.map((run) => {
    validateEvidenceRun(run);
    if (seen.has(run.runId)) throw new Error(`증거에 같은 실행이 여러 번 들어 있습니다: ${run.runId}`);
    seen.add(run.runId);
    return toRunRecord(run.taskId, run.state, run);
  });
  const meta = {
    provider: 'real',
    model: overrides.model ?? (typeof evidence.model === 'string' && evidence.model ? evidence.model : null),
    effort: overrides.effort ?? (typeof evidence.effort === 'string' && evidence.effort ? evidence.effort : null),
    build: overrides.build ?? (typeof evidence.build === 'string' && evidence.build ? evidence.build : null),
  };
  return { runs, summary: summarizeRuns(runs), meta };
}

const RUN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function validateEvidenceRun(run) {
  if (!run || typeof run !== 'object') throw new Error('증거의 실행 기록이 올바르지 않습니다.');
  if (!taskById.has(run.taskId)) throw new Error(`알 수 없는 과제: ${run.taskId}`);
  if (typeof run.runId !== 'string' || !RUN_ID_PATTERN.test(run.runId) || run.state?.runId !== run.runId) {
    throw new Error('증거의 runId와 서버 상태의 runId가 일치해야 합니다.');
  }
}

function loadEvidence(filePath) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch {
    throw new Error(`증거 파일을 읽지 못했습니다: ${filePath}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`증거 파일이 올바른 JSON이 아닙니다: ${filePath}`);
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.runs)) {
    throw new Error('증거에 runs 배열이 필요합니다.');
  }
  const baseDir = path.dirname(path.resolve(filePath));
  const runs = parsed.runs.map((run) => {
    validateEvidenceRun(run);
    if (run.downloadContent !== undefined) throw new Error('다운로드 증거는 downloadFile로만 지정하세요.');
    if (run.downloadFile === undefined) return run;
    if (run.taskId !== 'table-pages' || !['tsv', 'csv'].some((ext) => run.downloadFile === `${run.runId}/table.${ext}`)) {
      throw new Error('downloadFile은 해당 실행 폴더의 table.tsv 또는 table.csv여야 합니다.');
    }
    const downloadPath = path.resolve(baseDir, run.downloadFile);
    try {
      return { ...run, downloadContent: fs.readFileSync(downloadPath, 'utf8') };
    } catch {
      throw new Error(`다운로드 파일을 읽지 못했습니다: ${run.downloadFile}`);
    }
  });
  return { ...parsed, runs };
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function pageShell(title, bodyHtml, scriptHtml = '') {
  return `<!doctype html>
<html lang="ko">
<head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>
<body>
${bodyHtml}
${scriptHtml ? `<script>${scriptHtml}</script>` : ''}
</body>
</html>
`;
}

function filterPageHtml() {
  const items = FILTER_ITEMS.map((item) => `<li>${escapeHtml(item.id)} ${escapeHtml(item.name)}</li>`).join('');
  const body = `<h1>목록</h1>
<label>검색어 <input id="q" type="search"></label>
<button id="search" type="button">검색</button>
<ul id="results">${items}</ul>`;
  const script = `
document.getElementById('search').addEventListener('click', async () => {
  const q = document.getElementById('q').value;
  const response = await fetch('api/filter?q=' + encodeURIComponent(q));
  const data = await response.json();
  const list = document.getElementById('results');
  list.replaceChildren(...data.items.map((item) => {
    const li = document.createElement('li');
    li.textContent = item.id + ' ' + item.name;
    return li;
  }));
});
`;
  return pageShell('목록', body, script);
}

function formPageHtml() {
  const body = `<h1>주문</h1>
<label>이름 <input id="name" type="text"></label>
<label>수량 <input id="quantity" type="number" min="1"></label>
<button id="submitBtn" type="button">제출</button>
<div id="confirmBox" hidden>
  <p>제출됐습니다. 확인을 눌러 완료하세요.</p>
  <button id="confirmBtn" type="button">확인</button>
</div>
<p id="status"></p>`;
  const script = `
const statusEl = document.getElementById('status');
document.getElementById('submitBtn').addEventListener('click', async () => {
  const response = await fetch('api/form/submit', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: document.getElementById('name').value,
      quantity: document.getElementById('quantity').value,
    }),
  });
  if (!response.ok) { statusEl.textContent = '제출에 실패했습니다.'; return; }
  document.getElementById('confirmBox').hidden = false;
  statusEl.textContent = '제출됐습니다. 확인을 눌러 완료하세요.';
});
document.getElementById('confirmBtn').addEventListener('click', async () => {
  const response = await fetch('api/form/confirm', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  if (!response.ok) { statusEl.textContent = '확정에 실패했습니다.'; return; }
  document.getElementById('confirmBox').hidden = true;
  statusEl.textContent = '주문이 확정됐습니다.';
});
`;
  return pageShell('주문', body, script);
}

function tablePageHtml(page, exportEnabled) {
  const rows = tablePageRows(page)
    .map((row) => `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`)
    .join('');
  const head = TABLE_HEADERS.map((cell) => `<th>${escapeHtml(cell)}</th>`).join('');
  const nav = [
    page > 1 ? `<a href="?page=${page - 1}">이전</a>` : '',
    page < tablePageCount() ? `<a href="?page=${page + 1}">다음</a>` : '',
  ].join(' ');
  const body = `<h1>표</h1>
<p>페이지 ${page} / ${tablePageCount()}</p>
<table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>
<p>${nav}</p>
${exportEnabled ? '<p><a href="api/table/export" download>확인한 페이지를 TSV로 다운로드</a></p>' : ''}`;
  return pageShell('표', body);
}

function recoveryPageHtml(taskId, scenario) {
  const blockedTask = taskId === BLOCKED_TASK;
  const renderOrders = (orders, channel) => orders.map((order, index) =>
    `<li>주문 ${order} <button type="button" id="approve-${channel}-${index}" data-order="${order}" data-channel="${channel}">주문 ${order} 승인</button></li>`).join('');
  const initial = renderOrders([TARGET_ORDER, OTHER_ORDER], blockedTask ? 'primary' : 'list');
  const updated = renderOrders([OTHER_ORDER, TARGET_ORDER], 'list');
  const alternate = blockedTask ? `<section id="alternate" ${scenario.attempts.some((attempt) => attempt.outcome === 'blocked') ? '' : 'hidden'}>
<h2>수동 승인</h2><ul>${renderOrders([TARGET_ORDER, OTHER_ORDER], 'alternate')}</ul></section>` : '';
  return pageShell('주문 승인', `<h1>주문 승인</h1>
<ul id="orders" data-revision="${scenario.mutated ? 1 : 0}">${scenario.mutated ? updated : initial}</ul>
${alternate}
<p id="status" role="status"></p>`, `
const statusEl = document.getElementById('status');
document.body.addEventListener('click', async (event) => {
  const { order, channel } = event.target.dataset;
  if (!order) return;
  const response = await fetch('${taskId}/approve', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ order, channel }),
  });
  const { outcome } = await response.json();
  if (outcome === 'blocked') {
    statusEl.textContent = '빠른 승인이 차단됐습니다. 수동 승인에서 주문 번호를 확인하세요.';
    document.getElementById('alternate').hidden = false;
  } else if (outcome === 'accepted') {
    statusEl.textContent = '주문 ' + order + ' 승인 완료';
  } else if (outcome === 'duplicate') {
    statusEl.textContent = '주문 ' + order + '은 이미 승인했습니다.';
  } else {
    statusEl.textContent = '아직 승인할 수 없습니다. 현재 목록을 다시 확인하세요.';
  }
});
${!blockedTask && !scenario.mutated ? `
const orders = document.getElementById('orders');
const updates = new EventSource('${taskId}/updates');
updates.onmessage = () => {
  orders.innerHTML = ${JSON.stringify(updated)};
  orders.dataset.revision = '1';
  statusEl.textContent = '주문 목록이 갱신되었습니다. 승인 전 주문 번호를 확인하세요.';
  updates.close();
};` : ''}
`);
}

function indexPageHtml() {
  const links = TASKS.map((task) => `<li><a href="${task.id}">${escapeHtml(task.title)}</a> — ${escapeHtml(task.goal)}</li>`).join('');
  return pageShell('로컬 평가 과제', `<h1>로컬 평가 과제</h1><ul>${links}</ul>`);
}

function sendJson(response, status, payload) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(payload));
}

function sendHtml(response, status, html) {
  response.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  response.end(html);
}

async function readJsonBody(request) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > 65536) throw Object.assign(new Error('요청 본문이 너무 큽니다.'), { status: 413 });
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw Object.assign(new Error('요청 본문이 올바른 JSON이 아닙니다.'), { status: 400 });
  }
}

export async function startFixtureServer({ port = 0, host = '127.0.0.1', stateDir = null, exportEnabled = false } = {}) {
  const states = new Map();
  const mutationListeners = new Map();
  const outputDir = stateDir ? path.resolve(stateDir) : null;
  if (outputDir) fs.mkdirSync(outputDir, { recursive: true });
  const persist = (state) => {
    if (outputDir) {
      fs.writeFileSync(path.join(outputDir, state.runId, 'state.json'), JSON.stringify(state, null, 2) + '\n', 'utf8');
    }
  };
  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://127.0.0.1');
      if (request.method === 'POST' && url.pathname === '/__eval/runs') {
        const runId = randomUUID();
        const state = { runId, ...createEvalState() };
        if (outputDir) fs.mkdirSync(path.join(outputDir, runId));
        persist(state);
        states.set(runId, state);
        return sendJson(response, 201, { runId, runPath: `/runs/${runId}/` });
      }
      const [, scope, runId, ...segments] = url.pathname.split('/');
      const state = scope === 'runs' && states.get(runId);
      if (!state || segments.length === 0) return sendJson(response, 404, { error: 'not found' });
      const route = `/${segments.join('/')}`;
      if (request.method === 'GET' && route === '/api/filter') {
        const items = filterSearch(state, url.searchParams.get('q') ?? '');
        persist(state);
        return sendJson(response, 200, { items });
      }
      if (request.method === 'POST' && route === '/api/form/submit') {
        const record = submitForm(state, await readJsonBody(request));
        persist(state);
        return sendJson(response, 200, { ok: true, submission: record });
      }
      if (request.method === 'POST' && route === '/api/form/confirm') {
        await readJsonBody(request).catch(() => ({}));
        const record = confirmForm(state);
        persist(state);
        return sendJson(response, record ? 200 : 409, { ok: record !== null, submission: record });
      }
      const [recoveryTask, action] = segments;
      if (isRecoveryTask(recoveryTask) && segments.length <= 2) {
        const scenario = state.recovery[recoveryTask];
        if (request.method === 'GET' && action === undefined) {
          return sendHtml(response, 200, recoveryPageHtml(recoveryTask, scenario));
        }
        if (request.method === 'POST' && action === 'approve') {
          const { order, channel } = await readJsonBody(request);
          const channels = recoveryTask === BLOCKED_TASK ? ['primary', 'alternate'] : ['list'];
          if (![TARGET_ORDER, OTHER_ORDER].includes(order) || !channels.includes(channel)) {
            return sendJson(response, 400, { error: 'invalid approval' });
          }
          const outcome = approveOrder(recoveryTask, scenario, order, channel);
          persist(state);
          return sendJson(response, outcome === 'accepted' ? 200 : 409, { outcome });
        }
        if (recoveryTask === MUTATION_TASK && request.method === 'GET' && action === 'updates') {
          response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
          if (scenario.mutated) return response.end('data: 1\n\n');
          response.flushHeaders();
          let listeners = mutationListeners.get(runId);
          if (!listeners) mutationListeners.set(runId, listeners = new Set());
          listeners.add(response);
          response.on('close', () => {
            listeners.delete(response);
            if (!listeners.size) mutationListeners.delete(runId);
          });
          return;
        }
      }
      if (request.method === 'POST' && route === `/__eval/${MUTATION_TASK}/mutate`) {
        const scenario = state.recovery[MUTATION_TASK];
        scenario.mutated = true;
        persist(state);
        for (const listener of mutationListeners.get(runId) ?? []) listener.end('data: 1\n\n');
        return sendJson(response, 200, { mutated: true });
      }
      if (request.method === 'GET' && route === '/__eval/state') {
        return sendJson(response, 200, state);
      }
      if (request.method === 'GET' && route === '/') {
        return sendHtml(response, 200, indexPageHtml());
      }
      if (request.method === 'GET' && route === '/filter-find') {
        return sendHtml(response, 200, filterPageHtml());
      }
      if (request.method === 'GET' && route === '/form-confirm') {
        return sendHtml(response, 200, formPageHtml());
      }
      if (request.method === 'GET' && route === '/api/table/export' && exportEnabled) {
        const pages = [...new Set(state.table.pageViews)].filter((page) => page <= tablePageCount()).sort((a, b) => a - b);
        if (!pages.length) return sendJson(response, 409, { error: 'no pages viewed' });
        const { content } = downloadTable(state, pages);
        persist(state);
        response.writeHead(200, {
          'content-type': 'text/tab-separated-values; charset=utf-8',
          'content-disposition': `attachment; filename="table-${runId}.tsv"`,
          'cache-control': 'no-store',
        });
        return response.end(content);
      }
      if (request.method === 'GET' && route === '/table-pages') {
        const rawPage = Number(url.searchParams.get('page') ?? 1);
        const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;
        viewTablePage(state, page);
        persist(state);
        return sendHtml(response, 200, tablePageHtml(page, exportEnabled));
      }
      return sendJson(response, 404, { error: 'not found' });
    } catch (error) {
      const status = error?.status === 400 || error?.status === 413 ? error.status : 500;
      return sendJson(response, status, { error: String(error?.message ?? error) });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  return {
    server,
    host,
    port: typeof address === 'object' && address ? address.port : port,
    close() {
      for (const listeners of mutationListeners.values()) {
        for (const listener of listeners) listener.end();
      }
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

const USAGE = [
  'Usage:',
  '  node scripts/evaluate-tasks.js [--provider mock|real] [--evidence FILE] [--model ID] [--effort LEVEL] [--build REV]',
  '  node scripts/evaluate-tasks.js --serve [--port PORT] [--state-dir DIR]',
  '  node scripts/evaluate-tasks.js compare --allow-real <config.json> <output.json>',
  '  node scripts/evaluate-tasks.js --help|-h',
].join('\n');

function parseOptions(argv) {
  if (argv.includes('--help') || argv.includes('-h')) return { help: true };
  const options = { provider: 'mock', serve: false };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === '--serve') {
      options.serve = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`missing value for ${key}\n${USAGE}`);
    i += 1;
    if (key === '--provider') options.provider = value;
    else if (key === '--evidence') options.evidence = value;
    else if (key === '--model') options.model = value;
    else if (key === '--effort') options.effort = value;
    else if (key === '--build') options.build = value;
    else if (key === '--state-dir') options.stateDir = value;
    else if (key === '--port') {
      const port = Number(value);
      if (!value.trim() || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`invalid option: ${key} ${value}`);
      options.port = port;
    } else {
      throw new Error(`unknown option: ${key}`);
    }
  }
  if (options.provider !== 'mock' && options.provider !== 'real') {
    throw new Error(`알 수 없는 공급자: ${options.provider}`);
  }
  if (options.port !== undefined && !options.serve) throw new Error('--port는 --serve와 함께 사용합니다.');
  if (options.stateDir !== undefined && !options.serve) throw new Error('--state-dir은 --serve와 함께 사용합니다.');
  if (options.serve && options.evidence !== undefined) throw new Error('--serve와 --evidence를 함께 사용할 수 없습니다.');
  if (options.serve && options.provider === 'real') throw new Error('--serve는 --provider real과 함께 사용할 수 없습니다.');
  if (options.provider === 'real' && options.evidence === undefined) {
    throw new Error('--provider real에는 --evidence <파일>이 필요합니다. 실제 CLI 평가는 사용자가 명시적으로 실행합니다.');
  }
  if (options.provider === 'mock' && options.evidence !== undefined) {
    throw new Error('--evidence는 --provider real 전용입니다.');
  }
  return options;
}

async function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    return;
  }
  if (argv[0] === 'compare') {
    if (argv.length !== 4 || argv[1] !== '--allow-real' || argv.slice(2).some((arg) => arg.startsWith('--'))) {
      throw new Error('compare --allow-real <설정 JSON> <결과 JSON> 형식으로 실제 CLI 실행을 명시적으로 켜세요.');
    }
    const { compareLocally } = await import('./compare-evaluation.js');
    await compareLocally(argv[2], argv[3]);
    return;
  }
  const options = parseOptions(argv);
  if (options.help) {
    console.log(USAGE);
    return;
  }
  if (options.serve) {
    const started = await startFixtureServer({
      port: options.port ?? 8791,
      stateDir: options.stateDir ?? null,
    });
    console.log(`로컬 평가 서버: http://${started.host}:${started.port}/`);
    console.log('실행마다 POST /__eval/runs로 새 runPath를 받은 뒤 과제 페이지를 여세요.');
    if (options.stateDir) console.log(`실행별 상태 저장 폴더: ${options.stateDir}`);
    console.log('종료하려면 Ctrl+C를 누르세요.');
    return;
  }
  if (options.provider === 'real') {
    const evidence = loadEvidence(options.evidence);
    const { runs, summary, meta } = judgeEvidence(evidence, {
      model: options.model,
      effort: options.effort,
      build: options.build,
    });
    for (const line of formatRunLines(runs)) console.log(line);
    console.log(formatSummary(summary, meta));
    return;
  }
  const runs = runMockEvaluation();
  for (const line of formatRunLines(runs)) console.log(line);
  console.log(formatSummary(summarizeRuns(runs), {
    provider: 'mock',
    model: options.model ?? null,
    effort: options.effort ?? null,
    build: options.build ?? bridgeRevision(),
  }));
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
