export const HISTORY_KEY = 'runHistory';
export const HISTORY_SETTING_KEYS = ['historyEnabled', 'historyMaskInputs', 'historyMaxEntries', 'historyMaxDays'];
export const DEFAULT_HISTORY_SETTINGS = Object.freeze({ enabled: true, maskInputs: true, maxEntries: 100, maxDays: 30 });
export const MASKED_INPUT = '•••';
export const OUTCOME_LABELS = Object.freeze({ done: '성공', error: '실패', stopped: '중지', paused: '상한 도달' });

const MAX_ENTRIES_CAP = 1000;
const MAX_DAYS_CAP = 3650;
const DAY_MS = 86400000;
const MIN_SCRUB_LENGTH = 3;
const LIMITS = Object.freeze({ goal: 500, result: 4000, action: 300, reason: 600, steps: 100, turns: 20 });
const INPUT_ACTIONS = new Set(['type', 'form_input', 'dialog']);
const INPUT_ACTION_PATTERN = /^(\S+)((?:\s+\[Ref [^\]]+\])?)\s+"([\s\S]*)"((?:\s+\S+)*)$/;

let sharedWriteChain = Promise.resolve();

function clip(text, limit) {
  const value = String(text ?? '');
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
}

function boundedInt(value, fallback, cap) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? Math.min(n, cap) : fallback;
}

function sum(items, pick) {
  return items.reduce((total, item) => total + (Number(pick(item)) || 0), 0);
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
  return { action: `${match[1]}${match[2]} "${MASKED_INPUT}"${match[4]}`, value: match[3] };
}

export function scrubValues(text, values) {
  let scrubbed = String(text ?? '');
  for (const value of values) {
    if (value.length >= MIN_SCRUB_LENGTH) scrubbed = scrubbed.split(value).join(MASKED_INPUT);
  }
  return scrubbed;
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
    action: clip(entry.action, LIMITS.action),
    reason: clip(maskInputs ? scrubValues(entry.reason, scrubList) : entry.reason, LIMITS.reason),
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

export function summarizeThread(thread) {
  const turns = Array.isArray(thread?.turns) ? thread.turns : [];
  const last = turns[turns.length - 1] || {};
  const tokenTurns = turns.filter((turn) => turn.metrics?.totals?.tokenReports);
  return {
    id: thread?.id || '',
    goal: thread?.goal || turns[0]?.goal || '',
    scheduled: Boolean(thread?.scheduled),
    startedAt: Number(thread?.createdAt) || Number(turns[0]?.startedAt) || 0,
    updatedAt: Number(thread?.updatedAt) || Number(last.endedAt) || 0,
    outcome: last.outcome || 'error',
    label: last.label || '',
    turnCount: turns.length,
    stepCount: sum(turns, (turn) => turn.stepCount),
    durationMs: sum(turns, (turn) => turn.durationMs),
    totalTokens: sum(tokenTurns, (turn) => turn.metrics.totals.totalTokens),
    hasTokens: tokenTurns.length > 0,
  };
}

export function pruneThreads(threads, { maxEntries, maxDays }, now = Date.now()) {
  const cutoff = now - maxDays * DAY_MS;
  return (Array.isArray(threads) ? threads : [])
    .filter((thread) => thread && typeof thread === 'object' && Number(thread.updatedAt) >= cutoff)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, maxEntries);
}

export function searchThreads(threads, query) {
  const terms = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return threads;
  return threads.filter((thread) => {
    const haystack = [thread.goal, ...(thread.turns || []).map((turn) => turn.goal)].join('\n').toLowerCase();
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
    const data = await this.storage.get([HISTORY_KEY]);
    const threads = Array.isArray(data[HISTORY_KEY]) ? data[HISTORY_KEY] : [];
    return structuredClone(threads);
  }

  async get(id) {
    return (await this.list()).find((thread) => thread.id === id) || null;
  }

  async persist(threads, keepId = '') {
    let remaining = threads;
    for (;;) {
      try {
        await this.storage.set({ [HISTORY_KEY]: remaining });
        return remaining;
      } catch (err) {
        if (!/quota/i.test(String(err?.message))) throw err;
        let dropAt = -1;
        remaining.forEach((thread, index) => {
          if (thread.id !== keepId) dropAt = index;
        });
        if (dropAt === -1) throw err;
        remaining = remaining.filter((_, index) => index !== dropAt);
      }
    }
  }

  async recordTurn({ threadId = null, scheduled = false, turn, now = Date.now() }) {
    if (!this.storage) return null;
    const settings = await this.getSettings();
    if (!settings.enabled) return null;
    const record = buildTurnRecord({ ...turn, maskInputs: settings.maskInputs });
    return this.withLock(async () => {
      const threads = await this.list();
      const index = threadId ? threads.findIndex((thread) => thread.id === threadId) : -1;
      let thread;
      if (index === -1) {
        thread = {
          id: threadId || newThreadId(now),
          goal: record.goal,
          scheduled: Boolean(scheduled),
          createdAt: record.startedAt || now,
          updatedAt: now,
          turns: [],
        };
      } else {
        [thread] = threads.splice(index, 1);
      }
      thread.turns = [...thread.turns, record].slice(-LIMITS.turns);
      thread.updatedAt = now;
      await this.persist(pruneThreads([thread, ...threads], settings, now), thread.id);
      return thread;
    });
  }

  async remove(id) {
    if (!this.storage) return [];
    return this.withLock(async () => {
      const threads = (await this.list()).filter((thread) => thread.id !== id);
      await this.storage.set({ [HISTORY_KEY]: threads });
      return threads;
    });
  }

  async clear() {
    if (!this.storage) return;
    await this.withLock(() => this.storage.set({ [HISTORY_KEY]: [] }));
  }

  async prune(now = Date.now()) {
    if (!this.storage) return [];
    const settings = await this.getSettings();
    return this.withLock(async () => {
      const threads = await this.list();
      const pruned = pruneThreads(threads, settings, now);
      if (pruned.length !== threads.length) await this.storage.set({ [HISTORY_KEY]: pruned });
      return pruned;
    });
  }
}
