import { positiveTokenBudget, watchStateChanged } from './scheduler.js';
import { formatHistoryExport } from '../history/history-export.js';
import { replayInputSlots } from '../agent/replay.js';
import { resolveShortcutPrompt, resolveShortcutReplayPath, shortcutReplayInputs } from './shortcut-template.js';
import { evaluateWatchCondition, readWatchedSnapshot } from './scheduled-watch.js';

const SECRET_PLACEHOLDER = /\{\{\s*secret:[^{}]*\}\}/;

export function containsSecretReference(value) {
  if (typeof value === 'string') return SECRET_PLACEHOLDER.test(value);
  if (Array.isArray(value)) return value.some(containsSecretReference);
  if (value && typeof value === 'object') return Object.entries(value).some(([key, item]) => containsSecretReference(key) || containsSecretReference(item));
  return false;
}

export function scheduledResultFilename(shortcut, now = Date.now()) {
  const raw = typeof shortcut === 'string'
    ? shortcut
    : (shortcut?.command || shortcut?.title || shortcut?.id || 'task');
  const slug = String(raw)
    .replace(/^\/+/, '')
    .replace(/[\u0000-\u001f\u007f/\\?%*:|"<>\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 60) || 'task';
  const stamp = now instanceof Date
    ? now.getTime()
    : (Number.isFinite(now) && now > 0 ? Math.floor(now) : Date.now());
  return `agy-예약-${slug}-${stamp}.md`;
}

export function saveScheduledRunResult({
  shortcut,
  outcome,
  thread,
  hasSecret = false,
  downloadBlob,
  prepareExport = (value) => value,
  now = Date.now(),
} = {}) {
  if (shortcut?.saveOnComplete !== true || outcome !== 'done' || !thread || typeof downloadBlob !== 'function') {
    return false;
  }
  const preparedShortcut = prepareExport(shortcut);
  const rawThread = Array.isArray(thread) ? thread[0] : thread;
  const preparedThread = prepareExport(rawThread);
  if (!preparedThread || hasSecret || containsSecretReference(preparedShortcut) || containsSecretReference(preparedThread)) {
    return false;
  }
  const content = formatHistoryExport([preparedThread], 'markdown');
  if (containsSecretReference(content)) return false;
  const timestamp = preparedThread.updatedAt || preparedThread.turns?.at(-1)?.endedAt || now;
  try {
    downloadBlob(
      new Blob([content], { type: 'text/markdown;charset=utf-8' }),
      scheduledResultFilename(preparedShortcut, timestamp),
    );
    return true;
  } catch {
    return false;
  }
}

function isNotificationWatch(item) {
  return item?.schedule?.type === 'watch' && item?.schedule?.mode === 'notify';
}

function notificationWatchKey(item) {
  return `${item.id}\u0000${item.occurrenceTimestamp}`;
}

export async function runDueScheduleItems(dueList, {
  checkNotificationWatch,
  dispatchItem,
  inflightWatches,
  onDispatchError = (item, err) => {
    console.warn(
      `[ScheduledDispatcher] Failed to dispatch scheduled run (${item?.id}, occurrenceTimestamp=${item?.occurrenceTimestamp}):`,
      err?.message || err,
    );
  },
}) {
  const started = [];
  const claimed = [];
  for (const item of dueList) {
    if (!isNotificationWatch(item)) continue;
    const key = notificationWatchKey(item);
    if (inflightWatches.has(key)) continue;
    inflightWatches.add(key);
    claimed.push({ item, key });
  }
  for (const { item, key } of claimed) {
    const startedWatch = Promise.resolve()
      .then(() => checkNotificationWatch(item))
      .finally(() => {
        inflightWatches.delete(key);
      });
    startedWatch.catch(() => {});
    started.push(startedWatch);
  }
  for (const item of dueList) {
    if (isNotificationWatch(item)) continue;
    try {
      await dispatchItem(item);
    } catch (err) {
      await Promise.resolve(onDispatchError(item, err)).catch((handlerErr) => {
        console.warn(
          `[ScheduledDispatcher] Failed to handle dispatch error (${item?.id}, occurrenceTimestamp=${item?.occurrenceTimestamp}):`,
          handlerErr?.message || handlerErr,
        );
      });
    }
  }
  return started;
}

export function createScheduledDispatcher({
  connectedPanels = new Set(),
  timeoutMs = 30000,
  onDispatching = () => true,
  isActive = () => false,
  onActiveTimeout = () => {},
  onAccepted = () => {},
  onRefused = () => {},
  onUncertain = () => {},
} = {}) {
  const pendingIds = new Set();

  function addPanel(port) {
    connectedPanels.add(port);
    port?.onDisconnect?.addListener?.(() => {
      connectedPanels.delete(port);
    });
  }

  function hasPanels() {
    return connectedPanels.size > 0;
  }

  function dispatchRequest(item, port, send, subscribe = () => () => {}) {
    const pendingId = item.occurrenceTimestamp == null
      ? item.id
      : `${item.id}\u0000${item.occurrenceTimestamp}`;
    pendingIds.add(pendingId);
    return new Promise((resolve, reject) => {
      let responded = false;
      let timer = null;
      let unsubscribe = () => {};

      let dispatchedItem = item;

      const finish = (accepted, uncertain = false) => {
        if (responded) return;
        responded = true;
        clearTimeout(timer);
        unsubscribe();
        Promise.resolve().then(() => {
          if (accepted) return onAccepted(dispatchedItem, port);
          return uncertain ? onUncertain(dispatchedItem, port) : onRefused(dispatchedItem, port);
        }).then(() => {
          pendingIds.delete(pendingId);
          resolve(uncertain ? null : accepted);
        }).catch((err) => {
          console.warn(`[ScheduledDispatcher] Failed to record scheduled run (${item.id}):`, err?.message || err);
          if (!accepted && !uncertain) pendingIds.delete(pendingId);
          reject(err);
        });
      };

      const handleMissingResponse = () => {
        if (responded) return;
        if (connectedPanels.has(port) && isActive(dispatchedItem, port)) {
          responded = true;
          clearTimeout(timer);
          unsubscribe();
          pendingIds.delete(pendingId);
          onActiveTimeout(dispatchedItem, port);
          resolve(null);
          return;
        }
        finish(false, true);
      };

      const start = async () => {
        try {
          const dispatchMeta = await onDispatching(item, port);
          if (dispatchMeta === false) {
            pendingIds.delete(pendingId);
            resolve(null);
            return;
          }
          if (dispatchMeta && typeof dispatchMeta === 'object') {
            dispatchedItem = { ...item, ...dispatchMeta };
          }
          if (timeoutMs > 0) {
            timer = setTimeout(() => {
              timer = null;
              handleMissingResponse();
            }, timeoutMs);
          }
          unsubscribe = subscribe(finish, dispatchedItem);
          try {
            send(finish, dispatchedItem);
          } catch {
            handleMissingResponse();
          }
        } catch (err) {
          pendingIds.delete(pendingId);
          reject(err);
        }
      };

      start();
    });
  }

  function dispatchToPort(port, item) {
    return dispatchRequest(item, port, (_finish, dispatchedItem) => {
      port.postMessage({ type: 'TRIGGER_SCHEDULED_RUN', shortcut: dispatchedItem });
    }, (finish, dispatchedItem) => {
      const onMsg = (msg) => {
        if (msg?.type === 'SCHEDULED_RUN_RESPONSE'
          && msg.shortcutId === item.id
          && (item.occurrenceTimestamp == null || msg.occurrenceTimestamp === item.occurrenceTimestamp)
          && (!Number.isSafeInteger(dispatchedItem?.attempts)
            || !Number.isSafeInteger(msg.attempts)
            || msg.attempts === dispatchedItem.attempts)) {
          finish(Boolean(msg.accepted));
        }
      };
      const onDis = () => finish(false, true);
      port?.onMessage?.addListener?.(onMsg);
      port?.onDisconnect?.addListener?.(onDis);
      return () => {
        port?.onMessage?.removeListener?.(onMsg);
        port?.onDisconnect?.removeListener?.(onDis);
      };
    });
  }

  async function dispatch(item) {
    const pendingId = item.occurrenceTimestamp == null
      ? item.id
      : `${item.id}\u0000${item.occurrenceTimestamp}`;
    if (pendingIds.has(pendingId)) return false;
    for (const port of Array.from(connectedPanels)) {
      if (!connectedPanels.has(port)) continue;
      const accepted = await dispatchToPort(port, item);
      if (accepted) return true;
      if (accepted === null) return false;
    }
    return false;
  }

  return {
    addPanel,
    hasPanels,
    dispatch,
    connectedPanels,
  };
}
export function createScheduledRunner({
  submit,
  validateOccurrence,
  locks = globalThis.navigator?.locks,
  saveWatchDigest,
  beginWatchRun,
  markWatchRunExecutionStarted,
  finishWatchRun,
  createWatchTab,
  unregisterWatchTab,
  readWatchedText,
  watchTimeoutMs,
  reloadStoredShortcut,
  tabs = globalThis.chrome?.tabs,
  downloadBlob,
  prepareExport = (value) => value,
  onAccepted = () => {},
  onStarted = () => {},
  onFinished = () => {},
  notifyWatchResult = notifyScheduledRunFinished,
} = {}) {
  const runningIds = new Set();
  const reportedInvalid = new Set();

  function reportInvalidTemplate(shortcut, shortcutId) {
    const key = `${shortcutId}\u0000${shortcut.prompt}`;
    if (reportedInvalid.has(key)) return;
    reportedInvalid.add(key);
    notifyScheduledRunFinished({
      shortcutId,
      title: shortcut.title || shortcut.command,
      outcome: 'error',
    });
  }

  async function executeTask(shortcut, shortcutId, callback, tabId) {
    runningIds.add(shortcutId);
    let responded = false;
    let accepted = false;
    let finished = false;
    const reply = (res) => {
      if (!responded) {
        responded = true;
        callback?.(res);
      }
    };
    const accept = () => {
      if (accepted) return;
      accepted = true;
      onAccepted(shortcut);
      reply({ accepted: true });
    };
    const markStarted = async () => {
      const result = await onStarted(shortcut);
      if (result === null) {
        throw Object.assign(new Error('예약 설정이 바뀌어 실행을 시작하지 않았습니다.'), { outcome: 'stopped' });
      }
      return result;
    };
    const finish = async (outcome) => {
      if (finished) return;
      finished = true;
      await onFinished(shortcut, outcome);
    };

    try {
      if (validateOccurrence) {
        shortcut = await validateOccurrence(shortcut);
        if (!shortcut) {
          reply({ accepted: false, reason: 'stale_occurrence' });
          return false;
        }
      }
      const resolved = resolveShortcutPrompt(shortcut.prompt);
      if (!resolved.ok) {
        reportInvalidTemplate(shortcut, shortcutId);
        throw new Error(resolved.error);
      }
      if (shortcut.schedule?.type === 'watch') {
        accept();
        const interruption = await checkWatch(shortcut, shortcutId, resolved.text, tabId, {
          onStarted: markStarted,
          onFinished: finish,
        });
        return interruption == null;
      }
      await submitScheduledRun(shortcut, shortcutId, resolved.text, {
        onAccepted: accept,
        onStarted: markStarted,
        onFinished: finish,
        onRefused: (reason) => {
          runningIds.delete(shortcutId);
          reply({ accepted: false, reason });
        },
      });
      if (!accepted) reply({ accepted: false, reason: 'not_started' });
      return accepted;
    } catch (err) {
      if (accepted && !finished) await finish('error').catch(() => {});
      runningIds.delete(shortcutId);
      reply({ accepted: false, reason: err?.message || 'error' });
      return false;
    } finally {
      runningIds.delete(shortcutId);
    }
  }

  async function submitScheduledRun(shortcut, shortcutId, text, {
    onAccepted,
    onStarted,
    onExecutionStarted,
    shouldNotifyScheduledResult,
    onFinished: reportFinished,
    onRefused,
  }, { reportOutcome = true, allowReplay = true } = {}) {
    const candidateReplayPath = allowReplay && shortcut.replayPath && !shortcut.resultSchema ? shortcut.replayPath : null;
    const replayInputs = candidateReplayPath
      ? shortcutReplayInputs(shortcut.prompt, {}, replayInputSlots(candidateReplayPath))
      : {};
    const replayPath = resolveShortcutReplayPath(shortcut.prompt, text, candidateReplayPath, replayInputs);
    const maxTokens = positiveTokenBudget(shortcut.maxTokens);
    const closeTabsOnSuccess = shortcut.closeTabsOnSuccess === true;
    let finishedRun = null;
    let result;
    try {
      result = await submit(text, {
        isScheduled: true,
        ...(maxTokens ? { maxTokens } : {}),
        ...(closeTabsOnSuccess ? { closeTabsOnSuccess: true } : {}),
        ...(shortcut.allowRisky === true ? { allowRisky: true } : {}),
        notifyOnChangeOnly: shortcut.notifyOnChangeOnly === true,
        saveOnComplete: shortcut.saveOnComplete === true,
        ...(replayPath ? { replayPath, replayInputs } : {}),
        ...(shortcut.resultSchema ? { resultSchema: shortcut.resultSchema } : {}),
        shortcutId,
        shortcutTitle: shortcut.title || shortcut.command,
        onAccepted,
        onStarted,
        onExecutionStarted,
        shouldNotifyScheduledResult,
        onRefused,
        onFinished: (info) => {
          finishedRun = info;
        },
      });
    } catch (err) {
      if (reportOutcome && finishedRun) await reportFinished(finishedRun.outcome);
      throw err;
    }
    const completed = finishedRun ?? (result && typeof result === 'object' ? result : null);
    if (completed) {
      if (reportOutcome) await reportFinished(completed.outcome);
      saveScheduledRunResult({
        shortcut,
        outcome: completed.outcome,
        thread: completed.thread,
        hasSecret: completed.hasSecret === true,
        downloadBlob,
        prepareExport,
      });
    }
    return result === false ? false : completed ?? result;
  }

  async function recheckWatch(shortcutId, watch) {
    if (typeof reloadStoredShortcut !== 'function') return null;
    let stored;
    try {
      stored = await reloadStoredShortcut(shortcutId);
    } catch (error) {
      console.warn('[ScheduledWatch] Could not reload watch:', error?.message || error);
      return 'retry';
    }
    return !stored || watchStateChanged(stored.schedule ?? {}, watch) ? 'stopped' : null;
  }

  async function checkWatch(shortcut, shortcutId, promptText, tabId, { onStarted, onFinished }) {
    const notifyWatch = (outcome, watchReason) => notifyWatchResult({
      shortcutId, title: shortcut.title || shortcut.command, outcome, watchReason, tabId, watchCheck: true,
    });
    const watch = shortcut.schedule;
    let outcome = 'done';
    try {
      await onStarted();
      let snapshot;
      let readError;
      try {
        snapshot = await readWatchedSnapshot({
          url: watch.url,
          phrase: watch.phrase,
          selector: watch.selector,
          tabs,
          readText: readWatchedText,
          timeoutMs: watchTimeoutMs,
          createTab: createWatchTab ? (url) => createWatchTab(url, tabId) : undefined,
          onTabRemoved: unregisterWatchTab ? (watchTabId) => unregisterWatchTab(watchTabId, tabId) : undefined,
        });
      } catch (error) {
        readError = error;
      }
      const interruption = await recheckWatch(shortcutId, watch);
      if (interruption) {
        outcome = interruption;
        return interruption;
      }
      if (!snapshot) throw readError;
      const { digest, kept } = snapshot;
      const persistWatchDigest = async () => {
        if ((await saveWatchDigest(shortcutId, digest, watch)) === false) {
          outcome = 'stopped';
          return false;
        }
        return true;
      };
      if (shortcut.lastDigest == null) {
        if (!(await persistWatchDigest())) return 'stopped';
        return;
      }
      if (digest === shortcut.lastDigest) return;
      const conditionStatus = evaluateWatchCondition(watch.condition, kept);
      if (conditionStatus === 'unmet') {
        if (!(await persistWatchDigest())) return 'stopped';
        return;
      }
      if (conditionStatus === 'undetermined') {
        const watchReason = watch.condition.kind === 'lte' ? 'number_lte' : 'number_gte';
        outcome = 'error';
        if ((await notifyWatch('error', watchReason)) !== false) {
          if (!(await persistWatchDigest())) return 'stopped';
        }
        return;
      }
      if (shortcut.schedule.mode !== 'run') {
        if ((await notifyWatch('changed')) !== false) {
          if (!(await persistWatchDigest())) return 'stopped';
        }
        return;
      }
      const occurrenceTimestamp = shortcut.occurrenceTimestamp;
      if (!(await beginWatchRun?.(shortcutId, digest, watch, occurrenceTimestamp, shortcut.lastDigest))) return;
      let started = false;
      let recordingFailed = false;
      let completed;
      try {
        completed = await submitScheduledRun(shortcut, shortcutId, `${promptText}\n\n감시 대상 페이지 주소: ${watch.url}`, {
          onExecutionStarted: async () => {
            try {
              started = Boolean(await markWatchRunExecutionStarted?.(shortcutId, watch, occurrenceTimestamp));
            } catch (error) {
              console.warn('[ScheduledWatch] Could not record execution start:', error?.message || error);
              started = false;
            }
            if (!started) {
              recordingFailed = true;
              throw Object.assign(new Error('watch_run_not_recorded'), { watchReason: 'not_recorded' });
            }
            started = true;
          },
          shouldNotifyScheduledResult: () => !recordingFailed,
        }, { reportOutcome: false, allowReplay: false });

        if (completed === false) started = false;
      } finally {
        await finishWatchRun?.(shortcutId, watch, occurrenceTimestamp, started);
      }
      if (started && completed?.outcome) outcome = completed.outcome;
      if (!started) {
        outcome = 'error';
        await notifyWatch('error', recordingFailed ? 'not_recorded' : 'refused');
      }
    } catch (error) {
      if (error?.outcome === 'stopped') {
        outcome = 'stopped';
        return outcome;
      }
      outcome = 'error';
      console.warn('[ScheduledWatch] Check failed:', error?.message || error);
      await notifyWatch('error', error?.watchReason);
    } finally {
      await onFinished(outcome === 'retry' ? 'stopped' : outcome);
    }
  }

  function run(shortcut, callback, tabId) {
    if (!shortcut?.prompt) {
      callback?.({ accepted: false, reason: 'invalid_shortcut' });
      return;
    }
    const shortcutId = shortcut.id || shortcut.command || shortcut.prompt;
    if (runningIds.has(shortcutId)) {
      callback?.({ accepted: false, reason: 'already_running' });
      return;
    }

    if (typeof locks?.request === 'function') {
      locks.request(`agy-schedule-run-${shortcutId}`, { ifAvailable: true }, async (lock) => {
        if (!lock) {
          callback?.({ accepted: false, reason: 'locked_by_another_panel' });
          return;
        }
        await executeTask(shortcut, shortcutId, callback, tabId);
      });
      return;
    }

    executeTask(shortcut, shortcutId, callback, tabId);
  }
  async function checkNotifyWatch(shortcut, tabId = null) {
    if (!shortcut?.prompt || shortcut.schedule?.type !== 'watch' || shortcut.schedule.mode !== 'notify') return false;
    const shortcutId = shortcut.id || shortcut.command || shortcut.prompt;
    if (runningIds.has(shortcutId)) return false;
    if (typeof locks?.request === 'function') {
      return locks.request(`agy-schedule-run-${shortcutId}`, { ifAvailable: true }, async (lock) => {
        if (!lock) return false;
        return executeTask(shortcut, shortcutId, () => {}, tabId);
      });
    }
    return executeTask(shortcut, shortcutId, () => {}, tabId);
  }

  return {
    run,
    checkNotifyWatch,
    runningIds,
  };
}


export function createScheduledRunPortTracker({ postMessage, refusalRetryDelayMs = 1000 } = {}) {
  const activeRuns = new Map();
  const pendingRefusals = new Map();
  const retryTimers = new Map();
  const keyOf = (id, occurrenceTimestamp) => `${id}\u0000${occurrenceTimestamp}`;
  const send = (message) => {
    try {
      postMessage?.(message);
    } catch {}
  };

  const clearRetryTimer = (key) => {
    const timer = retryTimers.get(key);
    if (!timer) return;
    clearTimeout(timer);
    retryTimers.delete(key);
  };

  const isSameAttempt = (left, right) => (
    !Number.isSafeInteger(left)
    || !Number.isSafeInteger(right)
    || left === right
  );

  const settle = ({ id, occurrenceTimestamp, attempts }) => {
    const key = keyOf(id, occurrenceTimestamp);
    const pending = pendingRefusals.get(key);
    if (pending && isSameAttempt(pending.attempts, attempts)) {
      clearRetryTimer(key);
      pendingRefusals.delete(key);
    }
    const active = activeRuns.get(key);
    if (!active || !isSameAttempt(active.attempts, attempts)) return false;
    activeRuns.delete(key);
    send({
      type: 'SCHEDULED_RUN_SETTLED',
      shortcutId: id,
      occurrenceTimestamp,
      ...(Number.isSafeInteger(active.attempts) ? { attempts: active.attempts } : {}),
    });
    return true;
  };

  return {
    announce(item) {
      const { id, occurrenceTimestamp, attempts } = item;
      const key = keyOf(id, occurrenceTimestamp);
      if (!Number.isSafeInteger(occurrenceTimestamp)) return false;
      const existing = activeRuns.get(key);
      if (existing && isSameAttempt(existing.attempts, attempts)) return false;
      const run = {
        shortcutId: id,
        occurrenceTimestamp,
        title: item.title || item.command,
        ...(Number.isSafeInteger(attempts) ? { attempts } : {}),
      };
      activeRuns.set(key, run);
      send({ type: 'SCHEDULED_RUN_ACTIVE', ...run });
      return true;
    },
    settle,
    respond(item, resp, tracked) {
      const message = {
        type: 'SCHEDULED_RUN_RESPONSE',
        shortcutId: item.id,
        occurrenceTimestamp: item.occurrenceTimestamp,
        ...(Number.isSafeInteger(item.attempts) ? { attempts: item.attempts } : {}),
        ...resp,
      };
      if (tracked && !resp?.accepted) {
        pendingRefusals.set(keyOf(item.id, item.occurrenceTimestamp), message);
      }
      send(message);
    },
    acknowledgeRefusal({ shortcutId, occurrenceTimestamp, attempts }) {
      const key = keyOf(shortcutId, occurrenceTimestamp);
      const pending = pendingRefusals.get(key);
      if (!pending) return false;
      if (!isSameAttempt(pending.attempts, attempts)) {
        return false;
      }
      clearRetryTimer(key);
      pendingRefusals.delete(key);
      return settle({ id: shortcutId, occurrenceTimestamp, attempts: pending.attempts });
    },
    retryRefusal({ shortcutId, occurrenceTimestamp, attempts }) {
      const key = keyOf(shortcutId, occurrenceTimestamp);
      const pending = pendingRefusals.get(key);
      if (!pending) return false;
      if (Number.isSafeInteger(pending.attempts)
        && Number.isSafeInteger(attempts)
        && pending.attempts !== attempts) {
        return false;
      }
      if (retryTimers.has(key)) return true;
      const timer = setTimeout(() => {
        retryTimers.delete(key);
        const current = pendingRefusals.get(key);
        if (current) send(current);
      }, refusalRetryDelayMs);
      retryTimers.set(key, timer);
      return true;
    },
    syncOnConnect(port) {
      for (const run of activeRuns.values()) {
        port.postMessage({ type: 'SCHEDULED_RUN_ACTIVE', ...run });
      }
      for (const refusal of pendingRefusals.values()) {
        port.postMessage(refusal);
      }
    },
    hasActive(id, occurrenceTimestamp) {
      return activeRuns.has(keyOf(id, occurrenceTimestamp));
    },
    hasPendingRefusal(id, occurrenceTimestamp) {
      return pendingRefusals.has(keyOf(id, occurrenceTimestamp));
    },
  };
}

export function notifyScheduledRunFinished({ shortcutId, title, outcome, threadId = null, tabId = null, notifyOnChangeOnly = false, comparisonStatus = 'unavailable', watchReason, historyNotice, watchCheck }) {
  const runtime = globalThis.chrome?.runtime;
  if (!runtime?.sendMessage) return;
  try {
    runtime.sendMessage({ type: 'SCHEDULED_RUN_FINISHED', shortcutId, title, outcome, threadId, tabId, notifyOnChangeOnly, comparisonStatus, watchReason, historyNotice, watchCheck })?.catch?.(() => {});
  } catch {}
}

export function notifyInteractiveRunFinished({
  outcome,
  threadId = null,
  tabId = null,
  durationMs = 0,
  panelVisible = true,
  waiting = false,
  confirmationId,
} = {}) {
  const runtime = globalThis.chrome?.runtime;
  if (!runtime?.sendMessage) return;
  try {
    runtime.sendMessage({
      type: 'INTERACTIVE_RUN_FINISHED',
      outcome,
      threadId,
      tabId,
      durationMs,
      panelVisible,
      waiting,
      ...(confirmationId ? { confirmationId } : {}),
    })?.catch?.(() => {});
  } catch {}
}
