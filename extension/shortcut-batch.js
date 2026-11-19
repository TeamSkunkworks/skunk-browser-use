import { t } from './i18n.js';
import { resolveShortcutPrompt } from './shortcut-template.js';

export const MAX_BATCH_ROWS = 50;

const BATCH_REFUSAL_KEYS = Object.freeze({
  bridge_offline: 'refuse.bridgeOffline',
  agy_not_ready: 'refuse.agyNotReady',
  no_tab: 'refuse.noTab',
  busy: 'refuse.busy',
});

export function formatBatchRefusalReason(reason) {
  if (!reason || reason === 'stopped') return '';
  const key = BATCH_REFUSAL_KEYS[reason];
  return key ? t(key) : String(reason);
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

export function summarizeBatchOutcome(rows) {
  const list = Array.isArray(rows) ? rows : [];
  if (list.some((row) => row.status === 'stopped' || row.status === 'cancelled')) return 'stopped';
  if (list.some((row) => row.status === 'error')) return 'error';
  if (list.length > 0 && list.every((row) => row.status === 'done')) return 'done';
  return 'error';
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

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (isCancelled()) {
      cancelled = true;
      for (let j = i; j < rows.length; j += 1) {
        const skipped = {
          index: rows[j].index,
          input: rows[j].input,
          status: 'cancelled',
          outcome: 'stopped',
          result: '',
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

    const stopped = outcomeInfo?.outcome === 'stopped' || isCancelled();
    const record = {
      index: row.index,
      input: row.input,
      status: stopped ? 'stopped' : outcomeInfo?.ok ? 'done' : 'error',
      outcome: stopped ? 'stopped' : outcomeInfo?.outcome || (outcomeInfo?.ok ? 'done' : 'error'),
      result: String(outcomeInfo?.text ?? ''),
      threadId: outcomeInfo?.threadId ?? null,
    };
    results.push(record);
    onRowFinish?.(record, i, rows.length);

    if (stopped || outcomeInfo?.abortBatch) {
      cancelled = true;
      for (let j = i + 1; j < rows.length; j += 1) {
        const skipped = {
          index: rows[j].index,
          input: rows[j].input,
          status: 'cancelled',
          outcome: 'stopped',
          result: '',
          threadId: null,
        };
        results.push(skipped);
        onRowFinish?.(skipped, j, rows.length);
      }
      break;
    }
  }

  return { results, cancelled };
}
