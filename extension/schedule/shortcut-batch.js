import { t } from '../shared/i18n.js';
import { normalizeLimitOutcome } from '../shared/limit-outcomes.js';
import { resolveShortcutPrompt } from './shortcut-template.js';

export const MAX_BATCH_ROWS = 50;

const BATCH_REFUSAL_KEYS = Object.freeze({
  bridge_offline: 'refuse.bridgeOffline',
  agy_not_ready: 'refuse.agyNotReady',
  no_tab: 'refuse.noTab',
  busy: 'refuse.busy',
});

export function formatBatchRefusalReason(reason, cli = 'agy') {
  if (!reason || reason === 'stopped') return '';
  const key = BATCH_REFUSAL_KEYS[reason];
  return key ? t(key, { cli }) : String(reason);
}

export function parseBatchRows(rawText) {
  return String(rawText ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function prepareBatchRuns({
  template,
  batchSlotName,
  rawRowsText,
  sharedValues = {},
  maxRows = MAX_BATCH_ROWS,
} = {}) {
  const rows = parseBatchRows(rawRowsText);
  if (rows.length === 0) {
    return { ok: false, error: t('slash.batchEmpty') };
  }
  if (rows.length > maxRows) {
    return { ok: false, error: t('slash.batchTooMany', { max: maxRows, count: rows.length }) };
  }
  const prepared = [];
  for (let i = 0; i < rows.length; i += 1) {
    const input = rows[i];
    const resolved = resolveShortcutPrompt(template, { ...sharedValues, [batchSlotName]: input });
    if (!resolved.ok) {
      return { ok: false, error: t('slash.batchRowError', { row: i + 1, error: resolved.error }) };
    }
    prepared.push({ index: i + 1, input, prompt: resolved.text });
  }
  return { ok: true, rows: prepared };
}

export function resolveRowOutcome(reply, savedTurn) {
  if (reply?.ok) return 'done';
  return normalizeLimitOutcome(savedTurn?.outcome || reply?.outcome || 'error');
}

export function summarizeBatchOutcome(rows, stopReason = null) {
  const list = Array.isArray(rows) ? rows : [];
  if (stopReason === 'user') return 'stopped';
  if (stopReason === 'refused' || list.some((row) => row.status === 'not_started')) return 'error';
  if (list.some((row) => row.status === 'stopped' || row.status === 'cancelled')) return 'stopped';
  if (list.some((row) => row.status === 'error')) return 'error';
  if (list.length > 0 && list.every((row) => row.status === 'done')) return 'done';
  return 'error';
}

export function createBatchTabTracker({ onCurrentTabRemoved } = {}) {
  let currentTabId = null;
  return {
    setCurrentTabId(tabId) {
      currentTabId = Number.isInteger(tabId) && tabId > 0 ? tabId : null;
    },
    clearCurrentTabId() {
      currentTabId = null;
    },
    handleTabRemoved(tabId) {
      if (currentTabId === null || tabId !== currentTabId) return false;
      currentTabId = null;
      onCurrentTabRemoved?.();
      return true;
    },
    get currentTabId() {
      return currentTabId;
    },
  };
}

export async function runBatchSequentially({
  rows,
  runRow,
  isCancelled = () => false,
  onRowStart,
  onRowFinish,
}) {
  const results = [];
  let cancelled = false;
  let stopReason = null;

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (isCancelled()) {
      cancelled = true;
      stopReason = 'user';
      for (let j = i; j < rows.length; j += 1) {
        const skipped = {
          index: rows[j].index,
          input: rows[j].input,
          status: 'cancelled',
          outcome: 'stopped',
          result: '',
          stepCount: 0,
          totalTokens: 0,
          hasTokens: false,
          threadId: null,
        };
        results.push(skipped);
        onRowFinish?.(skipped, j, rows.length);
      }
      break;
    }

    onRowStart?.(row, i, rows.length);
    let outcomeInfo;
    try {
      outcomeInfo = await runRow(row, i);
    } catch (err) {
      outcomeInfo = { ok: false, outcome: 'error', text: err?.message || '', threadId: null };
    }

    const rowStopped = outcomeInfo?.outcome === 'stopped';
    const record = {
      index: row.index,
      input: row.input,
      status: rowStopped ? 'stopped' : outcomeInfo?.status ?? (outcomeInfo?.abortBatch ? 'not_started' : outcomeInfo?.ok ? 'done' : 'error'),
      outcome: rowStopped ? 'stopped' : outcomeInfo?.outcome || (outcomeInfo?.ok ? 'done' : 'error'),
      result: String(outcomeInfo?.text ?? ''),
      stepCount: Number(outcomeInfo?.stepCount) || 0,
      totalTokens: Number(outcomeInfo?.totalTokens) || 0,
      totalTokensPartial: Boolean(outcomeInfo?.hasTokens && outcomeInfo.totalTokensPartial),
      hasTokens: Boolean(outcomeInfo?.hasTokens),
      threadId: outcomeInfo?.threadId ?? null,
    };
    results.push(record);
    onRowFinish?.(record, i, rows.length);

    const userStopped = rowStopped || (isCancelled() && i < rows.length - 1);
    const refused = Boolean(outcomeInfo?.abortBatch) && !userStopped;
    if (userStopped || refused) {
      cancelled = true;
      stopReason = userStopped ? 'user' : 'refused';
      for (let j = i + 1; j < rows.length; j += 1) {
        const skipped = {
          index: rows[j].index,
          input: rows[j].input,
          status: 'cancelled',
          outcome: 'stopped',
          result: '',
          stepCount: 0,
          totalTokens: 0,
          hasTokens: false,
          threadId: null,
        };
        results.push(skipped);
        onRowFinish?.(skipped, j, rows.length);
      }
      break;
    }
  }

  return { results, cancelled, stopReason };
}
