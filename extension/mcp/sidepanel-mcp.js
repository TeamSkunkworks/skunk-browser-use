import { agentCliName } from '../shared/agent-backend.js';
import { positiveTokenBudget } from '../schedule/scheduler.js';
import { t } from '../shared/i18n.js';
import { formatRunResult, handleMcpPanelRequest, mcpNotice, mcpRefusalText } from './mcp-panel.js';
import { resolveShortcutPrompt } from '../schedule/shortcut-template.js';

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
  getCurrentTab,
  refreshActiveTab,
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
    let outcome = null;
    const started = await handleUserSubmit(goal, {
      ...options,
      mcp: true,
      mcpRun: run,
      onRefused: (reason) => {
        outcome = { ok: false, error: mcpRefusalText(reason, agentCliName(effectiveAgentBackend())) };
        mcpRuns.complete(run, false);
      },
      onComplete: (reply) => {
        mcpRuns.complete(run, reply.ok);
        outcome = { ok: true, result: formatRunResult(reply) };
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
      const outcome = await handleMcpPanelRequest(msg, {
        notify: appendMcpNotice,
        getShortcuts: () => scheduler.getShortcuts(),
        redact: (value) => getSecretVault().redact(value),
        getRunStatus: () => mcpRuns.getStatus(getCurrentAgentLoop()),
        cancelRun: (runId) => mcpRuns.cancel(runId),
        listHistory: async () => getSecretVault().redact(await runHistoryStore.list()),
        getThread: async (id) => getSecretVault().redact(await runHistoryStore.get(id)),
        tryLock: tryMcpLock,
        observeTab: async () => {
          await refreshActiveTab();
          const tab = getCurrentTab();
          if (!tab?.id) return null;
          return getSecretVault().redact(await cdpController.takeSnapshot(tab.id));
        },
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
      bridgeClient.replyMcp({ id: msg.id, ...(control ? outcome : getSecretVault().redact(outcome)) }, socket);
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
    tryMcpLock,
    submitMcpExecution,
    submitMcpShortcut,
    handleIncomingMcp,
  };
}
