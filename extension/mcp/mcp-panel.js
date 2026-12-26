import { formatObservationLines } from '../agent/snapshot/dom-snapshot.js';
import { clampInt, clipAppendEllipsis, publicPageUrl, textDigest } from '../agent/page-tools.js';
import { t } from '../shared/i18n.js';
import { sanitizeStructuredResult, searchThreads } from '../history/run-history.js';
import { HISTORY_DETAIL_MAX_LENGTH_DEFAULT, HISTORY_DETAIL_MAX_LENGTH_MAX, HISTORY_DETAIL_MAX_LENGTH_MIN, historyLimit } from './mcp-shared.js';
import { normalizeMcpAllowedHosts } from './mcp-policy.js';
import { validateResultSchema } from '../shared/result-schema.js';
import { tokenUsageStatus } from '../agent/run-metrics.js';
import { parseShortcutTemplate } from '../schedule/shortcut-template.js';

export const MCP_TOOL_NAMES = Object.freeze(['list_shortcuts', 'run_shortcut', 'run_goal', 'cancel_run', 'get_run_status', 'get_run_history', 'observe_current_tab']);
const TEXT_LIMIT = 4000;
const ELEMENT_LIMIT = 80;
const SHORTCUT_COMMAND_MAX = 200;
const SHORTCUT_TITLE_MAX = 200;
const PLACEHOLDER_NAME_MAX = 80;
const RUN_STATUSES = new Set(['idle', 'starting', 'running', 'paused', 'completed', 'stopped', 'error']);

export function createMcpRunController({ onProgress = () => {}, onStop = (loop) => loop.stop() } = {}) {
  let active = null;
  const snapshot = (run) => ({
    running: Boolean(run?.running),
    runId: run?.runId || null,
    step: Number.isSafeInteger(run?.step) && run.step >= 0 ? run.step : 0,
    statusText: RUN_STATUSES.has(run?.statusText) ? run.statusText : 'idle',
    startedAt: Number(run?.startedAt) || null,
  });
  const publish = (run) => onProgress(run.requestId, snapshot(run), run.socket);
  return {
    reserve(requestId, socket) {
      if (active) return null;
      active = {
        requestId,
        socket,
        runId: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        step: 0,
        startedAt: Date.now(),
        running: true,
        statusText: 'starting',
        loop: null,
        cancelled: false,
      };
      publish(active);
      return active;
    },
    bind(run, loop) {
      if (active !== run || !run.running) return false;
      run.loop = loop;
      return true;
    },
    progress(run, statusText, step) {
      if (!run || active !== run || !run.running) return;
      if (RUN_STATUSES.has(statusText)) run.statusText = statusText;
      if (Number.isSafeInteger(step) && step >= 0) run.step = step;
      publish(run);
    },
    complete(run, ok) {
      if (active !== run) return;
      run.running = false;
      run.statusText = run.cancelled ? 'stopped' : ok ? 'completed' : 'error';
      if (Number.isSafeInteger(run.loop?.currentStep)) run.step = run.loop.currentStep;
      publish(run);
    },
    release(run) {
      if (active === run) active = null;
    },
    cancel(runId) {
      if (!active?.running || active.loop?.isRunning === false || (runId !== undefined && runId !== active.runId)) return { status: 'not_running' };
      const run = active;
      run.cancelled = true;
      run.running = false;
      run.statusText = 'stopped';
      if (run.loop) onStop(run.loop);
      publish(run);
      return { status: 'stopped', runId: run.runId };
    },
    cancelRequest(requestId) {
      if (typeof requestId !== 'string' || !requestId || active?.requestId !== requestId) return { status: 'not_running' };
      return this.cancel(active.runId);
    },
    getStatus(loop) {
      if (active) {
        if (Number.isSafeInteger(active.loop?.currentStep)) active.step = active.loop.currentStep;
        return snapshot({ ...active, running: active.running && active.loop?.isRunning !== false });
      }
      return loop?.isRunning ? snapshot({
        running: true,
        runId: loop.runId,
        step: loop.currentStep,
        statusText: loop.safeStatus,
        startedAt: loop.runStartedAt,
      }) : snapshot(null);
    },
  };
}

function normalizeShortcutCommand(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  return text.startsWith('/') ? text : `/${text}`;
}

