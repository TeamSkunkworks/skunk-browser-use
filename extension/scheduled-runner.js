import { positiveTokenBudget } from './agent/scheduler.js';

export function createScheduledDispatcher({
  connectedPanels = new Set(),
  sendMessage = (msg, cb) => {
    if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
      chrome.runtime.sendMessage(msg, cb);
    } else {
      cb?.({ accepted: false });
    }
  },
  timeoutMs = 10000,
} = {}) {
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

  function dispatchToPort(port, item) {
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;

      const cleanup = () => {
        clearTimeout(timer);
        port?.onMessage?.removeListener?.(onMsg);
        port?.onDisconnect?.removeListener?.(onDis);
      };

      const finish = (value) => {
        if (!settled) {
          settled = true;
          cleanup();
          resolve(value);
        }
      };

      const onMsg = (msg) => {
        if (msg?.type === 'SCHEDULED_RUN_RESPONSE' && msg.shortcutId === item.id) {
          finish(Boolean(msg.accepted));
        }
      };

      const onDis = () => {
        finish(false);
      };

      if (timeoutMs > 0) {
        timer = setTimeout(() => finish(false), timeoutMs);
      }

      port?.onMessage?.addListener?.(onMsg);
      port?.onDisconnect?.addListener?.(onDis);

      try {
        port.postMessage({ type: 'TRIGGER_SCHEDULED_RUN', shortcut: item });
      } catch (_) {
        finish(false);
      }
    });
  }

  function dispatchViaSendMessage(item) {
    return new Promise((resolve) => {
      try {
        sendMessage({ type: 'TRIGGER_SCHEDULED_RUN', shortcut: item }, (resp) => {
          const err = typeof chrome !== 'undefined' ? chrome.runtime?.lastError : null;
          if (err || !resp?.accepted) resolve(false);
          else resolve(true);
        });
      } catch (_) {
        resolve(false);
      }
    });
  }

  async function dispatch(item) {
    if (connectedPanels.size > 0) {
      for (const port of Array.from(connectedPanels)) {
        const accepted = await dispatchToPort(port, item);
        if (accepted) return true;
      }
      return false;
    }
    return dispatchViaSendMessage(item);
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
  locks = globalThis.navigator?.locks,
} = {}) {
  const runningIds = new Set();

  async function executeTask(shortcut, shortcutId, callback) {
    runningIds.add(shortcutId);
    let responded = false;
    const reply = (res) => {
      if (!responded) {
        responded = true;
        callback?.(res);
      }
    };

    try {
      const maxTokens = positiveTokenBudget(shortcut.maxTokens);
      const closeTabsOnSuccess = shortcut.closeTabsOnSuccess === true;
      await submit(shortcut.prompt, {
        isScheduled: true,
        ...(maxTokens ? { maxTokens } : {}),
        ...(closeTabsOnSuccess ? { closeTabsOnSuccess: true } : {}),
        ...(shortcut.replayPath ? { replayPath: shortcut.replayPath } : {}),
        shortcutId,
        shortcutTitle: shortcut.title || shortcut.command,
        onStarted: () => reply({ accepted: true }),
        onRefused: (reason) => {
          runningIds.delete(shortcutId);
          reply({ accepted: false, reason });
        },
      });
    } catch (err) {
      runningIds.delete(shortcutId);
      reply({ accepted: false, reason: err?.message || 'error' });
    } finally {
      runningIds.delete(shortcutId);
    }
  }

  function run(shortcut, callback) {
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
        await executeTask(shortcut, shortcutId, callback);
      });
      return;
    }

    executeTask(shortcut, shortcutId, callback);
  }

  return {
    run,
    runningIds,
  };
}

export function notifyScheduledRunFinished({ shortcutId, title, outcome, threadId = null, tabId = null }) {
  const runtime = globalThis.chrome?.runtime;
  if (!runtime?.sendMessage) return;
  try {
    runtime.sendMessage({ type: 'SCHEDULED_RUN_FINISHED', shortcutId, title, outcome, threadId, tabId })?.catch?.(() => {});
  } catch (_) {}
}
