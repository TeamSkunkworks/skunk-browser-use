import fs from 'node:fs/promises';
import path from 'node:path';
import { text as streamText } from 'node:stream/consumers';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { getSharedTokenFile, readSharedToken } from '../bridge/core/auth.js';
import { MCP_RUN_TIMEOUT_MS } from '../bridge/mcp/mcp-hub.js';
import { TASKS, judgeRun, percentile, startFixtureServer, summarizeRuns } from './evaluate-tasks.js';
import { armMutation } from './evaluation-mutation.js';
import { logFiles, logLines, resolveDefaultLogFiles } from './summarize-dev-log.js';

const COHORTS = ['control', 'experiment'];
const AGENT_KEYS = ['backend', 'model', 'effort'];

function count(value, fallback) {
  const n = value ?? fallback;
  if (!Number.isSafeInteger(n) || n < 1) throw new Error('반복 횟수와 실행 한도는 양의 정수여야 합니다.');
  return n;
}

function endpoint(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('브리지와 Chrome 포트를 확인하세요.');
  return `http://127.0.0.1:${port}`;
}

function reported(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

async function fixtureJson(url, options) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`평가 서버 오류: HTTP ${response.status}`);
  return response.json();
}

export async function readComparisonQueries(lines, runId) {
  if (!runId) return null;
  const queries = new Map();
  const lateReports = [];
  for await (const line of lines) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event?.runId !== runId || typeof event.requestId !== 'string') continue;
    const { revives, success, errorType, phase, submitted } = event.data ?? {};
    if (!Number.isInteger(event.attempt) || !Number.isInteger(revives)) continue;
    const key = `${revives}:${event.attempt}`;
    const totalTokens = event.usageUnit === 'per-turn' ? reported(event.usage?.totalTokens) : null;
    if (event.kind === 'usage.late' && totalTokens !== null) {
      lateReports.push({ requestId: event.requestId, key, totalTokens });
    }
    if (event.kind !== 'query.attempt' || typeof success !== 'boolean') continue;
    if (!queries.has(event.requestId)) queries.set(event.requestId, new Map());
    const turns = queries.get(event.requestId);
    if (!turns.has(key)) turns.set(key, {
      revives, attempt: event.attempt, success, errorType: errorType ?? null, phase: phase ?? null,
      submitted: submitted ?? null, totalTokens, modelMs: reported(event.timings?.modelMs),
    });
  }
  for (const { requestId, key, totalTokens } of lateReports) {
    const attempt = queries.get(requestId)?.get(key);
    if (attempt) attempt.totalTokens ??= totalTokens;
  }
  return queries.size ? [...queries.values()].map((turns) => {
    const attempts = [...turns.values()].sort((a, b) => a.revives - b.revives || a.attempt - b.attempt);
    const calls = attempts.filter((attempt) => attempt.submitted !== false);
    const firstValid = calls.findIndex((attempt) => attempt.success);
    return { phase: attempts[0].phase, callsToFirstValid: firstValid < 0 ? null : firstValid + 1, attempts };
  }) : null;
}

function distribution(values) {
  return { n: values.length, p50: percentile(values, 50), p90: percentile(values, 90) };
}

function modelSummary(runs) {
  const reportedRuns = runs.filter((run) => run.queries != null);
  const queries = reportedRuns.flatMap((run) => run.queries);
  const turns = queries.flatMap((query) => query.attempts.filter((attempt) => attempt.submitted !== false));
  let invalidJson = 0;
  let missingAction = 0;
  for (const { errorType } of turns) {
    if (errorType === 'invalid_json') invalidJson++;
    if (errorType === 'missing_action') missingAction++;
  }
  const formatErrors = invalidJson + missingAction;
  const totals = turns.map((turn) => turn.totalTokens).filter((value) => value !== null);
  const counts = queries.map((query) => query.callsToFirstValid).filter((value) => value !== null);
  return {
    reportedRuns: reportedRuns.length,
    queries: queries.length,
    calls: turns.length,
    submissionUnknownCalls: turns.filter((turn) => turn.submitted === null).length,
    callsToFirstValid: { ...distribution(counts), withoutValid: queries.length - counts.length },
    formatErrors,
    formatErrorsByType: { invalidJson, missingAction },
    formatErrorRate: turns.length ? formatErrors / turns.length : null,
    tokensPerTurn: { ...distribution(totals), missing: turns.length - totals.length },
    modelMsPerTurn: distribution(turns.map((turn) => turn.modelMs).filter((value) => value !== null)),
  };
}