export function resolveShortcut(shortcuts, command) {
  const wanted = normalizeShortcutCommand(command).toLowerCase();
  if (!wanted || wanted === '/') return null;
  const list = Array.isArray(shortcuts) ? shortcuts : [];
  return list.find((item) => String(item?.command || '').toLowerCase() === wanted) || null;
}

export function missingShortcutMessage(command, shortcuts) {
  const wanted = normalizeShortcutCommand(command) || command || '';
  const commands = (Array.isArray(shortcuts) ? shortcuts : [])
    .map((item) => item?.command)
    .filter(Boolean);
  if (!commands.length) return t('mcp.shortcutNotFoundNone', { command: wanted });
  return t('mcp.shortcutNotFound', { command: wanted, commands: commands.join(', ') });
}

function applyRedact(value, redact) {
  const text = typeof value === 'string' ? value : '';
  if (typeof redact !== 'function') return text;
  const redacted = redact(text);
  return typeof redacted === 'string' ? redacted : text;
}

function formatShortcutSummary(shortcut, redact) {
  if (!shortcut || typeof shortcut !== 'object' || Array.isArray(shortcut)) return null;
  const command = normalizeShortcutCommand(applyRedact(shortcut.command, redact));
  if (!command || command === '/' || command.length > SHORTCUT_COMMAND_MAX) return null;
  const rawTitle = typeof shortcut.title === 'string' ? shortcut.title.trim() : '';
  const title = clipAppendEllipsis(applyRedact(rawTitle || command, redact), SHORTCUT_TITLE_MAX) || command;
  const parsed = parseShortcutTemplate(typeof shortcut.prompt === 'string' ? shortcut.prompt : '');
  if (parsed.error) return { command, title, placeholders: null };
  const placeholders = [];
  for (const slot of parsed.slots) {
    const name = clipAppendEllipsis(applyRedact(slot.name, redact), PLACEHOLDER_NAME_MAX);
    if (!name) continue;
    placeholders.push({ name, hasDefault: slot.defaultValue !== null });
  }
  return { command, title, placeholders };
}

export function formatShortcutList(shortcuts, redact) {
  const source = Array.isArray(shortcuts) ? shortcuts : [];
  const listed = [];
  let omitted = 0;
  for (const item of source) {
    const summary = formatShortcutSummary(item, redact);
    if (summary) listed.push(summary);
    else if (item && typeof item === 'object') omitted += 1;
  }
  return { count: listed.length, omitted, shortcuts: listed };
}

export function mcpNotice(tool, args = {}) {
  if (tool === 'list_shortcuts') return t('mcp.notice.shortcuts');
  if (tool === 'run_shortcut') return t('mcp.notice.runShortcut', { command: normalizeShortcutCommand(args.command) }).trim();
  if (tool === 'run_goal') return t('mcp.notice.runGoal');
  if (tool === 'get_run_history') return t('mcp.notice.history');
  if (tool === 'observe_current_tab') return t('mcp.notice.observe');
  return t('mcp.notice.request');
}

export function mcpRefusalText(reason, cli = 'agy') {
  if (reason === 'busy') return t('mcp.refusal.busy');
  if (reason === 'stopped') return t('mcp.refusal.stopped');
  if (reason === 'bridge_offline') return t('mcp.refusal.bridgeOffline');
  if (reason === 'agy_not_ready') return t('mcp.refusal.agyNotReady', { cli });
  if (reason === 'no_tab') return t('mcp.refusal.noTab');
  if (reason === 'risky_host_blocked') return t('mcp.refusal.riskyHostBlocked');
  if (reason === 'empty_goal') return t('mcp.refusal.emptyGoal');
  return t('mcp.refusal.default');
}

function formatHistorySummary(entry) {
  return {
    id: entry?.id || '',
    goal: entry?.goal || '',
    scheduled: Boolean(entry?.scheduled),
    updatedAt: Number(entry?.updatedAt) || 0,
    outcome: entry?.outcome || '',
    label: entry?.label || '',
    turnCount: Number(entry?.turnCount) || 0,
    stepCount: Number(entry?.stepCount) || 0,
    durationMs: Number(entry?.durationMs) || 0,
  };
}

