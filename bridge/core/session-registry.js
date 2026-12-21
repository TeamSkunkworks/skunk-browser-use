import { WebSocket } from 'ws';
import { AgySessionError, shouldReanchor, REANCHOR_TURN_LIMIT } from '../backends/agy-session.js';
import { createAgentSession, resolveAgentBackend } from '../backends/agent-backends.js';
import { PAUSE_ABORT_REASON } from '../backends/agent-process.js';
import { devLog, supportErrorType } from './dev-log.js';
import { imageAttachmentsAllowed, normalizeExecScope } from '../../extension/shared/exec-scope.js';
import { normalizeUserInstructions } from '../../extension/settings/user-instructions.js';

const messageQueues = new WeakMap();
const queuedWork = new Set();
const closingSessions = new Set();
let shutdownCloses;

function closeTrackedSession(session) {
  const closing = (async () => session.close())();
  closingSessions.add(closing);
  shutdownCloses?.add(closing);
  return closing.finally(() => closingSessions.delete(closing));
}

export function enqueueMessage(ws, handler) {
  const prevPromise = messageQueues.get(ws) || Promise.resolve();
  const nextPromise = prevPromise
    .then(() => handler())
    .catch((err) => console.error('[Bridge] message queue error:', err))
    .finally(() => queuedWork.delete(nextPromise));
  queuedWork.add(nextPromise);
  messageQueues.set(ws, nextPromise);
  return nextPromise;
}

const activeQueries = new Map();

export function trackQuery(ws, ctrl) {
  let ctrls = activeQueries.get(ws);
  if (!ctrls) {
    ctrls = new Set();
    activeQueries.set(ws, ctrls);
  }
  ctrls.add(ctrl);
}

export function untrackQuery(ws, ctrl) {
  if (ctrl?.deadlineTimer) {
    clearTimeout(ctrl.deadlineTimer);
    ctrl.deadlineTimer = null;
  }
  const ctrls = activeQueries.get(ws);
  if (!ctrls) return;
  ctrls.delete(ctrl);
  if (ctrls.size === 0) activeQueries.delete(ws);
}

export function abortQueries(ws, { queryId = '', runId = '', reason = undefined } = {}) {
  const ctrls = activeQueries.get(ws);
  if (!ctrls) return;
  for (const ctrl of [...ctrls]) {
    if (queryId && ctrl.queryId !== queryId) continue;
    if (runId && ctrl.runId !== runId) continue;
    ctrls.delete(ctrl);
    if (ctrl.deadlineTimer) {
      clearTimeout(ctrl.deadlineTimer);
      ctrl.deadlineTimer = null;
    }
    try { ctrl.abort(reason); } catch (err) {
      console.warn('[Bridge] Failed to abort query:', err.message);
    }
  }
  if (ctrls.size === 0) activeQueries.delete(ws);
}

export function armQueryDeadline(ctrl, deadlineAt) {
  const deadline = Number(deadlineAt);
  if (!Number.isFinite(deadline) || deadline <= 0) return;
  ctrl.runDeadlineAt = deadline;
  const delay = deadline - Date.now();
  if (delay <= 0) {
    try { ctrl.abort(); } catch {}
    return;
  }
  if (delay > 2147483647) return;
  ctrl.deadlineTimer = setTimeout(() => {
    ctrl.deadlineTimer = null;
    try { ctrl.abort(); } catch {}
  }, delay);
  ctrl.deadlineTimer.unref?.();
}

const pausedRuns = new WeakMap();

function runIsPaused(ws, runId) {
  return Boolean(pausedRuns.get(ws)?.has(runId || ''));
}

export function markRunPaused(ws, runId) {
  let runs = pausedRuns.get(ws);
  if (!runs) {
    runs = new Set();
    pausedRuns.set(ws, runs);
  }
  const key = runId || '';
  runs.add(key);
  clearIdleClose(ws, sessions);
  clearIdleClose(ws, isolatedSessions);
  if (key) clearRunImagesIdle(ws, key);
}

export function unmarkRunPaused(ws, runId) {
  const runs = pausedRuns.get(ws);
  if (!runs) return;
  if (runId) runs.delete(runId);
  else runs.clear();
  if (runs.size === 0) pausedRuns.delete(ws);
}

function isClientPaused(ws) {
  return Boolean(pausedRuns.get(ws)?.size);
}

