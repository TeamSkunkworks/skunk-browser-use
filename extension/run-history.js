import { publicPageUrl } from './agent/page-tools.js';

export const LEGACY_HISTORY_KEY = 'runHistory';
export const HISTORY_INDEX_KEY = 'runHistoryIndex';
export const HISTORY_INDEX_VERSION_KEY = 'runHistoryIndexVersion';
export const HISTORY_INDEX_VERSION = 4;
export const threadStorageKey = (id) => `runHistory:${id}`;
export const HISTORY_SETTING_KEYS = ['historyEnabled', 'historyMaskInputs', 'historyMaxEntries', 'historyMaxDays'];
export const DEFAULT_HISTORY_SETTINGS = Object.freeze({ enabled: true, maskInputs: true, maxEntries: 100, maxDays: 30 });
export const MASKED_INPUT = '•••';
export const OUTCOME_LABELS = Object.freeze({ done: '성공', error: '실패', stopped: '중지', paused: '상한 도달' });

export const MAX_ENTRIES_CAP = 1000;
export const MAX_DAYS_CAP = 3650;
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

let sharedWriteChain = Promise.resolve();

function clip(text, limit) {
  const value = String(text ?? '');
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
}

function headChars(text, limit) {
  const value = String(text ?? '');
  if (value.length <= limit) return value;
  const end = /[\uD800-\uDBFF]/.test(value[limit - 1]) ? limit - 1 : limit;
  return value.slice(0, end);
}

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
  const domains = [];
  const seen = new Set();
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
          const host = url.hostname.toLowerCase();
          if (!seen.has(host)) {
            seen.add(host);
            domains.push(host);
            if (domains.length >= MAX_INDEX_DOMAINS) return domains;
          }
        }
      } catch (_) {}
    }
  }
  return domains;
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
  metrics,
  model,
  effort,
  maskInputs = true,
}) {
  const logged = Array.isArray(steps) ? steps : [];
  const values = new Set();
  const processed = logged.map((entry) => {
    if (!maskInputs) return { ...entry };
    const masked = maskInputAction(entry.action);
    if (masked.value) values.add(masked.value);
    return { ...entry, action: masked.action };
  });
  const scrubList = [...values].sort((a, b) => b.length - a.length);
  const kept = processed.slice(-LIMITS.steps).map((entry) => ({
    step: entry.step,
    action: clip(redactStepAction(entry.action), LIMITS.action),
    reason: clip(redactUrls(maskInputs ? scrubValues(entry.reason, scrubList) : entry.reason), LIMITS.reason),
    badge: entry.badge || '',
    status: entry.status || '',
  }));
  const keptMetricSteps = Array.isArray(metrics?.steps) ? metrics.steps.slice(-LIMITS.steps) : [];
  return {
    goal: clip(goal, LIMITS.goal),
    startedAt: Number(startedAt) || 0,
    endedAt: Number(endedAt) || 0,
    durationMs: Math.max(0, (Number(endedAt) || 0) - (Number(startedAt) || 0)),
    outcome: outcome || 'error',
    label: label || '',
    result: clip(result, LIMITS.result),
    stepCount: Number.isFinite(stepCount) ? stepCount : logged.length,
    steps: kept,
    metrics: metrics ? structuredClone({ steps: keptMetricSteps, totals: metrics.totals || null }) : null,
    model: model || '',
    effort: effort || '',
    masked: Boolean(maskInputs),
  };
}

export function compareScheduledResults(previous, current) {
  if (previous == null) return { status: 'unavailable', lines: [] };
  const split = (text) => {
    const value = clip(text, LIMITS.result);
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
  const last = turns[turns.length - 1] || {};
  const resultTurn = [...turns].reverse().find((turn) => typeof turn?.result === 'string' && turn.result.trim()) || last;
  const tokenTurns = turns.filter((turn) => turn.metrics?.totals?.tokenReports);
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
    result: headChars(resultTurn?.result, SEARCH_RESULT_CHARS),
    domains: extractThreadDomains(turns),
    searchText: [...new Set(turns.filter((turn) => turn.goal !== goal).map((turn) => headChars(turn.goal, SEARCH_TURN_CHARS)))].join('\n').toLowerCase(),
  };
}

export function pruneThreads(threads, { maxEntries, maxDays }, now = Date.now()) {
  const cutoff = now - maxDays * DAY_MS;
  return (Array.isArray(threads) ? threads : [])
    .filter((thread) => thread && typeof thread === 'object' && Number(thread.updatedAt) >= cutoff)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, maxEntries);
}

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

function matchesFilter(entry, filters, now) {
  const outcome = filters?.outcome;
  if (outcome && outcome !== 'all') {
    if (outcome === 'scheduled') {
      if (!entry.scheduled) return false;
    } else {
      const entryOutcome = entry.outcome in OUTCOME_LABELS ? entry.outcome : 'error';
      if (entryOutcome !== outcome) return false;
    }
  }
  if (filters?.scheduled && !entry.scheduled) return false;
  const period = String(filters?.period ?? 'all');
  if (period === '7' || period === '7d' || period === '30' || period === '30d') {
    const days = period.startsWith('7') ? 7 : 30;
    if (!(entry.startedAt >= now - days * DAY_MS && entry.startedAt <= now)) return false;
  } else if (period === 'custom' || (!filters?.period && (filters?.dateFrom !== undefined && filters?.dateFrom !== null && filters?.dateFrom !== '' || filters?.dateTo !== undefined && filters?.dateTo !== null && filters?.dateTo !== ''))) {
    const startMs = parseDateBoundary(filters?.dateFrom, false);
    const endMs = parseDateBoundary(filters?.dateTo, true);
    if (startMs !== null && !(Number.isFinite(entry.startedAt) && entry.startedAt > 0 && entry.startedAt >= startMs)) return false;
    if (endMs !== null && !(Number.isFinite(entry.startedAt) && entry.startedAt > 0 && entry.startedAt <= endMs)) return false;
  }
  return true;
}