export function formatHistoryList(entries, { query = '', limit } = {}) {
  const matched = searchThreads(Array.isArray(entries) ? entries : [], query);
  return {
    count: matched.length,
    threads: matched.slice(0, historyLimit(limit)).map(formatHistorySummary),
  };
}

function parseHistoryCursor(cursor) {
  if (cursor == null || cursor === '') return { turnIndex: 0, stepIndex: 0, digest: '' };
  const parsed = /^(\d{1,10})\.(\d{1,10})\.([0-9a-f]{8})$/.exec(String(cursor).trim());
  if (!parsed) return null;
  const turnIndex = Number(parsed[1]);
  const stepIndex = Number(parsed[2]);
  if (!Number.isSafeInteger(turnIndex) || !Number.isSafeInteger(stepIndex)) return null;
  return { turnIndex, stepIndex, digest: parsed[3] };
}

function formatStructuredResult(structured) {
  const safe = sanitizeStructuredResult(structured);
  if (!safe) return null;
  if (safe.ok) return { ok: true };
  return {
    ok: false,
    ...(safe.reason ? { reason: clipAppendEllipsis(safe.reason, 240) } : {}),
    ...(safe.errors?.length ? { errors: safe.errors.slice(0, 5).map((error) => clipAppendEllipsis(error, 240)) } : {}),
  };
}

export const HISTORY_JSON_DEPTH = Object.freeze({
  turn: 2,
  batchRow: 3,
  step: 4,
});

function indentedJsonLength(value, depth) {
  const text = JSON.stringify(value, null, 2);
  let newlines = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) newlines += 1;
  }
  return text.length + (newlines + 1) * depth * 2;
}

export function arrayItemJsonDelta(value, depth, isFirst) {
  return indentedJsonLength(value, depth) + (isFirst ? (depth - 1) * 2 + 2 : 2);
}

export function batchPaginationValueLength(pagination) {
  return String(pagination.totalRows).length
    + String(pagination.startRow).length
    + String(pagination.endRow).length
    + String(pagination.returnedRows).length
    + String(pagination.remainingRows).length
    + (pagination.nextCursor === null ? 4 : pagination.nextCursor.length + 2)
    + (pagination.truncated ? 4 : 5)
    + (pagination.clipped ? 4 : 5);
}

export function threadPaginationValueLength(pagination) {
  return String(pagination.totalTurns).length
    + String(pagination.totalSteps).length
    + String(pagination.startTurn).length
    + String(pagination.endTurn).length
    + String(pagination.startStep).length
    + String(pagination.endStep).length
    + String(pagination.returnedSteps).length
    + String(pagination.remainingTurns).length
    + String(pagination.remainingSteps).length
    + (pagination.nextCursor === null ? 4 : pagination.nextCursor.length + 2)
    + (pagination.truncated ? 4 : 5)
    + (pagination.clipped ? 4 : 5);
}

