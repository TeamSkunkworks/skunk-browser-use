import { agentCliName } from '../shared/agent-backend.js';
import { positiveTokenBudget } from '../schedule/scheduler.js';
import { t } from '../shared/i18n.js';
import { formatRunResult, handleMcpPanelRequest, mcpNotice, mcpRefusalText } from './mcp-panel.js';
import { resolveShortcutPrompt } from '../schedule/shortcut-template.js';

function redactHistoryRecord(record, vault) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return vault.redact(record);
  const { id, ...rest } = record;
  const identity = typeof id === 'string' ? { id } : {};
  if (!Array.isArray(rest.batch?.rows)) return { ...identity, ...vault.redact(rest) };

  const { batch: { rows, ...batch }, ...fields } = rest;
  return {
    ...identity,
    ...vault.redact(fields),
    batch: {
      ...vault.redact(batch),
      rows: rows.map((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return vault.redact(item);
        const { threadId, ...row } = item;
        return {
          ...vault.redact(row),
          ...(threadId === undefined ? {} : {
            threadId: typeof threadId === 'string' ? threadId : vault.redact(threadId),
          }),
        };
      }),
    },
  };
}

function redactHistoryResult(result, vault) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return vault.redact(result);
  if (Array.isArray(result.threads)) {
    const { threads, ...rest } = result;
    return {
      ...vault.redact(rest),
      threads: threads.map((thread) => redactHistoryRecord(thread, vault)),
    };
  }
  const { pagination, ...record } = result;
  return {
    ...redactHistoryRecord(record, vault),
    ...(pagination && typeof pagination === 'object' && !Array.isArray(pagination) ? {
      pagination: {
        ...vault.redact(pagination),
        ...(typeof pagination.nextCursor === 'string' ? { nextCursor: pagination.nextCursor } : {}),
      },
    } : {}),
  };
}

function redactMcpOutcome(tool, outcome, vault) {
  if (tool === 'get_run_status' || tool === 'cancel_run') return outcome;
  if (tool === 'get_run_history' && outcome?.ok && outcome.result) {
    const { result, ...rest } = outcome;
    return {
      ...vault.redact(rest),
      result: redactHistoryResult(result, vault),
    };
  }
  return vault.redact(outcome);
}

export async function getFocusedMcpTabId(windows, boundTabId) {
  const current = await windows.getCurrent({ populate: true }).catch(() => null);
  if (!current?.focused) return null;
  const activeTabs = current.tabs?.filter((tab) => tab.active);
  if (activeTabs?.length !== 1) return null;
  const tabId = activeTabs[0].id;
  return Number.isInteger(tabId) && tabId > 0 && (!boundTabId || boundTabId === tabId) ? tabId : null;
}

export function isMcpExecutionBusy(state) {
  return Boolean(state.activeBatch || state.activeSubmit || state.runActive || state.currentAgentLoop?.isRunning);
}

