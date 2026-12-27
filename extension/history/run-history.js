import { clipSnippet, clipText, publicPageUrl } from '../agent/page-tools.js';
import { getLocale, t } from '../shared/i18n.js';
import { summarizeBatchOutcome } from '../schedule/shortcut-batch.js';
import { normalizeReplayPath } from '../agent/replay.js';
import { tokenUsageStatus } from '../agent/run-metrics.js';
import { normalizeLimitOutcome } from '../shared/limit-outcomes.js';

export const LEGACY_HISTORY_KEY = 'runHistory';
export const HISTORY_INDEX_KEY = 'runHistoryIndex';
export const HISTORY_INDEX_VERSION_KEY = 'runHistoryIndexVersion';
export const HISTORY_INDEX_VERSION = 9;
export const threadStorageKey = (id) => `runHistory:${id}`;
export const HISTORY_SETTING_KEYS = ['historyEnabled', 'historyMaskInputs', 'historyMaxEntries', 'historyMaxDays'];
const DEFAULT_HISTORY_SETTINGS = Object.freeze({ enabled: true, maskInputs: true, maxEntries: 100, maxDays: 30 });
export const MASKED_INPUT = '•••';
export const OUTCOME_LABELS = Object.freeze({ done: '성공', incomplete: '미완료', error: '실패', stopped: '중지', paused: '상한 도달', needs_confirm: '확인 필요' });
export const outcomeLabel = (outcome) => {
  const normalized = normalizeLimitOutcome(outcome);
  return t(`outcome.${normalized in OUTCOME_LABELS ? normalized : 'error'}`);
};

export const MAX_ENTRIES_CAP = 1000;
export const MAX_DAYS_CAP = 3650;
export const TOTAL_THREADS_CAP_MULTIPLIER = 2;
const DAY_MS = 86400000;
const MIN_SCRUB_LENGTH = 3;
const LIMITS = Object.freeze({ goal: 500, result: 4000, action: 300, reason: 600, steps: 100, turns: 20 });
export const GOAL_CHAR_LIMIT = LIMITS.goal;
const INPUT_ACTIONS = new Set(['type', 'form_input', 'dialog']);
const INPUT_ACTION_PATTERN = /^(\S+)((?:\s+\[Ref [^\]]+\])?)\s+"([\s\S]*)"((?:\s+\S+)*)$/;
const URL_IN_TEXT_PATTERN = /\b[a-z][a-z\d+.-]*:\/\/[^\s"'`<>]*/gi;
const NAVIGATE_ACTION_PATTERN = /^(navigate|new_tab) (\S+)/;
const MIGRATE_BATCH = 10;
const SEARCH_TURN_CHARS = 60;
const SEARCH_RESULT_CHARS = 80;
const MAX_INDEX_DOMAINS = 8;
const BATCH_LOCK_PREFIX = 'agy-run-history-batch:';
const localActiveBatches = new Set();

let sharedWriteChain = Promise.resolve();
let sharedMetricsUpdateChain = Promise.resolve();

function boundedInt(value, fallback, cap) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? Math.min(n, cap) : fallback;
}

function sum(items, pick) {
  return items.reduce((total, item) => total + (Number(pick(item)) || 0), 0);
}

function isQuotaError(err) {
  return /quota/i.test(String(err?.message));
}

export function normalizeHistorySettings(stored = {}) {
  return {
    enabled: stored.historyEnabled !== false,
    maskInputs: stored.historyMaskInputs !== false,
    maxEntries: boundedInt(stored.historyMaxEntries, DEFAULT_HISTORY_SETTINGS.maxEntries, MAX_ENTRIES_CAP),
    maxDays: boundedInt(stored.historyMaxDays, DEFAULT_HISTORY_SETTINGS.maxDays, MAX_DAYS_CAP),
  };
}

export function createHistoryEnabledTracker() {
  let observedEnabled;
  let observedSeq = 0;
  return {
    get observedSeq() {
      return observedSeq;
    },
    observe(enabled) {
      observedEnabled = Boolean(enabled);
      observedSeq += 1;
      return observedEnabled;
    },
    resolveAfterFailedSave({ sinceSeq, fetchedEnabled, fallbackEnabled }) {
      if (observedSeq !== sinceSeq && observedEnabled !== undefined) return observedEnabled;
      if (fetchedEnabled !== undefined) return fetchedEnabled;
      return Boolean(fallbackEnabled);
    },
  };
}

export function maskInputAction(action) {
  const text = String(action ?? '');
  const match = INPUT_ACTION_PATTERN.exec(text);
  if (!match || !INPUT_ACTIONS.has(match[1].toLowerCase())) return { action: text, value: '' };
  if (/^(?:\{\{secret:[^{}]+\}\})+$/.test(match[3])) return { action: text, value: '' };
  return { action: `${match[1]}${match[2]} "${MASKED_INPUT}"${match[4]}`, value: match[3] };
}

export function scrubValues(text, values) {
  let scrubbed = String(text ?? '');
  for (const value of values) {
    if (value.length >= MIN_SCRUB_LENGTH) scrubbed = scrubbed.split(value).join(MASKED_INPUT);
  }
  return scrubbed;
}

function redactUrls(text) {
  return String(text ?? '').replace(URL_IN_TEXT_PATTERN, publicPageUrl);
}

function redactStepAction(action) {
  return redactUrls(action).replace(NAVIGATE_ACTION_PATTERN, (_, name, target) => `${name} ${publicPageUrl(target)}`);
}

function extractThreadDomains(turns) {
  const domains = new Set();
  for (const turn of turns) {
    for (const host of turn?.observedHosts || []) {
      domains.add(host);
      if (domains.size >= MAX_INDEX_DOMAINS) return [...domains];
    }
  }
  for (const turn of turns) {
    for (const step of Array.isArray(turn?.steps) ? turn.steps : []) {
      const match = NAVIGATE_ACTION_PATTERN.exec(String(step?.action ?? ''));
      if (!match) continue;
      try {
        const target = match[2];
        const href = target.includes('://')
          ? target
          : /^[^/:]+(?::\d+)?(?:\/|$)/.test(target) ? `http://${target}` : '';
        if (!href) continue;
        const url = new URL(href);
        if ((url.protocol === 'http:' || url.protocol === 'https:') && url.hostname) {
          domains.add(url.hostname.toLowerCase());
          if (domains.size >= MAX_INDEX_DOMAINS) return [...domains];
        }
      } catch {}
    }
  }
  return [...domains];
}