function formatHistoryBatch(thread, cursor, maxLength) {
  const parsed = parseHistoryCursor(cursor);
  if (!parsed || parsed.stepIndex !== 0) return null;
  const startRow = parsed.turnIndex;
  const saved = thread.batch;
  const savedRows = Array.isArray(saved.rows) ? saved.rows : [];
  const totalRows = savedRows.length;
  if (parsed.digest && (startRow === 0 || startRow >= totalRows)) return null;

  const rows = savedRows.map((row) => ({
    index: Number(row?.index) || 0,
    input: row?.input || '',
    status: row?.status || '',
    outcome: row?.outcome || '',
    result: row?.result || '',
    stepCount: Number(row?.stepCount) || 0,
    totalTokens: Number(row?.totalTokens) || 0,
    hasTokens: Boolean(row?.hasTokens),
    threadId: row?.threadId || null,
  }));
  const result = {
    id: thread.id || '',
    goal: thread.goal || '',
    scheduled: Boolean(thread.scheduled),
    batch: {
      command: saved.command || '',
      totalRows: Number(saved.totalRows) || totalRows,
      outcome: saved.outcome || '',
      inProgress: Boolean(saved.inProgress),
      rows,
    },
  };
  const digest = textDigest(JSON.stringify(result));
  if (parsed.digest && parsed.digest !== digest) return null;

  const budget = clampInt(maxLength, HISTORY_DETAIL_MAX_LENGTH_MIN, HISTORY_DETAIL_MAX_LENGTH_MAX, HISTORY_DETAIL_MAX_LENGTH_DEFAULT);
  const pageRows = [];
  result.batch.rows = pageRows;
  const setEndRow = (endRow) => {
    const remainingRows = totalRows - endRow;
    result.pagination = {
      totalRows,
      startRow,
      endRow,
      returnedRows: endRow - startRow,
      remainingRows,
      nextCursor: remainingRows ? `${endRow}.0.${digest}` : null,
      truncated: remainingRows > 0,
      clipped: false,
    };
  };
  const serializedLength = () => JSON.stringify(result, null, 2).length;
  setEndRow(startRow);
  let contentLength = serializedLength() - batchPaginationValueLength(result.pagination);
  for (let index = startRow; index < totalRows; index += 1) {
    const row = rows[index];
    const rowDelta = arrayItemJsonDelta(row, HISTORY_JSON_DEPTH.batchRow, pageRows.length === 0);
    pageRows.push(row);
    setEndRow(index + 1);
    if (contentLength + rowDelta + batchPaginationValueLength(result.pagination) <= budget) {
      contentLength += rowDelta;
      continue;
    }
    if (pageRows.length > 1) {
      pageRows.pop();
      setEndRow(index);
    }
    break;
  }

  let overflow = serializedLength() - budget;
  if (overflow > 0) {
    result.pagination.clipped = true;
    const row = pageRows[0];
    const fields = [[result, 'goal'], [result.batch, 'command'], [result.batch, 'outcome']];
    if (row) {
      fields.unshift([row, 'result'], [row, 'input']);
      fields.push([row, 'status'], [row, 'outcome'], [row, 'threadId']);
    }
    for (const [owner, key] of fields) {
      while (overflow > 0 && owner[key]?.length > 1) {
        owner[key] = clipAppendEllipsis(owner[key], Math.max(0, owner[key].length - overflow - 1));
        overflow = serializedLength() - budget;
      }
      if (overflow <= 0) break;
    }
  }
  return result;
}