export function createSidepanelMcp({
  elements,
  bridgeClient,
  cdpController,
  scheduler,
  runHistoryStore,
  submitGate,
  mcpRuns,
  getSecretVault,
  refreshSecretVault,
  isExecutionBusy,
  getCurrentAgentLoop,
  getFocusedTabId,
  effectiveAgentBackend,
  handleUserSubmit,
  scrollChatToBottom,
}) {
  const { welcomeHero, messageStream } = elements;

  function appendMcpNotice(text) {
    if (welcomeHero) welcomeHero.classList.add('hidden');
    const div = document.createElement('div');
    div.className = 'mcp-notice';
    div.textContent = getSecretVault().redact(text);
    messageStream.appendChild(div);
    scrollChatToBottom();
  }

  function tryMcpLock() {
    if (isExecutionBusy()) return null;
    if (!submitGate.tryEnter()) return null;
    return () => submitGate.leave();
  }

  async function submitMcpExecution(goal, options, run) {
    const mcpTargetTabId = await getFocusedTabId();
    if (!mcpTargetTabId) return { ok: false, error: mcpRefusalText('no_tab') };
    let outcome = null;
    const started = await handleUserSubmit(goal, {
      ...options,
      mcp: true,
      mcpTargetTabId,
      mcpRun: run,
      onRefused: (reason) => {
        outcome = { ok: false, error: mcpRefusalText(reason, agentCliName(effectiveAgentBackend())) };
        mcpRuns.complete(run, false);
      },
      onComplete: (reply) => {
        mcpRuns.complete(run, reply.ok);
        outcome = { ok: true, result: { ...formatRunResult(reply), runId: run.runId } };
      },
    });
    return outcome || { ok: false, error: started ? t('run.failed') : t('run.startFailed') };
  }

  function submitMcpShortcut(shortcut, run) {
    const resolved = resolveShortcutPrompt(shortcut.prompt);
    if (!resolved.ok) return Promise.resolve({ ok: false, error: resolved.error });
    const budget = positiveTokenBudget(shortcut.maxTokens);
    return submitMcpExecution(resolved.text, {
      note: mcpNotice('run_shortcut', { command: shortcut.command }),
      ...(budget ? { maxTokens: budget } : {}),
      ...(shortcut.resultSchema ? { resultSchema: shortcut.resultSchema } : {}),
    }, run);
  }

  async function handleIncomingMcp(msg, socket) {
    if (msg?.id === undefined || msg.id === null) return;
    if (msg.type === 'mcp_timeout') {
      mcpRuns.cancelRequest(msg.id);
      return;
    }
    const control = msg.tool === 'get_run_status' || msg.tool === 'cancel_run';
    const execution = msg.tool === 'run_goal' || msg.tool === 'run_shortcut';
    let release = null;
    let run = null;
    if (execution) {
      release = tryMcpLock();
      if (!release) {
        bridgeClient.replyMcp({ id: msg.id, ok: false, error: mcpRefusalText('busy') }, socket);
        return;
      }
      run = mcpRuns.reserve(msg.id, socket);
      if (!run) {
        release();
        bridgeClient.replyMcp({ id: msg.id, ok: false, error: mcpRefusalText('busy') }, socket);
        return;
      }
    }
    try {
      if (!control && !execution) {
        await refreshSecretVault();
        cdpController.secretVault = getSecretVault();
      }
      const observation = msg.tool === 'observe_current_tab';
      const tabId = observation ? await getFocusedTabId() : null;
      if (observation && !tabId) {
        bridgeClient.replyMcp({ id: msg.id, ok: false, error: mcpRefusalText('no_tab') }, socket);
        return;
      }
      const outcome = await handleMcpPanelRequest(msg, {
        notify: appendMcpNotice,
        getShortcuts: () => scheduler.getShortcuts(),
        redact: (value) => getSecretVault().redact(value),
        getRunStatus: () => mcpRuns.getStatus(getCurrentAgentLoop()),
        cancelRun: (runId) => mcpRuns.cancel(runId),
        listHistory: async () => {
          const entries = await runHistoryStore.list();
          const vault = getSecretVault();
          return Array.isArray(entries) ? entries.map((entry) => redactHistoryRecord(entry, vault)) : vault.redact(entries);
        },
        getThread: async (id) => redactHistoryRecord(await runHistoryStore.get(id), getSecretVault()),
        tryLock: tryMcpLock,
        observeTab: async () => getSecretVault().redact(await cdpController.takeSnapshot(tabId)),
        submit: (shortcut) => submitMcpShortcut(shortcut, run),
        submitGoal: ({ goal, maxSteps, maxTokens, allowedHosts, resultSchema }) => submitMcpExecution(goal, {
          mcpGoal: true,
          maxSteps,
          maxTokens,
          allowedHosts,
          resultSchema,
          note: mcpNotice('run_goal'),
        }, run),
      });
      if (run?.running) mcpRuns.complete(run, false);
      bridgeClient.replyMcp({ id: msg.id, ...redactMcpOutcome(msg.tool, outcome, getSecretVault()) }, socket);
    } catch (error) {
      if (run) mcpRuns.complete(run, false);
      bridgeClient.replyMcp({ id: msg.id, ok: false, error: getSecretVault().redact(error?.message || t('run.failed')) }, socket);
    } finally {
      if (run) mcpRuns.release(run);
      release?.();
    }
  }

  return {
    appendMcpNotice,
    handleIncomingMcp,
  };
}
