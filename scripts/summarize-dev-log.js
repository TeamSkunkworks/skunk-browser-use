import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { isMainModule } from '../bridge/core/main-module.js';
import { REANCHOR_TURN_LIMIT } from '../bridge/backends/agy-session.js';
import { devLogFilePath, effectiveDevLogFilePath, knownErrorType } from '../bridge/core/dev-log.js';
import { supportActionExecution } from '../extension/shared/action-execution.js';
import { supportPreQueryFailure } from '../extension/shared/pre-query-failure.js';

const navigation = new Set(['switch_tab', 'new_tab', 'close_tab', 'history', 'navigate']);
const numeric = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const tokenKeys = ['tokens', 'inputTokens', 'uncachedInputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalInputTokens', 'outputTokens', 'totalTokens'];
const usageMetricKeys = ['uncachedInputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalInputTokens', 'outputTokens', 'tokens', 'totalTokens'];
const configFields = ['backend', 'model', 'effort', 'build'];
const configLabel = (value) => typeof value === 'string' && value.trim() ? value : null;
const logConfig = (event) => ({
  backend: configLabel(event.backend), model: configLabel(event.model),
  effort: configLabel(event.effort), build: configLabel(event.versions?.bridge),
});
const configValues = (config) => configFields.map((field) => config[field]);
const displayConfig = (config) => configValues(config).map((value) => value ?? 'N/A');
const reportingRate = (n, total) => total ? `${(100 * n / total).toFixed(1)}% (${n}/${total})` : 'N/A';

export function estimatedModelTurns(step) {
  return Math.max(step?.rejected || 0, step?.retries || 0) + (step?.action ? 1 : 0);
}

export function statistics(values) {
  const sorted = values.filter(numeric).sort((a, b) => a - b);
  const n = sorted.length;
  return { n, median: n ? (sorted[Math.floor((n - 1) / 2)] + sorted[Math.ceil((n - 1) / 2)]) / 2 : null,
    p90: n ? sorted[Math.ceil(n * 0.9) - 1] : null,
    mean: n ? sorted.reduce((sum, value) => sum + value, 0) / n : null };
}

function turnDelta(now, before) {
  return numeric(now) && numeric(before) && now >= before ? now - before : null;
}

function addTurnUsage(ordered, cumulativeUsage) {
  const expectedUnit = cumulativeUsage ? 'cumulative' : 'per-turn';
  let previous = null;
  let previousConfig;
  let unitMismatchBefore = false;
  for (const step of ordered) {
    if (step.preamble) {
      previous = Object.fromEntries(tokenKeys.map((key) => [key, 0]));
      unitMismatchBefore = false;
    } else if (cumulativeUsage && step.configKey !== previousConfig) {
      previous = null;
    }
    previousConfig = step.configKey;
    if (step.usageUnit !== expectedUnit) {
      step.turn = Object.fromEntries(tokenKeys.map((key) => [key, null]));
      previous = null;
      if (cumulativeUsage && step.hasRawUsage) unitMismatchBefore = true;
      continue;
    }
    if (!cumulativeUsage) {
      step.turn = Object.fromEntries(tokenKeys.map((key) => [
        key,
        key === 'tokens' ? step.tokens : step.usage?.[key],
      ]));
      continue;
    }
    if (unitMismatchBefore) step.affectedByUnitMismatch = true;
    const total = step.retried && step.phase !== 'plan' ? null : step.usage ? Object.fromEntries(tokenKeys.map((key) => [
      key,
      key === 'tokens' ? step.usage.thinkingTokens ?? step.reasoningTokens : step.usage[key],
    ])) : step.reasoning ? { tokens: step.reasoningTokens } : null;
    step.turn = Object.fromEntries(tokenKeys.map((key) => [key, total ? turnDelta(total[key], previous?.[key]) : null]));
    previous = total;
    unitMismatchBefore = false;
  }
}