export function formatHistoryThread(thread, { cursor, maxLength } = {}) {
  if (!thread) return null;
  if (thread.batch) return formatHistoryBatch(thread, cursor, maxLength);
  const turns = Array.isArray(thread.turns) ? thread.turns : [];
  const normalizedTurns = turns.map((turn) => {
    const structured = formatStructuredResult(turn.structured);
    return {
      goal: turn.goal || '',
      startedAt: Number(turn.startedAt) || 0,
      endedAt: Number(turn.endedAt) || 0,
      outcome: turn.outcome || '',
      label: turn.label || '',
      result: turn.result || '',
      ...(structured ? { structured } : {}),
      hasResultSchema: Boolean(turn.resultSchema),
      stepCount: Number(turn.stepCount) || 0,
      steps: (Array.isArray(turn.steps) ? turn.steps : []).map((step) => ({
        step: step.step,
        action: step.action || '',
        reason: step.reason || '',
        status: step.status || '',
      })),
    };
  });
  const parsed = parseHistoryCursor(cursor);
  if (!parsed) return null;
  const digest = textDigest(JSON.stringify(normalizedTurns));
  if (parsed.digest && parsed.digest !== digest) return null;
  const totalTurns = normalizedTurns.length;
  const stepOffsets = [0];
  for (const turn of normalizedTurns) stepOffsets.push(stepOffsets.at(-1) + turn.steps.length);
  const totalSteps = stepOffsets.at(-1);
  if (parsed.turnIndex > totalTurns) return null;
  if (parsed.turnIndex === totalTurns) {
    if (parsed.stepIndex !== 0) return null;
  } else {
    const startTurn = normalizedTurns[parsed.turnIndex];
    if (parsed.stepIndex > startTurn.steps.length) return null;
    if (parsed.stepIndex === startTurn.steps.length && startTurn.steps.length > 0) return null;
  }
  const budget = clampInt(maxLength, HISTORY_DETAIL_MAX_LENGTH_MIN, HISTORY_DETAIL_MAX_LENGTH_MAX, HISTORY_DETAIL_MAX_LENGTH_DEFAULT);
  const serializedLength = (value) => JSON.stringify(value, null, 2).length;
  const buildPagination = (pageTurns, next) => {
    const startStep = stepOffsets[parsed.turnIndex] + parsed.stepIndex;
    const endStep = next ? stepOffsets[next.turnIndex] + next.stepIndex : totalSteps;
    const endTurn = !pageTurns.length ? parsed.turnIndex : next ? (next.stepIndex > 0 ? next.turnIndex + 1 : next.turnIndex) : totalTurns;
    return {
      totalTurns,
      totalSteps,
      startTurn: parsed.turnIndex,
      endTurn,
      startStep,
      endStep,
      returnedSteps: endStep - startStep,
      remainingTurns: next ? totalTurns - next.turnIndex : 0,
      remainingSteps: totalSteps - endStep,
      nextCursor: next ? `${next.turnIndex}.${next.stepIndex}.${digest}` : null,
      truncated: Boolean(next),
      clipped: false,
    };
  };
  const buildResult = (pageTurns, next) => ({
    id: thread.id || '',
    goal: thread.goal || '',
    scheduled: Boolean(thread.scheduled),
    turns: pageTurns,
    pagination: buildPagination(pageTurns, next),
  });
  const pageTurns = [];
  const initialResult = buildResult(pageTurns, null);
  let contentLength = serializedLength(initialResult) - threadPaginationValueLength(initialResult.pagination);
  let next = null;
  let finished = false;
  for (let turnIndex = parsed.turnIndex; turnIndex < totalTurns && !finished; turnIndex += 1) {
    const turn = normalizedTurns[turnIndex];
    const firstStep = turnIndex === parsed.turnIndex ? parsed.stepIndex : 0;
    const pageTurn = { ...turn, steps: [] };
    const turnDelta = arrayItemJsonDelta(pageTurn, HISTORY_JSON_DEPTH.turn, pageTurns.length === 0);
    pageTurns.push(pageTurn);
    contentLength += turnDelta;
    if (firstStep >= turn.steps.length) {
      const candidateNext = turnIndex + 1 < totalTurns ? { turnIndex: turnIndex + 1, stepIndex: 0 } : null;
      const candidateLength = contentLength + threadPaginationValueLength(buildPagination(pageTurns, candidateNext));
      if (pageTurns.length > 1 && candidateLength > budget) {
        pageTurns.pop();
        contentLength -= turnDelta;
        next = { turnIndex, stepIndex: 0 };
        finished = true;
      } else {
        next = candidateNext;
        finished = !next;
      }
      continue;
    }
    for (let stepIndex = firstStep; stepIndex < turn.steps.length; stepIndex += 1) {
      const step = turn.steps[stepIndex];
      const stepDelta = arrayItemJsonDelta(step, HISTORY_JSON_DEPTH.step, pageTurn.steps.length === 0);
      pageTurn.steps.push(step);
      contentLength += stepDelta;
      const candidateNext = stepIndex + 1 < turn.steps.length
        ? { turnIndex, stepIndex: stepIndex + 1 }
        : turnIndex + 1 < totalTurns ? { turnIndex: turnIndex + 1, stepIndex: 0 } : null;
      if (contentLength + threadPaginationValueLength(buildPagination(pageTurns, candidateNext)) <= budget) {
        next = candidateNext;
        continue;
      }
      pageTurn.steps.pop();
      contentLength -= stepDelta;
      if (pageTurns.length > 1 || pageTurn.steps.length > 0) {
        if (!pageTurn.steps.length) {
          pageTurns.pop();
          contentLength -= turnDelta;
        }
        next = { turnIndex, stepIndex: firstStep + pageTurn.steps.length };
        finished = true;
        break;
      }
      pageTurn.steps.push(step);
      contentLength += stepDelta;
      next = candidateNext;
      finished = true;
      break;
    }
  }
  let result = buildResult(pageTurns, next);
  let currentLength = serializedLength(result);
  while (currentLength > budget) {
    const pageStepCount = pageTurns.reduce((sum, pageTurn) => sum + pageTurn.steps.length, 0);
    if (pageStepCount > 1) {
      const pageTurnIndex = pageTurns.findLastIndex((pageTurn) => pageTurn.steps.length > 0);
      const turnIndex = parsed.turnIndex + pageTurnIndex;
      const firstStep = turnIndex === parsed.turnIndex ? parsed.stepIndex : 0;
      const poppedStepIndex = firstStep + pageTurns[pageTurnIndex].steps.length - 1;
      pageTurns[pageTurnIndex].steps.pop();
      pageTurns.length = pageTurns[pageTurnIndex].steps.length ? pageTurns.length : pageTurnIndex;
      next = { turnIndex, stepIndex: poppedStepIndex };
    } else if (pageStepCount === 0 && pageTurns.length > 1) {
      next = { turnIndex: parsed.turnIndex + pageTurns.length - 1, stepIndex: 0 };
      pageTurns.pop();
    } else {
      break;
    }
    result = buildResult(pageTurns, next);
    currentLength = serializedLength(result);
  }
  let textClipped = false;
  let overflow = currentLength - budget;
  while (overflow > 0) {
    const fields = [[result, 'goal', 2]];
    for (const pageTurn of result.turns) {
      fields.push([pageTurn, 'result', 0], [pageTurn, 'goal', 1]);
      if (pageTurn.structured?.reason) fields.push([pageTurn.structured, 'reason', 0]);
      pageTurn.structured?.errors?.forEach((error, index) => fields.push([pageTurn.structured.errors, index, 0]));
      for (const step of pageTurn.steps) fields.push([step, 'reason', 3], [step, 'action', 4]);
    }
    const target = fields
      .filter(([owner, key]) => String(owner[key] || '').length > 1)
      .sort((a, b) => a[2] - b[2] || String(b[0][b[1]]).length - String(a[0][a[1]]).length)[0];
    if (!target) break;
    const [owner, key] = target;
    const value = String(owner[key]);
    owner[key] = clipAppendEllipsis(value, Math.max(0, value.length - overflow - 1));
    textClipped = true;
    overflow = serializedLength(result) - budget;
  }
  result.pagination.clipped = textClipped;
  return result;
}