export function sanitizeStructuredResult(structured) {
  if (!structured || typeof structured !== 'object') return null;
  if (structured.ok === true) return { ok: true };
  if (structured.ok !== false) return null;
  const reason = clipSnippet(structured.reason, LIMITS.reason);
  const errors = Array.isArray(structured.errors)
    ? structured.errors
      .filter((error) => typeof error === 'string')
      .slice(0, 20)
      .map((error) => clipSnippet(error, LIMITS.reason))
      .filter(Boolean)
    : [];
  return {
    ok: false,
    ...(reason ? { reason } : {}),
    ...(errors.length ? { errors } : {}),
  };
}

export function buildTurnRecord({
  goal,
  startedAt,
  endedAt,
  outcome,
  label,
  result,
  stepCount,
  steps,
  observedHosts,
  metrics,
  model,
  effort,
  maskInputs = true,
  resultSchema = null,
  structured = null,
  replayPath = null,
}) {
  const logged = Array.isArray(steps) ? steps : [];
  const values = new Set();
  const processed = logged.map((entry) => {
    if (!maskInputs) return { ...entry };
    const masked = maskInputAction(entry.action);
    if (masked.value) {
      values.add(masked.value);
      if (entry.inputValue) values.add(entry.inputValue);
    }
    return { ...entry, action: masked.action };
  });
  const scrubList = [...values].sort((a, b) => b.length - a.length);
  const kept = processed.slice(-LIMITS.steps).map((entry) => ({
    step: entry.step,
    action: clipSnippet(redactStepAction(entry.action), LIMITS.action),
    reason: clipSnippet(redactUrls(maskInputs ? scrubValues(entry.reason, scrubList) : entry.reason), LIMITS.reason),
    badge: entry.badge || '',
    status: entry.status || '',
  }));
  const keptMetricSteps = Array.isArray(metrics?.steps) ? metrics.steps.slice(-LIMITS.steps) : [];
  const hosts = new Set();
  for (const host of Array.isArray(observedHosts) ? observedHosts : []) {
    try {
      if (host && new URL(`https://${host}`).hostname === host) hosts.add(host);
    } catch {}
    if (hosts.size >= MAX_INDEX_DOMAINS) break;
  }
  const safeReplayPath = outcome === 'done' ? normalizeReplayPath(replayPath) : null;
  const safeStructured = resultSchema && outcome === 'done' ? sanitizeStructuredResult(structured) : null;
  return {
    goal: clipSnippet(goal, LIMITS.goal),
    startedAt: Number(startedAt) || 0,
    endedAt: Number(endedAt) || 0,
    durationMs: Math.max(0, (Number(endedAt) || 0) - (Number(startedAt) || 0)),
    outcome: outcome || 'error',
    label: label || '',
    result: clipSnippet(result, LIMITS.result),
    stepCount: Number.isFinite(stepCount) ? stepCount : logged.length,
    steps: kept,
    ...(hosts.size ? { observedHosts: [...hosts] } : {}),
    metrics: metrics ? structuredClone({ steps: keptMetricSteps, totals: metrics.totals || null }) : null,
    model: model || '',
    effort: effort || '',
    masked: Boolean(maskInputs),
    ...(safeReplayPath ? { replayPath: safeReplayPath } : {}),
    ...(resultSchema ? { resultSchema: structuredClone(resultSchema) } : {}),
    ...(safeStructured ? { structured: safeStructured } : {}),
  };
}

export function compareScheduledResults(previous, current) {
  if (previous == null) return { status: 'unavailable', lines: [] };
  const split = (text) => {
    const value = clipSnippet(text, LIMITS.result);
    return value ? value.split(/\r?\n/) : [];
  };
  const before = split(previous);
  const after = split(current);
  if (before.length === after.length && before.every((line, index) => line === after[index])) {
    return { status: 'unchanged', lines: [] };
  }
  const forward = new Uint16Array(after.length + 1);
  const backward = new Uint16Array(after.length + 1);
  const matches = [];
  function lengths(row, aStart, aEnd, bStart, bEnd, reverse) {
    const width = bEnd - bStart;
    row.fill(0, 0, width + 1);
    for (let i = aStart; i < aEnd; i++) {
      let diagonal = 0;
      const line = before[reverse ? aEnd - 1 - (i - aStart) : i];
      for (let j = 1; j <= width; j++) {
        const below = row[j];
        row[j] = line === after[reverse ? bEnd - j : bStart + j - 1]
          ? diagonal + 1 : Math.max(below, row[j - 1]);
        diagonal = below;
      }
    }
  }
  function align(aStart, aEnd, bStart, bEnd) {
    if (aStart === aEnd || bStart === bEnd) return;
    if (aEnd - aStart === 1) {
      for (let j = bStart; j < bEnd; j++) {
        if (before[aStart] === after[j]) {
          matches.push([aStart, j]);
          break;
        }
      }
      return;
    }
    const middle = (aStart + aEnd) >>> 1;
    lengths(forward, aStart, middle, bStart, bEnd, false);
    lengths(backward, middle, aEnd, bStart, bEnd, true);
    let splitAt = 0;
    let best = -1;
    for (let j = 0; j <= bEnd - bStart; j++) {
      const score = forward[j] + backward[bEnd - bStart - j];
      if (score > best) {
        best = score;
        splitAt = j;
      }
    }
    align(aStart, middle, bStart, bStart + splitAt);
    align(middle, aEnd, bStart + splitAt, bEnd);
  }
  align(0, before.length, 0, after.length);
  matches.push([before.length, after.length]);
  const lines = [];
  let oldIndex = 0;
  let newIndex = 0;
  for (const [oldMatch, newMatch] of matches) {
    while (oldIndex < oldMatch) lines.push({ type: 'removed', text: before[oldIndex++] });
    while (newIndex < newMatch) lines.push({ type: 'added', text: after[newIndex++] });
    oldIndex = oldMatch + 1;
    newIndex = newMatch + 1;
  }
  return { status: 'changed', lines };
}

