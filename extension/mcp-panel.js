import { formatObservationLines } from './agent/dom-snapshot.js';
import { publicPageUrl } from './agent/page-tools.js';
import { t } from './i18n.js';
import { searchThreads } from './run-history.js';
import { DEFAULT_EXEC_SCOPE } from './agent/exec-scope.js';

export const MCP_TOOL_NAMES = Object.freeze(['run_shortcut', 'get_run_history', 'observe_current_tab']);
export const MCP_RUN_SCOPE = DEFAULT_EXEC_SCOPE;
const TEXT_LIMIT = 4000;
const ELEMENT_LIMIT = 80;
const HISTORY_LIMIT_DEFAULT = 10;
const HISTORY_LIMIT_MAX = 20;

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

export function mcpNotice(tool, args = {}) {
  if (tool === 'run_shortcut') return t('mcp.notice.runShortcut', { command: normalizeShortcutCommand(args.command) }).trim();
  if (tool === 'get_run_history') return t('mcp.notice.history');
  if (tool === 'observe_current_tab') return t('mcp.notice.observe');
  return t('mcp.notice.request');
}

export function mcpRefusalText(reason) {
  if (reason === 'busy') return t('mcp.refusal.busy');
  if (reason === 'bridge_offline') return t('mcp.refusal.bridgeOffline');
  if (reason === 'agy_not_ready') return t('mcp.refusal.agyNotReady');
  if (reason === 'no_tab') return t('mcp.refusal.noTab');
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
  return {
    ok: Boolean(reply?.ok),
    text: reply?.text || '',
    steps: Number(metrics.steps) || 0,
    durationMs: Number(metrics.durationMs) || 0,
    totalTokens: Number(metrics.totalTokens) || 0,
  };
}

export async function handleMcpPanelRequest(msg, deps) {
  const tool = msg?.tool;
  const args = msg?.args && typeof msg.args === 'object' && !Array.isArray(msg.args) ? msg.args : {};
  if (!MCP_TOOL_NAMES.includes(tool)) {
    return { ok: false, error: t('mcp.error.toolNotExposed') };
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
  const shortcuts = await deps.getShortcuts();
  const shortcut = resolveShortcut(shortcuts, args.command);
  if (!shortcut?.prompt) {
    deps.notify?.(mcpNotice(tool, args));
    return { ok: false, error: missingShortcutMessage(args.command, shortcuts) };
  }
  return deps.submit(shortcut);
}