export const sessions = new Map();
export const isolatedSessions = new Map();
export const STANDBY_IDLE_LIMIT_MS = 60000;
export const standbySessions = new Map();
const standbyTimers = new Map();
const standbyMetrics = { claimed: 0, unused: 0 };

function recordStandbyOutcome(outcome) {
  standbyMetrics[outcome] += 1;
  const total = standbyMetrics.claimed + standbyMetrics.unused;
  console.log(`[Bridge] Standby: claimed=${standbyMetrics.claimed} (${(100 * standbyMetrics.claimed / total).toFixed(1)}%), unused=${standbyMetrics.unused} (${(100 * standbyMetrics.unused / total).toFixed(1)}%), pending=${standbySessions.size}`);
}

function refreshStandbyTimer(ws) {
  clearStandbyTimer(ws);
  const timer = setTimeout(() => {
    closeStandbySession(ws).catch(() => {});
  }, STANDBY_IDLE_LIMIT_MS);
  timer.unref();
  standbyTimers.set(ws, timer);
}

function clearStandbyTimer(ws) {
  const timer = standbyTimers.get(ws);
  if (!timer) return;
  clearTimeout(timer);
  standbyTimers.delete(ws);
}

export async function closeStandbySession(ws, { rethrow = false } = {}) {
  clearStandbyTimer(ws);
  const standby = standbySessions.get(ws);
  if (!standby) return;
  standbySessions.delete(ws);
  recordStandbyOutcome('unused');
  try {
    await closeTrackedSession(standby);
  } catch (err) {
    console.warn('[Bridge] Failed to close standby session:', err.message);
    if (rethrow) throw err;
  }
}

export async function closeAllStandbySessions({ rethrow = false } = {}) {
  const allWs = [...new Set([...standbySessions.keys(), ...standbyTimers.keys()])];
  const results = await Promise.allSettled(allWs.map((ws) => closeStandbySession(ws, { rethrow })));
  if (rethrow) {
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  }
}

function isLiveSession(session) {
  return typeof session.isLive === 'function'
    ? session.isLive()
    : !session.dead && Boolean(session.proc) && session.proc.exitCode == null && !session.proc.killed;
}

export function canReuseSession(ws, session, msg) {
  if (!msg?.conversationId || session.conversationId !== msg.conversationId) return false;
  if (!isLiveSession(session) || (session.backend || 'agy') !== resolveAgentBackend(msg.backend)) return false;
  const defaultEffort = session.backend && session.backend !== 'agy' ? undefined : 'low';
  return session.scope === normalizeExecScope(msg.scope)
    && (session.model || '') === (msg.model || '')
    && (session.effort || defaultEffort) === (msg.effort || defaultEffort)
    && normalizeUserInstructions(session.userInstructions) === normalizeUserInstructions(msg?.userInstructions)
    && !session.viewsImages
    && runImagesFor(ws, msg.runId).length === 0
    && !msg.screenToModel;
}

export function armStandbySession(ws, options) {
  if (resolveAgentBackend(options?.backend) !== 'agy') {
    closeStandbySession(ws).catch(() => {});
    return null;
  }
  const existing = standbySessions.get(ws);
  if (existing && isLiveSession(existing)) {
    const scope = normalizeExecScope(options?.scope);
    const model = options?.model || '';
    const effort = options?.effort || 'low';
    const matches = existing.scope === scope
      && existing.conversationId === (options?.conversationId || '')
      && (!existing.model || existing.model === model)
      && (!existing.effort || existing.effort === effort)
      && (!existing.runId || !options?.runId || existing.runId === options.runId)
      && Boolean(existing.screenToModel) === Boolean(options?.screenToModel);
    if (matches) {
      existing.userInstructions = normalizeUserInstructions(options?.userInstructions);
      if (options?.runId) existing.runId = options.runId;
      if (options?.goal) existing.goal = options.goal;
      if (options?.threadContext) existing.threadContext = options.threadContext;
      if (options?.reanchored) existing.reanchored = true;
      refreshStandbyTimer(ws);
      return existing;
    }
  }

  closeStandbySession(ws).catch(() => {});

  const standby = createSession({
    backend: 'agy',
    model: options?.model,
    effort: options?.effort,
    scope: options?.scope,
    goal: options?.goal || '',
    threadContext: options?.threadContext || [],
    runId: options?.runId || '',
    conversationId: options?.conversationId || '',
    attachments: options?.runId ? runImagesFor(ws, options.runId) : [],
    screenToModel: Boolean(options?.screenToModel),
    userInstructions: options?.userInstructions,
  }, {
    reanchored: Boolean(options?.reanchored),
  });

  standbySessions.set(ws, standby);
  refreshStandbyTimer(ws);

  standby.start().catch((err) => {
    console.warn('[Bridge] Standby session startup failed:', supportErrorType(err));
    if (standbySessions.get(ws) === standby) closeStandbySession(ws).catch(() => {});
  });
  return standby;
}

