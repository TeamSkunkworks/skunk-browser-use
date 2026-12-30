import { execFileSync, spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { summarize, statistics, formatSummary, summarizeRunUsage, formatRunUsage, logFiles, logLines } from '../scripts/summarize-dev-log.js';
import { REANCHOR_TURN_LIMIT } from '../bridge/backends/agy-session.js';
import { devLog, flushDevLog, resetDevLog, setDevLogWindowsRawWriterForTests } from '../bridge/core/dev-log.js';

const script = path.resolve(import.meta.dirname, '..', 'scripts', 'summarize-dev-log.js');

const event = (step, kind, seconds, extra = {}) => JSON.stringify({ runId: 'run', step, kind, attempt: 1, ts: new Date(Date.UTC(2026, 9, 18, 0, 0, seconds)).toISOString(), text: 'PRIVATE_CONTENT', ...extra });
const action = (step, seconds, name = 'click', extra = {}) => event(step, 'action', seconds, { data: { action: name, text: 'PRIVATE_CONTENT' }, ...extra });

test('summarizes 200,000 actions and finds the period even when timestamps run backwards', async () => {
  const count = 200_000;
  function* lines() {
    for (let step = 1; step <= count; step++) {
      const seconds = count - step;
      yield event(step, 'stdin.observation', seconds);
      yield action(step, seconds + 1);
    }
  }
  const result = await summarize(lines());
  assert.equal(result.steps, count);
  assert.deepEqual(result.period, {
    start: '2026-10-18T00:00:01.000Z',
    end: new Date(Date.UTC(2026, 9, 18, 0, 0, count)).toISOString(),
  });
});

test('a boolean option immediately after --since is not skipped to find a timestamp', () => {
  for (const args of [[], ...['--run-usage', '--skip-rotated', '--cumulative-usage']
    .map((flag) => [flag, '2026-10-18T00:00:00Z'])]) {
    const result = spawnSync(process.execPath, [script, '--since', ...args], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid --since timestamp/);
  }
});

test('classifies sessions and keeps missing timing values distinct from zero', async () => {
  const lines = [event(1, 'stdin.preamble', 0), event(1, 'stdin.observation', 1), event(1, 'reasoning', 2, { tokens: 42 }), action(1, 4, 'switch_tab', { usageUnit: 'per-turn' }),
    event(2, 'stdin.preamble', 5), event(2, 'stdin.observation', 5), action(2, 9, 'click', { timings: { sessionMs: 0, modelMs: 4000 }, usageUnit: 'per-turn', usage: { thinkingTokens: 20 } }),
    event(3, 'stdin.observation', 10), action(3, 12)];
  const result = await summarize(lines);
  assert.equal(result.groups.first.elapsedMs.median, 3000);
  assert.equal(result.groups.first.tokens.median, 42);
  assert.equal(result.groups.first.sessionMs.n, 0);
  assert.equal(result.groups.reanchor.sessionMs.median, 0);
  assert.equal(result.groups.reuse.elapsedMs.median, 2000);
  assert.equal(result.causes['previous:switch_tab (inferred)'], 1);
  assert.equal(result.totalMs, 9000);
  assert.equal(result.freshMs, 7000);
  assert.equal(result.freshSteps, 2);
  assert.ok(!formatSummary(result).includes('PRIVATE_CONTENT'));
});

test('counts only measured thinking tokens in support reasoning events', async () => {
  const lines = [
    event(1, 'stdin.observation', 0), event(1, 'reasoning', 1), action(1, 2, 'click', { usageUnit: 'per-turn', usage: { inputTokens: 10 } }),
    event(2, 'stdin.observation', 3), event(2, 'reasoning', 4, { tokens: 0 }), action(2, 5, 'click', { usageUnit: 'per-turn' }),
    event(3, 'stdin.observation', 6), event(3, 'reasoning', 7, { tokens: 12 }), action(3, 8, 'click', { usageUnit: 'per-turn' }),
  ];
  const result = await summarize(lines);
  assert.equal(result.groups.reuse.steps, 3);
  assert.deepEqual(result.groups.reuse.tokens, { n: 2, median: 6, p90: 12, mean: 6 });
});

test('reports comparable token fields separately for each backend and model', async () => {
  const codexUsage = {
    inputTokens: 70, uncachedInputTokens: 40, cacheReadTokens: 20, cacheWriteTokens: 10, totalInputTokens: 70,
    outputTokens: 15, thinkingTokens: 5, totalTokens: 85,
  };
  const claudeUsage = {
    inputTokens: 100, uncachedInputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, totalInputTokens: 100,
    outputTokens: 25, thinkingTokens: 10, totalTokens: 125,
  };
  const lines = [
    event(1, 'stdin.preamble', 0), event(1, 'stdin.observation', 1),
    action(1, 2, 'click', { backend: 'codex', model: 'gpt-5.4', usageUnit: 'per-turn', usage: codexUsage }),
    event(1, 'stdin.preamble', 3, { runId: 'claude' }), event(1, 'stdin.observation', 4, { runId: 'claude' }),
    action(1, 5, 'click', { runId: 'claude', backend: 'claude', model: 'sonnet', usageUnit: 'per-turn', usage: claudeUsage }),
    event(1, 'stdin.preamble', 6, { runId: 'legacy' }), event(1, 'stdin.observation', 7, { runId: 'legacy' }),
    action(1, 8, 'click', { runId: 'legacy', backend: 'legacy', model: 'old-log', usageUnit: 'per-turn', usage: { inputTokens: 30, totalInputTokens: 30 } }),
  ];
  const result = await summarize(lines);
  const codex = result.backendGroups.find((group) => group.backend === 'codex');
  const claude = result.backendGroups.find((group) => group.backend === 'claude');
  assert.equal(codex.uncachedInputTokens.median, 40);
  assert.equal(codex.totalInputTokens.median, 70);
  assert.equal(claude.uncachedInputTokens.median, 100);
  const legacy = result.backendGroups.find((group) => group.backend === 'legacy');
  assert.equal(legacy.uncachedInputTokens.n, 0);
  const output = formatSummary(result);
  assert.match(output, /백엔드\t모델\t종류\t스텝\t미캐시 입력\t캐시 읽기\t캐시 쓰기\t전체 입력/);
  assert.match(output, /codex\tgpt-5\.4\tfirst\t1/);
  assert.match(output, /claude\tsonnet\tfirst\t1/);
  assert.match(output, /legacy\told-log\tfirst\t1\t0 \/ N\/A \/ N\/A \/ N\/A/);
});

test('excludes done, retries, missing observations and invalid timestamps', async () => {
  const result = await summarize(['{', 'null', event(1, 'stdin.observation', 0), action(1, 2, 'done'),
    event(2, 'stdin.observation', 3), event(2, 'stdin.retry', 4), action(2, 5),
    action(3, 6), event(4, 'stdin.observation', 7), action(4, 8, 'click', { attempt: 2 }),
    event(5, 'stdin.observation', 9), action(5, 10, 'click', { ts: 'bad' })]);
  assert.equal(result.malformed, 1);
  assert.equal(result.groups.reuse.steps, 0);
});

test('uses run boundaries, step gaps and since without losing earlier context', async () => {
  const lines = [event(1, 'stdin.preamble', 0), event(1, 'stdin.observation', 0), action(1, 1, 'navigate'),
    event(2, 'stdin.preamble', 2), event(2, 'stdin.observation', 2), action(2, 3),
    event(4, 'stdin.preamble', 4), event(4, 'stdin.observation', 4), action(4, 5),
    event(1, 'stdin.preamble', 6, { runId: 'other' }), event(1, 'stdin.observation', 6, { runId: 'other' }), action(1, 7, 'click', { runId: 'other' })];
  const result = await summarize(lines, { since: Date.UTC(2026, 9, 18, 0, 0, 2) });
  assert.equal(result.groups.first.steps, 1);
  assert.equal(result.causes['previous:navigate (inferred)'], 1);
  assert.equal(result.causes['origin-change/other (unknown)'], 1);
});

test('infers turn limit and calculates nearest-rank p90', async () => {
  const lines = [event(1, 'stdin.preamble', 0)];
  for (let step = 1; step <= REANCHOR_TURN_LIMIT + 1; step++) {
    if (step === REANCHOR_TURN_LIMIT + 1) lines.push(event(step, 'stdin.preamble', step * 2));
    lines.push(event(step, 'stdin.observation', step * 2), action(step, step * 2 + 1));
  }
  assert.equal((await summarize(lines)).causes['turn-limit (inferred)'], 1);
  assert.deepEqual(statistics([0, 10, 20, 30, null, -1]), { n: 4, median: 15, p90: 30, mean: 15 });
});

test('counts rejected retries toward the inferred turn limit', async () => {
  const retried = [event(1, 'stdin.preamble', 0), event(1, 'stdin.observation', 0), event(1, 'rejected', 1), event(1, 'stdin.retry', 1), action(1, 2, 'click', { attempt: 2 })];
  for (let step = 2; step <= REANCHOR_TURN_LIMIT - 1; step++) {
    retried.push(event(step, 'stdin.observation', step * 2), action(step, step * 2 + 1));
  }
  retried.push(event(REANCHOR_TURN_LIMIT, 'stdin.preamble', 30), event(REANCHOR_TURN_LIMIT, 'stdin.observation', 30), action(REANCHOR_TURN_LIMIT, 31));
  const retriedResult = await summarize(retried);
  assert.equal(retriedResult.causes['turn-limit (inferred)'], 1);
  assert.equal(retriedResult.causes['origin-change/other (unknown)'], undefined);

  const failedLines = [event(1, 'stdin.preamble', 0)];
  for (let step = 1; step <= REANCHOR_TURN_LIMIT - 3; step++) {
    failedLines.push(event(step, 'stdin.observation', step * 2), action(step, step * 2 + 1));
  }
  const failedStep = REANCHOR_TURN_LIMIT - 2;
  failedLines.push(
    event(failedStep, 'rejected', failedStep * 2),
    event(failedStep, 'stdin.retry', failedStep * 2),
    event(failedStep, 'rejected', failedStep * 2 + 1),
    event(failedStep, 'stdin.retry', failedStep * 2 + 1),
    event(failedStep, 'rejected', failedStep * 2 + 2),
  );
  failedLines.push(event(REANCHOR_TURN_LIMIT - 1, 'stdin.preamble', 30), event(REANCHOR_TURN_LIMIT - 1, 'stdin.observation', 30), action(REANCHOR_TURN_LIMIT - 1, 31));
  const failedResult = await summarize(failedLines);
  assert.equal(failedResult.causes['turn-limit (inferred)'], 1);
  assert.equal(failedResult.causes['origin-change/other (unknown)'], undefined);
});

test('reports the inclusive 20 second median gap and filtered measurement period', async () => {
  const config = { backend: 'agy', model: 'gemini', effort: 'low', versions: { bridge: 'build-a' } };
  for (const [delay, expected] of [[21, '이상'], [20, '미만']]) {
    const result = await summarize([
      event(2, 'stdin.preamble', 0), event(2, 'stdin.observation', 0), action(2, delay, 'click', config),
      event(3, 'stdin.observation', 30), action(3, 31, 'click', config), action(4, 59, 'done'),
    ]);
    assert.equal(result.medianGapMs, (delay - 1) * 1000);
    assert.deepEqual(result.period, { start: new Date(Date.UTC(2026, 9, 18, 0, 0, delay)).toISOString(), end: '2026-10-18T00:00:31.000Z' });
    assert.ok(formatSummary(result).includes('20초 기준 ' + expected));
  }
});

test('reports insufficient comparison samples and empty periods', async () => {
  const config = { backend: 'agy', model: 'gemini', effort: 'low', versions: { bridge: 'build-a' } };
  const result = await summarize([event(1, 'stdin.observation', 0), action(1, 1, 'click', config)]);
  assert.equal(result.medianGapMs, null);
  assert.ok(formatSummary(result).includes('표본 부족'));
  const empty = await summarize([]);
  assert.equal(empty.period, null);
  assert.ok(formatSummary(empty).includes('UTC): N/A'));
});

test('separates latency verdicts and token reporting for the same model across effort and bridge builds', async () => {
  const lines = [];
  const base = { backend: 'agy', model: 'gemini' };
  for (const [effort, build, delay, tokens] of [
    ['low', 'build-a', 25, 11],
    ['high', 'build-a', 5, 22],
    ['low', 'build-b', 9, undefined],
    ['low', undefined, 29, 44],
  ]) {
    const step = lines.length + 2;
    for (const [offset, duration] of [[0, delay], [1, 1]]) {
      const number = step + offset;
      const requestId = `q-${number}`;
      const start = number * 60;
      const config = { ...base, effort, versions: { bridge: build }, requestId, usageUnit: 'per-turn' };
      const usage = tokens !== undefined && offset === 0 ? { totalTokens: tokens } : undefined;
      lines.push(
        event(number, 'query.start', start, { requestId, data: { phase: 'action' } }),
        ...(offset === 0 ? [event(number, 'stdin.preamble', start, { requestId })] : []),
        event(number, 'stdin.observation', start, { requestId }),
        event(number, 'query.attempt', start + duration, { ...config, usage, data: { revives: 0, success: true } }),
        action(number, start + duration, 'click', { ...config, usage }),
        event(number, 'query.result', start + duration, { requestId, data: { success: true } }),
      );
    }
  }
  const summary = await summarize(lines);
  const output = formatSummary(summary);
  assert.equal(summary.medianGapMs, null);
  assert.deepEqual(output.split('\n').filter((line) => line.includes('20초 기준')).sort(), [
    '[agy / gemini / high / build-a] 재앵커링−재사용 중앙값 차이: 4000.0ms, 20초 기준 미만 (requestId·action 단계 확인).',
    '[agy / gemini / low / build-a] 재앵커링−재사용 중앙값 차이: 24000.0ms, 20초 기준 이상 (requestId·action 단계 확인).',
    '[agy / gemini / low / build-b] 재앵커링−재사용 중앙값 차이: 8000.0ms, 20초 기준 미만 (requestId·action 단계 확인).',
  ]);
  assert.match(output, /\[agy \/ gemini \/ low \/ N\/A\] 재측정 판단 제외: 설정 미확인/);
  assert.match(output, /^agy\tgemini\treanchor\t1\t.*1 \/ 11 \/ 11 \/ 11\t.*\tlow\tbuild-a\t100\.0% \(1\/1\)$/m);
  assert.match(output, /^agy\tgemini\treanchor\t1\t.*\tlow\tbuild-b\t0\.0% \(0\/1\)$/m);

  const runOutput = formatRunUsage(await summarizeRunUsage(lines));
  assert.deepEqual(runOutput.split('\n').filter((line) => line.startsWith('"run" | agy | gemini |')).map((line) => line.split(' | ').slice(3)), [
    ['2', ...Array(6).fill('N/A'), '11 (1/2)', 'low', 'build-a', '50.0% (1/2)'],
    ['2', ...Array(6).fill('N/A'), '22 (1/2)', 'high', 'build-a', '50.0% (1/2)'],
    ['2', ...Array(7).fill('N/A'), 'low', 'build-b', '0.0% (0/2)'],
    ['2', ...Array(6).fill('N/A'), '44 (1/2)', 'low', 'N/A', '50.0% (1/2)'],
  ]);
});

test('does not difference cumulative token counters across bridge builds', async () => {
  const lines = [event(1, 'stdin.preamble', 0)];
  for (const [step, build, totalTokens] of [[1, 'a', 100], [2, 'b', 150], [3, 'b', 190]]) {
    lines.push(event(step, 'stdin.observation', step * 2), action(step, step * 2 + 1, 'click', {
      backend: 'agy', model: 'gemini', effort: 'low', versions: { bridge: build },
      usageUnit: 'cumulative', usage: { totalTokens },
    }));
  }
  const summary = await summarize(lines, { cumulativeUsage: true });
  const reuse = summary.backendGroups.find((group) => group.type === 'reuse');
  assert.equal(reuse.steps, 2);
  assert.equal(reuse.totalTokens.n, 1);
  assert.equal(reuse.totalTokens.median, 40);
});

test('converts cumulative process usage to per-turn values only when requested', async () => {
  const lines = [
    event(1, 'stdin.preamble', 0), event(1, 'stdin.observation', 1), action(1, 2, 'click', { usageUnit: 'cumulative', usage: { thinkingTokens: 100, inputTokens: 1000, cacheReadTokens: 0 } }),
    event(2, 'stdin.observation', 3), action(2, 4, 'click', { usageUnit: 'cumulative', usage: { thinkingTokens: 100, inputTokens: 2500, cacheReadTokens: 800 } }),
    event(3, 'stdin.observation', 5), event(3, 'reasoning', 6, { tokens: 400 }), action(3, 7, 'click', { usageUnit: 'cumulative' }),
    event(4, 'stdin.observation', 8), action(4, 9, 'click', { usageUnit: 'cumulative', usage: { thinkingTokens: 450, inputTokens: 4000, cacheReadTokens: 1200 } }),
    event(5, 'stdin.preamble', 10), event(5, 'stdin.observation', 10), action(5, 11, 'click', { usageUnit: 'cumulative', usage: { thinkingTokens: 30, inputTokens: 900, cacheReadTokens: 0 } }),
  ];
  const perTurn = await summarize(lines);
  assert.equal(perTurn.usageMode, 'per-turn');
  assert.equal(perTurn.unverifiedUsage, true);
  assert.equal(perTurn.groups.reuse.tokens.n, 0);
  assert.equal(perTurn.groups.reuse.inputTokens.n, 0);

  const cumulative = await summarize(lines, { cumulativeUsage: true });
  assert.equal(cumulative.usageMode, 'cumulative');
  assert.equal(cumulative.groups.first.tokens.median, 100);
  assert.equal(cumulative.groups.first.inputTokens.median, 1000);
  assert.equal(cumulative.groups.reuse.steps, 3);
  assert.equal(cumulative.groups.reuse.tokens.n, 3);
  assert.equal(cumulative.groups.reuse.tokens.median, 50);
  assert.equal(cumulative.groups.reuse.inputTokens.n, 1);
  assert.equal(cumulative.groups.reuse.inputTokens.median, 1500);
  assert.equal(cumulative.groups.reuse.cacheReadTokens.median, 800);
  assert.equal(cumulative.groups.reanchor.tokens.median, 30);
  assert.equal(cumulative.groups.reanchor.inputTokens.median, 900);
  assert.ok(formatSummary(cumulative).includes('누적 usage를 턴 증가분으로 환산'));
});

test('cumulative usage fills missing thinking counters from reasoning events', async () => {
  const lines = [
    event(1, 'stdin.preamble', 0),
    event(1, 'stdin.observation', 1),
    event(1, 'reasoning', 2, { tokens: 200 }),
    action(1, 3, 'click', { usageUnit: 'cumulative', usage: { inputTokens: 1000, outputTokens: 100 } }),
    event(2, 'stdin.observation', 4),
    action(2, 5, 'click', { usageUnit: 'cumulative', usage: { inputTokens: 1500, outputTokens: 150, thinkingTokens: 350 } }),
  ];
  const result = await summarize(lines, { cumulativeUsage: true });
  assert.equal(result.groups.first.tokens.median, 200);
  assert.equal(result.groups.reuse.tokens.median, 150);
  assert.equal(result.groups.reuse.inputTokens.median, 500);
});

test('cumulative usage preserves explicit zero thinkingTokens over reasoning events', async () => {
  const lines = [
    event(1, 'stdin.preamble', 0),
    event(1, 'stdin.observation', 1),
    event(1, 'reasoning', 2, { tokens: 200 }),
    action(1, 3, 'click', { usageUnit: 'cumulative', usage: { inputTokens: 1000, outputTokens: 100, thinkingTokens: 0 } }),
    event(2, 'stdin.observation', 4),
    event(2, 'reasoning', 5, { tokens: 300 }),
    action(2, 6, 'click', { usageUnit: 'cumulative', usage: { inputTokens: 1500, outputTokens: 150, thinkingTokens: 50 } }),
  ];
  const result = await summarize(lines, { cumulativeUsage: true });
  assert.equal(result.groups.first.tokens.median, 0);
  assert.equal(result.groups.reuse.tokens.median, 50);
});

test('cumulative usage keeps other counters when thinkingTokens and reasoning are both absent', async () => {
  const lines = [
    event(1, 'stdin.preamble', 0),
    event(1, 'stdin.observation', 1),
    action(1, 2, 'click', { usageUnit: 'cumulative', usage: { inputTokens: 1000, outputTokens: 100, thinkingTokens: 100 } }),
    event(2, 'stdin.observation', 3),
    action(2, 4, 'click', { usageUnit: 'cumulative', usage: { inputTokens: 1500, outputTokens: 150 } }),
    event(3, 'stdin.observation', 5),
    action(3, 6, 'click', { usageUnit: 'cumulative', usage: { inputTokens: 2000, outputTokens: 200, thinkingTokens: 350 } }),
  ];
  const result = await summarize(lines, { cumulativeUsage: true });
  assert.equal(result.groups.reuse.inputTokens.n, 2);
  assert.equal(result.groups.reuse.inputTokens.median, 500);
  assert.equal(result.groups.reuse.tokens.n, 0);
});

test('preserves explicit cumulative usage in support logs and only differences it in cumulative mode', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-cumulative-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'dev.support.jsonl');
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_LOG: file, AGY_BRIDGE_DEV_RAW: '' };
  const write = (step, kind, extra) => devLog({ kind, runId: 'grok-run', step, attempt: 1, backend: 'grok', toConsole: false, ...extra }, '', undefined, env);
  write(1, 'stdin.preamble');
  for (const [step, totalTokens] of [[1, 120], [2, 175]]) {
    write(step, 'stdin.observation');
    write(step, 'action', { data: { action: 'click' }, usageUnit: 'cumulative', usage: { totalTokens } });
  }

  await flushDevLog();
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  const entries = lines.map((line) => JSON.parse(line));
  assert.deepEqual(entries.map((entry) => entry.usageUnit), [undefined, undefined, 'cumulative', undefined, 'cumulative']);

  const perTurn = await summarize(lines);
  assert.equal(perTurn.unverifiedUsage, true);
  assert.ok(perTurn.backendGroups.every((group) => group.totalTokens.n === 0));
  const cumulative = await summarize(lines, { cumulativeUsage: true });
  assert.equal(cumulative.unverifiedUsage, false);
  assert.deepEqual(cumulative.backendGroups.map((group) => group.totalTokens.median), [120, 55]);
});