async function isFile(file) {
  try {
    return (await stat(file)).isFile();
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export async function logFiles(logPath, { skipRotated = false } = {}) {
  const rotated = `${logPath}.1`;
  if (skipRotated || !(await isFile(rotated))) return [logPath];
  return [rotated, logPath];
}

export async function resolveDefaultLogFiles({ env = process.env, skipRotated = false } = {}) {
  const configured = devLogFilePath(env) || 'bridge/dev.support.jsonl';
  const resolved = effectiveDevLogFilePath({ ...env, AGY_BRIDGE_DEV_LOG: configured }, { warn: false });
  if (!resolved) {
    throw new Error(`설정한 지원 로그 경로(${configured})와 대체 후보 파일에 원문 형식 기록이 있어 집계할 지원 로그 파일을 찾지 못했습니다. 특정 파일을 읽으려면 경로를 직접 지정하세요.`);
  }
  if (resolved !== configured && !(await isFile(resolved))) {
    throw new Error(`설정한 경로(${configured})에 원문 형식 기록이 있어 새 지원 로그 경로(${resolved})를 확인했지만 파일을 찾지 못했습니다. 이전 원문 파일로 대신 집계하지 않습니다. 특정 파일을 읽으려면 경로를 직접 지정하세요.`);
  }
  const files = await logFiles(resolved, { skipRotated });
  return { configured, resolved, switched: resolved !== configured, files };
}

export async function* logLines(files) {
  for (const file of files) {
    yield* createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  }
}

export async function summarize(lines, { since = -Infinity, cumulativeUsage = false } = {}) {
  const runs = new Map();
  const conversations = new Map();
  const activeRequests = new Map();
  let malformed = 0;
  for await (const line of lines) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { malformed++; continue; }
    if (!event || typeof event.runId !== 'string' || !Number.isInteger(event.step) || event.step < 1) continue;
    if (event.kind === 'run.end') continue;
    const recordedRequestId = typeof event.requestId === 'string' && event.requestId ? event.requestId : null;
    if (queryKinds.has(event.kind) && !recordedRequestId) continue;
    const time = Date.parse(event.ts);
    if (!Number.isFinite(time)) continue;
    if (event.kind === 'query.start') {
      if (!activeRequests.has(event.runId)) activeRequests.set(event.runId, new Map());
      const activeSteps = activeRequests.get(event.runId);
      if (!activeSteps.has(event.step)) activeSteps.set(event.step, new Set());
      activeSteps.get(event.step).add(recordedRequestId);
    }
    const active = activeRequests.get(event.runId)?.get(event.step);
    const requestId = recordedRequestId ?? (active?.size === 1 ? active.values().next().value : null);
    if (event.kind === 'query.result') active?.delete(recordedRequestId);
    if (!runs.has(event.runId)) runs.set(event.runId, new Map());
    if (typeof event.conversationId === 'string' && event.conversationId) conversations.set(event.runId, event.conversationId);
    const steps = runs.get(event.runId);
    const key = requestId ? `request:${requestId}` : `legacy:${event.step}`;
    if (!steps.has(key)) steps.set(key, { step: event.step, order: steps.size, requestId, phase: null, inferredRequest: false, preamble: false, retried: false });
    const step = steps.get(key);
    if (!recordedRequestId) step.inferredRequest = true;
    if (event.kind === 'query.start' && queryPhases.has(event.data?.phase)) step.phase = event.data.phase;
    if (event.kind === 'query.attempt') {
      step.attempts ??= new Set();
      step.attempts.add(`${event.data?.revives}:${event.attempt}`);
      if (event.data?.success === false || event.data?.revives > 0) step.retried = true;
    }
    if (event.kind === 'stdin.preamble') step.preamble = true;
    if (event.kind === 'stdin.goal') step.goal = true;
    if (event.kind === 'stdin.retry') step.retries = (step.retries || 0) + 1;
    if (event.kind === 'rejected') step.rejected = (step.rejected || 0) + 1;
    if (event.kind === 'stdin.retry' || event.kind === 'rejected' || event.attempt > 1) step.retried = true;
    if (event.kind === 'stdin.observation' && step.observation === undefined) step.observation = time;
    if (event.kind === 'reasoning') {
      step.reasoning = true;
      if (numeric(event.tokens)) step.reasoningTokens = event.tokens;
    }
    if (event.kind === 'action') {
      step.action = typeof event.data?.action === 'string' && /^[a-z_]{1,40}$/.test(event.data.action) ? event.data.action : 'unknown';
      step.time = time;
      step.attempt = event.attempt;
      step.sessionMs = event.timings?.sessionMs;
      step.modelMs = event.timings?.modelMs;
      step.usage = event.usage ?? null;
      step.tokens = event.usage?.thinkingTokens ?? step.reasoningTokens;
      step.config = logConfig(event);
      step.configKey = JSON.stringify(configValues(step.config));
      step.usageUnit = event.usageUnit === 'per-turn' || event.usageUnit === 'cumulative' ? event.usageUnit : null;
      step.hasRawUsage = Boolean(
        (step.usage && tokenKeys.some((key) => numeric(step.usage[key === 'tokens' ? 'thinkingTokens' : key])))
        || numeric(step.tokens)
        || numeric(step.reasoningTokens),
      );
    }
  }
  const rows = [];
  let excluded = 0;
  const otherQueries = { plan: 0, correction: 0 };
  const carriedTurns = new Map();
  for (const [runId, steps] of runs) {
    const ordered = [...steps.values()].sort((a, b) => a.step - b.step || a.order - b.order);
    addTurnUsage(ordered, cumulativeUsage);
    const conversation = conversations.get(runId);
    let turns = ordered[0]?.goal && conversation ? (carriedTurns.get(conversation) ?? null) : null;
    let sessionSeen = false;
    let previous;
    for (const step of ordered) {
      const consecutive = !previous || previous.step === step.step || previous.step === step.step - 1;
      if (!consecutive) turns = null;
      const type = step.preamble ? (step.step === 1 && !sessionSeen ? 'first' : 'reanchor') : 'reuse';
      const cause = type !== 'reanchor' ? null : turns >= REANCHOR_TURN_LIMIT ? 'turn-limit (inferred)' : consecutive && navigation.has(previous?.action) ? `previous:${previous.action} (inferred)` : 'origin-change/other (unknown)';
      const elapsedMs = step.time - step.observation;
      if (step.time >= since) {
        if (step.phase === 'plan' || step.phase === 'correction') otherQueries[step.phase]++;
        else if (step.action && step.action !== 'done' && step.attempt === 1 && !step.retried && numeric(elapsedMs)) {
          rows.push({
            type, cause, measurement: step.requestId && !step.inferredRequest && step.phase === 'action' ? 'request' : 'estimated',
            time: step.time, elapsedMs, sessionMs: step.sessionMs, modelMs: step.modelMs,
            config: step.config, configKey: step.configKey, usageUnit: step.usageUnit ?? null, hasRawUsage: Boolean(step.hasRawUsage),
            affectedByUnitMismatch: Boolean(step.affectedByUnitMismatch), ...step.turn,
          });
        } else excluded++;
      }
      if (step.preamble) {
        turns = 0;
        sessionSeen = true;
      }
      if (turns !== null) turns += Math.max(estimatedModelTurns(step), step.attempts?.size || 0);
      previous = step;
    }
    if (conversation) carriedTurns.set(conversation, turns);
  }
  const expectedUnit = cumulativeUsage ? 'cumulative' : 'per-turn';
  const usageRows = rows.filter((row) => row.hasRawUsage);
  const units = new Set(usageRows.map((row) => row.usageUnit ?? null));
  const mixedUsage = units.size > 1;
  const unverifiedUsage = usageRows.some((row) => row.usageUnit !== expectedUnit || row.affectedByUnitMismatch);
  const groupRows = (selectedRows) => Object.fromEntries(['first', 'reanchor', 'reuse'].map((type) => {
    const selected = selectedRows.filter((row) => row.type === type);
    return [type, {
      steps: selected.length, estimatedSteps: selected.filter((row) => row.measurement === 'estimated').length,
      ...Object.fromEntries(['elapsedMs', 'sessionMs', 'modelMs', 'tokens', 'inputTokens', 'cacheReadTokens'].map((key) => [key, statistics(selected.map((row) => row[key]))])),
    }];
  }));
  const cohorts = new Map();
  for (const row of rows) {
    if (!cohorts.has(row.configKey)) cohorts.set(row.configKey, []);
    cohorts.get(row.configKey).push(row);
  }
  const backendGroups = [];
  const configGroups = [...cohorts.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, samples]) => {
    const { config } = samples[0];
    const confirmed = configValues(config).every((value) => value !== null);
    const groups = groupRows(samples);
    const measurementGroups = Object.fromEntries(['request', 'estimated'].map((measurement) => {
      const selected = samples.filter((row) => row.measurement === measurement);
      for (const type of ['first', 'reanchor', 'reuse']) {
        const byType = selected.filter((row) => row.type === type);
        if (!byType.length) continue;
        backendGroups.push({
          ...config, type, measurement, steps: byType.length,
          reported: byType.filter((row) => tokenKeys.some((key) => numeric(row[key]))).length,
          ...Object.fromEntries(usageMetricKeys.map((key) => [key, statistics(byType.map((row) => row[key]))])),
        });
      }
      return [measurement, selected.length === samples.length ? groups : groupRows(selected)];
    }));
    const comparisonMeasurement = samples.some((row) => row.measurement === 'request') ? 'request' : 'estimated';
    const comparison = measurementGroups[comparisonMeasurement];
    const reanchorMedian = comparison.reanchor.elapsedMs.median;
    const reuseMedian = comparison.reuse.elapsedMs.median;
    const medianGapMs = !confirmed || reanchorMedian === null || reuseMedian === null ? null : reanchorMedian - reuseMedian;
    return { config, confirmed, groups, measurementGroups, comparisonMeasurement, medianGapMs };
  });
  const causes = {};
  for (const row of rows) if (row.cause) causes[row.cause] = (causes[row.cause] || 0) + 1;
  const totalMs = rows.reduce((sum, row) => sum + row.elapsedMs, 0);
  const fresh = rows.filter((row) => row.type !== 'reuse');
  const freshMs = fresh.reduce((sum, row) => sum + row.elapsedMs, 0);
  const estimatedSteps = rows.filter((row) => row.measurement === 'estimated').length;
  const single = configGroups.length === 1 ? configGroups[0] : null;
  const groups = single?.groups ?? (rows.length ? null : groupRows([]));
  const measurementGroups = single?.measurementGroups ?? (groups ? { request: groups, estimated: groups } : null);
  const medianGapMs = single?.medianGapMs ?? null;
  const comparisonMeasurement = single?.comparisonMeasurement ?? null;
  let earliest = Infinity;
  let latest = -Infinity;
  for (const { time } of rows) {
    if (time < earliest) earliest = time;
    if (time > latest) latest = time;
  }
  const period = rows.length ? { start: new Date(earliest).toISOString(), end: new Date(latest).toISOString() } : null;
  return { groups, measurementGroups, configGroups, backendGroups, causes, excluded, otherQueries, malformed, totalMs, freshMs, freshSteps: fresh.length, steps: rows.length, estimatedSteps, period, medianGapMs, comparisonMeasurement, usageMode: cumulativeUsage ? 'cumulative' : 'per-turn', mixedUsage, unverifiedUsage };
}