export function claimStandbySession(ws, msg, opts) {
  if (resolveAgentBackend(msg?.backend) !== 'agy') return null;
  const standby = standbySessions.get(ws);
  if (!standby) return null;
  if ((standby.conversationId || '') !== (msg?.conversationId || '')) return null;

  clearStandbyTimer(ws);
  standbySessions.delete(ws);

  const scope = normalizeExecScope(msg?.scope);
  const model = msg?.model || '';
  const effort = msg?.effort || 'low';

  const matchesScope = standby.scope === scope;
  const matchesModel = !standby.model || standby.model === model;
  const matchesEffort = !standby.effort || standby.effort === effort;
  const matchesRun = !standby.runId || !msg?.runId || standby.runId === msg.runId;
  const isAlive = isLiveSession(standby);
  const wantsScreen = imageAttachmentsAllowed(scope) && Boolean(msg?.screenToModel);
  const wantsViewer = imageAttachmentsAllowed(scope) && (runImagesFor(ws, msg?.runId).length > 0 || wantsScreen);
  const matchesViewer = Boolean(standby.viewsImages) === wantsViewer;
  const matchesScreen = Boolean(standby.screenToModel) === wantsScreen;

  if (!matchesScope || !matchesModel || !matchesEffort || !matchesRun || !isAlive || !matchesViewer || !matchesScreen) {
    recordStandbyOutcome('unused');
    closeTrackedSession(standby).catch(() => {});
    return null;
  }

  if (msg?.runId) {
    standby.runId = msg.runId;
    standby.attachments = runImagesFor(ws, msg.runId);
    if (standby.attachments.length > 0 && typeof standby.writeAttachments === 'function') {
      standby.writeAttachments();
    }
  }
  if (msg?.goal) standby.goal = msg.goal;
  if (msg?.threadContext) standby.threadContext = msg.threadContext;
  if (opts?.reanchored) standby.reanchored = true;
  if (msg?.conversationId) standby.conversationId = msg.conversationId;
  standby.userInstructions = normalizeUserInstructions(msg?.userInstructions);

  recordStandbyOutcome('claimed');
  return standby;
}

export const SESSION_IDLE_LIMIT_MS = 300000;
const idleCloseTimers = new Map();
const isolatedIdleCloseTimers = new Map();

export function sessionSlot(ws, msg) {
  const active = sessions.get(ws);
  if (msg?.conversationId) {
    if (active && !active.conversationId) {
      clearIdleClose(ws);
      sessions.delete(ws);
      isolatedSessions.set(ws, active);
      armIdleClose(ws, SESSION_IDLE_LIMIT_MS, isolatedSessions);
    }
    return sessions;
  }
  return active?.conversationId || isolatedSessions.has(ws) ? isolatedSessions : sessions;
}

function timerStore(slot) {
  return slot === isolatedSessions ? isolatedIdleCloseTimers : idleCloseTimers;
}

export function clearIdleClose(ws, slot = sessions) {
  const timers = timerStore(slot);
  const timer = timers.get(ws);
  if (!timer) return;
  clearTimeout(timer);
  timers.delete(ws);
}

export function armIdleClose(ws, limitMs = SESSION_IDLE_LIMIT_MS, slot = sessions) {
  clearIdleClose(ws, slot);
  if (isClientPaused(ws)) return;
  const timers = timerStore(slot);
  const timer = setTimeout(() => {
    timers.delete(ws);
    enqueueMessage(ws, () => closeSession(ws, slot, Boolean(slot.get(ws)?.conversationId)));
  }, limitMs);
  timer.unref();
  timers.set(ws, timer);
}

export function rememberSession(ws, session, slot = sessions) {
  slot.set(ws, session);
  return session;
}

