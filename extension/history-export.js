import { OUTCOME_LABELS } from './run-history.js';

function block(value) {
  const text = String(value ?? '');
  const runs = text.match(/`+/g) || [];
  const fence = '`'.repeat(Math.max(3, ...runs.map((run) => run.length + 1)));
  return `${fence}\n${text}\n${fence}`;
}

function timestamp(value) {
  return value ? new Date(value).toISOString() : '미기록';
}

function metricTable(rows) {
  const keys = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  const cell = (value) => String(value ?? '—').replaceAll('|', '\\|').replaceAll('\n', '<br>');
  return [
    `| ${keys.join(' | ')} |`,
    `| ${keys.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${keys.map((key) => cell(row[key])).join(' | ')} |`),
  ].join('\n');
}

function turnMarkdown(turn, index, nested = false) {
  const heading = nested ? '#####' : '###';
  const section = `${heading}#`;
  const stepHeading = nested ? section : `${section}#`;
  const lines = [
    `${heading} 턴 ${index + 1}`,
    `${section} 목표`, block(turn.goal),
    `- 시작: ${timestamp(turn.startedAt)}`,
    `- 종료: ${timestamp(turn.endedAt)}`,
    `- 소요 시간: ${turn.durationMs} ms`,
    `- 결과: ${OUTCOME_LABELS[turn.outcome] || turn.outcome}`,
    `- 스텝 수: ${turn.stepCount}`,
    `- 입력값 가림: ${turn.masked ? '예' : '아니요'}`,
    `${section} 답변·오류`, block(turn.result),
  ];
  if (turn.label) lines.push(`${section} 결과 설명`, block(turn.label));
  if (turn.model) lines.push(`${section} 모델`, block(turn.model));
  if (turn.effort) lines.push(`${section} Effort`, block(turn.effort));
  lines.push(`${section} 스텝 (동작·이유·결과)`);
  const steps = turn.steps || [];
  if (turn.stepCount > steps.length) lines.push(`저장된 마지막 ${steps.length}개 스텝만 포함합니다 (전체 ${turn.stepCount}개).`);
  for (const step of steps) {
    lines.push(`${stepHeading} 스텝 ${step.step}`, '동작:', block(step.action), '이유:', block(step.reason), '결과:', block([step.badge, step.status].filter(Boolean).join(' · ')));
  }
  if (turn.metrics) {
    lines.push(`${section} 토큰·시간 지표 (시간 단위: ms)`);
    if (turn.metrics.totals) lines.push('합계:', metricTable([turn.metrics.totals]));
    if (turn.metrics.steps?.length) {
      const rows = turn.metrics.steps.map(({ usage, ...timings }) => ({ ...timings, ...(usage || {}), tokenReported: Boolean(usage) }));
      lines.push('스텝별:', metricTable(rows));
    }
  }
  return lines.join('\n\n');
}

function batchMarkdown(batch) {
  const rows = Array.isArray(batch?.rows) ? batch.rows : [];
  if (!rows.length) return [];
  const lines = [`### 일괄 실행 행 (${batch.totalRows || rows.length}행)`];
  for (const row of rows) {
    const statusLabel = ({ cancelled: '실행 안 함', running: '진행 중', interrupted: '중단됨' })[row.status]
      || OUTCOME_LABELS[row.outcome || row.status] || row.status;
    lines.push(`#### 행 #${row.index}`, block(row.input), `- 결과: ${statusLabel}`);
    if (row.result) lines.push(block(row.result));
    if (row.thread === null) lines.push('저장된 행 기록을 찾을 수 없습니다.');
    if (row.thread) lines.push(...(row.thread.turns || []).map((turn, index) => turnMarkdown(turn, index, true)));
  }
  return lines;
}

export function formatHistoryExport(threads, format) {
  if (format === 'json') return JSON.stringify({ version: 1, threads }, null, 2) + '\n';
  return ['# 대화·실행 기록', ...threads.map((thread, index) => [
    `## 대화 ${index + 1}`,
    '### 목표', block(thread.goal),
    `- 생성: ${timestamp(thread.createdAt)}`,
    `- 갱신: ${timestamp(thread.updatedAt)}`,
    `- 예약 실행: ${thread.scheduled ? '예' : '아니요'}`,
    ...(thread.batch ? batchMarkdown(thread.batch) : []),
    ...(thread.turns || []).map((turn, turnIndex) => turnMarkdown(turn, turnIndex)),
  ].join('\n\n'))].join('\n\n') + '\n';
}