export function formatSummary(summary) {
  const lines = [
    '액션 질의의 첫 시도 성공, done 제외. 계획·결과 보정 질의는 세션 문맥만 반영합니다. 시간 단위 ms. 각 지표: n / 중앙값 / p90 / 평균',
    '종류\t스텝\t관찰→액션\tsessionMs\tmodelMs\t집계 근거\t백엔드\t모델\teffort\t브리지 빌드',
  ];
  const format = (s) => [s.n, s.median, s.p90, s.mean].map((v) => v === null ? 'N/A' : Number(v.toFixed(1))).join(' / ');
  lines.unshift(`측정 기간(집계 대상 액션, UTC): ${summary.period ? `${summary.period.start} ~ ${summary.period.end}` : 'N/A'}`);
  const measurementLabel = (measurement) => measurement === 'request' ? 'requestId·action 단계 확인' : '추정 (요청 ID 또는 단계 미확인)';
  for (const { config, measurementGroups } of summary.configGroups) {
    for (const [measurement, groups] of Object.entries(measurementGroups)) {
      if (!Object.values(groups).some((group) => group.steps)) continue;
      for (const [type, group] of Object.entries(groups)) {
        lines.push([type, group.steps, ...['elapsedMs', 'sessionMs', 'modelMs'].map((key) => format(group[key])), measurementLabel(measurement), ...displayConfig(config)].join('\t'));
      }
    }
  }
  lines.push('설정별 토큰 (각 지표: n / 중앙값 / p90 / 평균)', '백엔드\t모델\t종류\t스텝\t미캐시 입력\t캐시 읽기\t캐시 쓰기\t전체 입력\t출력\t사고\t전체 토큰\t집계 근거\teffort\t브리지 빌드\t사용량 보고율');
  for (const group of summary.backendGroups) {
    lines.push([
      group.backend ?? 'N/A', group.model ?? 'N/A', group.type, group.steps,
      ...usageMetricKeys.map((key) => format(group[key])), measurementLabel(group.measurement),
      group.effort ?? 'N/A', group.build ?? 'N/A', reportingRate(group.reported, group.steps),
    ].join('\t'));
  }
  lines.push(`새 세션: ${summary.freshSteps}/${summary.steps} 스텝, 지연 합 ${summary.freshMs}/${summary.totalMs}ms (${summary.totalMs ? (100 * summary.freshMs / summary.totalMs).toFixed(1) : 'N/A'}%)`, `재앵커링 원인: ${JSON.stringify(summary.causes)}`, `제외 스텝: ${summary.excluded}, 잘못된 JSON 줄: ${summary.malformed}`, '원인은 직전 액션과 관측된 세션 턴 수로 추정합니다. 출처 변경은 기존 로그의 메타데이터만으로 확정할 수 없습니다.');
  lines.push(`요청·단계 확인 표본: ${summary.steps - summary.estimatedSteps}, 추정 표본: ${summary.estimatedSteps}. 위 지연 합계에는 추정 표본도 포함합니다.`, `액션 통계에서 분리한 응답: 계획 ${summary.otherQueries.plan}, 결과 보정 ${summary.otherQueries.correction}.`);
  if (summary.estimatedSteps) lines.push('요청 ID가 없는 기록은 같은 runId·step의 진행 중인 질의가 하나일 때만 그 질의에 연결하고 추정으로 표시합니다. 연결할 질의가 없으면 기존 runId·step 묶음을 추정 표본으로 쓰며, 단계가 없는 기록은 계획·액션을 구분할 수 없습니다. 추정 표본은 확인된 액션 표본과 표를 나누고 중앙값 비교에도 섞지 않습니다.');
  lines.push(summary.usageMode === 'cumulative'
    ? '토큰: usageUnit이 cumulative인 누적 usage를 턴 증가분으로 환산했습니다. 사고 토큰은 reasoning 기록도 usage도 없는 턴을 직전 누적값과 같다고 보며, usageUnit이 없는 기존 로그는 단위를 확인할 수 없어 N/A로 처리합니다.'
    : '토큰: usageUnit이 per-turn인 턴 증가분으로 기록된 값입니다. cumulative 단위 로그는 --cumulative-usage를 붙이세요(usageUnit이 없는 기존 로그는 N/A로 처리).');
  if (summary.mixedUsage || summary.unverifiedUsage) {
    lines.push('경고: 단위가 불일치하거나 확인되지 않은 구간의 토큰 열은 미확인(N/A)으로 표시했습니다.');
  }
  lines.push('지연과 토큰은 백엔드·모델·effort·브리지 빌드별로 나눕니다. N/A가 있는 설정은 따로 표시하고 재측정 판단에서 제외합니다.');
  if (!summary.configGroups.length) lines.push('재측정 판단: 표본 부족.');
  for (const { config, confirmed, comparisonMeasurement, medianGapMs } of summary.configGroups) {
    const label = `[${displayConfig(config).join(' / ')}]`;
    if (!confirmed) lines.push(`${label} 재측정 판단 제외: 설정 미확인.`);
    else if (medianGapMs === null) lines.push(`${label} 재측정 판단: 표본 부족 (재앵커링과 재사용 표본이 모두 필요합니다).`);
    else lines.push(`${label} 재앵커링−재사용 중앙값 차이: ${medianGapMs.toFixed(1)}ms, 20초 기준 ${medianGapMs >= 20000 ? '이상' : '미만'} (${measurementLabel(comparisonMeasurement)}).`);
  }
  return lines.join('\n');
}