export function summarizeThread(thread) {
  const turns = Array.isArray(thread?.turns) ? thread.turns : [];
  if (thread?.batch) {
    const rows = Array.isArray(thread.batch.rows) ? thread.batch.rows : [];
    const totalRows = Number(thread.batch.totalRows) || rows.length;
    const outcome = thread.batch.outcome || summarizeBatchOutcome(rows);
    const goal = thread.goal || thread.batch.command || '';
    const startedAt = Number(thread.createdAt) || 0;
    const updatedAt = Number(thread.updatedAt) || startedAt;
    const tokenRows = rows.filter((row) => row?.hasTokens);
    const lastRow = rows.findLast((row) => !['cancelled', 'running', 'interrupted', 'not_started'].includes(row.status));
    return {
      id: thread.id || '',
      goal,
      scheduled: false,
      shortcutId: null,
      startedAt,
      updatedAt,
      outcome,
      label: '',
      turnCount: rows.length,
      stepCount: sum(rows, (row) => row.stepCount),
      durationMs: Math.max(0, updatedAt - startedAt),
      totalTokens: sum(tokenRows, (row) => row.totalTokens),
      hasTokens: tokenRows.length > 0,
      totalTokensPartial: tokenRows.some((row) => row.totalTokensPartial),
      lastTurnTokens: lastRow?.hasTokens ? Number(lastRow.totalTokens) || 0 : null,
      lastTurnTokensPartial: Boolean(lastRow?.hasTokens && lastRow.totalTokensPartial),
      result: clipText(rows.map((row) => `#${row.index} ${row.input}: ${row.result || row.status}`).join('\n'), SEARCH_RESULT_CHARS),
      domains: [],
      searchText: rows.map((row) => clipText(row.input, SEARCH_TURN_CHARS)).join('\n').toLowerCase(),
      isBatch: true,
      batchTotal: totalRows,
      batchChildIds: rows.map((row) => row?.threadId).filter(Boolean),
      ...(thread.batch.inProgress ? { batchInProgress: true } : {}),
    };
  }
  const last = turns[turns.length - 1] || {};
  const resultTurn = [...turns].reverse().find((turn) => typeof turn?.result === 'string' && turn.result.trim()) || last;
  const hasTotalTokens = (turn) => turn.metrics?.totals?.tokenReports && Number.isFinite(turn.metrics.totals.totalTokens);
  const tokenTurns = turns.filter(hasTotalTokens);
  const isPartial = (turn) => tokenUsageStatus(turn.metrics.totals) === 'partial';
  const goal = thread?.goal || turns[0]?.goal || '';
  return {
    id: thread?.id || '',
    goal,
    scheduled: Boolean(thread?.scheduled),
    shortcutId: typeof thread?.shortcutId === 'string' ? thread.shortcutId : null,
    startedAt: Number(thread?.createdAt) || Number(turns[0]?.startedAt) || 0,
    updatedAt: Number(thread?.updatedAt) || Number(last.endedAt) || 0,
    outcome: last.outcome || 'error',
    label: last.label || '',
    turnCount: turns.length,
    stepCount: sum(turns, (turn) => turn.stepCount),
    durationMs: sum(turns, (turn) => turn.durationMs),
    totalTokens: sum(tokenTurns, (turn) => turn.metrics.totals.totalTokens),
    hasTokens: tokenTurns.length > 0,
    totalTokensPartial: tokenTurns.some(isPartial),
    lastTurnTokens: hasTotalTokens(last) ? last.metrics.totals.totalTokens : null,
    lastTurnTokensPartial: Boolean(hasTotalTokens(last) && isPartial(last)),
    result: clipText(resultTurn?.result, SEARCH_RESULT_CHARS),
    domains: extractThreadDomains(turns),
    searchText: [...new Set(turns.filter((turn) => turn.goal !== goal).map((turn) => clipText(turn.goal, SEARCH_TURN_CHARS)))].join('\n').toLowerCase(),
    ...(thread?.batchMeta ? {
      isBatchChild: true,
      ...(typeof thread.batchMeta.batchId === 'string' && thread.batchMeta.batchId ? { batchId: thread.batchMeta.batchId } : {}),
    } : {}),
  };
}

function isBatchChildEntry(entry) {
  return Boolean(entry?.isBatchChild || entry?.batchMeta);
}

function getBatchChildIds(entry) {
  if (Array.isArray(entry?.batchChildIds)) return entry.batchChildIds.filter(Boolean);
  if (Array.isArray(entry?.batch?.rows)) return entry.batch.rows.map((row) => row?.threadId).filter(Boolean);
  return [];
}

function getBatchId(entry) {
  return entry?.batchId || entry?.batchMeta?.batchId || null;
}

function isBatchUnit(entry) {
  return Boolean(entry?.isBatch || entry?.batch);
}

function projectActiveBatches(index, activeBatchIds) {
  return index.map((entry) => entry?.batchInProgress && activeBatchIds.has(entry.id)
    ? { ...entry, outcome: 'running' }
    : entry);
}