export async function closeSession(ws, slot = sessions, closeStandby = slot === sessions, { rethrow = false } = {}) {
  clearIdleClose(ws, slot);
  let firstError = null;
  if (closeStandby) {
    try {
      await closeStandbySession(ws, { rethrow });
    } catch (err) {
      firstError = err;
    }
  }
  const session = slot.get(ws);
  if (session) {
    slot.delete(ws);
    try {
      await closeTrackedSession(session);
    } catch (err) {
      console.warn('[Bridge] Failed to close session:', err.message);
      if (rethrow && !firstError) firstError = err;
    }
  }
  if (rethrow && firstError) throw firstError;
}

export async function closeRunSession(ws, runId) {
  const standby = standbySessions.get(ws);
  if (standby && standby.runId === runId) {
    await closeStandbySession(ws);
  }
  for (const slot of [sessions, isolatedSessions]) {
    const session = slot.get(ws);
    if (session?.runId === runId && !session.conversationId) await closeSession(ws, slot, false);
  }
}

export async function closeAllSessions({ rethrow = false } = {}) {
  for (const ws of [...activeQueries.keys()]) abortQueries(ws);
  const results = await Promise.allSettled([
    closeAllStandbySessions({ rethrow }),
    ...[...sessions.keys()].map((ws) => closeSession(ws, sessions, true, { rethrow })),
    ...[...isolatedSessions.keys()].map((ws) => closeSession(ws, isolatedSessions, false, { rethrow })),
  ]);
  if (rethrow) {
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  }
}

export async function drainSessionWork() {
  shutdownCloses = new Set(closingSessions);
  for (const ws of [...activeQueries.keys()]) abortQueries(ws);
  while (queuedWork.size) await Promise.all(queuedWork);
  await closeAllSessions();
  const results = await Promise.allSettled(shutdownCloses);
  shutdownCloses = undefined;
  const failures = results.filter((result) => result.status === 'rejected');
  if (failures.length) {
    throw new AggregateError(failures.map((result) => result.reason), 'Session cleanup failed');
  }
}

const runImages = new WeakMap();
const runImageIdleTimers = new WeakMap();

function runScopedMap(storage, ws, create = false) {
  if (!ws || (typeof ws !== 'object' && typeof ws !== 'function')) return null;
  let entries = storage.get(ws);
  if (!entries && create) {
    entries = new Map();
    storage.set(ws, entries);
  }
  return entries || null;
}

function clearRunImagesIdle(ws, runId) {
  const timers = runScopedMap(runImageIdleTimers, ws);
  const timer = timers?.get(runId);
  if (!timer) return;
  clearTimeout(timer);
  timers.delete(runId);
  if (timers.size === 0) runImageIdleTimers.delete(ws);
}

export function rememberRunImages(ws, runId, images) {
  if (!runId?.trim?.() || !ws) return;
  clearRunImagesIdle(ws, runId);
  if (images.length > 0) {
    runScopedMap(runImages, ws, true).set(runId, { images, expired: false });
  }
}

export function armRunImagesIdle(ws, runId, limitMs = SESSION_IDLE_LIMIT_MS) {
  clearRunImagesIdle(ws, runId);
  const entry = runScopedMap(runImages, ws)?.get(runId);
  if (!entry?.images.length || runIsPaused(ws, runId)) return;
  const timers = runScopedMap(runImageIdleTimers, ws, true);
  const timer = setTimeout(() => {
    if (timers.get(runId) !== timer) return;
    timers.delete(runId);
    if (timers.size === 0) runImageIdleTimers.delete(ws);
    const current = runScopedMap(runImages, ws)?.get(runId);
    if (!current) return;
    console.log(`[Bridge] Dropped images of run ${runId} after ${limitMs}ms idle`);
    current.images = [];
    current.expired = true;
  }, limitMs);
  timer.unref();
  timers.set(runId, timer);
}

export function runImagesFor(ws, runId) {
  return runScopedMap(runImages, ws)?.get(runId)?.images || [];
}

export function runImagesExpired(ws, runId) {
  return runScopedMap(runImages, ws)?.get(runId)?.expired === true;
}

export function forgetRunImages(ws, runId) {
  clearRunImagesIdle(ws, runId);
  const entries = runScopedMap(runImages, ws);
  entries?.delete(runId);
  if (entries?.size === 0) runImages.delete(ws);
}