const queryKinds = new Set(['query.start', 'query.attempt', 'query.result']);
const runEndOutcomes = new Set(['done', 'incomplete', 'stopped', 'needs_confirm', 'error', 'paused_steps', 'paused_time', 'paused_budget', 'paused_read_chunks', 'paused_stall']);
const queryPhases = new Set(['plan', 'action', 'correction']);
const usageFields = ['totalInputTokens', 'uncachedInputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'thinkingTokens', 'totalTokens'];
const attemptErrorType = (event) => knownErrorType(event.data?.errorType) || knownErrorType(event.errorType) || 'unclassified';
const queryKey = (event) => JSON.stringify([event.runId, event.requestId]);
const attemptKey = (event) => `${event.data?.revives}:${event.attempt}`;
const hasUsage = (usage) => usageFields.some((field) => numeric(usage?.[field]));

export async function summarizeRunUsage(lines, { since = -Infinity } = {}) {
  const queries = new Map();
  const runEnds = new Map();
  const lateReports = [];
  const executions = [];
  let malformed = 0;
  for await (const line of lines) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { malformed++; continue; }
    if (event?.kind === 'run.end') {
      if (typeof event.runId !== 'string' || !event.runId) continue;
      const connectionLost = event.data?.connectionLost === true;
      const reportedAt = event.data?.endedAt;
      const endedAtMs = !connectionLost && Number.isSafeInteger(reportedAt) && reportedAt > 0 && reportedAt <= 8.64e15
        ? reportedAt : Date.parse(event.ts);
      if (!Number.isFinite(endedAtMs)) continue;
      const current = runEnds.get(event.runId);
      if (!current || (current.connectionLost === connectionLost ? endedAtMs >= current.endedAtMs : !connectionLost)) {
        runEnds.set(event.runId, {
          endedAtMs,
          connectionLost,
          outcome: !connectionLost && runEndOutcomes.has(event.data?.outcome) ? event.data.outcome : null,
          preQueryFailure: !connectionLost && event.data?.outcome === 'error' ? supportPreQueryFailure(event.data.preQueryFailure) : undefined,
          steps: !connectionLost && Number.isInteger(event.data?.steps) && event.data.steps >= 0 ? event.data.steps : null,
          step: !connectionLost && Number.isInteger(event.step) && event.step >= 0 ? event.step : null,
        });
      }
      continue;
    }
    if (event?.kind === 'action.execution') {
      if (!event.runId || !event.requestId) continue;
      const ts = Date.parse(event.ts);
      const data = supportActionExecution(event.data);
      if (data && Number.isFinite(ts) && ts >= since) {
        executions.push([queryKey(event), `${data.status}/${data.code}`]);
      }
      continue;
    }
    if (event?.kind === 'usage.late') {
      lateReports.push(event);
      continue;
    }
    if (!queryKinds.has(event?.kind) || !event.runId || !event.requestId) continue;
    const ts = Date.parse(event.ts);
    if (!Number.isFinite(ts)) continue;
    const id = queryKey(event);
    if (!queries.has(id)) {
      queries.set(id, { runId: event.runId, ts, started: false, phase: null, attempts: new Map(), result: null, step: null });
    }
    const query = queries.get(id);
    query.ts = Math.min(query.ts, ts);
    if (Number.isInteger(event.step) && event.step >= 1) query.step = Math.max(query.step ?? 0, event.step);
    if (event.kind === 'query.start') {
      query.started = true;
      if (queryPhases.has(event.data?.phase)) query.phase ??= event.data.phase;
    } else if (event.kind === 'query.result') query.result ??= event.data;
    else {
      const key = attemptKey(event);
      if (!query.attempts.has(key)) {
        query.attempts.set(key, {
          usage: event.usage,
          usageUnit: event.usageUnit === 'per-turn' || event.usageUnit === 'cumulative' ? event.usageUnit : null,
          config: logConfig(event),
          success: typeof event.data?.success === 'boolean' ? event.data.success : null,
          phase: queryPhases.has(event.data?.phase) ? event.data.phase : null,
          errorType: attemptErrorType(event),
        });
      }
    }
  }

  let unmatchedLateReports = 0;
  for (const event of lateReports) {
    const revives = event.data?.revives;
    const hasIdentity = typeof event.runId === 'string' && event.runId
      && typeof event.requestId === 'string' && event.requestId
      && Number.isInteger(event.attempt) && event.attempt > 0
      && Number.isInteger(revives) && revives >= 0;
    const attempt = hasIdentity ? queries.get(queryKey(event))?.attempts.get(attemptKey(event)) : null;
    if (!attempt) {
      const ts = Date.parse(event.ts);
      if (Number.isFinite(ts) && ts >= since) unmatchedLateReports++;
      continue;
    }
    if (event.usageUnit === 'per-turn' && hasUsage(event.usage)
      && (attempt.usageUnit !== 'per-turn' || !hasUsage(attempt.usage))) {
      attempt.usage = event.usage;
      attempt.usageUnit = event.usageUnit;
    }
  }

  const runs = new Map();
  const newRun = () => ({
    queries: 0, succeeded: 0, done: false, doneQueries: 0, attempts: 0, unreportedAttempts: 0, incompleteQueries: 0,
    unverifiedUsage: false, maxStep: null, panel: null, backendUsage: new Map(), failedUsage: new Map(),
  });
  for (const [requestId, query] of queries) {
    const panel = runEnds.get(query.runId);
    if (panel?.preQueryFailure) delete panel.preQueryFailure;
    if (query.ts < since) continue;
    if (!runs.has(query.runId)) runs.set(query.runId, newRun());
    const run = runs.get(query.runId);
    run.queries++;
    if (query.step !== null) run.maxStep = Math.max(run.maxStep ?? 0, query.step);
    if (query.result?.success === true) {
      run.succeeded++;
      if (query.result.done === true) {
        run.done = true;
        run.doneQueries++;
      }
    }
    run.attempts += query.attempts.size;
    let incomplete = !query.started || !query.result || !query.attempts.size;
    for (const attempt of query.attempts.values()) {
      const config = configValues(attempt.config);
      const key = JSON.stringify(config);
      if (!run.backendUsage.has(key)) {
        run.backendUsage.set(key, {
          ...attempt.config,
          attempts: 0,
          reported: 0,
          usage: Object.fromEntries(usageFields.map((field) => [field, { sum: 0, count: 0 }])),
        });
      }
      const group = run.backendUsage.get(key);
      group.attempts++;
      const hasRawUsage = hasUsage(attempt.usage);
      const isPerTurn = attempt.usageUnit === 'per-turn';
      if (hasRawUsage && !isPerTurn) run.unverifiedUsage = true;
      let reported = false;
      if (isPerTurn) {
        for (const field of usageFields) {
          const value = attempt.usage?.[field];
          if (!numeric(value)) continue;
          reported = true;
          group.usage[field].sum += value;
          group.usage[field].count++;
        }
      }
      if (reported) group.reported++;
      else {
        run.unreportedAttempts++;
        incomplete = true;
      }
      if (attempt.success !== false) continue;
      const phase = attempt.phase ?? query.phase ?? null;
      const failedKey = JSON.stringify([...config, phase, attempt.errorType]);
      if (!run.failedUsage.has(failedKey)) {
        run.failedUsage.set(failedKey, {
          ...attempt.config,
          phase,
          errorType: attempt.errorType,
          attempts: 0,
          unreportedAttempts: 0,
          recoveredQueries: new Set(),
          usage: Object.fromEntries(usageFields.map((field) => [field, { sum: 0, count: 0 }])),
        });
      }
      const failed = run.failedUsage.get(failedKey);
      failed.attempts++;
      if (!reported) failed.unreportedAttempts++;
      if (query.result?.success === true) failed.recoveredQueries.add(requestId);
      if (isPerTurn) {
        for (const field of usageFields) {
          const value = attempt.usage?.[field];
          if (!numeric(value)) continue;
          failed.usage[field].sum += value;
          failed.usage[field].count++;
        }
      }
    }
    if (incomplete) run.incompleteQueries++;
  }
  for (const [runId, panel] of runEnds) {
    if (!runs.has(runId)) {
      if (panel.endedAtMs < since) continue;
      runs.set(runId, newRun());
    }
    runs.get(runId).panel = panel;
  }
  const executionCounts = new Map();
  for (const [id, key] of executions) {
    const query = queries.get(id);
    if (!query || query.ts < since) continue;
    executionCounts.set(key, (executionCounts.get(key) ?? 0) + 1);
  }
  return { runs, malformed, unmatchedLateReports, executionCounts };
}

