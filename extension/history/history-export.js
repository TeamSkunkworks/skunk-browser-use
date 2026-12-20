import { t } from '../shared/i18n.js';
import { OUTCOME_LABELS, outcomeLabel } from './run-history.js';
import { LIMIT_OUTCOME } from '../shared/limit-outcomes.js';

const LIMIT_OUTCOMES = new Set(Object.values(LIMIT_OUTCOME));
const normalizeOutcome = (outcome) => LIMIT_OUTCOMES.has(outcome) ? 'paused' : outcome;
const label = (key, params) => t(`history.markdown.${key}`, params);
const yesNo = (value) => label(value ? 'yes' : 'no');
const exportOutcome = (outcome, fallback = outcome) => {
  const normalized = normalizeOutcome(outcome);
  return Object.hasOwn(OUTCOME_LABELS, normalized) ? outcomeLabel(normalized) : fallback;
};

const STEP_BADGE_KEYS = {
  ok: 'diag.state.ok',
  done: 'step.done',
  blocked: 'history.markdown.stepBlocked',
  auto: 'history.markdown.stepAutomatic',
};

const STEP_STATUS_KEYS = {
  success: 'step.done',
  failed: 'step.status.failed',
  interrupted: 'step.status.stopped',
  skipped: 'diag.state.skip',
  '완료': 'step.done',
  '안내 추가': 'action.user_note',
  '토큰 초과': 'step.status.tokens',
  '스텝 초과': 'step.status.steps',
  '시간 초과': 'step.status.time',
  '읽기 한도': 'step.status.read',
  '진전 없음': 'step.status.stall',
  '실패': 'step.status.failed',
  '실패로 종료': 'step.status.aborted',
  '재시도': 'step.retry',
  '확인 필요': 'step.status.confirm',
  '중지됨': 'step.status.stopped',
  '건너뜀': 'diag.state.skip',
  '차단됨': 'history.markdown.stepBlocked',
  '배치 조기 중단': 'history.markdown.stepBatchStopped',
  '자동 실행 성공': 'history.markdown.stepAutoSucceeded',
  '목적지 미확인': 'history.markdown.stepDestinationUnverified',
};

const translateStepValue = (keys, value) => Object.hasOwn(keys, value) ? t(keys[value]) : value;

function block(value) {
  const text = String(value ?? '');
  const runs = text.match(/`+/g) || [];
  const fence = '`'.repeat(Math.max(3, ...runs.map((run) => run.length + 1)));
  return `${fence}\n${text}\n${fence}`;
}

function timestamp(value) {
  return value ? new Date(value).toISOString() : label('notRecorded');
}

function metricTable(rows) {
  const keys = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  const cell = (value) => String(value ?? '—').replaceAll('|', '\\|').replaceAll('\n', '<br>');
  return [
    `| ${keys.map((key) => {
      const messageKey = `history.markdown.metric.${key}`;
      const heading = t(messageKey);
      return heading === messageKey ? key : heading;
    }).join(' | ')} |`,
    `| ${keys.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${keys.map((key) => cell(row[key])).join(' | ')} |`),
  ].join('\n');
}

function schemaValidationLine(turn) {
  if (turn.structured?.ok === false) {
    const reason = typeof turn.structured.reason === 'string'
      ? turn.structured.reason.replace(/\s+/g, ' ').trim()
      : '';
    return `- ${t('turn.schemaValidationFailed')}${reason ? `: ${reason}` : ''}`;
  }
  if (turn.structured?.ok === true) return `- ${label('schemaValidation')}: ${label('schemaValidationPassed')}`;
  if (turn.resultSchema) return `- ${label('schemaValidation')}: ${label('notRecorded')}`;
  return `- ${label('schemaValidation')}: ${label('schemaValidationNone')}`;
}