export function pruneThreads(threads, { maxEntries, maxDays }, now = Date.now(), {
  protectedBatchId = null, activeBatchIds = new Set(),
} = {}) {
  const cutoff = now - maxDays * DAY_MS;
  const maxTotalThreads = Math.max(1, maxEntries) * TOTAL_THREADS_CAP_MULTIPLIER;
  const entries = Array.isArray(threads) ? threads : [];
  const protectedParents = entries.filter((entry) =>
    (entry?.batchInProgress || entry?.batch?.inProgress) && activeBatchIds.has(entry.id));
  const protectedIds = new Set(protectedParents.flatMap((parent) => [parent.id, ...getBatchChildIds(parent)]));
  const active = entries.filter((thread) => thread && typeof thread === 'object'
    && !protectedIds.has(thread.id) && Number(thread.updatedAt) >= cutoff);
  const childMap = new Map();
  for (const thread of active) {
    if (isBatchChildEntry(thread) && thread.id) childMap.set(thread.id, thread);
  }
  const visible = active
    .filter((thread) => !isBatchChildEntry(thread))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const claimedChildIds = new Set();
  for (const parent of visible) {
    for (const cid of getBatchChildIds(parent)) {
      if (childMap.has(cid)) claimedChildIds.add(cid);
    }
  }
  const units = visible.slice(0, maxEntries).map((parent) => {
    const children = [];
    for (const cid of getBatchChildIds(parent)) {
      const child = childMap.get(cid);
      if (child) children.push(child);
    }
    return { parent, children, size: 1 + children.length };
  });
  const orphanChildren = active
    .filter((thread) => isBatchChildEntry(thread) && !claimedChildIds.has(thread.id))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const protectedOrphans = [];
  const staleOrphans = [];
  for (const child of orphanChildren) {
    if (protectedBatchId && getBatchId(child) === protectedBatchId) protectedOrphans.push(child);
    else staleOrphans.push(child);
  }
  let total = units.reduce((acc, unit) => acc + unit.size, 0) + staleOrphans.length;
  while (total > maxTotalThreads && staleOrphans.length) {
    staleOrphans.pop();
    total -= 1;
  }
  let batchCount = units.filter((unit) => isBatchUnit(unit.parent)).length;
  while (total > maxTotalThreads && batchCount > 1) {
    let oldestBatchIdx = -1;
    for (let i = units.length - 1; i >= 0; i -= 1) {
      if (isBatchUnit(units[i].parent)) {
        oldestBatchIdx = i;
        break;
      }
    }
    if (oldestBatchIdx < 0) break;
    const [evicted] = units.splice(oldestBatchIdx, 1);
    total -= evicted.size;
    batchCount -= 1;
  }
  const kept = entries.filter((entry) => protectedIds.has(entry?.id));
  for (const unit of units) {
    kept.push(unit.parent, ...unit.children);
  }
  kept.push(...protectedOrphans, ...staleOrphans);
  return kept.sort((a, b) => b.updatedAt - a.updatedAt);
}

const PERIOD_DAYS = Object.freeze({ '7d': 7, '30d': 30 });

function parseDateBoundary(value, endOfDay = false) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? '').trim());
  if (!match) return null;
  const [, y, m, d] = match.map(Number);
  const date = endOfDay
    ? new Date(y, m - 1, d, 23, 59, 59, 999)
    : new Date(y, m - 1, d, 0, 0, 0, 0);
  if (date.getFullYear() !== y || date.getMonth() !== m - 1 || date.getDate() !== d) return null;
  return date.getTime();
}

function normalizeFilters(filters, now) {
  if (!filters || typeof filters !== 'object') return null;
  const outcome = filters.outcome && filters.outcome !== 'all' ? filters.outcome : '';
  const period = filters.period && filters.period !== 'all' ? String(filters.period) : '';
  const days = PERIOD_DAYS[period] || 0;
  const startMs = period === 'custom' ? parseDateBoundary(filters.dateFrom, false) : null;
  const endMs = period === 'custom' ? parseDateBoundary(filters.dateTo, true) : null;
  if (!outcome && !days && startMs === null && endMs === null) return null;
  return { outcome, days, startMs, endMs, now };
}

function matchesFilter(entry, active) {
  if (active.outcome === 'scheduled') {
    if (!entry.scheduled) return false;
  } else if (active.outcome) {
    if (entry.outcome === 'running') return false;
    const normalized = normalizeLimitOutcome(entry.outcome);
    const entryOutcome = normalized in OUTCOME_LABELS ? normalized : 'error';
    if (entryOutcome !== active.outcome) return false;
  }
  if (active.days) {
    if (!(entry.startedAt >= active.now - active.days * DAY_MS && entry.startedAt <= active.now)) return false;
  } else if (active.startMs !== null || active.endMs !== null) {
    if (!Number.isFinite(entry.startedAt) || entry.startedAt <= 0) return false;
    if (active.startMs !== null && entry.startedAt < active.startMs) return false;
    if (active.endMs !== null && entry.startedAt > active.endMs) return false;
  }
  return true;
}