export function formatObservation(snapshot) {
  const lines = formatObservationLines(snapshot?.interactiveElements || []).split('\n').filter(Boolean);
  const text = String(snapshot?.visibleText || '');
  const elements = lines.slice(0, ELEMENT_LIMIT).join('\n');
  const unreadFrameCount = Array.isArray(snapshot?.unreadFrames) ? snapshot.unreadFrames.filter(Boolean).length : 0;
  const observationIncomplete = Boolean(snapshot?.observationIncomplete) || unreadFrameCount > 0;
  const captchas = Array.isArray(snapshot?.captchas)
    ? snapshot.captchas
      .filter((entry) => entry && typeof entry === 'object' && typeof entry.kind === 'string' && entry.kind)
      .map((entry) => {
        const refs = Array.isArray(entry.refs)
          ? entry.refs.map(Number).filter((ref) => Number.isInteger(ref) && ref > 0)
          : [];
        const ref = Number.isInteger(Number(entry.ref)) && Number(entry.ref) > 0 ? Number(entry.ref) : (refs[0] ?? null);
        return {
          kind: entry.kind,
          state: typeof entry.state === 'string' ? entry.state : 'unknown',
          hasToken: Boolean(entry.hasToken),
          ref,
          refs,
          ...(entry.submitTrigger ? { submitTrigger: true } : {}),
        };
      })
    : [];
  return {
    url: publicPageUrl(snapshot?.url || ''),
    title: clipAppendEllipsis(snapshot?.title || '', 300),
    text: clipAppendEllipsis(text, TEXT_LIMIT),
    elements,
    elementCount: lines.length,
    truncated: lines.length > ELEMENT_LIMIT || text.length > TEXT_LIMIT,
    observationIncomplete,
    unreadFrameCount,
    overflowNote: snapshot?.overflowNote ? clipAppendEllipsis(snapshot.overflowNote, 500) : '',
    dialog: snapshot?.dialogMessage
      ? { type: snapshot.dialogType || 'alert', message: clipAppendEllipsis(snapshot.dialogMessage, 500) }
      : null,
    captchas,
  };
}

function runResultText(value) {
  if (typeof value === 'string') return value;
  if (!value) return '';
  try {
    return JSON.stringify(value) || '';
  } catch {
    return '';
  }
}

