import { formatObservationLines } from './agent/dom-snapshot.js';
import { publicPageUrl } from './agent/page-tools.js';
import { t } from './i18n.js';
import { searchThreads } from './run-history.js';
import { DEFAULT_EXEC_SCOPE } from './agent/exec-scope.js';
import { normalizeMcpAllowedHosts } from './mcp-policy.js';
import { validateResultSchema } from './agent/result-schema.js';
import { parseShortcutTemplate } from './shortcut-template.js';

export const MCP_TOOL_NAMES = Object.freeze(['list_shortcuts', 'run_shortcut', 'run_goal', 'cancel_run', 'get_run_status', 'get_run_history', 'observe_current_tab']);
export const MCP_RUN_SCOPE = DEFAULT_EXEC_SCOPE;
const TEXT_LIMIT = 4000;
const ELEMENT_LIMIT = 80;
const HISTORY_LIMIT_DEFAULT = 10;
const HISTORY_LIMIT_MAX = 20;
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
  const publish = (run) => onProgress(run.requestId, snapshot(run));
  return {
    reserve(requestId) {
      if (active) return null;
      active = {
        requestId,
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

function clip(text, limit) {
  const value = String(text ?? '');
  if (value.length <= limit) return value;
  const end = /[\uD800-\uDBFF]/.test(value[limit - 1]) ? limit - 1 : limit;
  return `${value.slice(0, end)}…`;
}

export function normalizeShortcutCommand(value) {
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

export function formatShortcutSummary(shortcut, redact) {
  if (!shortcut || typeof shortcut !== 'object' || Array.isArray(shortcut)) return null;
  const command = normalizeShortcutCommand(applyRedact(shortcut.command, redact));
  if (!command || command === '/' || command.length > SHORTCUT_COMMAND_MAX) return null;
  const rawTitle = typeof shortcut.title === 'string' ? shortcut.title.trim() : '';
  const title = clip(applyRedact(rawTitle || command, redact), SHORTCUT_TITLE_MAX) || command;
  const parsed = parseShortcutTemplate(typeof shortcut.prompt === 'string' ? shortcut.prompt : '');
  if (parsed.error) return { command, title, placeholders: null };
  const placeholders = [];
  for (const slot of parsed.slots) {
    const name = clip(applyRedact(slot.name, redact), PLACEHOLDER_NAME_MAX);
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

export function mcpRefusalText(reason) {
  if (reason === 'busy') return t('mcp.refusal.busy');
  if (reason === 'stopped') return t('mcp.refusal.stopped');
  if (reason === 'bridge_offline') return t('mcp.refusal.bridgeOffline');
  if (reason === 'agy_not_ready') return t('mcp.refusal.agyNotReady');
  if (reason === 'no_tab') return t('mcp.refusal.noTab');
  if (reason === 'risky_host_blocked') return t('mcp.refusal.riskyHostBlocked');
  if (reason === 'empty_goal') return t('mcp.refusal.emptyGoal');
  return t('mcp.refusal.default');
}

function historyLimit(value) {
  return Number.isInteger(value) && value >= 1 && value <= HISTORY_LIMIT_MAX ? value : HISTORY_LIMIT_DEFAULT;
}

export function formatHistorySummary(entry) {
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

export function formatHistoryThread(thread) {
  if (!thread) return null;
  const turns = Array.isArray(thread.turns) ? thread.turns : [];
  return {
    id: thread.id || '',
    goal: thread.goal || '',
    scheduled: Boolean(thread.scheduled),
    turns: turns.map((turn) => ({
      goal: turn.goal || '',
      startedAt: Number(turn.startedAt) || 0,
      endedAt: Number(turn.endedAt) || 0,
      outcome: turn.outcome || '',
      label: turn.label || '',
      result: turn.result || '',
      stepCount: Number(turn.stepCount) || 0,
      steps: (Array.isArray(turn.steps) ? turn.steps : []).map((step) => ({
        step: step.step,
        action: step.action || '',
        reason: step.reason || '',
        status: step.status || '',
      })),
    })),
  };
}

export function formatObservation(snapshot) {
  const lines = formatObservationLines(snapshot?.interactiveElements || []).split('\n').filter(Boolean);
  const text = String(snapshot?.visibleText || '');
  const elements = lines.slice(0, ELEMENT_LIMIT).join('\n');
  return {
    url: publicPageUrl(snapshot?.url || ''),
    title: clip(snapshot?.title || '', 300),
    text: clip(text, TEXT_LIMIT),
    elements,
    elementCount: lines.length,
    truncated: lines.length > ELEMENT_LIMIT || text.length > TEXT_LIMIT,
    overflowNote: snapshot?.overflowNote ? clip(snapshot.overflowNote, 500) : '',
    dialog: snapshot?.dialogMessage
      ? { type: snapshot.dialogType || 'alert', message: clip(snapshot.dialogMessage, 500) }
      : null,
  };
}

export function formatRunResult(reply) {
  const metrics = reply?.metrics || {};
  const result = {
    ok: Boolean(reply?.ok),
    text: reply?.text || '',
    steps: Number(metrics.steps) || 0,
    durationMs: Number(metrics.durationMs) || 0,
    totalTokens: Number(metrics.totalTokens) || 0,
  };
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
      return { ok: true, result: formatHistoryThread(thread) };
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