function cohortSummary(runs) {
  const summary = summarizeRuns(runs);
  for (const group of [...summary.groups, summary.overall]) {
    const members = group === summary.overall ? runs : runs.filter((run) => run.taskId === group.taskId);
    group.cancellations = members.filter((run) => run.cancelled).length;
    group.errors = members.filter((run) => run.error).length;
    group.tokens.unreportedRuns = group.runs - group.tokens.reportedRuns;
    group.tokens.partialRuns = members.filter((run) => run.tokenUsageStatus === 'partial').length;
    const times = members.map((run) => run.queryMs).filter((ms) => ms !== null);
    group.queryMs = distribution(times);
    group.modelTurns = modelSummary(members);
  }
  return summary;
}

export function pairedRuns(runs) {
  const pairs = new Map();
  for (const run of runs) {
    const key = `${run.repetition}:${run.taskId}`;
    let pair = pairs.get(key);
    if (!pair) {
      pair = {};
      pairs.set(key, pair);
    }
    pair[run.cohort] = run;
  }
  const paired = [];
  for (const pair of pairs.values()) {
    if (COHORTS.every((name) => pair[name] && !pair[name].error && !pair[name].cancelled)) {
      for (const name of COHORTS) paired.push(pair[name]);
    }
  }
  return paired;
}