export function formatRunResult(reply) {
  const metrics = reply?.metrics || {};
  const ok = Boolean(reply?.ok);
  const result = {
    ok,
    outcome: typeof reply?.outcome === 'string' && reply.outcome ? reply.outcome : ok ? 'done' : 'error',
    text: runResultText(reply?.text),
    steps: Number(metrics.steps) || 0,
    durationMs: Number(metrics.durationMs) || 0,
    totalTokens: Number(metrics.totalTokens) || 0,
    tokenUsageStatus: tokenUsageStatus(metrics),
    tokenReports: Number(metrics.tokenReports) || 0,
    tokenTotalReports: Number.isFinite(metrics.tokenTotalReports) ? metrics.tokenTotalReports : 0,
  };
  if (reply?.agent) {
    result.backend = reply.agent.backend;
    result.model = reply.agent.model ?? 'default';
    result.effort = reply.agent.effort ?? 'default';
  }
  if (Number.isSafeInteger(metrics.retries)) result.retries = metrics.retries;
  if (Number.isFinite(metrics.queryMs)) result.queryMs = metrics.queryMs;
  if (reply?.structured !== undefined) {
    result.structured = reply.structured;
  }
  if (reply?.notice) {
    result.notice = reply.notice;
  }
  return result;
}

export async function handleMcpPanelRequest(msg, deps) {
  const tool = msg?.tool;
  const args = msg?.args && typeof msg.args === 'object' && !Array.isArray(msg.args) ? msg.args : {};
  if (!MCP_TOOL_NAMES.includes(tool)) {
    return { ok: false, error: t('mcp.error.toolNotExposed') };
  }
  if (tool === 'get_run_status') return { ok: true, result: deps.getRunStatus() };
  if (tool === 'cancel_run') {
    if (args.runId !== undefined && (typeof args.runId !== 'string' || !args.runId.trim() || args.runId.length > 100)) {
      return { ok: false, error: t('mcp.error.invalidRunId') };
    }
    return { ok: true, result: deps.cancelRun(args.runId) };
  }
  if (tool === 'run_goal') {
    if (typeof args.goal !== 'string' || !args.goal.trim() || args.goal.length > 500) return { ok: false, error: t('mcp.error.invalidGoal') };
    for (const key of ['maxSteps', 'maxTokens']) {
      if (args[key] !== undefined && (!Number.isSafeInteger(args[key]) || args[key] <= 0)) return { ok: false, error: t('mcp.error.invalidBudget', { key }) };
    }
    let resultSchema;
    if (args.resultSchema !== undefined) {
      const checked = validateResultSchema(args.resultSchema);
      if (!checked.ok) return { ok: false, error: checked.error };
      resultSchema = checked.schema;
    }
    try {
      const allowedHosts = normalizeMcpAllowedHosts(args.allowedHosts);
      return deps.submitGoal({
        ...args,
        goal: args.goal.trim(),
        allowedHosts,
        ...(resultSchema ? { resultSchema } : {}),
      });
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }
  if (tool === 'get_run_history') {
    deps.notify?.(mcpNotice(tool, args));
    if (args.threadId) {
      const thread = await deps.getThread(args.threadId);
      if (!thread) return { ok: false, error: t('mcp.error.threadNotFound') };
      const result = formatHistoryThread(thread, args);
      if (!result) return { ok: false, error: t('mcp.error.invalidHistoryCursor') };
      return { ok: true, result };
    }
    const entries = await deps.listHistory();
    return { ok: true, result: formatHistoryList(entries, args) };
  }
  if (tool === 'observe_current_tab') {
    deps.notify?.(mcpNotice(tool, args));
    const release = deps.tryLock?.();
    if (!release) return { ok: false, error: t('mcp.refusal.busy') };
    try {
      const snapshot = await deps.observeTab();
      if (!snapshot) return { ok: false, error: t('mcp.refusal.noTab') };
      return { ok: true, result: formatObservation(snapshot) };
    } finally {
      release();
    }
  }
  if (tool === 'list_shortcuts') {
    deps.notify?.(mcpNotice(tool, args));
    const shortcuts = await deps.getShortcuts();
    return { ok: true, result: formatShortcutList(shortcuts, deps.redact) };
  }
  const shortcuts = await deps.getShortcuts();
  const shortcut = resolveShortcut(shortcuts, args.command);
  if (!shortcut?.prompt) {
    deps.notify?.(mcpNotice(tool, args));
    return { ok: false, error: missingShortcutMessage(args.command, shortcuts) };
  }
  return deps.submit(shortcut);
}