export function searchThreads(entries, query, filters = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const terms = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const hasBound = (value) => value !== undefined && value !== null && value !== '';
  const hasFilters = Boolean(filters && typeof filters === 'object' && (
    (filters.outcome && filters.outcome !== 'all') ||
    filters.scheduled ||
    (filters.period && filters.period !== 'all') ||
    hasBound(filters.dateFrom) ||
    hasBound(filters.dateTo)
  ));
  if (!terms.length && !hasFilters) return list;
  const now = Number.isFinite(filters?.now) ? filters.now : Date.now();
  return list.filter((entry) => {
    if (!entry) return false;
    if (hasFilters && !matchesFilter(entry, filters, now)) return false;
    if (!terms.length) return true;
    const domains = Array.isArray(entry.domains) ? entry.domains.join(' ') : '';
    const haystack = `${entry.goal || ''}\n${entry.searchText || ''}\n${entry.result || ''}\n${domains}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

const pad2 = (n) => String(n).padStart(2, '0');

export function formatDateTime(ms, now = Date.now()) {
  const date = new Date(ms);
  const year = date.getFullYear() === new Date(now).getFullYear() ? '' : `${date.getFullYear()}년 `;
  return `${year}${date.getMonth() + 1}월 ${date.getDate()}일 ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function newThreadId(now) {
  return `h_${now}_${Math.random().toString(36).slice(2, 8)}`;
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

  async getSettings() {
    if (!this.storage) return normalizeHistorySettings();
    return normalizeHistorySettings(await this.storage.get(HISTORY_SETTING_KEYS));
  }

  async list() {
    if (!this.storage) return [];
    await this.ensureMigrated();
    return structuredClone(await this.readIndex());
  }

  async get(id) {
    if (!this.storage) return null;
    await this.ensureMigrated();
    const key = threadStorageKey(id);
    const data = await this.storage.get([HISTORY_INDEX_KEY, key]);
    const index = Array.isArray(data[HISTORY_INDEX_KEY]) ? data[HISTORY_INDEX_KEY] : [];
    return index.some((entry) => entry.id === id) && data[key] ? structuredClone(data[key]) : null;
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
          for (const entry of batch) {
            const thread = bodies[threadStorageKey(entry.id)];
            if (thread) rebuilt.push(summarizeThread(thread));
          }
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

  async removeThreads(entries) {
    if (entries.length) await this.storage.remove(entries.map((entry) => threadStorageKey(entry.id)));
  }

  async writeThread(thread, others, settings, now, previousSummary = null) {
    let kept = pruneThreads([summarizeThread(thread), ...others], settings, now);
    const stale = others.filter((entry) => !kept.includes(entry));
    await this.removeThreads(stale);
    let indexNeedsRepair = stale.length > 0;
    for (;;) {
      try {
        await this.storage.set({ [threadStorageKey(thread.id)]: thread, [HISTORY_INDEX_KEY]: kept });
        return;
      } catch (err) {
        const remaining = kept.filter((entry) => entry.id !== thread.id);
        if (previousSummary) remaining.push(previousSummary);
        remaining.sort((a, b) => b.updatedAt - a.updatedAt);
        const victim = isQuotaError(err) && [...kept].reverse().find((entry) => entry.id !== thread.id);
        if (!victim) {
          if (indexNeedsRepair) await this.storage.set({ [HISTORY_INDEX_KEY]: remaining });
          throw err;
        }
        kept = kept.filter((entry) => entry !== victim);
        await this.removeThreads([victim]);
        await this.storage.set({ [HISTORY_INDEX_KEY]: remaining.filter((entry) => entry.id !== victim.id) });
        indexNeedsRepair = false;
      }
    }
  }

  async recordTurn({ threadId = null, scheduled = false, shortcutId = null, turn, now = Date.now() }) {
    if (!this.storage) return null;
    const settings = await this.getSettings();
    if (!settings.enabled) return null;
    const record = buildTurnRecord({ ...turn, maskInputs: settings.maskInputs });
    await this.ensureMigrated();
    return this.withLock(async () => {
      const index = await this.readIndex();
      const known = Boolean(threadId && index.some((entry) => entry.id === threadId));
      const existing = known ? await this.readThread(threadId) : null;
      const thread = existing || {
        id: known ? threadId : newThreadId(now),
        goal: record.goal,
        scheduled: Boolean(scheduled),
        shortcutId: typeof shortcutId === 'string' ? shortcutId : null,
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
      const next = index.filter((entry) => entry.id !== id);
      if (next.length !== index.length) await this.storage.set({ [HISTORY_INDEX_KEY]: next });
      await this.storage.remove(threadStorageKey(id));
      return next;
    });
  }

  async clear() {
    if (!this.storage) return;
    await this.ensureMigrated();
    await this.withLock(async () => {
      const index = await this.readIndex();
      await this.storage.remove([HISTORY_INDEX_KEY, HISTORY_INDEX_VERSION_KEY, ...index.map((entry) => threadStorageKey(entry.id))]);
    });
  }

  async prune(now = Date.now()) {
    if (!this.storage) return [];
    await this.ensureMigrated();
    const settings = await this.getSettings();
    return this.withLock(async () => {
      const index = await this.readIndex();
      const kept = pruneThreads(index, settings, now);
      const expired = index.filter((entry) => !kept.includes(entry));
      if (expired.length) {
        await this.storage.set({ [HISTORY_INDEX_KEY]: kept });
        await this.removeThreads(expired);
      }
      return kept;
    });
  }
}
