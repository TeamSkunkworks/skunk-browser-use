import { positiveTokenBudget } from './agent/scheduler.js';
import { formatHistoryExport } from './history-export.js';
import { replayInputSlots } from './agent/replay.js';
import { resolveShortcutPrompt, resolveShortcutReplayPath, shortcutReplayInputs } from './shortcut-template.js';
import { evaluateWatchCondition, readWatchedSnapshot } from './scheduled-watch.js';

const SECRET_PLACEHOLDER = /\{\{\s*secret:[^{}]*\}\}/;

export function containsSecretReference(value) {
  if (typeof value === 'string') return SECRET_PLACEHOLDER.test(value);
  if (Array.isArray(value)) return value.some(containsSecretReference);
  if (value && typeof value === 'object') return Object.values(value).some(containsSecretReference);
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

export function createScheduledDispatcher({
  connectedPanels = new Set(),
  timeoutMs = 30000,
  onAccepted = () => {},
} = {}) {
  const pendingIds = new Set();

  function addPanel(port) {
    connectedPanels.add(port);
    port?.onDisconnect?.addListener?.(() => {
      connectedPanels.delete(port);
    });
  }

  function removePanel(port) {
    connectedPanels.delete(port);
  }

  function hasPanels() {
    return connectedPanels.size > 0;
  }

  function dispatchRequest(item, send, subscribe = () => () => {}) {
    pendingIds.add(item.id);
    return new Promise((resolve, reject) => {
      let responded = false;
      let timer = null;
      let unsubscribe = () => {};

      const finish = (accepted) => {
        if (responded) return;
        responded = true;
        clearTimeout(timer);
        unsubscribe();
        if (!accepted) {
          pendingIds.delete(item.id);
          resolve(false);
          return;
        }
        Promise.resolve().then(() => onAccepted(item)).then(() => {
          pendingIds.delete(item.id);
          resolve(true);
        }).catch((err) => {
          console.warn(`[ScheduledDispatcher] Failed to record scheduled run (${item.id}):`, err?.message || err);
          reject(err);
        });
      };

      if (timeoutMs > 0) {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }
      unsubscribe = subscribe(finish);
      try {
        send(finish);
      } catch {
        finish(false);
      }
    });
  }

  function dispatchToPort(port, item) {
    return dispatchRequest(item, () => {
      port.postMessage({ type: 'TRIGGER_SCHEDULED_RUN', shortcut: item });
    }, (finish) => {
      const onMsg = (msg) => {
        if (msg?.type === 'SCHEDULED_RUN_RESPONSE' && msg.shortcutId === item.id) {
          finish(Boolean(msg.accepted));
        }
      };
      const onDis = () => finish(false);
      port?.onMessage?.addListener?.(onMsg);
      port?.onDisconnect?.addListener?.(onDis);
      return () => {
        port?.onMessage?.removeListener?.(onMsg);
        port?.onDisconnect?.removeListener?.(onDis);
      };
    });
  }

  async function dispatch(item) {
    if (pendingIds.has(item.id)) return false;
    for (const port of Array.from(connectedPanels)) {
      const accepted = await dispatchToPort(port, item);
      if (accepted) return true;
      if (accepted === null) return false;
    }
    return false;
  }

  return {
    addPanel,
    removePanel,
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
  tabs = globalThis.chrome?.tabs,
  downloadBlob,
  prepareExport = (value) => value,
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
    const reply = (res) => {
      if (!responded) {
        responded = true;
        callback?.(res);
      }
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
        reply({ accepted: true });
        await checkWatch(shortcut, shortcutId, resolved.text, tabId);
        return true;
      }
      await submitScheduledRun(shortcut, shortcutId, resolved.text, {
        onStarted: () => reply({ accepted: true }),
        onRefused: (reason) => {
          runningIds.delete(shortcutId);
          reply({ accepted: false, reason });
        },
      });
      reply({ accepted: false, reason: 'not_started' });
      return false;
    } catch (err) {
      runningIds.delete(shortcutId);
      reply({ accepted: false, reason: err?.message || 'error' });
      return false;
    } finally {
      runningIds.delete(shortcutId);
    }
  }

  async function submitScheduledRun(shortcut, shortcutId, text, { onStarted, onExecutionStarted, onRefused, allowReplay = true }) {
    const candidateReplayPath = allowReplay && shortcut.replayPath && !shortcut.resultSchema ? shortcut.replayPath : null;
    const replayInputs = candidateReplayPath
      ? shortcutReplayInputs(shortcut.prompt, {}, replayInputSlots(candidateReplayPath))
      : {};
    const replayPath = resolveShortcutReplayPath(shortcut.prompt, text, candidateReplayPath, replayInputs);
    const maxTokens = positiveTokenBudget(shortcut.maxTokens);
    const closeTabsOnSuccess = shortcut.closeTabsOnSuccess === true;
    let finishedRun = null;
    const result = await submit(text, {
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
      onStarted,
      onExecutionStarted,
      onRefused,
      onFinished: (info) => {
        finishedRun = info;
      },
    });
    const completed = finishedRun ?? (result && typeof result === 'object' ? result : null);
    if (completed) {
      saveScheduledRunResult({
        shortcut,
        outcome: completed.outcome,
        thread: completed.thread,
        hasSecret: completed.hasSecret === true,
        downloadBlob,
        prepareExport,
      });
    }
    return result;
  }

  async function checkWatch(shortcut, shortcutId, promptText, tabId) {
    const notifyWatch = (outcome, watchReason) => notifyWatchResult({
      shortcutId, title: shortcut.title || shortcut.command, outcome, watchReason, tabId, watchCheck: true,
    });
    const watch = shortcut.schedule;
    try {
      const { digest, kept } = await readWatchedSnapshot({
        url: watch.url,
        phrase: watch.phrase,
        selector: watch.selector,
        tabs,
        readText: readWatchedText,
        createTab: createWatchTab ? (url) => createWatchTab(url, tabId) : undefined,
        onTabRemoved: unregisterWatchTab ? (watchTabId) => unregisterWatchTab(watchTabId, tabId) : undefined,
      });
      if (shortcut.lastDigest == null) {
        await saveWatchDigest(shortcutId, digest, watch);
        return;
      }
      if (digest === shortcut.lastDigest) return;
      const conditionStatus = evaluateWatchCondition(watch.condition, kept);
      if (conditionStatus === 'unmet') {
        await saveWatchDigest(shortcutId, digest, watch);
        return;
      }
      if (conditionStatus === 'undetermined') {
        const watchReason = watch.condition.kind === 'lte' ? 'number_lte' : 'number_gte';
        if ((await notifyWatch('error', watchReason)) !== false) {
          await saveWatchDigest(shortcutId, digest, watch);
        }
        return;
      }
      if (shortcut.schedule.mode !== 'run') {
        if ((await notifyWatch('changed')) !== false) {
          await saveWatchDigest(shortcutId, digest, watch);
        }
        return;
      }
      const occurrenceTimestamp = shortcut.occurrenceTimestamp;
      if (!(await beginWatchRun?.(shortcutId, digest, watch, occurrenceTimestamp, shortcut.lastDigest))) return;
      let started = false;
      try {
        const result = await submitScheduledRun(shortcut, shortcutId, `${promptText}\n\n감시 대상 페이지 주소: ${watch.url}`, {
          allowReplay: false,
          onExecutionStarted: async () => {
            if (!(await markWatchRunExecutionStarted?.(shortcutId, watch, occurrenceTimestamp))) {
              throw new Error('watch_run_not_recorded');
            }
            started = true;
          },
        });

        if (result === false) started = false;
      } finally {
        await finishWatchRun?.(shortcutId, watch, occurrenceTimestamp, started);
      }
      if (!started) await notifyWatch('error', 'refused');
    } catch (error) {
      console.warn('[ScheduledWatch] Check failed:', error?.message || error);
      await notifyWatch('error', error?.watchReason);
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
    })?.catch?.(() => {});
  } catch {}
}