function turnMarkdown(turn, index, nested = false) {
  const heading = nested ? '#####' : '###';
  const section = `${heading}#`;
  const stepHeading = nested ? section : `${section}#`;
  const lines = [
    `${heading} ${label('turn', { count: index + 1 })}`,
    `${section} ${label('goal')}`, block(turn.goal),
    `- ${label('started')}: ${timestamp(turn.startedAt)}`,
    `- ${label('ended')}: ${timestamp(turn.endedAt)}`,
    `- ${label('duration')}: ${turn.durationMs} ms`,
    `- ${label('result')}: ${exportOutcome(turn.outcome)}`,
    schemaValidationLine(turn),
    `- ${label('stepCount')}: ${turn.stepCount}`,
    `- ${label('masked')}: ${yesNo(turn.masked)}`,
    `${section} ${label('answer')}`, block(turn.result),
  ];
  if (turn.label) lines.push(`${section} ${label('resultDescription')}`, block(turn.label));
  if (turn.model) lines.push(`${section} ${label('model')}`, block(turn.model));
  if (turn.effort) lines.push(`${section} ${label('effort')}`, block(turn.effort));
  lines.push(`${section} ${label('steps')}`);
  const steps = turn.steps || [];
  if (turn.stepCount > steps.length) lines.push(label('truncatedSteps', { saved: steps.length, total: turn.stepCount }));
  for (const step of steps) {
    const result = [translateStepValue(STEP_BADGE_KEYS, step.badge), translateStepValue(STEP_STATUS_KEYS, step.status)];
    lines.push(`${stepHeading} ${label('step', { count: step.step })}`, `${label('action')}:`, block(step.action), `${label('reason')}:`, block(step.reason), `${label('result')}:`, block(result.filter(Boolean).join(' · ')));
  }
  if (turn.metrics) {
    lines.push(`${section} ${label('metrics')}`);
    if (turn.metrics.totals) lines.push(`${label('totals')}:`, metricTable([turn.metrics.totals]));
    if (turn.metrics.steps?.length) {
      const rows = turn.metrics.steps.map(({ usage, ...timings }) => ({ ...timings, ...(usage || {}), tokenReported: yesNo(Boolean(usage)) }));
      lines.push(`${label('perStep')}:`, metricTable(rows));
    }
  }
  return lines.join('\n\n');
}

function batchMarkdown(batch) {
  const rows = Array.isArray(batch?.rows) ? batch.rows : [];
  if (!rows.length) return [];
  const lines = [`### ${label('batchRows', { count: batch.totalRows || rows.length })}`];
  for (const row of rows) {
    const statusLabel = ['cancelled', 'running', 'interrupted'].includes(row.status)
      ? t(`history.batchRow.${row.status}`)
      : exportOutcome(row.outcome || row.status, row.status);
    lines.push(`#### ${label('batchRow', { count: row.index })}`, block(row.input), `- ${label('result')}: ${statusLabel}`);
    if (row.result) lines.push(block(row.result));
    if (row.thread === null) lines.push(label('missingBatchRow'));
    if (row.thread) lines.push(...(row.thread.turns || []).map((turn, index) => turnMarkdown(turn, index, true)));
  }
  return lines;
}

function normalizeTurnForExport(turn) {
  if (!turn || !LIMIT_OUTCOMES.has(turn.outcome)) return turn;
  return { ...turn, outcome: 'paused' };
}

function normalizeThreadForExport(thread) {
  if (!thread) return thread;
  let next = thread;
  if (Array.isArray(thread.turns) && thread.turns.some((turn) => LIMIT_OUTCOMES.has(turn?.outcome))) {
    next = { ...next, turns: thread.turns.map(normalizeTurnForExport) };
  }
  if (thread.batch) {
    const batchOutcomeChanged = LIMIT_OUTCOMES.has(thread.batch.outcome);
    const rows = Array.isArray(thread.batch.rows) ? thread.batch.rows : null;
    const rowsChanged = Boolean(rows?.some((row) => LIMIT_OUTCOMES.has(row?.outcome)
      || row?.thread?.turns?.some((turn) => LIMIT_OUTCOMES.has(turn?.outcome))));
    if (batchOutcomeChanged || rowsChanged) {
      next = {
        ...next,
        batch: {
          ...thread.batch,
          ...(batchOutcomeChanged ? { outcome: 'paused' } : {}),
          ...(rowsChanged ? {
            rows: rows.map((row) => {
              const rowOutcomeChanged = LIMIT_OUTCOMES.has(row?.outcome);
              const nestedThread = row?.thread ? normalizeThreadForExport(row.thread) : row?.thread;
              if (!rowOutcomeChanged && nestedThread === row?.thread) return row;
              return {
                ...row,
                ...(rowOutcomeChanged ? { outcome: 'paused' } : {}),
                ...(nestedThread !== row?.thread ? { thread: nestedThread } : {}),
              };
            }),
          } : {}),
        },
      };
    }
  }
  return next;
}

export function formatHistoryExport(threads, format) {
  const normalizedThreads = (Array.isArray(threads) ? threads : []).map(normalizeThreadForExport);
  if (format === 'json') return JSON.stringify({ version: 1, threads: normalizedThreads }, null, 2) + '\n';
  return [`# ${label('title')}`, ...normalizedThreads.map((thread, index) => [
    `## ${label('thread', { count: index + 1 })}`,
    `### ${label('goal')}`, block(thread.goal),
    `- ${label('created')}: ${timestamp(thread.createdAt)}`,
    `- ${label('updated')}: ${timestamp(thread.updatedAt)}`,
    `- ${label('scheduled')}: ${yesNo(thread.scheduled)}`,
    ...(thread.batch ? batchMarkdown(thread.batch) : []),
    ...(thread.turns || []).map((turn, turnIndex) => turnMarkdown(turn, turnIndex)),
  ].join('\n\n'))].join('\n\n') + '\n';
}