export function forgetClientRunImages(ws) {
  const entries = runScopedMap(runImages, ws);
  if (!entries) return;
  for (const runId of entries.keys()) clearRunImagesIdle(ws, runId);
  runImages.delete(ws);
  runImageIdleTimers.delete(ws);
}

const defaultSessionFactory = (msg, opts) => createAgentSession(resolveAgentBackend(msg.backend), {
  model: msg.model,
  effort: msg.effort,
  goal: msg.goal,
  threadContext: msg.threadContext,
  runId: msg.runId,
  conversationId: msg.conversationId,
  scope: msg.scope,
  mcpAllowedHosts: msg.mcpAllowedHosts,
  screenToModel: Boolean(msg.screenToModel),
  userInstructions: msg.userInstructions,
  attachments: msg.attachments || [],
  revived: Boolean(opts?.revived),
  reanchored: Boolean(opts?.reanchored),
});

let sessionFactory = defaultSessionFactory;

export function setSessionFactory(factory) {
  sessionFactory = factory;
}

export function resetSessionFactory() {
  sessionFactory = defaultSessionFactory;
}

function createSession(msg, opts) {
  return sessionFactory(msg, opts);
}

function recordSessionMeta(totals, session) {
  if (!session) return;
  const settings = session.modelSettings;
  const model = settings?.model || undefined;
  const effort = settings?.effort;
  const sessionBackend = session.backend;
  if (sessionBackend || model !== undefined || effort !== undefined) {
    totals.meta = {
      ...(sessionBackend ? { backend: sessionBackend } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
    };
  }
}

async function askSessionAttempts(ws, msg, signal, totals) {
  const backend = resolveAgentBackend(msg.backend);
  const slot = sessionSlot(ws, msg);
  let revives = 0;
  while (true) {
    signal?.throwIfAborted();
    let session = slot.get(ws);
    const sessionStartedAt = Date.now();
    let started = null;
    let fromStandby = false;
    const continues = Boolean(session) && (session.backend || 'agy') === backend
      && session.mcpAllowedHosts === msg.mcpAllowedHosts
      && (session.runId === msg.runId || (!msg.mcpAllowedHosts && canReuseSession(ws, session, msg)));
    if (!continues) {
      if (session) await closeSession(ws, slot, false);
      signal?.throwIfAborted();
      const standby = revives === 0 && !msg.mcpAllowedHosts ? claimStandbySession(ws, msg) : null;
      if (standby) {
        session = standby;
        rememberSession(ws, session, slot);
        started = session;
        fromStandby = true;
      } else {
        session = createSession({ ...msg, attachments: runImagesFor(ws, msg.runId) }, { revived: revives > 0 });
        try {
          await session.start();
        } catch (err) {
          recordSessionMeta(totals, session);
          throw err;
        }
        rememberSession(ws, session, slot);
        started = session;
        totals.sessionMs += Date.now() - sessionStartedAt;
      }
    } else if (shouldReanchor(session, msg)) {
      const reason = session.turns >= REANCHOR_TURN_LIMIT ? 'turns' : 'url';
      console.log(`[Bridge] Re-anchoring ${backend} session (${reason})`);
      const reanchored = session.runId === msg.runId;
      if (session) await closeSession(ws, slot, false);
      signal?.throwIfAborted();
      const standby = msg.mcpAllowedHosts ? null : claimStandbySession(ws, msg, { reanchored });
      if (standby) {
        session = standby;
        rememberSession(ws, session, slot);
        started = session;
        fromStandby = true;
      } else {
        session = createSession({ ...msg, attachments: runImagesFor(ws, msg.runId) }, { reanchored });
        try {
          await session.start();
        } catch (err) {
          recordSessionMeta(totals, session);
          throw err;
        }
        rememberSession(ws, session, slot);
        started = session;
        totals.sessionMs += Date.now() - sessionStartedAt;
      }
    } else if (session.runId !== msg.runId) {
      session.beginRun(msg);
    }
    const startupWaitMs = () => fromStandby
      ? (started?.initAt ? Math.max(0, started.initAt - sessionStartedAt) : 0)
      : (started?.initWaitMs || 0);
    try {
      signal?.throwIfAborted();
      attachDiscardedUsageHandler(ws, session);
      const carried = { usage: totals.usage, modelMs: totals.modelMs, reportedTokens: totals.reportedTokens, attempts: totals.attempts };
      const result = await session.ask(msg, signal, { sessionMs: () => totals.sessionMs + startupWaitMs(), carried, revives });
      return { ...result, timings: { sessionMs: totals.sessionMs + startupWaitMs(), ...result.timings } };
    } catch (err) {
      totals.sessionMs += startupWaitMs() + (err.startupMs || 0);
      totals.usage = err.usage || null;
      totals.reportedTokens = err.reportedTokens || 0;
      totals.attempts = err.attempts ?? totals.attempts;
      totals.modelMs = err.modelMs || 0;
      recordSessionMeta(totals, session);
      const recoverable = !err.budgetExhausted && err instanceof AgySessionError && err.code === 'AGY_SESSION_ENDED';
      const paused = Boolean(signal?.aborted && signal.reason === PAUSE_ABORT_REASON);
      if ((paused || err?.code === 'AGENT_PREVIOUS_PROCESS_PENDING') && session && !session.dead) {
        throw err;
      }
      if (signal?.aborted || !recoverable) {
        await closeSession(ws, slot, Boolean(msg.conversationId));
        throw err;
      }
      revives += 1;
      await closeSession(ws, slot, Boolean(msg.conversationId));
      if (revives > 2) throw err;
      console.log(`[Bridge] Reviving ${backend} session (${revives}/2): ${supportErrorType(err)}`);
    }
  }
}

function attachDiscardedUsageHandler(ws, session) {
  if (!session || session.onDiscardedUsage) return;
  session.onDiscardedUsage = (lateUsage, lateRunId, lateStep, lateQueryId, origin) => {
    const targetRunId = lateRunId || session.runId || '';
    const targetStep = Number.isInteger(lateStep) && lateStep > 0 ? lateStep : null;
    const targetQueryId = typeof lateQueryId === 'string' && lateQueryId ? lateQueryId : null;
    console.log(summarizeTurnMetrics(targetStep, lateUsage, { queueMs: 0, sessionMs: 0, modelMs: 0 }));
    devLog('late usage recorded', '', {
      kind: 'usage.late',
      runId: targetRunId,
      step: targetStep,
      requestId: origin?.requestId,
      attempt: origin?.attempt,
      data: { revives: origin?.revives },
      usage: lateUsage,
      usageUnit: 'per-turn',
      toConsole: false,
    });
    if (ws && ws.readyState === WebSocket.OPEN && typeof ws.send === 'function') {
      ws.send(JSON.stringify({
        type: 'late_usage',
        runId: targetRunId,
        step: targetStep,
        queryId: targetQueryId,
        usage: lateUsage,
      }));
    }
  };
}

export async function askSession(ws, msg, signal) {
  const totals = { usage: null, modelMs: 0, sessionMs: 0, reportedTokens: 0, attempts: 0, meta: null };
  try {
    return await askSessionAttempts(ws, msg, signal, totals);
  } catch (err) {
    err.usage = totals.usage;
    err.retries = Math.max(0, totals.attempts - 1);
    err.timings = { sessionMs: totals.sessionMs, modelMs: totals.modelMs };
    if (totals.meta) err.runLogMeta = totals.meta;
    throw err;
  }
}

function formatBridgeMs(ms) {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
}

export function summarizeTurnMetrics(step, usage, timings) {
  const t = timings || {};
  const parts = [
    `queue ${formatBridgeMs(t.queueMs || 0)}`,
    `session ${formatBridgeMs(t.sessionMs || 0)}`,
    `model ${formatBridgeMs(t.modelMs || 0)}`,
  ];
  if (usage) {
    const input = Number.isFinite(usage.inputTokens) ? ` in ${usage.inputTokens}` : '';
    const cache = Number.isFinite(usage.cacheReadTokens) ? ` (cache ${usage.cacheReadTokens})` : '';
    const output = Number.isFinite(usage.outputTokens) ? ` out ${usage.outputTokens}` : '';
    const thinking = Number.isFinite(usage.thinkingTokens) ? ` think ${usage.thinkingTokens}` : '';
    const total = Number.isFinite(usage.totalTokens) ? ` total ${usage.totalTokens}` : '';
    parts.push(`tokens${input}${cache}${output}${thinking}${total}`);
  } else {
    parts.push('tokens n/a');
  }
  return `[Bridge] Step ${step}: ${parts.join(' · ')}`;
}