export function searchThreads(entries, query, filters = {}) {
  const list = (Array.isArray(entries) ? entries : [])
    .filter((entry) => entry && !entry.isBatchChild && !entry.batchMeta);
  const terms = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const now = Number.isFinite(filters?.now) ? filters.now : Date.now();
  const active = normalizeFilters(filters, now);
  if (!terms.length && !active) return list;
  return list.filter((entry) => {
    if (active && !matchesFilter(entry, active)) return false;
    if (!terms.length) return true;
    const domains = Array.isArray(entry.domains) ? entry.domains.join(' ') : '';
    const haystack = `${entry.goal || ''}\n${entry.searchText || ''}\n${entry.result || ''}\n${domains}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

const EN_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad2 = (n) => String(n).padStart(2, '0');

export function formatDateTime(ms, now = Date.now()) {
  const date = new Date(ms);
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  const time = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  if (getLocale() === 'en') {
    const month = EN_MONTHS[date.getMonth()];
    return `${month} ${date.getDate()},${sameYear ? '' : ` ${date.getFullYear()},`} ${time}`;
  }
  const year = sameYear ? '' : `${date.getFullYear()}년 `;
  return `${year}${date.getMonth() + 1}월 ${date.getDate()}일 ${time}`;
}

function newThreadId(now) {
  return `h_${now}_${Math.random().toString(36).slice(2, 8)}`;
}

function cloneTurnMetrics(metrics) {
  if (!metrics) return null;
  const keptMetricSteps = Array.isArray(metrics.steps) ? metrics.steps.slice(-LIMITS.steps) : [];
  return structuredClone({ steps: keptMetricSteps, totals: metrics.totals || null });
}

export class RunHistoryStore {
  get storage() {
    return globalThis.chrome?.storage?.local || null;
  }

  withLock(task) {
    const locks = globalThis.navigator?.locks;
    if (typeof locks?.request === 'function') {
      return locks.request('agy-run-history', task);
    }
    const run = sharedWriteChain.then(task, task);
    sharedWriteChain = run.then(() => {}, () => {});
    return run;
  }

  async withActiveBatch(batchId, task) {
    const locks = globalThis.navigator?.locks;
    if (typeof locks?.request === 'function' && typeof locks?.query === 'function') {
      return locks.request(BATCH_LOCK_PREFIX + batchId, task);
    }
    localActiveBatches.add(batchId);
    try {
      return await task();
    } finally {
      localActiveBatches.delete(batchId);
    }
  }

  async activeBatchIds() {
    const ids = new Set(localActiveBatches);
    const snapshot = await globalThis.navigator?.locks?.query?.();
    for (const { name } of snapshot?.held || []) {
      if (name.startsWith(BATCH_LOCK_PREFIX)) ids.add(name.slice(BATCH_LOCK_PREFIX.length));
    }
    return ids;
  }

  resolveBatchRows(thread, activeBatchIds) {
    if (thread.batch?.inProgress && !activeBatchIds.has(thread.id)) {
      for (const row of thread.batch.rows) {
        if (row.status === 'running') row.status = 'interrupted';
      }
    }
    return thread;
  }

  async getSettings() {
    if (!this.storage) return normalizeHistorySettings();
    return normalizeHistorySettings(await this.storage.get(HISTORY_SETTING_KEYS));
  }

  async list() {
    if (!this.storage) return [];
    await this.ensureMigrated();
    const index = await this.readIndex();
    const visible = index.filter((entry) => !entry?.isBatchChild && !entry?.batchMeta);
    const activeBatchIds = visible.some((entry) => entry?.batchInProgress) ? await this.activeBatchIds() : new Set();
    return structuredClone(projectActiveBatches(visible, activeBatchIds));
  }

  async get(id) {
    if (!this.storage) return null;
    await this.ensureMigrated();
    const key = threadStorageKey(id);
    const data = await this.storage.get([HISTORY_INDEX_KEY, key]);
    const index = Array.isArray(data[HISTORY_INDEX_KEY]) ? data[HISTORY_INDEX_KEY] : [];
    if (!index.some((entry) => entry.id === id) || !data[key]) return null;
    const thread = structuredClone(data[key]);
    return thread.batch?.inProgress ? this.resolveBatchRows(thread, await this.activeBatchIds()) : thread;
  }

  async readExportThreads(index, selected) {
    if (!this.storage || !selected.length) return [];
    const retainedIds = new Set(index.map(({ id }) => id));
    const keys = new Set();
    for (const entry of selected) {
      keys.add(threadStorageKey(entry.id));
      for (const id of getBatchChildIds(entry)) {
        if (retainedIds.has(id)) keys.add(threadStorageKey(id));
      }
    }
    const bodies = await this.storage.get([...keys]);
    const activeBatchIds = selected.some((entry) => entry.batchInProgress) ? await this.activeBatchIds() : new Set();
    const threads = [];
    for (const { id } of selected) {
      const thread = bodies[threadStorageKey(id)];
      if (!thread) continue;
      for (const row of thread.batch?.rows || []) {
        if (row.threadId) row.thread = bodies[threadStorageKey(row.threadId)] ?? null;
      }
      threads.push(this.resolveBatchRows(thread, activeBatchIds));
    }
    return threads;
  }

  async ensureMigrated() {
    const probe = await this.storage.get([LEGACY_HISTORY_KEY, HISTORY_INDEX_VERSION_KEY]);
    if (Array.isArray(probe[LEGACY_HISTORY_KEY])) await this.migrateLegacy();
    if (probe[HISTORY_INDEX_VERSION_KEY] !== HISTORY_INDEX_VERSION) await this.compactIndex();
  }

  async migrateLegacy() {
    await this.withLock(async () => {
      const data = await this.storage.get([LEGACY_HISTORY_KEY, HISTORY_INDEX_KEY]);
      if (!Array.isArray(data[LEGACY_HISTORY_KEY])) return;
      const settings = await this.getSettings();
      let remaining = pruneThreads(data[LEGACY_HISTORY_KEY], settings);
      let index = Array.isArray(data[HISTORY_INDEX_KEY]) ? data[HISTORY_INDEX_KEY] : [];
      while (remaining.length) {
        const batch = remaining.slice(0, MIGRATE_BATCH);
        remaining = remaining.slice(MIGRATE_BATCH);
        index = [...batch.map((thread) => summarizeThread(thread)), ...index].sort((a, b) => b.updatedAt - a.updatedAt);
        const items = { [HISTORY_INDEX_KEY]: index, [LEGACY_HISTORY_KEY]: remaining };
        for (const thread of batch) items[threadStorageKey(thread.id)] = thread;
        await this.storage.set(items);
      }
      await this.storage.remove(LEGACY_HISTORY_KEY);
    });
  }

  async compactIndex() {
    await this.withLock(async () => {
      const data = await this.storage.get([HISTORY_INDEX_VERSION_KEY, HISTORY_INDEX_KEY]);
      if (data[HISTORY_INDEX_VERSION_KEY] === HISTORY_INDEX_VERSION) return;
      const items = { [HISTORY_INDEX_VERSION_KEY]: HISTORY_INDEX_VERSION };
      if (Array.isArray(data[HISTORY_INDEX_KEY])) {
        const rebuilt = [];
        for (let start = 0; start < data[HISTORY_INDEX_KEY].length; start += MIGRATE_BATCH) {
          const batch = data[HISTORY_INDEX_KEY].slice(start, start + MIGRATE_BATCH);
          const bodies = await this.storage.get(batch.map((entry) => threadStorageKey(entry.id)));
          const childKeys = new Set();
          for (const thread of Object.values(bodies)) {
            for (const row of thread?.batch?.rows ?? []) {
              if (row.hasTokens && row.threadId && row.totalTokensPartial === undefined) {
                childKeys.add(threadStorageKey(row.threadId));
              }
            }
          }
          const children = childKeys.size ? await this.storage.get([...childKeys]) : {};
          const updated = {};
          for (const entry of batch) {
            const key = threadStorageKey(entry.id);
            const thread = bodies[key];
            if (!thread) continue;
            for (const row of thread.batch?.rows ?? []) {
              if (!row.hasTokens || !row.threadId || row.totalTokensPartial !== undefined) continue;
              const child = children[threadStorageKey(row.threadId)];
              if (child && summarizeThread(child).totalTokensPartial) {
                row.totalTokensPartial = true;
                updated[key] = thread;
              }
            }
            rebuilt.push(summarizeThread(thread));
          }
          if (Object.keys(updated).length) await this.storage.set(updated);
        }
        items[HISTORY_INDEX_KEY] = rebuilt.sort((a, b) => b.updatedAt - a.updatedAt);
      }
      await this.storage.set(items);
    });
  }

  async readIndex() {
    const data = await this.storage.get([HISTORY_INDEX_KEY]);
    return Array.isArray(data[HISTORY_INDEX_KEY]) ? data[HISTORY_INDEX_KEY] : [];
  }

  async readThread(id) {
    const key = threadStorageKey(id);
    const data = await this.storage.get([key]);
    return data[key] ? structuredClone(data[key]) : null;
  }

  async previousScheduledResult(index, thread, record) {
    if (!thread.shortcutId) return null;
    const endedAt = record.endedAt || thread.updatedAt;
    const candidates = index.filter((entry) => entry.id !== thread.id
      && entry.scheduled && entry.shortcutId === thread.shortcutId && entry.outcome === 'done'
      && entry.startedAt < thread.createdAt && entry.updatedAt < endedAt)
      .sort((a, b) => b.updatedAt - a.updatedAt || b.startedAt - a.startedAt);
    for (const candidate of candidates) {
      const previous = await this.readThread(candidate.id);
      const last = previous?.turns?.at(-1);
      if (previous?.scheduled && previous.shortcutId === thread.shortcutId && last?.outcome === 'done'
        && (!last.endedAt || last.endedAt < endedAt) && typeof last.result === 'string') {
        return last.result;
      }
    }
    return null;
  }

  async collectBatchChildIds(entries) {
    const ids = new Set();
    for (const entry of entries) {
      if (!entry?.isBatch) continue;
      if (Array.isArray(entry.batchChildIds)) {
        for (const cid of entry.batchChildIds) {
          if (cid) ids.add(cid);
        }
        continue;
      }
      const parent = await this.readThread(entry.id);
      for (const row of parent?.batch?.rows || []) {
        if (row?.threadId) ids.add(row.threadId);
      }
    }
    return ids;
  }

  async removeThreads(entries) {
    if (entries.length) await this.storage.remove(entries.map((entry) => threadStorageKey(entry.id)));
  }

  async selectQuotaVictims(kept, activeThreadId, protectedBatchId = null, activeBatchIds = new Set()) {
    const claimedChildIds = await this.collectBatchChildIds(kept.filter((entry) => !isBatchChildEntry(entry)));
    const reversed = [...kept].reverse();
    const staleOrphan = reversed.find((entry) => entry.id !== activeThreadId
      && isBatchChildEntry(entry) && !claimedChildIds.has(entry.id)
      && (!protectedBatchId || getBatchId(entry) !== protectedBatchId));
    if (staleOrphan) return [staleOrphan];
    const visibleVictim = reversed.find((entry) => entry.id !== activeThreadId && !isBatchChildEntry(entry)
      && !(entry.batchInProgress && activeBatchIds.has(entry.id)));
    if (visibleVictim) {
      if (!visibleVictim.isBatch) return [visibleVictim];
      const childIds = await this.collectBatchChildIds([visibleVictim]);
      const children = kept.filter((entry) => childIds.has(entry.id) && entry.id !== activeThreadId);
      return [visibleVictim, ...children];
    }
    const fallbackOrphan = reversed.find((entry) => entry.id !== activeThreadId
      && isBatchChildEntry(entry) && !claimedChildIds.has(entry.id)
      && (!protectedBatchId || getBatchId(entry) !== protectedBatchId));
    return fallbackOrphan ? [fallbackOrphan] : [];
  }

  async writeThread(thread, others, settings, now, previousSummary = null, child = null, previousChildSummary = null) {
    const protectedBatchId = thread?.batchMeta?.batchId || child?.batchMeta?.batchId || null;
    const incoming = child ? [summarizeThread(thread), summarizeThread(child)] : [summarizeThread(thread)];
    const activeBatchIds = await this.activeBatchIds();
    let kept = pruneThreads([...incoming, ...others], settings, now, { protectedBatchId, activeBatchIds });
    let stale = [...incoming, ...others].filter((entry) => !kept.includes(entry));
    const prunedChildIds = await this.collectBatchChildIds(stale);
    if (prunedChildIds.size) {
      const prunedChildren = kept.filter((entry) => prunedChildIds.has(entry.id));
      if (prunedChildren.length) {
        kept = kept.filter((entry) => !prunedChildIds.has(entry.id));
        stale = [...stale, ...prunedChildren];
      }
    }
    const keepThread = kept.some((entry) => entry.id === thread.id);
    let keepChild = Boolean(child && kept.some((entry) => entry.id === child.id));
    await this.removeThreads(stale);
    let indexNeedsRepair = stale.length > 0;
    for (;;) {
      try {
        await this.storage.set({
          ...(keepThread ? { [threadStorageKey(thread.id)]: thread } : {}),
          ...(keepChild ? { [threadStorageKey(child.id)]: child } : {}),
          [HISTORY_INDEX_KEY]: kept,
        });
        return;
      } catch (err) {
        const remaining = kept.filter((entry) => entry.id !== thread.id && entry.id !== child?.id);
        if (keepThread && previousSummary) remaining.push(previousSummary);
        if (keepChild && previousChildSummary) remaining.push(previousChildSummary);
        remaining.sort((a, b) => b.updatedAt - a.updatedAt);
        const victims = isQuotaError(err)
          ? await this.selectQuotaVictims(kept, thread.id, protectedBatchId, activeBatchIds) : [];
        if (!victims.length) {
          if (indexNeedsRepair) await this.storage.set({ [HISTORY_INDEX_KEY]: remaining });
          throw err;
        }
        const victimIds = new Set(victims.map((entry) => entry.id));
        kept = kept.filter((entry) => !victimIds.has(entry.id));
        if (child && victimIds.has(child.id)) keepChild = false;
        await this.removeThreads(victims);
        await this.storage.set({ [HISTORY_INDEX_KEY]: remaining.filter((entry) => !victimIds.has(entry.id)) });
        indexNeedsRepair = false;
      }
    }
  }

  async recordTurn({ threadId = null, scheduled = false, shortcutId = null, batchMeta = null, turn, now = Date.now() }) {
    if (!this.storage) return null;
    await this.ensureMigrated();
    return this.withLock(async () => {
      const settings = await this.getSettings();
      if (!settings.enabled) return null;
      const record = buildTurnRecord({ ...turn, maskInputs: settings.maskInputs });
      const index = await this.readIndex();
      const known = Boolean(threadId && index.some((entry) => entry.id === threadId));
      const existing = known ? await this.readThread(threadId) : null;
      const thread = existing || {
        id: known ? threadId : newThreadId(now),
        goal: record.goal,
        scheduled: Boolean(scheduled),
        shortcutId: typeof shortcutId === 'string' ? shortcutId : null,
        ...(batchMeta ? { batchMeta: structuredClone(batchMeta) } : {}),
        createdAt: record.startedAt || now,
        updatedAt: now,
        turns: [],
      };
      thread.turns = [...thread.turns, record].slice(-LIMITS.turns);
      thread.updatedAt = now;
      if (thread.scheduled && record.outcome === 'done') {
        thread.comparison = compareScheduledResults(await this.previousScheduledResult(index, thread, record), record.result);
      } else {
        delete thread.comparison;
      }
      if (batchMeta && Object.hasOwn(batchMeta, 'parentThreadId')) {
        const parentSummary = index.find((entry) => entry.id === batchMeta.parentThreadId);
        const parent = parentSummary ? await this.readThread(parentSummary.id) : null;
        const row = parent?.batch?.rows.find((item) => item.index === batchMeta.rowIndex);
        if (!parent?.batch?.inProgress || row?.status !== 'running') return null;
        const totals = record.metrics?.totals;
        const hasTokens = Boolean(totals?.tokenReports) && Number.isFinite(totals.totalTokens);
        Object.assign(row, {
          status: record.outcome === 'done' || record.outcome === 'stopped' ? record.outcome : 'error',
          outcome: record.outcome,
          result: record.result,
          stepCount: record.stepCount,
          totalTokens: hasTokens ? totals.totalTokens : 0,
          totalTokensPartial: hasTokens && tokenUsageStatus(totals) === 'partial',
          hasTokens,
          threadId: thread.id,
        });
        if (row.status === 'stopped' || (parent.batch.rows.length === parent.batch.totalRows
          && parent.batch.rows.every((item) => item.status === 'done' || item.status === 'error'))) {
          parent.batch.outcome = summarizeBatchOutcome(parent.batch.rows);
          delete parent.batch.inProgress;
        }
        parent.updatedAt = now;
        await this.writeThread(
          parent,
          index.filter((entry) => entry.id !== parent.id && entry.id !== thread.id),
          settings,
          now,
          parentSummary,
          thread,
          existing ? index.find((entry) => entry.id === thread.id) : null,
        );
        return thread;
      }
      await this.writeThread(thread, index.filter((entry) => entry.id !== thread.id), settings, now,
        existing ? index.find((entry) => entry.id === thread.id) : null);
      return thread;
    });
  }

  async updateTurnMetrics(threadId, startedAt, metrics, now = Date.now()) {
    if (!this.storage || !threadId || !metrics) return null;
    const update = sharedMetricsUpdateChain.then(async () => {
      await this.ensureMigrated();
      return this.withLock(async () => {
        const settings = await this.getSettings();
        if (!settings.enabled) return null;
        const index = await this.readIndex();
        const summary = index.find((entry) => entry.id === threadId);
        if (!summary) return null;
        const thread = await this.readThread(threadId);
        if (!thread?.turns?.length) return null;
        const target = thread.turns.find((item) => item.startedAt === startedAt);
        if (!target) return null;
        target.metrics = cloneTurnMetrics(metrics);
        const parentSummary = index.find((entry) => entry?.isBatch && (
          (thread.batchMeta?.parentThreadId && entry.id === thread.batchMeta.parentThreadId)
          || (Array.isArray(entry.batchChildIds) && entry.batchChildIds.includes(thread.id))
          || (thread.batchMeta?.batchId && entry.id === thread.batchMeta.batchId)
        ));
        if (parentSummary) {
          const parent = await this.readThread(parentSummary.id);
          const row = parent?.batch?.rows?.find((item) => item.threadId === thread.id);
          if (row) {
            const childSummary = summarizeThread(thread);
            row.hasTokens = Boolean(childSummary.hasTokens);
            row.totalTokens = row.hasTokens ? (Number(childSummary.totalTokens) || 0) : 0;
            row.totalTokensPartial = childSummary.totalTokensPartial;
            await this.writeThread(
              parent,
              index.filter((entry) => entry.id !== parent.id && entry.id !== thread.id),
              settings,
              now,
              parentSummary,
              thread,
              summary,
            );
            return thread;
          }
        }
        await this.writeThread(thread, index.filter((entry) => entry.id !== thread.id), settings, now, summary);
        return thread;
      });
    });
    sharedMetricsUpdateChain = update.then(() => {}, () => {});
    return update;
  }

  async recordBatch({ threadId = null, batchId = null, inProgress = false, goal, command = '', totalRows = 0,
    rows = [], outcome = 'error', createdAt, now = Date.now() }) {
    if (!this.storage) return null;
    const clippedRows = (Array.isArray(rows) ? rows : []).map((row) => ({
      index: Number(row.index) || 0,
      input: clipSnippet(row.input, LIMITS.goal),
      status: row.status || 'error',
      outcome: row.outcome || 'error',
      result: clipSnippet(row.result, LIMITS.result),
      stepCount: Number(row.stepCount) || 0,
      totalTokens: row.hasTokens ? (Number(row.totalTokens) || 0) : 0,
      totalTokensPartial: Boolean(row.hasTokens && row.totalTokensPartial),
      hasTokens: Boolean(row.hasTokens),
      threadId: row.threadId || null,
    }));
    await this.ensureMigrated();
    return this.withLock(async () => {
      const settings = await this.getSettings();
      if (!settings.enabled) return false;
      const index = await this.readIndex();
      const indexById = new Map(index.map((entry) => [entry.id, entry]));
      const resolvedRows = clippedRows.map((row) => {
        if (!row.threadId) return row;
        const childSummary = indexById.get(row.threadId);
        if (!childSummary?.hasTokens) return row;
        return {
          ...row,
          totalTokens: Number(childSummary.totalTokens) || 0,
          totalTokensPartial: childSummary.totalTokensPartial,
          hasTokens: true,
        };
      });
      const known = Boolean(threadId && index.some((entry) => entry.id === threadId));
      const existing = known ? await this.readThread(threadId) : null;
      if (batchId && threadId && !existing) return null;
      const thread = {
        id: existing?.id || batchId || newThreadId(now),
        goal: clipSnippet(goal || command, LIMITS.goal),
        scheduled: false,
        shortcutId: null,
        createdAt: Number(createdAt) || existing?.createdAt || now,
        updatedAt: now,
        turns: [],
        batch: {
          command: String(command || ''),
          totalRows: Number(totalRows) || resolvedRows.length,
          outcome: outcome || 'error',
          ...(inProgress ? { inProgress: true } : {}),
          rows: resolvedRows,
        },
      };
      await this.writeThread(thread, index.filter((entry) => entry.id !== thread.id), settings, now,
        existing ? index.find((entry) => entry.id === thread.id) : null);
      return thread;
    });
  }

  async remove(id) {
    if (!this.storage) return [];
    await this.ensureMigrated();
    return this.withLock(async () => {
      const index = await this.readIndex();
      const target = index.find((entry) => entry.id === id);
      if (isBatchChildEntry(target) || (!target && isBatchChildEntry(await this.readThread(id)))) {
        return index;
      }
      const removeIds = new Set([id]);
      if (target?.isBatch) {
        for (const childId of await this.collectBatchChildIds([target])) {
          removeIds.add(childId);
        }
      }
      const next = index.filter((entry) => !removeIds.has(entry.id));
      await this.storage.remove([...removeIds].map((entryId) => threadStorageKey(entryId)));
      if (next.length !== index.length) await this.storage.set({ [HISTORY_INDEX_KEY]: next });
      return next;
    });
  }

  async clear() {
    if (!this.storage) return;
    await this.withLock(async () => {
      const keys = this.storage.getKeys ? await this.storage.getKeys() : Object.keys(await this.storage.get(null));
      const bodies = keys.filter((key) => key.startsWith(threadStorageKey('')));
      await this.storage.remove([LEGACY_HISTORY_KEY, HISTORY_INDEX_KEY, HISTORY_INDEX_VERSION_KEY, ...bodies]);
    });
  }

  async buildPrunePlan(settings, now, { protectedBatchId = null, activeBatchIds } = {}) {
    const index = await this.readIndex();
    const observedActiveBatchIds = activeBatchIds || await this.activeBatchIds();
    let kept = pruneThreads(index, settings, now, { protectedBatchId, activeBatchIds: observedActiveBatchIds });
    let expired = index.filter((entry) => !kept.includes(entry));
    const prunedChildIds = await this.collectBatchChildIds(expired);
    if (prunedChildIds.size) {
      const prunedChildren = kept.filter((entry) => prunedChildIds.has(entry.id));
      if (prunedChildren.length) {
        kept = kept.filter((entry) => !prunedChildIds.has(entry.id));
        expired = [...expired, ...prunedChildren];
      }
    }
    return { kept, expired, activeBatchIds: observedActiveBatchIds };
  }

  async applyPrunePlan({ kept, expired, activeBatchIds }) {
    if (expired.length) {
      await this.storage.set({ [HISTORY_INDEX_KEY]: kept });
      await this.removeThreads(expired);
    }
    return projectActiveBatches(kept, activeBatchIds);
  }

  async previewPrune(settings, now = Date.now(), { protectedBatchId = null } = {}) {
    if (!this.storage) return 0;
    await this.ensureMigrated();
    return this.withLock(async () => {
      const plan = await this.buildPrunePlan(settings, now, { protectedBatchId });
      return plan.expired.length;
    });
  }

  async applyReviewedPrune(settings, expectedDeletionCount, apply, now = null) {
    if (!this.storage) return { reviewRequired: false, result: await apply() };
    await this.ensureMigrated();
    return this.withLock(async () => {
      const stored = await this.storage.get(HISTORY_SETTING_KEYS);
      const pruneSettings = normalizeHistorySettings({ ...stored, ...settings });
      const pruneAt = now ?? Date.now();
      const activeBatchIds = await this.activeBatchIds();
      const plan = await this.buildPrunePlan(pruneSettings, pruneAt, { activeBatchIds });
      if (plan.expired.length !== expectedDeletionCount) {
        return { reviewRequired: true, deletionCount: plan.expired.length };
      }
      const result = await apply();
      try {
        await this.applyPrunePlan(plan);
        return { reviewRequired: false, result };
      } catch (pruneError) {
        return { reviewRequired: false, result, pruneError };
      }
    });
  }

  async prune(now = Date.now(), { protectedBatchId = null } = {}) {
    if (!this.storage) return [];
    await this.ensureMigrated();
    return this.withLock(async () => {
      const settings = await this.getSettings();
      const activeBatchIds = await this.activeBatchIds();
      const plan = await this.buildPrunePlan(settings, now, { protectedBatchId, activeBatchIds });
      return this.applyPrunePlan(plan);
    });
  }
}