function panelOutcomeCategory(run) {
  if (run.panel?.connectionLost) return '연결 상실';
  const outcome = run.panel?.outcome || null;
  if (outcome === 'incomplete') return '미완료';
  if (outcome === 'done') return '완료';
  if (outcome === 'stopped') return '중지';
  if (outcome === 'needs_confirm') return '확인 필요';
  if (outcome === 'error') return '실패';
  if (outcome?.startsWith('paused_')) return '상한';
  return '미확인';
}

export function formatRunUsage({ runs, malformed, unmatchedLateReports, executionCounts }, { since = -Infinity } = {}) {
  const panelCounts = { '완료': 0, '중지': 0, '상한': 0, '확인 필요': 0, '실패': 0, '미완료': 0, '미확인': 0, '연결 상실': 0 };
  for (const run of runs.values()) panelCounts[panelOutcomeCategory(run)]++;
  const malformedWarning = Number.isFinite(since)
    ? `경고: 잘못된 JSON 줄 ${malformed}개를 건너뛰었습니다. 손상된 줄은 시각을 알 수 없어 --since 이전 기록도 건수에 포함될 수 있으며, 완수율과 토큰 합계는 읽을 수 있는 기록만 집계한 불완전한 결과입니다.`
    : `경고: 잘못된 JSON 줄 ${malformed}개를 건너뛰었습니다. 완수율과 토큰 합계는 읽을 수 있는 기록만 집계한 불완전한 결과입니다.`;
  const rows = [
    ...(malformed ? [malformedWarning] : []),
    ...(unmatchedLateReports ? [`경고: 원래 시도를 찾지 못한 후행 사용량 기록 ${unmatchedLateReports}건은 합계에서 제외했습니다.`] : []),
    `브리지 done 수락률: ${reportingRate([...runs.values()].filter((run) => run.done).length, runs.size)}`,
    '모델이 done을 반환해 브리지가 수락한 실행의 비율입니다. 패널이 실행을 끝냈다는 뜻도 아니고 브라우저 실제 결과를 검증한 성공도 아닙니다.',
    `패널 최종 상태: 완료 ${panelCounts['완료']}건, 중지 ${panelCounts['중지']}건, 상한 ${panelCounts['상한']}건, 확인 필요 ${panelCounts['확인 필요']}건, 실패 ${panelCounts['실패']}건, 미완료 ${panelCounts['미완료']}건, 미확인 ${panelCounts['미확인']}건, 연결 상실 ${panelCounts['연결 상실']}건`,
    '패널 완료도 브라우저 실제 결과를 검증한 성공으로 표시하지 않습니다. 연결만 끊긴 실행은 연결 상실로, 종료나 연결 상실 기록이 없는 실행은 미확인으로 둡니다. 단계 수는 패널이 종료 신호와 함께 보낸 값만 표시합니다.',
    ...(executionCounts.size ? [
      `브라우저 액션: ${[...executionCounts].sort().map(([key, count]) => `${key} ${count}건`).join(', ')}`,
      'recovered는 액션 실패로 페이지를 다시 관찰한 뒤 처음 성공한 액션입니다. 전체 목표의 성공을 뜻하지 않습니다.',
    ] : []),
    'runId | 브리지 done 수락 | 패널 최종 상태 | 단계 수 | 종료 시각 | 질의 성공률 | 시도 | 사용량 미보고 시도 | 집계 불완전 질의',
  ];
  for (const [runId, run] of runs) {
    const outcome = run.panel?.outcome || null;
    const panelLabel = outcome ? `${panelOutcomeCategory(run)}(${outcome})` : panelOutcomeCategory(run);
    const steps = run.panel?.steps ?? null;
    rows.push([
      JSON.stringify(runId),
      run.done ? (run.doneQueries > 1 ? `예 (${run.doneQueries}건)` : '예') : '아니요',
      panelLabel,
      steps ?? 'N/A',
      run.panel && !run.panel.connectionLost ? new Date(run.panel.endedAtMs).toISOString() : 'N/A',
      reportingRate(run.succeeded, run.queries), run.attempts,
      run.unreportedAttempts, run.incompleteQueries,
    ].join(' | '));
  }
  const preparationFailures = [];
  for (const [runId, run] of runs) {
    const failure = run.panel?.preQueryFailure;
    if (failure) preparationFailures.push(`${JSON.stringify(runId)} | ${failure.stage} | ${failure.code}`);
  }
  if (preparationFailures.length) {
    rows.push('첫 모델 질의 전 실패', 'runId | 준비 단계 | 원인 코드', ...preparationFailures);
  }
  rows.push('설정별 토큰 합계 (값 뒤 괄호는 보고 건수/시도 건수)', 'runId | 백엔드 | 모델 | 시도 | 전체 입력 | 미캐시 입력 | 캐시 읽기 | 캐시 쓰기 | 출력 | 사고 | 전체 토큰 | effort | 브리지 빌드 | 사용량 보고율');
  for (const [runId, run] of runs) {
    for (const group of run.backendUsage.values()) {
      rows.push([
        JSON.stringify(runId), group.backend ?? 'N/A', group.model ?? 'N/A', group.attempts,
        ...usageFields.map((field) => {
          const { sum, count } = group.usage[field];
          return count ? `${sum} (${count}/${group.attempts})` : 'N/A';
        }),
        group.effort ?? 'N/A', group.build ?? 'N/A', reportingRate(group.reported, group.attempts),
      ].join(' | '));
    }
  }
  rows.push('설정·단계별 실패 시도 토큰 (위 전체 합계에 이미 포함된 값입니다. 다시 더하지 마세요)', '재시도로 회복한 질의는 실패 코드별로 셉니다. 같은 질의가 코드가 다른 실패를 거쳐 성공하면 여러 행에 나타날 수 있습니다.', 'runId | 백엔드 | 모델 | 단계 | 실패 코드 | 실패 시도 | 재시도로 회복한 질의 | 사용량 미보고 실패 시도 | 전체 입력 | 미캐시 입력 | 캐시 읽기 | 캐시 쓰기 | 출력 | 사고 | 전체 토큰 | effort | 브리지 빌드');
  for (const [runId, run] of runs) {
    const failedGroups = [...run.failedUsage.values()].sort((a, b) => `${a.backend ?? ''}\0${a.model ?? ''}\0${a.phase ?? ''}\0${a.errorType}`.localeCompare(`${b.backend ?? ''}\0${b.model ?? ''}\0${b.phase ?? ''}\0${b.errorType}`));
    for (const group of failedGroups) {
      rows.push([
        JSON.stringify(runId), group.backend ?? 'N/A', group.model ?? 'N/A', group.phase ?? 'N/A', group.errorType, group.attempts,
        group.recoveredQueries.size, group.unreportedAttempts,
        ...usageFields.map((field) => {
          const { sum, count } = group.usage[field];
          return count ? `${sum} (${count}/${group.attempts})` : 'N/A';
        }),
        group.effort ?? 'N/A', group.build ?? 'N/A',
      ].join(' | '));
    }
  }
  if ([...runs.values()].some((run) => run.unverifiedUsage)) {
    rows.push('경고: per-turn 단위가 아닌 시도(누적 또는 단위 미확인)가 포함된 실행이 있어 해당 시도의 토큰은 합계에서 제외했습니다.');
  }
  if (!runs.size) rows.push('집계할 실행 기록이 없습니다. 이 모드는 query.* 또는 run.end 이벤트가 있는 로그를 사용합니다.');
  return rows.join('\n');
}
if (isMainModule(import.meta.url)) {
  try {
    const argv = process.argv.slice(2);
    let cumulativeUsage = false;
    let skipRotated = false;
    let runUsage = false;
    let since = -Infinity;
    let logPath;
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i];
      if (arg === '--cumulative-usage') cumulativeUsage = true;
      else if (arg === '--skip-rotated') skipRotated = true;
      else if (arg === '--run-usage') runUsage = true;
      else if (arg === '--since' && since === -Infinity) {
        const value = argv[++i];
        since = Date.parse(value);
        if (value?.startsWith('--') || !Number.isFinite(since)) throw new Error('Invalid --since timestamp');
      } else if (logPath === undefined && !arg.startsWith('--')) logPath = arg;
      else throw new Error('Usage: npm run measure:log -- [path] [--since ISO-date] [--cumulative-usage | --run-usage] [--skip-rotated]');
    }
    if (runUsage && cumulativeUsage) throw new Error('--run-usage cannot be combined with --cumulative-usage');
    const selection = logPath
      ? { switched: false, files: await logFiles(logPath, { skipRotated }) }
      : await resolveDefaultLogFiles({ env: process.env, skipRotated });
    const { files } = selection;
    if (selection.switched) {
      console.error(`안내: 설정 경로(${selection.configured})에 원문 형식 기록이 있어 새 지원 로그(${selection.resolved})를 선택했습니다.`);
    }
    const lines = logLines(files);
    const output = runUsage
      ? formatRunUsage(await summarizeRunUsage(lines, { since }), { since })
      : formatSummary(await summarize(lines, { since, cumulativeUsage }));
    console.log(`읽은 파일: ${files.join(', ')}`);
    console.log(output);
  } catch (error) {
    const detail = error.message || error.code;
    const suffix = error.path && !String(detail).includes(error.path) ? ` (${error.path})` : '';
    console.error(`로그 집계 실패: ${detail}${suffix}`);
    process.exitCode = 1;
  }
}