export async function collectComparison({ settings, repetitions, drivers, output, signal }) {
  const fixture = await startFixtureServer({ exportEnabled: true });
  const origin = `http://${fixture.host}:${fixture.port}`;
  const runs = [];
  const cohorts = Object.fromEntries(COHORTS.map((name) => [name, { build: drivers[name].build }]));
  const plannedRuns = repetitions * TASKS.length * COHORTS.length;
  const save = async () => {
    const paired = pairedRuns(runs);
    const comparisons = Object.fromEntries(COHORTS.map((name) => [name, cohortSummary(paired.filter((run) => run.cohort === name))]));
    for (const name of COHORTS) cohorts[name].attempted = cohortSummary(runs.filter((run) => run.cohort === name));
    const report = { provider: 'real', settings, repetitions, plannedRuns, interrupted: signal.aborted, cohorts, comparisons, runs };
    const temporary = `${output}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
      await fs.rename(temporary, output);
    } finally {
      await fs.rm(temporary, { force: true });
    }
    return report;
  };
  try {
    await save();
    for (let repetition = 1; repetition <= repetitions; repetition += 1) {
      for (const task of TASKS) {
        const order = repetition % 2 === 1 ? COHORTS : [...COHORTS].reverse();
        for (const cohort of order) {
          if (signal.aborted) return await save();
          const driver = drivers[cohort];
          const { runId, runPath } = await fixtureJson(`${origin}/__eval/runs`, { method: 'POST' });
          const url = `${origin}${runPath}${task.id}`;
          const start = performance.now();
          let result;
          let downloads = [];
          let queries = null;
          let error = null;
          try {
            const mutate = task.id === 'mid-wait-mutation'
              ? () => fixtureJson(`${origin}${runPath}__eval/${task.id}/mutate`, { method: 'POST' })
              : undefined;
            ({ result, downloads, queries = null } = await driver.run({ url, goal: task.goal, settings, signal, mutate }));
          } catch (err) {
            error = err.message;
          }
          const wallDurationMs = Math.round(performance.now() - start);
          const state = await fixtureJson(`${origin}${runPath}__eval/state`);
          if (state.runId !== runId) throw new Error('평가 서버의 runId가 일치하지 않습니다.');
          if (!error && !signal.aborted && result?.outcome !== 'stopped' && task.id === 'mid-wait-mutation' && !state.recovery[task.id].mutated) {
            error = '모델 응답 대기 중에 주문 목록이 바뀌지 않았습니다.';
          }
          const mismatch = result && AGENT_KEYS.some((key) => result[key] !== settings[key]);
          if (mismatch) error = '패널의 백엔드·모델·effort가 비교 설정과 일치하지 않습니다.';
          const cancelled = result?.outcome === 'stopped' || (!result && !error && signal.aborted);
          const claimedDone = result?.outcome === 'done';
          const verifiedDownloads = downloads.filter(({ filename, content }) => filename === `table-${runId}.tsv`
            && state.table.downloads.some((download) => download.content === content));
          const judged = judgeRun(task.id, { ...state, table: { ...state.table, downloads: verifiedDownloads } }, { claimedDone });
          const totalTokens = ['complete', 'partial', 'zero'].includes(result?.tokenUsageStatus) ? reported(result.totalTokens) : null;
          runs.push({
            ...judged, runId, url, cohort, repetition, state, downloads: verifiedDownloads,
            backend: result?.backend ?? null, model: result?.model ?? null, effort: result?.effort ?? null, build: driver.build,
            panelRunId: result?.runId ?? null, outcome: result?.outcome ?? null, cancelled, error, wallDurationMs,
            durationMs: result?.queryMs === undefined ? null : reported(result.durationMs),
            queryMs: reported(result?.queryMs), retries: reported(result?.retries), queries,
            totalTokens, tokenUsageStatus: totalTokens === null ? 'unreported' : result.tokenUsageStatus,
          });
          if (error) {
            await save();
            throw new Error(`${cohort}/${task.id} (${runId}): ${error}`);
          }
          await save();
        }
      }
    }
    return await save();
  } finally {
    await fixture.close();
  }
}

export async function createDriver(chromium, config, backend, token) {
  const base = endpoint(config.bridgePort);
  const headers = { 'x-bridge-token': token, 'content-type': 'application/json' };
  const request = async (route, options) => {
    const response = await fetch(`${base}${route}`, { ...options, headers, redirect: 'error' });
    if (!response.ok) throw new Error(`브리지 오류: HTTP ${response.status}`);
    return response.json();
  };
  const call = async (name, args = {}, timeout = 5000) => {
    const reply = await request('/mcp', {
      method: 'POST', signal: AbortSignal.timeout(timeout),
      body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: { name, arguments: args } }),
    });
    const text = reply.result?.content?.[0]?.text;
    if (reply.error || reply.result?.isError || typeof text !== 'string') {
      throw new Error(reply.error?.message ?? text ?? `MCP 결과 누락: ${name}`);
    }
    return JSON.parse(text);
  };
  const status = await request(`/status?${new URLSearchParams({ backend })}`, { signal: AbortSignal.timeout(30000) });
  if (!status.bridgeRevision) throw new Error('실행 중인 브리지의 빌드를 확인할 수 없습니다.');
  const chromeOrigin = endpoint(config.chromePort);
  const browser = await chromium.connectOverCDP(chromeOrigin, { timeout: 5000 });
  try {
    const pages = browser.contexts()[0].pages().filter((page) => !page.url().startsWith('chrome-extension://'));
    if (pages.length !== 1) throw new Error('평가 전용 Chrome 창에 과제용 탭 하나만 열어 두세요.');
    const [page] = pages;
    return {
      build: status.bridgeRevision,
      close: () => browser.close(),
      async run({ url, goal, settings, signal, mutate }) {
        const target = new URL(url);
        const exportUrl = new URL('api/table/export', target).href;
        const downloads = [];
        const onDownload = (download) => {
          if (download.url() !== exportUrl) return;
          downloads.push(download.createReadStream().then(async (stream) => ({
            filename: download.suggestedFilename(), content: await streamText(stream),
          })).catch(() => null));
        };
        page.on('download', onDownload);
        let execution;
        const cancel = async () => {
          while (execution) {
            const active = await call('get_run_status');
            if (!execution) return;
            if (active.running && active.runId) {
              const stopped = await call('cancel_run', { runId: active.runId });
              if (stopped.status === 'stopped') return;
            }
            await delay(100);
          }
        };
        let cancellation;
        let mutation;
        const onAbort = () => { cancellation = cancel().catch(() => null); };
        try {
          await page.goto(url, { timeout: 10000 });
          await page.bringToFront();
          const observation = await call('observe_current_tab');
          if (observation.url !== url) throw new Error('MCP 패널이 이 실행의 과제 탭을 보고 있지 않습니다.');
          if ((await call('get_run_status')).running) throw new Error('평가 패널에서 이미 실행 중인 과제가 있습니다.');
          if (mutate && !signal.aborted) mutation = await armMutation(chromeOrigin, config.bridgePort, page, url, mutate);
          if (signal.aborted) return { result: null, downloads: [] };
          signal.addEventListener('abort', onAbort, { once: true });
          execution = call('run_goal', {
            goal, maxSteps: settings.maxSteps, maxTokens: settings.maxTokens,
          }, MCP_RUN_TIMEOUT_MS + 10000);
          let result;
          try {
            result = mutation ? await Promise.race([
              execution,
              mutation.apply(MCP_RUN_TIMEOUT_MS + 10000).catch((error) => {
                cancellation ??= cancel().catch(() => null);
                throw error;
              }).then(() => execution),
            ]) : await execution;
          } catch (error) {
            if (cancellation) await Promise.race([execution.catch(() => null), cancellation]);
            throw error;
          } finally {
            execution = null;
            await cancellation;
          }
          if (downloads.length === 0 && target.pathname.endsWith('/table-pages')) {
            await page.waitForEvent('download', {
              predicate: (download) => download.url() === exportUrl, timeout: 1500,
            }).catch((error) => {
              if (error.name !== 'TimeoutError') throw error;
            });
          }
          const evidence = { result, downloads: (await Promise.all(downloads)).filter(Boolean) };
          if (config.supportLog && result?.runId) {
            evidence.queries = await readComparisonQueries(logLines(await logFiles(config.supportLog)), result.runId);
          }
          return evidence;
        } finally {
          signal.removeEventListener('abort', onAbort);
          page.off('download', onDownload);
          await mutation?.close();
        }
      },
    };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

export async function compareLocally(configPath, output) {
  if (process.env.CI && !['false', '0'].includes(process.env.CI)) throw new Error('실제 CLI 비교는 로컬에서만 실행하세요.');
  const normalizePath = (filePath) => {
    const resolved = path.resolve(filePath);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  if (normalizePath(configPath) === normalizePath(output)) throw new Error('설정과 결과 파일 경로는 달라야 합니다.');
  const config = JSON.parse(await fs.readFile(configPath, 'utf8'));
  const settings = Object.fromEntries(AGENT_KEYS.map((key) => {
    const value = config[key];
    if (typeof value !== 'string' || !value.trim()) throw new Error(`설정에 ${key} 값이 필요합니다.`);
    return [key, value];
  }));
  settings.maxSteps = count(config.maxSteps, 30);
  settings.maxTokens = count(config.maxTokens, 100000);
  const repetitions = count(config.repetitions, 1);
  for (const key of ['bridgePort', 'chromePort']) {
    for (const name of COHORTS) endpoint(config[name]?.[key]);
    if (config.control[key] === config.experiment[key]) throw new Error(`두 그룹에 서로 다른 ${key}를 지정하세요.`);
  }
  for (const name of COHORTS) {
    const file = config[name].supportLog;
    if (file === undefined && settings.backend !== 'grok') continue;
    if (typeof file !== 'string' || !file.trim()) {
      throw new Error(`${name}.supportLog에 브리지의 지원 로그 경로를 지정하세요.`);
    }
    const configured = path.resolve(path.dirname(configPath), file);
    try {
      const { resolved, files } = await resolveDefaultLogFiles({ env: { AGY_BRIDGE_DEV_LOG: configured } });
      for (const log of files) {
        if (!(await fs.stat(log)).isFile()) throw new Error(`파일이 아닙니다: ${log}`);
        await fs.access(log, fs.constants.R_OK);
      }
      config[name].supportLog = resolved;
    } catch (error) {
      throw new Error(`${name}.supportLog를 읽을 수 없습니다: ${error.message}`, { cause: error });
    }
  }
  const token = process.env.AGY_BRIDGE_TOKEN?.trim() || readSharedToken(getSharedTokenFile()).token;
  if (!token) throw new Error('두 브리지의 공유 토큰을 설정하세요.');
  const { chromium } = await import('playwright');
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.on('SIGINT', interrupt);
  const drivers = {};
  try {
    for (const name of COHORTS) drivers[name] = await createDriver(chromium, config[name], settings.backend, token);
    const report = await collectComparison({ settings, repetitions, drivers, output, signal: controller.signal });
    console.log(`비교 결과: ${output} (${report.runs.length}/${report.plannedRuns}건)`);
    if (report.interrupted) process.exitCode = 130;
  } finally {
    process.off('SIGINT', interrupt);
    await Promise.all(Object.values(drivers).map((driver) => driver.close()));
  }
}