test('does not difference usage across a retried step or a missing usage record', async () => {
  const lines = [
    event(1, 'stdin.preamble', 0), event(1, 'stdin.observation', 1), action(1, 2, 'click', { usageUnit: 'cumulative', usage: { thinkingTokens: 100, inputTokens: 1000, cacheReadTokens: 0 } }),
    event(2, 'stdin.observation', 3), event(2, 'stdin.retry', 4), action(2, 5, 'click', { attempt: 2, usageUnit: 'cumulative', usage: { thinkingTokens: 300, inputTokens: 3000, cacheReadTokens: 0 } }),
    event(3, 'stdin.observation', 6), action(3, 7, 'click', { usageUnit: 'cumulative', usage: { thinkingTokens: 350, inputTokens: 4000, cacheReadTokens: 0 } }),
  ];
  const result = await summarize(lines, { cumulativeUsage: true });
  assert.equal(result.groups.reuse.steps, 1);
  assert.equal(result.groups.reuse.tokens.n, 0);
  assert.equal(result.groups.reuse.inputTokens.n, 0);
});

test('continues the session turn count into a run that starts with a goal', async () => {
  const turn = (step, runId, seconds, kinds = ['stdin.observation']) => [...kinds.map((kind) => event(step, kind, seconds, { runId, conversationId: 'conv' })), action(step, seconds + 1, 'click', { runId, conversationId: 'conv' })];
  const earlier = (count) => Array.from({ length: count }, (_, index) => turn(index + 1, 'first', index * 2, index === 0 ? ['stdin.preamble', 'stdin.observation'] : undefined)).flat();
  const reused = [...turn(11, 'second', 30, ['stdin.goal', 'stdin.observation']), ...turn(12, 'second', 32, ['stdin.preamble', 'stdin.observation'])];

  const atLimit = await summarize([...earlier(REANCHOR_TURN_LIMIT - 1), ...reused]);
  assert.equal(atLimit.causes['turn-limit (inferred)'], 1);
  assert.equal(atLimit.causes['origin-change/other (unknown)'], undefined);

  const belowLimit = await summarize([...earlier(REANCHOR_TURN_LIMIT - 3), ...reused]);
  assert.equal(belowLimit.causes['turn-limit (inferred)'], undefined);
  assert.equal(belowLimit.causes['origin-change/other (unknown)'], 1);

  const unrelated = await summarize([...earlier(REANCHOR_TURN_LIMIT), ...reused.map((line) => line.replace('stdin.goal', 'stdin.observation'))]);
  assert.equal(unrelated.causes['turn-limit (inferred)'], undefined);
});

test('carries turns only within the same conversation when runs interleave', async () => {
  const turn = (step, runId, conversationId, seconds, kinds = ['stdin.observation']) => [
    ...kinds.map((kind) => event(step, kind, seconds, { runId, conversationId })),
    action(step, seconds + 1, 'click', { runId, conversationId }),
  ];
  const session = (runId, conversationId, count, start) => Array.from({ length: count }, (_, index) => turn(index + 1, runId, conversationId, start + index * 2, index === 0 ? ['stdin.preamble', 'stdin.observation'] : undefined)).flat();
  const reanchoredGoal = (runId, conversationId, seconds) => [
    ...turn(1, runId, conversationId, seconds, ['stdin.goal', 'stdin.observation']),
    ...turn(2, runId, conversationId, seconds + 2, ['stdin.preamble', 'stdin.observation']),
  ];

  const sameConversation = await summarize([...session('a1', 'conv-a', REANCHOR_TURN_LIMIT - 1, 0), ...reanchoredGoal('a2', 'conv-a', 100)]);
  assert.equal(sameConversation.causes['turn-limit (inferred)'], 1);

  const interleaved = await summarize([...session('a1', 'conv-a', 2, 0), ...session('b1', 'conv-b', REANCHOR_TURN_LIMIT - 1, 20), ...reanchoredGoal('a2', 'conv-a', 100)]);
  assert.equal(interleaved.causes['turn-limit (inferred)'], undefined);
  assert.equal(interleaved.causes['origin-change/other (unknown)'], 1);

  const withoutConversation = await summarize([...session('a1', undefined, REANCHOR_TURN_LIMIT - 1, 0), ...reanchoredGoal('a2', undefined, 100)]);
  assert.equal(withoutConversation.causes['turn-limit (inferred)'], undefined);
});

test('dev log moves the file to one previous generation once it passes its byte limit', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-rotate-'));
  const logPath = path.join(dir, 'dev.jsonl');
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_RAW: '1', AGY_BRIDGE_DEV_RAW_LOG: logPath, AGY_BRIDGE_DEV_LOG_MAX_BYTES: '700' };
  resetDevLog();
  if (process.platform === 'win32') {
    setDevLogWindowsRawWriterForTests(async (file, serialized) => {
      if (serialized) fs.appendFileSync(file, serialized);
    });
  }
  try {
    for (let step = 1; step <= 6; step += 1) {
      devLog({ kind: 'action', step, runId: 'run', toConsole: false }, 'x'.repeat(200), undefined, env);
    }
    await flushDevLog();
    assert.ok(fs.existsSync(`${logPath}.1`));
    assert.ok(fs.statSync(logPath).size <= 700);
    assert.ok(fs.statSync(`${logPath}.1`).size <= 700);
    assert.match(fs.readFileSync(logPath, 'utf8'), /"step":6/);
  } finally {
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('support log computes and caches versions only when preparing its first entry', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'support-log-versions-'));
  const file = path.join(dir, 'dev.jsonl');
  const manifest = path.resolve(import.meta.dirname, '..', 'extension', 'manifest.json');
  const statSync = fs.statSync;
  let manifestStats = 0;
  t.mock.method(Date, 'now', () => 0);
  t.mock.method(fs, 'statSync', (name, ...args) => {
    if (name === manifest) manifestStats += 1;
    return statSync(name, ...args);
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const logger = await import('../bridge/core/dev-log.js?test-lazy-versions');
  assert.equal(manifestStats, 0);
  const context = { kind: 'action', toConsole: false };
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_LOG: file };
  logger.devLog(context, '', undefined, { ...env, AGY_BRIDGE_DEV: '0' });
  logger.devLog(context, '', undefined, { AGY_BRIDGE_DEV: '1' });
  assert.equal(manifestStats, 0);

  logger.devLog(context, '', undefined, env);
  assert.equal(manifestStats, 1);
  logger.devLog(context, '', undefined, env);
  await logger.flushDevLog();
  assert.equal(manifestStats, 1);

  const [first, second] = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.match(first.versions.extensionSource, /^[a-f0-9]{12}$/);
  assert.deepEqual(second.versions, first.versions);
});

test('support log remains usable with unavailable revisions and an unsafe kind', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'support-log-missing-versions-'));
  const file = path.join(dir, 'support.jsonl');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import crypto from 'node:crypto';

    const createHash = crypto.createHash;
    crypto.createHash = () => { throw new Error('revision unavailable'); };
    const { devLog, effectiveDevLogFilePath, flushDevLog } = await import(
      ${JSON.stringify(new URL('../bridge/core/dev-log.js', import.meta.url).href)}
    );
    const file = ${JSON.stringify(file)};
    const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_LOG: file };
    devLog({ kind: 'untrusted kind with private content', toConsole: false }, '', undefined, env);
    crypto.createHash = createHash;
    await flushDevLog();
    assert.equal(effectiveDevLogFilePath(env, { warn: false }), file);
    devLog({ kind: 'action', toConsole: false }, '', undefined, env);
    await flushDevLog();
  `], { encoding: 'utf8', timeout: 4000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  const entries = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(entries.map((entry) => entry.kind), ['log', 'action']);
  for (const { versions } of entries) assert.deepEqual(Object.keys(versions).sort(), ['contract', 'node']);
});

test('support log preparation failure does not report a drop on the next drain', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'support-log-prepare-'));
  const file = path.join(dir, 'dev.jsonl');
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_LOG: file };
  const context = { kind: 'action', toConsole: false };
  const warnings = t.mock.method(console, 'warn', () => {});
  resetDevLog();
  t.after(() => {
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const usage = { get incomplete() { throw new Error('invalid usage'); } };
  devLog({ ...context, step: 1, usage }, '', undefined, env);
  assert.match(warnings.mock.calls[0]?.arguments[0] ?? '', /Failed to prepare support log.*invalid usage/);

  devLog({ ...context, step: 2 }, '', undefined, env);
  await flushDevLog();
  const entries = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(entries.map(({ step }) => step), [2]);
  assert.equal(warnings.mock.calls.length, 1);
});

for (const [suffix, code] of [['', 'ENOENT'], ['.1', 'EACCES']]) {
  test(`support log keeps the queued entry when reading dev.jsonl${suffix} fails with ${code}`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'support-log-read-fail-'));
    const file = path.join(dir, 'dev.jsonl');
    const unreadable = `${file}${suffix}`;
    const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_LOG: file };
    resetDevLog();
    t.after(() => {
      resetDevLog();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    fs.writeFileSync(unreadable, ' \n');
    const open = fs.promises.open;
    let failedReads = 0;
    t.mock.method(fs.promises, 'open', async (name, flags, ...args) => {
      if (name !== unreadable || typeof flags !== 'number') return open(name, flags, ...args);
      failedReads += 1;
      if (code === 'ENOENT') fs.unlinkSync(name);
      throw Object.assign(new Error('support log read failed'), { code });
    });
    const warnings = t.mock.method(console, 'warn', () => {});

    devLog({ kind: 'action', step: 1, toConsole: false }, '', undefined, env);
    await flushDevLog();

    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).step, 1);
    assert.equal(failedReads, 1);
    assert.deepEqual(warnings.mock.calls, []);
  });
}

test('support rotations keep trusted files without reopening them and recheck external changes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'support-log-trusted-rotation-'));
  const file = path.join(dir, 'dev.jsonl');
  const rotated = `${file}.1`;
  const separated = path.join(dir, 'dev.support.jsonl');
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_LOG: file, AGY_BRIDGE_DEV_LOG_MAX_BYTES: '1' };
  const open = fs.promises.open;
  const readPaths = [];
  t.mock.method(fs.promises, 'open', (name, flags, ...args) => {
    if ((name === file || name === rotated) && typeof flags === 'number') readPaths.push(name);
    return open(name, flags, ...args);
  });
  resetDevLog();
  t.after(() => {
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const log = async (step) => {
    devLog({ kind: 'action', step, toConsole: false }, '', undefined, env);
    await flushDevLog();
  };

  for (let step = 1; step <= 4; step += 1) await log(step);
  assert.equal(JSON.parse(fs.readFileSync(rotated, 'utf8')).step, 3);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).step, 4);
  assert.deepEqual(readPaths, []);

  const rawLine = '{"kind":"action","text":"legacy-body"}';
  fs.appendFileSync(rotated, rawLine);
  const changed = fs.readFileSync(rotated, 'utf8');
  await log(5);
  assert.equal(fs.readFileSync(rotated, 'utf8'), changed);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).step, 4);
  assert.equal(JSON.parse(fs.readFileSync(separated, 'utf8')).step, 5);
  assert.deepEqual(readPaths, [rotated]);

  const next = path.join(dir, 'external.jsonl');
  fs.writeFileSync(next, `${JSON.stringify({ kind: 'action', step: 2 })}\n`);
  fs.renameSync(next, rotated);
  await log(6);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).step, 6);
  assert.equal(JSON.parse(fs.readFileSync(rotated, 'utf8')).step, 4);
  assert.deepEqual(readPaths, [rotated, rotated]);
});

test('support log drains in order after slow rotation and reports dropped lines', { timeout: 5000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'support-log-queue-'));
  const file = path.join(dir, 'nested', 'dev.jsonl');
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_LOG: file };
  const log = (step, maxBytes, body) => devLog(
    { kind: 'stdin.preamble', step, toConsole: false }, body, undefined,
    { ...env, AGY_BRIDGE_DEV_LOG_MAX_BYTES: maxBytes },
  );
  const unreadBody = { toString() { throw new Error('support logging must not read preamble bodies'); } };
  const rotationStarted = Promise.withResolvers();
  const releaseRotation = Promise.withResolvers();
  const rename = fs.promises.rename;
  const warnings = t.mock.method(console, 'warn', () => {});
  const byteLength = Buffer.byteLength;
  t.mock.method(Buffer, 'byteLength', (value, encoding) => {
    const bytes = byteLength(value, encoding);
    return typeof value === 'string' && value.includes('"kind":"oversized.fixture"')
      ? bytes + 4 * 1024 * 1024
      : bytes;
  });
  t.mock.method(fs.promises, 'rename', async (...args) => {
    rotationStarted.resolve();
    await releaseRotation.promise;
    return rename(...args);
  });
  resetDevLog();
  try {
    const logOversized = () => devLog({ kind: 'oversized.fixture', toConsole: false }, '', undefined, env);
    logOversized();
    assert.equal(warnings.mock.calls[0]?.arguments[0], '[Bridge][dev] Dropped 1 support log line (write queue byte limit)');
    log(0, '100000', unreadBody);
    await flushDevLog();
    log(1, '1', unreadBody);
    await rotationStarted.promise;
    logOversized();
    logOversized();
    for (let step = 2; step <= 1030; step += 1) log(step, '1000000', unreadBody);
    let flushed = false;
    const flush = flushDevLog().then(() => { flushed = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(flushed, false);
    releaseRotation.resolve();
    await flush;

    const entries = (name) => fs.readFileSync(name, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(entries(`${file}.1`).map(({ step }) => step), [0]);
    const current = entries(file);
    assert.deepEqual(current.map(({ step }) => step), Array.from({ length: 1024 }, (_, index) => index + 1));
    assert.ok(current.every((entry) => !('hash' in entry) && !('text' in entry)));
    assert.deepEqual(warnings.mock.calls.slice(1).map(({ arguments: args }) => args[0]), [
      '[Bridge][dev] Dropped 6 support log lines (queue full or write failed)',
      '[Bridge][dev] Dropped 2 support log lines (write queue byte limit)',
    ]);
  } finally {
    releaseRotation.resolve();
    await flushDevLog();
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('dev log keeps the entry when rotation fails', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-rotate-fail-'));
  const logPath = path.join(dir, 'dev.jsonl');
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_RAW: '1', AGY_BRIDGE_DEV_RAW_LOG: logPath, AGY_BRIDGE_DEV_LOG_MAX_BYTES: '1' };
  resetDevLog();
  try {
    devLog({ kind: 'action', toConsole: false }, 'existing', undefined, { ...env, AGY_BRIDGE_DEV_LOG_MAX_BYTES: '10000' });
    await flushDevLog();
    fs.mkdirSync(`${logPath}.1`);
    devLog({ kind: 'action', toConsole: false }, 'retained', undefined, env);
    await flushDevLog();
    assert.match(fs.readFileSync(logPath, 'utf8'), /retained/);
  } finally {
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('dev log forgets the oldest preamble once its cache is full, so a repeat is logged again', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-preamble-'));
  const logPath = path.join(dir, 'dev.jsonl');
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_RAW: '1', AGY_BRIDGE_DEV_RAW_LOG: logPath };
  const lastEntry = () => JSON.parse(fs.readFileSync(logPath, 'utf8').trim().split(String.fromCharCode(10)).at(-1));
  resetDevLog();
  setDevLogWindowsRawWriterForTests(async (file, serialized) => {
    if (serialized) fs.appendFileSync(file, serialized);
  });
  try {
    devLog({ kind: 'stdin.preamble', runId: 'run', toConsole: false }, 'preamble-0', undefined, env);
    for (let index = 1; index <= 500; index += 1) {
      devLog({ kind: 'stdin.preamble', runId: 'run', toConsole: false }, `preamble-${index}`, undefined, env);
      if (index % 16 === 0) await flushDevLog();
    }
    devLog({ kind: 'stdin.preamble', runId: 'run', toConsole: false }, 'preamble-0', undefined, env);
    await flushDevLog();
    assert.equal(lastEntry().text, 'preamble-0');
    devLog({ kind: 'stdin.preamble', runId: 'run', toConsole: false }, 'preamble-500', undefined, env);
    await flushDevLog();
    assert.equal(lastEntry().omitted, true);
  } finally {
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('measure reads the rotated previous log before the current file so a window across rotation is complete', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-measure-'));
  const logPath = path.join(dir, 'dev.jsonl');
  try {
    fs.writeFileSync(logPath, [action(3, 25), event(4, 'stdin.observation', 30), action(4, 33)].join('\n') + '\n');
    assert.deepEqual(await logFiles(logPath), [logPath]);
    fs.writeFileSync(`${logPath}.1`, [event(1, 'stdin.preamble', 0), event(1, 'stdin.observation', 1), action(1, 3), event(2, 'stdin.observation', 10), action(2, 14), event(3, 'stdin.observation', 20)].join('\n') + '\n');
    const files = await logFiles(logPath);
    assert.deepEqual(files, [`${logPath}.1`, logPath]);
    const result = await summarize(logLines(files));
    assert.equal(result.steps, 4);
    assert.equal(result.groups.first.steps, 1);
    assert.equal(result.groups.reuse.steps, 3);
    assert.equal(result.groups.reuse.elapsedMs.median, 4000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('measure skips the rotated log on request so a restarted measurement does not pick up an old generation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-measure-'));
  const logPath = path.join(dir, 'dev.jsonl');
  try {
    fs.writeFileSync(`${logPath}.1`, [event(1, 'stdin.preamble', 0), event(1, 'stdin.observation', 1), action(1, 3)].join('\n') + '\n');
    fs.writeFileSync(logPath, [event(2, 'stdin.observation', 10), action(2, 14)].join('\n') + '\n');
    assert.deepEqual(await logFiles(logPath, { skipRotated: true }), [logPath]);
    const result = await summarize(logLines(await logFiles(logPath, { skipRotated: true })));
    assert.equal(result.steps, 1);
    assert.equal(result.groups.first.steps, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('run usage sums reported attempts by backend and model without filling missing token fields', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-usage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'dev.jsonl');
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_LOG: file };
  const write = (requestId, kind, data, extra = {}) => devLog('fixture', 'PRIVATE_CONTENT', {
    requestId, kind, data, step: 1, runId: 'run', toConsole: false, ...extra,
  }, env);
  const attempt = (requestId, number, revives, tokens, success = true, backend = 'codex', model = 'gpt-5.4', uncachedInputTokens) => write(
    requestId, 'query.attempt', { revives, success },
    {
      attempt: number, backend, model, usageUnit: 'per-turn',
      usage: tokens === null ? null : {
        totalTokens: tokens, totalInputTokens: tokens, inputTokens: tokens,
        cacheWriteTokens: 0, outputTokens: 0, thinkingTokens: 0,
        ...(uncachedInputTokens === undefined ? {} : { uncachedInputTokens }),
      },
    },
  );
  write('plan', 'query.start', { phase: 'plan' });
  attempt('plan', 1, 0, 10, true, 'codex', 'gpt-5.4', 5);
  write('plan', 'query.result', { success: true });
  write('action', 'query.start', { phase: 'action' });
  attempt('action', 1, 0, 20, false);
  attempt('action', 2, 0, null, false);
  await flushDevLog();
  fs.renameSync(file, `${file}.1`);
  attempt('action', 2, 0, null, false);
  attempt('action', 1, 1, 30, false, 'codex', 'gpt-5.4', 15);
  write('action', 'error', undefined, { usage: { totalTokens: 50 }, usageUnit: 'per-turn' });
  write('action', 'error', undefined, { usage: { totalTokens: 50 }, usageUnit: 'per-turn' });
  write('action', 'query.result', { success: false });
  write('correction', 'query.start', { phase: 'correction' });
  attempt('correction', 1, 0, 40, true, 'claude', 'sonnet', 40);
  write('correction', 'query.result', { success: true });
  write('done', 'query.start', { phase: 'action' });
  attempt('done', 1, 0, 50, true, 'codex', 'gpt-5.4', 25);
  write('done', 'query.result', { success: true, done: true });
  write('pending', 'query.start', { phase: 'action' }, { runId: 'other' });
  write('action', 'action.execution', { status: 'executed', code: 'covered' });
  write('action', 'action.execution', { status: 'reobserve', code: 'action_failed' });
  write('correction', 'action.execution', { status: 'executed', code: 'recovered' });
  write('done', 'action.execution', { status: 'executed', code: 'success', batchIndex: 0 });
  write('done', 'action.execution', { status: 'skipped', code: 'stale_document', batchIndex: 1 });
  write('pending', 'action.execution', { status: 'skipped', code: 'needs_confirm' }, { runId: 'other' });

  await flushDevLog();
  const output = execFileSync(process.execPath, [script, file, '--run-usage'], { encoding: 'utf8' });
  assert.match(output, /브리지 done 수락률: 50\.0% \(1\/2\)/);
  assert.match(output, /브라우저 액션: executed\/covered 1건, executed\/recovered 1건, executed\/success 1건, reobserve\/action_failed 1건, skipped\/needs_confirm 1건, skipped\/stale_document 1건/);
  assert.match(output, /패널 최종 상태: 완료 0건, 중지 0건, 상한 0건, 확인 필요 0건, 실패 0건, 미완료 0건, 미확인 2건, 연결 상실 0건/);
  assert.match(output, /^"run" \| 예 \| 미확인 \| N\/A \| N\/A \| 75\.0% \(3\/4\) \| 6 \| 1 \| 1$/m);
  assert.match(output, /^"run" \| codex \| gpt-5\.4 \| 5 \| 110 \(4\/5\) \| 45 \(3\/5\)/m);
  assert.match(output, /^"run" \| codex \| gpt-5\.4 \| action \| unclassified \| 3 \| 0 \| 1 \| 50 \(2\/3\) \| 15 \(1\/3\) \| N\/A \| 0 \(2\/3\) \| 0 \(2\/3\) \| 0 \(2\/3\) \| 50 \(2\/3\) \| N\/A \| [a-f0-9]{12}$/m);
  assert.match(output, /위 전체 합계에 이미 포함된 값입니다/);
  assert.match(output, /^"run" \| claude \| sonnet \| 1 \| 40 \(1\/1\) \| 40 \(1\/1\)/m);
  assert.match(output, /^"other" \| 아니요 \| 미확인 \| N\/A \| N\/A \| 0\.0% \(0\/1\) \| 0 \| 0 \| 1$/m);
  assert.doesNotMatch(output, /PRIVATE_CONTENT/);
});

test('run usage counts only executions tied to queries included by --since', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-execution-since-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'dev.jsonl');
  const execution = (seconds, extra) => event(1, 'action.execution', seconds, {
    requestId: 'current', data: { status: 'executed', code: 'success' }, ...extra,
  });
  fs.writeFileSync(file, [
    event(1, 'query.start', 1, { requestId: 'earlier' }),
    execution(1),
    execution(2),
    event(1, 'query.start', 2, { requestId: 'current' }),
    event(1, 'query.result', 3, { requestId: 'earlier', data: { success: true } }),
    execution(3, { requestId: 'earlier' }),
    execution(3, { runId: undefined }),
    execution(3, { requestId: undefined }),
    execution(3, { runId: 'other' }),
    event(1, 'query.result', 3, { requestId: 'current', data: { success: true } }),
  ].join('\n'));

  const output = execFileSync(process.execPath, [
    script, file, '--run-usage', '--since', '2026-10-18T00:00:02.000Z',
  ], { encoding: 'utf8' });
  assert.match(output, /^브라우저 액션: executed\/success 1건$/m);
  assert.match(output, /^"run" \| 아니요 \| 미확인 \| N\/A \| N\/A \| 100\.0% \(1\/1\) \|/m);
});

for (const [name, middle, tail, expectedMalformed] of [
  ['clean log', '', '', 0],
  ['malformed middle line', '{"text": "MALFORMED_PRIVATE_CONTENT",}', '', 1],
  ['truncated final line', '', '{"kind":"run.end","text":"TRUNCATED_PRIVATE_CONTENT', 1],
  ['multiple malformed lines', '{"text": "MALFORMED_PRIVATE_CONTENT",}', '{"kind":"run.end","text":"TRUNCATED_PRIVATE_CONTENT', 2],
]) {
  test(`run usage reports readable totals for a ${name}`, (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-malformed-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'dev.jsonl');
    const requestId = 'request';
    fs.writeFileSync(file, [
      event(1, 'query.start', 1, { requestId }),
      middle,
      '   ',
      event(1, 'query.attempt', 2, { requestId, usageUnit: 'per-turn', usage: { totalTokens: 17 } }),
      event(1, 'query.result', 3, { requestId, data: { success: true, done: true } }),
      tail,
    ].join('\n'));
    const output = execFileSync(process.execPath, [script, file, '--run-usage'], { encoding: 'utf8' });
    assert.match(output, /브리지 done 수락률: 100\.0% \(1\/1\)/);
    assert.match(output, /^"run" \| N\/A \| N\/A \| 1 \| (?:N\/A \| ){6}17 \(1\/1\) \| N\/A \| N\/A \| 100\.0% \(1\/1\)$/m);
    assert.doesNotMatch(output, /PRIVATE_CONTENT/);
    if (expectedMalformed) {
      assert.match(output, new RegExp(`경고: 잘못된 JSON 줄 ${expectedMalformed}개를 건너뛰었습니다\\..*불완전한 결과입니다`));
      assert.doesNotMatch(output, /--since 이전 기록도/);
    } else {
      assert.doesNotMatch(output, /잘못된 JSON 줄/);
    }
  });
}

test('run usage counts malformed lines across the whole log when --since is set', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-malformed-since-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'dev.jsonl');
  const oldTime = '2026-01-01T00:00:00.000Z';
  const newTime = '2026-01-02T00:00:00.000Z';
  const row = (ts, kind, extra = {}) => JSON.stringify({
    ts, kind, runId: 'run', requestId: ts, step: 1, ...extra,
  });
  fs.writeFileSync(file, [
    row(oldTime, 'query.start'),
    '{"text": "OLD_MALFORMED_PRIVATE_CONTENT",}',
    row(oldTime, 'query.attempt', { usageUnit: 'per-turn', usage: { totalTokens: 99 } }),
    row(oldTime, 'query.result', { data: { success: true, done: true } }),
    row(newTime, 'query.start'),
    row(newTime, 'query.attempt', { usageUnit: 'per-turn', usage: { totalTokens: 17 } }),
    row(newTime, 'query.result', { data: { success: true, done: true } }),
    '{"kind":"run.end","text":"NEW_TRUNCATED_PRIVATE_CONTENT',
  ].join('\n'));
  const output = execFileSync(process.execPath, [script, file, '--run-usage', '--since', '2026-01-01T12:00:00.000Z'], { encoding: 'utf8' });
  assert.match(output, /경고: 잘못된 JSON 줄 2개를 건너뛰었습니다\. 손상된 줄은 시각을 알 수 없어 --since 이전 기록도 건수에 포함될 수 있으며, 완수율과 토큰 합계는 읽을 수 있는 기록만 집계한 불완전한 결과입니다\./);
  assert.match(output, /^"run" \| N\/A \| N\/A \| 1 \| (?:N\/A \| ){6}17 \(1\/1\) \| N\/A \| N\/A \| 100\.0% \(1\/1\)$/m);
  assert.doesNotMatch(output, /PRIVATE_CONTENT/);
});

test('run usage separates failed tokens by backend, model, phase and failure code', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-failed-usage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'dev.jsonl');
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_LOG: file };
  const write = (requestId, kind, data, extra = {}) => devLog('fixture', 'PRIVATE_CONTENT', {
    requestId, kind, data, step: 1, runId: 'run', toConsole: false, ...extra,
  }, env);
  const attempt = (requestId, number, phase, success, errorType, usage) => write(
    requestId, 'query.attempt', {
      revives: 0, success, phase, ...(errorType ? { errorType } : {}),
    },
    { attempt: number, backend: 'codex', model: 'gpt-5.4', usage, usageUnit: 'per-turn' },
  );

  write('recovered', 'query.start', { phase: 'action' });
  attempt('recovered', 1, 'action', false, 'invalid_json', {
    totalTokens: 20, totalInputTokens: 20, uncachedInputTokens: 15, outputTokens: 2, thinkingTokens: 1,
  });
  attempt('recovered', 2, 'action', false, 'action_not_allowed', null);
  attempt('recovered', 3, 'action', true, null, {
    totalTokens: 100, totalInputTokens: 100, uncachedInputTokens: 60, outputTokens: 10, thinkingTokens: 5,
  });
  write('recovered', 'query.result', { success: true });
  write('failed', 'query.start', { phase: 'correction' });
  attempt('failed', 1, 'correction', false, 'action_not_allowed', {
    totalTokens: 7, totalInputTokens: 7, uncachedInputTokens: 7,
  });
  attempt('failed', 2, 'correction', false, 'SECRET_CODE', {
    totalTokens: 5, totalInputTokens: 5,
  });
  write('failed', 'query.result', { success: false });

  await flushDevLog();
  fs.appendFileSync(file, [
    JSON.stringify({
      ts: new Date().toISOString(), runId: 'run', step: 1, attempt: null, kind: 'query.start', requestId: 'legacy', data: { phase: 'plan' },
    }),
    JSON.stringify({
      ts: new Date().toISOString(), runId: 'run', step: 1, attempt: 1, kind: 'query.attempt', requestId: 'legacy',
      backend: 'codex', model: 'gpt-5.4', data: { revives: 0, success: false },
      usage: { totalTokens: 3, totalInputTokens: 3, cacheReadTokens: 1 },
    }),
    JSON.stringify({
      ts: new Date().toISOString(), runId: 'run', step: 1, attempt: null, kind: 'query.result', requestId: 'legacy', data: { success: false },
    }),
  ].join('\n') + '\n');

  const output = execFileSync(process.execPath, [script, file, '--run-usage'], { encoding: 'utf8' });
  assert.match(output, /^"run" \| codex \| gpt-5\.4 \| 5 \| 132 \(4\/5\) \| .* \| N\/A \| [a-f0-9]{12} \| 80\.0% \(4\/5\)$/m);
  assert.match(output, /^"run" \| codex \| gpt-5\.4 \| 1 \| (?:N\/A \| ){9}0\.0% \(0\/1\)$/m);
  assert.match(output, /^"run" \| codex \| gpt-5\.4 \| action \| invalid_json \| 1 \| 1 \| 0 \| 20 \(1\/1\) \| 15 \(1\/1\) \| N\/A \| N\/A \| 2 \(1\/1\) \| 1 \(1\/1\) \| 20 \(1\/1\) \| N\/A \| [a-f0-9]{12}$/m);
  assert.match(output, /^"run" \| codex \| gpt-5\.4 \| action \| action_not_allowed \| 1 \| 1 \| 1 \| N\/A/m);
  assert.match(output, /^"run" \| codex \| gpt-5\.4 \| correction \| action_not_allowed \| 1 \| 0 \| 0 \| 7 \(1\/1\) \| 7 \(1\/1\)/m);
  assert.match(output, /^"run" \| codex \| gpt-5\.4 \| correction \| unclassified \| 1 \| 0 \| 0 \| 5 \(1\/1\)/m);
  assert.match(output, /^"run" \| codex \| gpt-5\.4 \| plan \| unclassified \| 1 \| 0 \| 1 \| N\/A \| N\/A \| N\/A/m);
  assert.match(output, /경고: per-turn 단위가 아닌 시도/);
  assert.doesNotMatch(output, /SECRET_CODE/);
  assert.doesNotMatch(output, /PRIVATE_CONTENT/);
  assert.equal(fs.readFileSync(file, 'utf8').includes('SECRET_CODE'), false);
});

test('run usage reconciles late agy reports with the original paused attempts across rotated logs', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-late-attempt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'dev.jsonl');
  const row = (second, kind, requestId, extra) => ({
    ts: `2026-01-01T12:00:${String(second).padStart(2, '0')}.000Z`,
    runId: 'run', step: 2, kind, requestId, ...extra,
  });
  const usage = (totalTokens) => ({ usage: { totalTokens }, usageUnit: 'per-turn' });
  const attempt = (second, requestId, revives, success, tokens) => row(second, 'query.attempt', requestId, {
    backend: 'agy', model: 'gemini', attempt: 1, data: { revives, success, errorType: 'timeout' },
    ...(tokens === undefined ? { usage: { incomplete: true }, usageUnit: 'per-turn' } : usage(tokens)),
  });
  const late = (second, requestId, revives, tokens, extra) => row(second, 'usage.late', requestId, {
    attempt: 1, data: { revives }, ...usage(tokens), ...extra,
  });
  const write = (path, rows) => fs.writeFileSync(path, rows.map((entry) => JSON.stringify(entry)).join('\n') + '\n');

  const afterEnd = late(9, 'paused', 1, 40);
  write(`${file}.1`, [
    row(1, 'query.start', 'paused', { data: { phase: 'action' } }),
    attempt(2, 'paused', 0, false, 10),
    afterEnd,
    attempt(3, 'paused', 1, false),
    row(4, 'query.result', 'paused', { data: { success: false } }),
    row(5, 'run.end', undefined, { data: { outcome: 'paused_time', steps: 1 } }),
  ]);
  write(file, [
    row(6, 'query.start', 'resumed', { data: { phase: 'action' } }),
    attempt(7, 'resumed', 0, true, 30),
    row(8, 'query.result', 'resumed', { data: { success: true, done: true } }),
    row(8, 'run.end', undefined, { data: { outcome: 'done', steps: 2 } }),
    afterEnd,
    late(10, 'paused', 0, 500),
    late(11, 'paused', 1, 500, { attempt: 2 }),
    late(12, 'paused', 1, 500, { runId: 'other' }),
    late(13, undefined, 1, 500),
  ]);

  const output = execFileSync(process.execPath, [script, file, '--run-usage'], { encoding: 'utf8' });
  assert.match(output, /^"run" \| 예 \| 완료\(done\) \| 2 \| 2026-01-01T12:00:08.000Z \| 50.0% \(1\/2\) \| 3 \| 0 \| 0$/m);
  assert.match(output, /^"run" \| agy \| gemini \| 3 \| (?:N\/A \| ){6}80 \(3\/3\) \| N\/A \| N\/A \| 100\.0% \(3\/3\)$/m);
  assert.match(output, /^"run" \| agy \| gemini \| action \| timeout \| 2 \| 0 \| 0 \| (?:N\/A \| ){6}50 \(2\/2\) \| N\/A \| N\/A$/m);
  assert.match(output, /원래 시도를 찾지 못한 후행 사용량 기록 3건/);
  assert.doesNotMatch(output, /^"other" \|/m);

  const recent = execFileSync(process.execPath, [script, file, '--run-usage', '--since', '2026-01-01T12:00:06Z'], { encoding: 'utf8' });
  assert.match(recent, /^"run" \| agy \| gemini \| 1 \| (?:N\/A \| ){6}30 \(1\/1\) \| N\/A \| N\/A \| 100\.0% \(1\/1\)$/m);
});

test('measures the first action after a 60 second plan approval wait as a reused session', async () => {
  const query = (requestId, kind, seconds, extra = {}) => event(1, kind, seconds, { requestId, ...extra });
  const result = await summarize([
    query('plan', 'query.start', 0, { data: { phase: 'plan' } }),
    query('plan', 'stdin.preamble', 0),
    query('plan', 'stdin.observation', 0),
    query('plan', 'action', 1, { data: { action: 'plan' }, usageUnit: 'per-turn', usage: { thinkingTokens: 900 } }),
    query('plan', 'query.result', 1, { data: { success: true } }),
    query('action', 'query.start', 61, { data: { phase: 'action' } }),
    query('action', 'stdin.observation', 61),
    action(1, 62, 'click', { requestId: 'action', usageUnit: 'per-turn', usage: { thinkingTokens: 10 } }),
    query('action', 'query.result', 62, { data: { success: true } }),
  ]);
  assert.equal(result.steps, 1);
  assert.equal(result.groups.first.steps, 0);
  assert.equal(result.groups.reuse.elapsedMs.median, 1000);
  assert.equal(result.groups.reuse.tokens.median, 10);
  assert.equal(result.freshSteps, 0);
  assert.equal(result.estimatedSteps, 0);
  assert.equal(result.otherQueries.plan, 1);
  assert.equal(result.totalMs, 1000);
  assert.doesNotMatch(formatSummary(result), /PRIVATE_CONTENT|61000|62000/);
});

test('infers legacy untagged prompts only within their active query and labels the CLI sample as estimated', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-plan-latency-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'dev.jsonl');
  const lines = [
    event(1, 'query.start', 0, { requestId: 'plan', data: { phase: 'plan' } }),
    event(1, 'stdin.preamble', 0),
    event(1, 'stdin.observation', 0),
    event(1, 'rejected', 1, { requestId: 'plan' }),
    event(1, 'stdin.retry', 1, { attempt: 2 }),
    action(1, 2, 'plan', { requestId: 'plan', attempt: 2 }),
    event(1, 'query.result', 2, { requestId: 'plan', data: { success: true } }),
    event(1, 'query.start', 62, { requestId: 'action', data: { phase: 'action' } }),
    event(1, 'stdin.observation', 62),
    event(1, 'reasoning', 63, { tokens: 12 }),
    action(1, 63, 'click', { requestId: 'action', usageUnit: 'per-turn' }),
    event(1, 'query.result', 63, { requestId: 'action', data: { success: true } }),
  ];
  fs.writeFileSync(`${file}.1`, lines.slice(0, 8).join('\n') + '\n');
  fs.writeFileSync(file, lines.slice(8).join('\n') + '\n');
  const result = await summarize(logLines(await logFiles(file)));
  assert.equal(result.steps, 1);
  assert.equal(result.groups.reuse.elapsedMs.median, 1000);
  assert.equal(result.groups.reuse.tokens.median, 12);
  assert.equal(result.freshSteps, 0);
  assert.equal(result.estimatedSteps, 1);
  assert.equal(result.otherQueries.plan, 1);
  assert.equal(result.excluded, 0);
  const output = execFileSync(process.execPath, [script, file], { encoding: 'utf8' });
  assert.match(output, /reuse\t1\t1 \/ 1000 \/ 1000 \/ 1000.*추정/);
  assert.match(output, /요청·단계 확인 표본: 0, 추정 표본: 1/);
  assert.doesNotMatch(output, /PRIVATE_CONTENT|62000|63000/);
});

test('does not infer a request for untagged observations when same-step queries overlap', async () => {
  const result = await summarize([
    event(1, 'query.start', 0, { requestId: 'a', data: { phase: 'action' } }),
    event(1, 'query.start', 1, { requestId: 'b', data: { phase: 'action' } }),
    event(1, 'stdin.observation', 2),
    action(1, 3, 'click', { requestId: 'a' }),
    action(1, 4, 'click', { requestId: 'b' }),
  ]);
  assert.equal(result.steps, 0);
  assert.equal(result.excluded, 2);
});

test('keeps plan retries separate from the first action attempt and counts them toward session turns', async () => {
  const query = (requestId, kind, seconds, extra = {}) => event(1, kind, seconds, { requestId, conversationId: 'conv', ...extra });
  const lines = [
    query('plan', 'query.start', 0, { data: { phase: 'plan' } }),
    query('plan', 'stdin.preamble', 0),
    query('plan', 'stdin.observation', 0),
    query('plan', 'query.attempt', 1, { data: { revives: 0, success: false } }),
    query('plan', 'rejected', 1),
    query('plan', 'stdin.retry', 1, { attempt: 2 }),
    query('plan', 'query.attempt', 2, { attempt: 2, data: { revives: 0, success: true } }),
    query('plan', 'action', 2, { attempt: 2, data: { action: 'plan' } }),
    query('action', 'query.start', 62, { data: { phase: 'action' } }),
    query('action', 'stdin.observation', 62),
    action(1, 63, 'click', { requestId: 'action', conversationId: 'conv' }),
  ];
  for (let step = 2; step <= REANCHOR_TURN_LIMIT - 2; step++) {
    const requestId = `action-${step}`;
    lines.push(
      event(step, 'query.start', 63 + step * 2, { requestId, data: { phase: 'action' } }),
      event(step, 'stdin.observation', 63 + step * 2, { requestId }),
      action(step, 64 + step * 2, 'click', { requestId }),
    );
  }
  const step = REANCHOR_TURN_LIMIT - 1;
  lines.push(
    event(step, 'query.start', 90, { requestId: 'reanchor', data: { phase: 'action' } }),
    event(step, 'stdin.preamble', 90, { requestId: 'reanchor' }),
    event(step, 'stdin.observation', 90, { requestId: 'reanchor' }),
    action(step, 91, 'click', { requestId: 'reanchor' }),
  );
  const result = await summarize(lines, { since: Date.UTC(2026, 9, 18, 0, 1, 2) });
  assert.equal(result.steps, REANCHOR_TURN_LIMIT - 1);
  assert.equal(result.excluded, 0);
  assert.equal(result.groups.reuse.elapsedMs.median, 1000);
  assert.equal(result.groups.reanchor.steps, 1);
  assert.equal(result.causes['turn-limit (inferred)'], 1);
});

test('correlates distinct same-step requests and separates correction responses', async () => {
  const result = await summarize([
    event(1, 'query.start', 0, { requestId: 'first', data: { phase: 'action' } }),
    event(1, 'stdin.preamble', 0, { requestId: 'first' }),
    event(1, 'stdin.observation', 0, { requestId: 'first' }),
    action(1, 1, 'navigate', { requestId: 'first' }),
    event(1, 'query.start', 3, { requestId: 'correction', data: { phase: 'correction' } }),
    event(1, 'stdin.observation', 3, { requestId: 'correction' }),
    action(1, 20, 'click', { requestId: 'correction' }),
    event(1, 'query.start', 21, { requestId: 'second', data: { phase: 'action' } }),
    event(1, 'stdin.preamble', 21, { requestId: 'second' }),
    event(1, 'stdin.observation', 21, { requestId: 'second' }),
    action(1, 23, 'click', { requestId: 'second' }),
  ]);
  assert.equal(result.steps, 2);
  assert.equal(result.groups.first.elapsedMs.median, 1000);
  assert.equal(result.groups.reanchor.elapsedMs.median, 2000);
  assert.equal(result.totalMs, 3000);
  assert.equal(result.otherQueries.correction, 1);
  assert.equal(result.estimatedSteps, 0);
});

test('does not pair observations or retry flags across requests sharing a step', async () => {
  const result = await summarize([
    event(1, 'query.start', 0, { requestId: 'retried', data: { phase: 'action' } }),
    event(1, 'stdin.observation', 0, { requestId: 'retried' }),
    event(1, 'query.attempt', 1, { requestId: 'retried', data: { revives: 0, success: false } }),
    action(1, 2, 'click', { requestId: 'retried', attempt: 2 }),
    event(1, 'query.start', 10, { requestId: 'missing', data: { phase: 'action' } }),
    action(1, 11, 'click', { requestId: 'missing' }),
    event(1, 'query.start', 20, { requestId: 'success', data: { phase: 'action' } }),
    event(1, 'stdin.observation', 20, { requestId: 'success' }),
    action(1, 21, 'click', { requestId: 'success' }),
  ]);
  assert.equal(result.steps, 1);
  assert.equal(result.excluded, 2);
  assert.equal(result.groups.reuse.elapsedMs.median, 1000);
});

test('labels legacy and phase-unknown samples as estimates without mixing their comparison with identified actions', async () => {
  const result = await summarize([
    event(1, 'stdin.observation', 0),
    action(1, 30, 'click', { backend: 'agy', model: 'model' }),
    event(1, 'query.start', 40, { requestId: 'precise', data: { phase: 'action' } }),
    event(1, 'stdin.observation', 40, { requestId: 'precise' }),
    action(1, 41, 'click', { requestId: 'precise', backend: 'agy', model: 'model' }),
    event(2, 'stdin.observation', 42, { requestId: 'unknown-phase' }),
    action(2, 50, 'click', { requestId: 'unknown-phase', backend: 'agy', model: 'model' }),
    event(3, 'stdin.observation', 51),
    action(3, 52, 'click', { requestId: 'missing-observation' }),
  ]);
  assert.equal(result.steps, 3);
  assert.equal(result.estimatedSteps, 2);
  assert.equal(result.groups.reuse.estimatedSteps, 2);
  assert.equal(result.measurementGroups.request.reuse.elapsedMs.median, 1000);
  assert.equal(result.measurementGroups.estimated.reuse.elapsedMs.median, 19000);
  assert.equal(result.comparisonMeasurement, 'request');
  assert.equal(result.medianGapMs, null);
  assert.equal(result.backendGroups.filter((group) => group.backend === 'agy').length, 2);
  const output = formatSummary(result);
  assert.match(output, /reuse\t1\t1 \/ 1000 \/ 1000 \/ 1000.*requestId·action 단계 확인/);
  assert.match(output, /reuse\t2\t2 \/ 19000 \/ 30000 \/ 19000.*추정/);
  assert.match(output, /요청·단계 확인 표본: 1, 추정 표본: 2/);
  assert.doesNotMatch(output, /PRIVATE_CONTENT|unknown-phase|missing-observation/);
});

test('uses retried plan usage as the cumulative baseline but excludes it from action token statistics', async () => {
  const result = await summarize([
    event(1, 'query.start', 0, { requestId: 'plan', data: { phase: 'plan' } }),
    event(1, 'stdin.preamble', 0, { requestId: 'plan' }),
    event(1, 'stdin.observation', 0, { requestId: 'plan' }),
    event(1, 'query.attempt', 1, { requestId: 'plan', attempt: 1, data: { revives: 0, success: false } }),
    event(1, 'query.attempt', 2, { requestId: 'plan', attempt: 2, data: { revives: 0, success: true } }),
    action(1, 2, 'plan', { requestId: 'plan', attempt: 2, usageUnit: 'cumulative', usage: { inputTokens: 1000 } }),
    event(1, 'query.result', 2, { requestId: 'plan', data: { success: true } }),
    event(1, 'query.start', 61, { requestId: 'action', data: { phase: 'action' } }),
    event(1, 'stdin.observation', 61, { requestId: 'action' }),
    action(1, 62, 'click', { requestId: 'action', usageUnit: 'cumulative', usage: { inputTokens: 1300 } }),
  ], { cumulativeUsage: true });
  assert.equal(result.steps, 1);
  assert.equal(result.groups.reuse.inputTokens.median, 300);
  assert.equal(result.groups.first.inputTokens.n, 0);
  assert.equal(result.unverifiedUsage, false);
});

test('query accounting events do not change the first-attempt latency table', async () => {
  const legacy = [event(1, 'stdin.observation', 0), action(1, 2)];
  const accounting = event(1, 'query.attempt', 1, { requestId: 'second-query', attempt: 2 });
  const before = await summarize(legacy);
  const after = await summarize([legacy[0], accounting, legacy[1]]);
  assert.equal(after.steps, 1);
  assert.equal(formatSummary(after), formatSummary(before));
});

test('records agy backend in new support logs and keeps legacy lines without backend as N/A', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-agy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'dev.jsonl');
  const env = { AGY_BRIDGE_DEV: '1', AGY_BRIDGE_DEV_LOG: file };
  devLog('fixture', 'PRIVATE_CONTENT', {
    requestId: 'agy-q', kind: 'query.start', data: { phase: 'action' }, step: 1, runId: 'run', toConsole: false,
  }, env);
  devLog('fixture', 'PRIVATE_CONTENT', {
    requestId: 'agy-q', kind: 'query.attempt', data: { revives: 0, success: true },
    step: 1, attempt: 1, runId: 'run', backend: 'agy', model: 'gemini-3-flash',
    usage: { totalTokens: 15, totalInputTokens: 15, inputTokens: 15, cacheWriteTokens: 0, outputTokens: 0, thinkingTokens: 0 },
    usageUnit: 'per-turn',
    toConsole: false,
  }, env);
  devLog('fixture', 'PRIVATE_CONTENT', {
    requestId: 'agy-q', kind: 'query.result', data: { success: true }, step: 1, runId: 'run', toConsole: false,
  }, env);
  await flushDevLog();

  fs.appendFileSync(file, [
    JSON.stringify({ ts: new Date().toISOString(), runId: 'run', step: 2, attempt: null, kind: 'query.start', requestId: 'legacy-q', data: { phase: 'action' } }),
    JSON.stringify({
      ts: new Date().toISOString(), runId: 'run', step: 2, attempt: 1, kind: 'query.attempt', requestId: 'legacy-q',
      model: 'gemini-3-flash', data: { revives: 0, success: true },
      usage: { totalTokens: 25, totalInputTokens: 25, inputTokens: 25, cacheWriteTokens: 0, outputTokens: 0, thinkingTokens: 0 },
    }),
    JSON.stringify({ ts: new Date().toISOString(), runId: 'run', step: 2, attempt: null, kind: 'query.result', requestId: 'legacy-q', data: { success: true } }),
  ].join('\n') + '\n');

  const output = execFileSync(process.execPath, [script, file, '--run-usage'], { encoding: 'utf8' });
  assert.match(output, /^"run" \| agy \| gemini-3-flash \| 1 \| 15 \(1\/1\)/m);
  assert.match(output, /^"run" \| N\/A \| gemini-3-flash \| 1 \| N\/A \| N\/A/m);
  assert.match(output, /경고: per-turn 단위가 아닌 시도/);
  assert.doesNotMatch(output, /PRIVATE_CONTENT/);
});

test('marks mixed cumulative/legacy and per-turn usage sections as unverified while keeping latency stats', async () => {
  const lines = [
    event(1, 'stdin.preamble', 0, { runId: 'legacy-run' }),
    event(1, 'stdin.observation', 1, { runId: 'legacy-run' }),
    action(1, 2, 'click', { runId: 'legacy-run', usageUnit: 'cumulative', usage: { inputTokens: 1000, thinkingTokens: 100 } }),
    event(1, 'stdin.preamble', 10, { runId: 'new-run' }),
    event(1, 'stdin.observation', 11, { runId: 'new-run' }),
    action(1, 13, 'click', { runId: 'new-run', usageUnit: 'per-turn', usage: { inputTokens: 300, thinkingTokens: 30 } }),
  ];

  const perTurn = await summarize(lines);
  assert.equal(perTurn.mixedUsage, true);
  assert.equal(perTurn.unverifiedUsage, true);
  assert.equal(perTurn.groups.first.steps, 2);
  assert.equal(perTurn.groups.first.elapsedMs.n, 2);
  assert.equal(perTurn.groups.first.inputTokens.n, 1);
  assert.equal(perTurn.groups.first.inputTokens.median, 300);
  assert.match(formatSummary(perTurn), /경고: 단위가 불일치하거나 확인되지 않은 구간의 토큰 열은 미확인\(N\/A\)으로 표시했습니다/);

  const cumulative = await summarize(lines, { cumulativeUsage: true });
  assert.equal(cumulative.mixedUsage, true);
  assert.equal(cumulative.unverifiedUsage, true);
  assert.equal(cumulative.groups.first.elapsedMs.n, 2);
  assert.equal(cumulative.groups.first.inputTokens.n, 1);
  assert.equal(cumulative.groups.first.inputTokens.median, 1000);
});

test('does not use a mismatched unit row as the baseline for cumulative differencing', async () => {
  const lines = [
    event(1, 'stdin.preamble', 0),
    event(1, 'stdin.observation', 1),
    action(1, 2, 'click', { usageUnit: 'cumulative', usage: { inputTokens: 1000 } }),
    event(2, 'stdin.observation', 3),
    action(2, 4, 'click', { usageUnit: 'per-turn', usage: { inputTokens: 300 } }),
    event(3, 'stdin.observation', 5),
    action(3, 6, 'click', { usageUnit: 'cumulative', usage: { inputTokens: 1500 } }),
  ];

  const cumulative = await summarize(lines, { cumulativeUsage: true });
  assert.equal(cumulative.mixedUsage, true);
  assert.equal(cumulative.unverifiedUsage, true);
  assert.equal(cumulative.groups.first.inputTokens.n, 1);
  assert.equal(cumulative.groups.first.inputTokens.median, 1000);
  assert.equal(cumulative.groups.reuse.steps, 2);
  assert.equal(cumulative.groups.reuse.inputTokens.n, 0);
});

test('marks single-unit logs as unverified when the selected mode mismatches the recorded unit', async () => {
  const perTurnOnly = [
    event(1, 'stdin.preamble', 0),
    event(1, 'stdin.observation', 1),
    action(1, 2, 'click', { usageUnit: 'per-turn', usage: { inputTokens: 100 } }),
    event(2, 'stdin.observation', 3),
    action(2, 4, 'click', { usageUnit: 'per-turn', usage: { inputTokens: 150 } }),
  ];
  const asCumulative = await summarize(perTurnOnly, { cumulativeUsage: true });
  assert.equal(asCumulative.mixedUsage, false);
  assert.equal(asCumulative.unverifiedUsage, true);
  assert.equal(asCumulative.groups.first.inputTokens.n, 0);
  assert.equal(asCumulative.groups.reuse.inputTokens.n, 0);
  assert.match(formatSummary(asCumulative), /경고: 단위가 불일치하거나 확인되지 않은 구간의 토큰 열은 미확인\(N\/A\)으로 표시했습니다/);

  const cumulativeOnly = [
    event(1, 'stdin.preamble', 0),
    event(1, 'stdin.observation', 1),
    action(1, 2, 'click', { usageUnit: 'cumulative', usage: { inputTokens: 1000 } }),
  ];
  const asPerTurn = await summarize(cumulativeOnly);
  assert.equal(asPerTurn.mixedUsage, false);
  assert.equal(asPerTurn.unverifiedUsage, true);
  assert.equal(asPerTurn.groups.first.inputTokens.n, 0);
  assert.match(formatSummary(asPerTurn), /경고: 단위가 불일치하거나 확인되지 않은 구간의 토큰 열은 미확인\(N\/A\)으로 표시했습니다/);
});

test('marks legacy logs without usageUnit as unverified across rotated files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-unverified-rotated-'));
  const logPath = path.join(dir, 'dev.jsonl');
  try {
    fs.writeFileSync(`${logPath}.1`, [
      event(1, 'stdin.preamble', 0, { runId: 'old' }),
      event(1, 'stdin.observation', 1, { runId: 'old' }),
      action(1, 2, 'click', { runId: 'old', usage: { inputTokens: 1000 } }),
    ].join('\n') + '\n');
    fs.writeFileSync(logPath, [
      event(1, 'stdin.preamble', 10, { runId: 'new' }),
      event(1, 'stdin.observation', 11, { runId: 'new' }),
      action(1, 13, 'click', { runId: 'new', usage: { inputTokens: 300 } }),
    ].join('\n') + '\n');

    const files = await logFiles(logPath);
    const perTurn = await summarize(logLines(files));
    assert.equal(perTurn.unverifiedUsage, true);
    assert.equal(perTurn.groups.first.elapsedMs.n, 2);
    assert.equal(perTurn.groups.first.inputTokens.n, 0);
    assert.match(formatSummary(perTurn), /경고: 단위가 불일치하거나 확인되지 않은 구간의 토큰 열은 미확인\(N\/A\)으로 표시했습니다/);

    const cumulative = await summarize(logLines(files), { cumulativeUsage: true });
    assert.equal(cumulative.unverifiedUsage, true);
    assert.equal(cumulative.groups.first.elapsedMs.n, 2);
    assert.equal(cumulative.groups.first.inputTokens.n, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('records usageUnit in raw dev logs so measure:log summarizes them as per-turn', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-raw-unit-'));
  resetDevLog();
  if (process.platform === 'win32') {
    setDevLogWindowsRawWriterForTests(async (file, serialized) => {
      if (serialized) fs.appendFileSync(file, serialized);
    });
  }
  t.after(() => {
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const supportFile = path.join(dir, 'dev.jsonl');
  const rawFile = path.join(dir, 'dev.raw.jsonl');
  const env = {
    AGY_BRIDGE_DEV: '1',
    AGY_BRIDGE_DEV_RAW: '1',
    AGY_BRIDGE_DEV_LOG: supportFile,
    AGY_BRIDGE_DEV_RAW_LOG: rawFile,
  };
  devLog('agy stdin (preamble)', 'p', { runId: 'raw-run', step: 1, attempt: 1, toConsole: false }, env);
  devLog('agy stdin (observation)', 'o', { runId: 'raw-run', step: 1, attempt: 1, toConsole: false }, env);
  devLog('agy action (step 1, attempt 1)', '', {
    runId: 'raw-run', step: 1, attempt: 1, backend: 'agy', model: 'gemini-3-flash',
    data: { action: 'click' },
    timings: { sessionMs: 10, modelMs: 20 },
    usage: { inputTokens: 250, thinkingTokens: 40, totalTokens: 290 },
    usageUnit: 'per-turn',
    toConsole: false,
  }, env);
  await flushDevLog();

  const rawEntries = fs.readFileSync(rawFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const rawAction = rawEntries.find((entry) => entry.kind === 'action');
  assert.equal(rawAction.usageUnit, 'per-turn');

  const summary = await summarize(logLines([rawFile]));
  assert.equal(summary.unverifiedUsage, false);
  assert.equal(summary.mixedUsage, false);
  assert.equal(summary.groups.first.inputTokens.n, 1);
  assert.equal(summary.groups.first.inputTokens.median, 250);
});

test('warns when an excluded mismatched row resets cumulative differencing for a later included row', async () => {
  const retriedLines = [
    event(1, 'stdin.preamble', 0),
    event(1, 'stdin.observation', 1),
    action(1, 2, 'click', { usageUnit: 'cumulative', usage: { inputTokens: 1000 } }),
    event(2, 'stdin.observation', 3),
    event(2, 'stdin.retry', 4),
    action(2, 5, 'click', { attempt: 2, usageUnit: 'per-turn', usage: { inputTokens: 300 } }),
    event(3, 'stdin.observation', 6),
    action(3, 7, 'click', { usageUnit: 'cumulative', usage: { inputTokens: 1500 } }),
  ];

  const retriedSummary = await summarize(retriedLines, { cumulativeUsage: true });
  assert.equal(retriedSummary.unverifiedUsage, true);
  assert.equal(retriedSummary.groups.first.inputTokens.n, 1);
  assert.equal(retriedSummary.groups.reuse.steps, 1);
  assert.equal(retriedSummary.groups.reuse.inputTokens.n, 0);
  assert.match(formatSummary(retriedSummary), /경고: 단위가 불일치하거나 확인되지 않은 구간의 토큰 열은 미확인\(N\/A\)으로 표시했습니다/);

  const sinceLines = [
    event(1, 'stdin.preamble', 0),
    event(1, 'stdin.observation', 1),
    action(1, 2, 'click', { usageUnit: 'cumulative', usage: { inputTokens: 1000 } }),
    event(2, 'stdin.observation', 3),
    action(2, 4, 'click', { usageUnit: 'per-turn', usage: { inputTokens: 300 } }),
    event(3, 'stdin.observation', 10),
    action(3, 11, 'click', { usageUnit: 'cumulative', usage: { inputTokens: 1500 } }),
  ];

  const sinceSummary = await summarize(sinceLines, { since: Date.UTC(2026, 9, 18, 0, 0, 10), cumulativeUsage: true });
  assert.equal(sinceSummary.unverifiedUsage, true);
  assert.equal(sinceSummary.groups.reuse.steps, 1);
  assert.equal(sinceSummary.groups.reuse.inputTokens.n, 0);
  assert.match(formatSummary(sinceSummary), /경고: 단위가 불일치하거나 확인되지 않은 구간의 토큰 열은 미확인\(N\/A\)으로 표시했습니다/);
});

test('run usage excludes cumulative and unknown-unit attempts and warns about them', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-run-usage-units-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'dev.jsonl');
  const ts = new Date().toISOString();
  const rows = [
    { ts, runId: 'mix-run', step: 1, attempt: null, kind: 'query.start', requestId: 'q1', data: { phase: 'action' } },
    {
      ts, runId: 'mix-run', step: 1, attempt: 1, kind: 'query.attempt', requestId: 'q1',
      backend: 'codex', model: 'gpt-5.4', usageUnit: 'per-turn', data: { revives: 0, success: true },
      usage: { totalInputTokens: 40, totalTokens: 45 },
    },
    { ts, runId: 'mix-run', step: 1, attempt: null, kind: 'query.result', requestId: 'q1', data: { success: true } },
    { ts, runId: 'mix-run', step: 2, attempt: null, kind: 'query.start', requestId: 'q2', data: { phase: 'action' } },
    {
      ts, runId: 'mix-run', step: 2, attempt: 1, kind: 'query.attempt', requestId: 'q2',
      backend: 'codex', model: 'gpt-5.4', usageUnit: 'cumulative', data: { revives: 0, success: true },
      usage: { totalInputTokens: 100, totalTokens: 110 },
    },
    { ts, runId: 'mix-run', step: 2, attempt: null, kind: 'query.result', requestId: 'q2', data: { success: true } },
    { ts, runId: 'mix-run', step: 3, attempt: null, kind: 'query.start', requestId: 'q3', data: { phase: 'action' } },
    {
      ts, runId: 'mix-run', step: 3, attempt: 1, kind: 'query.attempt', requestId: 'q3',
      backend: 'codex', model: 'gpt-5.4', data: { revives: 0, success: false, errorType: 'invalid_json' },
      usage: { totalInputTokens: 200, totalTokens: 220 },
    },
    { ts, runId: 'mix-run', step: 3, attempt: null, kind: 'query.result', requestId: 'q3', data: { success: false } },
  ];
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');

  const output = execFileSync(process.execPath, [script, file, '--run-usage'], { encoding: 'utf8' });
  assert.match(output, /^"mix-run" \| codex \| gpt-5\.4 \| 3 \| 40 \(1\/3\) \| .* \| 45 \(1\/3\) \| N\/A \| N\/A \| 33\.3% \(1\/3\)$/m);
  assert.match(output, /^"mix-run" \| codex \| gpt-5\.4 \| action \| invalid_json \| 1 \| 0 \| 1 \| (?:N\/A \| ){8}N\/A$/m);
  assert.match(output, /경고: per-turn 단위가 아닌 시도\(누적 또는 단위 미확인\)가 포함된 실행이 있어 해당 시도의 토큰은 합계에서 제외했습니다\./);
});

test('selects the bridge-separated support log and its rotation when AGY_BRIDGE_DEV_LOG contains raw entries', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-separated-summary-'));
  resetDevLog();
  t.after(() => {
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const rawPath = path.join(dir, 'dev.log.jsonl');
  const supportPath = path.join(dir, 'dev.log.support.jsonl');
  const secret = 'RAW_LEGACY_SECRET_1751';
  fs.writeFileSync(rawPath, `${JSON.stringify({
    ts: '2026-01-01T00:00:00.000Z',
    runId: 'legacy-raw-run',
    requestId: 'raw-q',
    step: 1,
    attempt: 1,
    kind: 'query.start',
    data: { phase: 'action' },
    text: secret,
  })}\n${JSON.stringify({
    ts: '2026-01-01T00:00:01.000Z',
    runId: 'legacy-raw-run',
    requestId: 'raw-q',
    step: 1,
    attempt: 1,
    kind: 'query.result',
    data: { success: true, done: true },
  })}\n`);
  const env = {
    AGY_BRIDGE_DEV: '1',
    AGY_BRIDGE_DEV_LOG: rawPath,
    AGY_BRIDGE_DEV_LOG_MAX_BYTES: '400',
  };
  devLog('fixture', secret, {
    kind: 'query.start', runId: 'new-support-run', requestId: 'support-q', step: 1, data: { phase: 'action' }, toConsole: false,
  }, env);
  devLog('fixture', secret, {
    kind: 'query.attempt', runId: 'new-support-run', requestId: 'support-q', step: 1, attempt: 1,
    backend: 'codex', model: 'gpt-5.4', data: { revives: 0, success: true },
    usage: { totalInputTokens: 42, totalTokens: 50 }, usageUnit: 'per-turn', toConsole: false,
  }, env);
  devLog('fixture', secret, {
    kind: 'query.result', runId: 'new-support-run', requestId: 'support-q', step: 1, data: { success: true, done: true }, toConsole: false,
  }, env);
  await flushDevLog();

  assert.equal(fs.existsSync(supportPath), true);
  assert.equal(fs.existsSync(`${supportPath}.1`), true);

  const cliEnv = { ...process.env, AGY_BRIDGE_DEV_LOG: rawPath };
  const auto = spawnSync(process.execPath, [script, '--run-usage'], { env: cliEnv, encoding: 'utf8' });
  assert.equal(auto.status, 0, auto.stderr);
  assert.match(auto.stderr, /^안내:/m);
  assert.equal(auto.stdout.split(/\r?\n/)[0], `읽은 파일: ${supportPath}.1, ${supportPath}`);
  assert.doesNotMatch(auto.stdout, /^안내:/m);
  assert.match(auto.stdout, /"new-support-run"/);
  assert.doesNotMatch(auto.stdout, /"legacy-raw-run"/);
  assert.doesNotMatch(auto.stdout, new RegExp(secret));

  const skipped = spawnSync(process.execPath, [script, '--run-usage', '--skip-rotated'], { env: cliEnv, encoding: 'utf8' });
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.match(skipped.stderr, /^안내:/m);
  assert.equal(skipped.stdout.split(/\r?\n/)[0], `읽은 파일: ${supportPath}`);

  const explicit = spawnSync(process.execPath, [script, rawPath, '--run-usage'], { env: cliEnv, encoding: 'utf8' });
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.doesNotMatch(explicit.stderr, /^안내:/m);
  assert.equal(explicit.stdout.split(/\r?\n/)[0], `읽은 파일: ${rawPath}`);
  assert.match(explicit.stdout, /"legacy-raw-run"/);
  assert.doesNotMatch(explicit.stdout, /"new-support-run"/);
});

test('skips a support log whose rotated .1 file contains raw entries', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-separated-rotated-raw-'));
  resetDevLog();
  t.after(() => {
    resetDevLog();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const basePath = path.join(dir, 'dev.support.jsonl');
  const nextPath = path.join(dir, 'dev.support.support.jsonl');
  const secret = 'ROTATED_RAW_SECRET_1751';
  fs.writeFileSync(`${basePath}.1`, `${JSON.stringify({
    ts: '2026-01-01T00:00:00.000Z',
    runId: 'rotated-raw-run',
    requestId: 'raw-q',
    step: 1,
    attempt: 1,
    kind: 'query.start',
    data: { phase: 'action' },
    text: secret,
  })}\n`);
  fs.writeFileSync(basePath, `${JSON.stringify({
    ts: '2026-01-01T00:00:01.000Z',
    runId: 'clean-base-run',
    requestId: 'clean-q',
    step: 1,
    kind: 'query.start',
    data: { phase: 'action' },
  })}\n`);
  const env = {
    AGY_BRIDGE_DEV: '1',
    AGY_BRIDGE_DEV_LOG: basePath,
  };
  devLog('fixture', secret, {
    kind: 'query.start', runId: 'next-clean-run', requestId: 'next-q', step: 1, data: { phase: 'action' }, toConsole: false,
  }, env);
  devLog('fixture', secret, {
    kind: 'query.result', runId: 'next-clean-run', requestId: 'next-q', step: 1, data: { success: true, done: true }, toConsole: false,
  }, env);
  await flushDevLog();

  assert.equal(fs.existsSync(nextPath), true);
  const res = spawnSync(process.execPath, [script, '--run-usage'], {
    env: { ...process.env, AGY_BRIDGE_DEV_LOG: basePath },
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /^안내:/m);
  assert.equal(res.stdout.split(/\r?\n/)[0], `읽은 파일: ${nextPath}`);
  assert.match(res.stdout, /"next-clean-run"/);
  assert.doesNotMatch(res.stdout, /"rotated-raw-run"/);
  assert.doesNotMatch(res.stdout, new RegExp(secret));
});

test('does not fall back to a raw log when the separated support log is missing or exhausted', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-log-separated-missing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rawPath = path.join(dir, 'dev.log.jsonl');
  const rawLine = `${JSON.stringify({
    ts: '2026-01-01T00:00:00.000Z',
    runId: 'legacy-raw-run',
    requestId: 'raw-q',
    step: 1,
    attempt: 1,
    kind: 'query.start',
    data: { phase: 'action' },
    text: 'RAW_ONLY_SECRET_1751',
  })}\n`;
  fs.writeFileSync(rawPath, rawLine);

  const missing = spawnSync(process.execPath, [script, '--run-usage'], {
    env: { ...process.env, AGY_BRIDGE_DEV_LOG: rawPath },
    encoding: 'utf8',
  });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /이전 원문 파일로 대신 집계하지 않습니다/);
  assert.match(missing.stderr, /경로를 직접 지정하세요/);
  assert.doesNotMatch(missing.stdout, /legacy-raw-run/);

  for (const suffix of ['.support.jsonl', '.support.support.jsonl', '.support.support.support.jsonl']) {
    fs.writeFileSync(path.join(dir, `dev.log${suffix}`), rawLine);
  }
  const exhausted = spawnSync(process.execPath, [script, '--run-usage'], {
    env: { ...process.env, AGY_BRIDGE_DEV_LOG: rawPath },
    encoding: 'utf8',
  });
  assert.equal(exhausted.status, 1);
  assert.match(exhausted.stderr, /집계할 지원 로그 파일을 찾지 못했습니다/);
  assert.match(exhausted.stderr, /경로를 직접 지정하세요/);
  assert.doesNotMatch(exhausted.stdout, /legacy-raw-run/);
});
