import { decideResumeDraft } from '../ui/resume-draft.js';
import { positiveTokenBudget } from '../schedule/scheduler.js';
import { AgentLoop, describeRunResult } from '../agent/loop/agent-loop.js';
import { isLimitOutcome } from '../shared/limit-outcomes.js';
import { MASKED_REPLAY_VALUE, replayInputSlots } from '../agent/replay.js';
import { GOAL_CHAR_LIMIT, MASKED_INPUT, buildTurnRecord } from '../history/run-history.js';
import { evaluateSubmitPrerequisites } from '../ui/submit-gate.js';
import { containsSecretReference, notifyInteractiveRunFinished, notifyScheduledRunFinished } from '../schedule/scheduled-runner.js';
import { icon } from '../ui/ui-icons.js';
import { DEFAULT_EXEC_SCOPE, imageAttachmentsAllowed, normalizeExecScope } from '../shared/exec-scope.js';
import { t } from '../shared/i18n.js';
import { USER_NOTE_LIMIT, instructionsForRun } from '../settings/user-instructions.js';
import { parseAllowedHosts, resolveConfirmRiskyActions } from '../agent/risky-actions.js';
import { RISKY_HOST_RULES_KEY, normalizeRiskyHostRules, riskyHostBlocksRunStart } from '../settings/risky-host-rules.js';
import { agentCliName } from '../shared/agent-backend.js';

export function createRunController({ state, dom, services, api }) {
  function clearReadContinuation() {
    services.readContinuations.clear();
    state.readContinuationGeneration++;
    state.currentAgentLoop?.invalidateReadContinuation();
  }

  async function validateSubmitPrerequisites(goal, options, request) {
    function refuseSubmit(reason, getMessage) {
      if (!options?.silentRefusal) {
        api.showSubmitRefusal(goal, getMessage(), {
          badge: t('refuse.badge'),
          title: t('refuse.title'),
          note: options?.note || '',
          forceScroll: !options?.isScheduled && !options?.mcp,
        });
      }
      options?.onRefused?.(reason);
      return false;
    }

    const batchBusy = Boolean(state.activeBatch && !options?.batchMeta);
    const evaluation = evaluateSubmitPrerequisites({
      runActive: state.runActive || batchBusy,
      isLoopRunning: Boolean(state.currentAgentLoop?.isRunning),
      submitGate: options.mcpRun ? null : services.submitGate,
      goal,
      isConnected: Boolean(services.bridgeClient?.isConnected),
      agyState: { installed: state.agentState.installed, loggedIn: state.currentConnectionState === 'ready' && state.agentState.loggedIn },
    });

    if (!evaluation.ok) {
      if (evaluation.reason === 'busy') {
        if (goal && (state.runActive || state.currentAgentLoop?.isRunning || batchBusy) && !options?.silentRefusal) {
          api.showBusySubmitRefusal(goal, options?.note, !options?.isScheduled && !options?.mcp);
        }
      } else if (evaluation.reason === 'bridge_offline') {
        return refuseSubmit(evaluation.reason, () => t('refuse.bridgeOffline'));
      } else if (evaluation.reason === 'agy_not_ready') {
        return refuseSubmit(evaluation.reason, () => t('refuse.agyNotReady', { cli: agentCliName(options.agent.backend) }));
      }
      options?.onRefused?.(evaluation.reason);
      return false;
    }
    request.ownsGate = !options.mcpRun;
    if (options.isScheduled) {
      try {
        const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
        if (!tab?.id) throw new Error('no_tab');
        request.preparedScheduledTabId = tab.id;
        options.targetTabId = tab.id;
      } catch {
        if (request.cancelled) return false;
        options.onRefused?.('scheduled_tab_failed');
        return false;
      }
    } else if (options.resumeFrom) {
      const tab = await chrome.tabs.get(request.targetTabId).catch(() => null);
      if (request.cancelled) return false;
      const storedScope = await chrome.storage.local.get('execScope');
      const computer = !options.mcp && normalizeExecScope(storedScope.execScope) === 'computer';
      const available = computer
        ? tab || await chrome.tabs.query({ active: true, currentWindow: true }).then(([activeTab]) => activeTab, () => null)
        : tab && await services.cdpController.withDebugger(tab.id, () => chrome.tabs.get(tab.id)).catch(() => null);
      if (request.cancelled) return false;
      if (!available) {
        options.onResumeTabUnavailable();
        return false;
      }
      options.targetTabId = available.id;
    } else {
      const targetTabId = request.targetTabId ?? (await request.activeTab)?.id;
      if (request.cancelled) return false;
      const tab = targetTabId ? await chrome.tabs.get(targetTabId).catch(() => null) : null;
      options.targetTabId = tab?.id;
    }
    if (request.cancelled || options.mcpRun?.cancelled) return false;
    if (!options.targetTabId) {
      return refuseSubmit('no_tab', () => t('refuse.noTab'));
    }
    options.onTargetTabResolved?.(options.targetTabId);

    if (options.mcpGoal) {
      const tab = await chrome.tabs.get(options.targetTabId).catch(() => null);
      const stored = await chrome.storage.local.get(RISKY_HOST_RULES_KEY);
      if (request.cancelled || options.mcpRun?.cancelled) return false;
      const rules = normalizeRiskyHostRules(stored[RISKY_HOST_RULES_KEY]);
      const blocked = riskyHostBlocksRunStart(rules, tab?.url);
      if (blocked) {
        options.onRefused?.('risky_host_blocked');
        return false;
      }
    }

    return true;
  }

  function setRunningUI(running, { isScheduled = false, pauseState = 'none' } = {}) {
    const showPause = running && !isScheduled && pauseState !== 'paused';
    const showResume = running && !isScheduled && pauseState === 'paused';
    if (dom.btnPause) {
      dom.btnPause.classList.toggle('hidden', !showPause);
      dom.btnPause.disabled = pauseState === 'pausing';
    }
    if (dom.btnResume) {
      dom.btnResume.classList.toggle('hidden', !showResume);
    }
    dom.btnNewChat.disabled = running;
    dom.drawerBackendSelect.disabled = running;
    api.renderAgentSettingAvailability(running);
    if (dom.composerScopeSelect) dom.composerScopeSelect.disabled = running;
    dom.tabContextPill.classList.toggle('is-live', running);
    dom.tabContextPill.disabled = running;
    if (running) api.closeTabPicker();
    if (dom.allowedHostsInput) dom.allowedHostsInput.disabled = running;
    if (pauseState === 'paused' && state.runningUiState.pauseState !== 'paused') state.pausedDraftSnapshot = dom.promptInput.value;
    else if (pauseState !== 'paused') state.pausedDraftSnapshot = null;
    state.runningUiState = { running, isScheduled, pauseState };
    renderSubmitControls();
    renderPromptPlaceholder();
    services.historyView.syncRetryState();
  }

  function renderPromptPlaceholder() {
    const { running, isScheduled, pauseState } = state.runningUiState;
    let key = 'composer.promptPlaceholder';
    if (running) {
      if (isScheduled) key = 'composer.placeholderScheduled';
      else if (pauseState === 'paused') key = 'composer.placeholderPaused';
      else if (pauseState === 'pausing') key = 'composer.placeholderPausing';
      else key = 'composer.placeholderRunning';
    }
    dom.promptInput.placeholder = t(key);
  }

  function updateTurnPauseUI(turn, isScheduled, pauseState) {
    setRunningUI(true, { isScheduled, pauseState });
    if (!turn?.card || turn.finished) return;
    const paused = pauseState === 'paused';
    turn.card.classList.toggle('is-paused', paused);
    if (turn.summaryIcon) {
      turn.summaryIcon.innerHTML = paused ? icon('pause', 14) : '<span class="spinner"></span>';
    }
    if (paused) {
      if (state.pendingImages.length > 0) {
        api.setAttachmentHint(t('attach.pausedKeep'));
      }
      dom.promptInput.focus();
    } else if (pauseState === 'none') {
      api.setAttachmentHint('');
    }
  }

  function clearMessageArea() {
    clearReadContinuation();
    services.lateRunUsage.clear();
    for (const image of services.stepShots.values()) image.removeAttribute('src');
    services.stepShots.clear();
    api.hideExtractSaveTools();
    dom.messageStream.innerHTML = '';
    state.currentTurnElements = null;
    if (state.pendingChatScrollFrame !== null) {
      cancelAnimationFrame(state.pendingChatScrollFrame);
      state.pendingChatScrollFrame = null;
      state.forceChatScroll = false;
    }
    state.chatFollowingBottom = true;
    state.chatFocusScrollHeld = false;
    api.syncChatJumpButton();
    dom.chatViewport.scrollTop = 0;
  }

  function prepareSubmitUI(goal, options) {
    if (options?.clearViewOnStart || (state.pendingBatchViewReset && !options?.batchMeta && !options?.isScheduled && !options?.mcp)) {
      state.pendingBatchViewReset = false;
      clearMessageArea();
    }
    if (options.consumeDraft) {
      dom.promptInput.value = '';
      api.resizePromptInput();
      api.hideSlashPopup();
    }

    if (dom.welcomeHero) {
      dom.welcomeHero.classList.add('hidden');
    }

    const forceScroll = !options?.isScheduled && !options?.mcp;
    api.appendUserMessage(goal, options?.attachments?.length || 0, options?.note || '', forceScroll);

    const turn = api.createAssistantTurn(forceScroll);
    turn.goal = goal;
    state.currentTurnElements = turn;

    setRunningUI(true, { isScheduled: Boolean(options?.isScheduled) });
    options?.onAccepted?.();

    return turn;
  }

  async function executeAgentTurn(goal, turn, options, request) {
    const historyContext = state.chatHistory;
    const resumed = options?.resumeFrom || null;
    const checkpoint = services.readContinuations.get(resumed);
    const continuation = checkpoint && checkpoint.conversationId === request.conversationId ? checkpoint.value : undefined;
    const continuationGeneration = state.readContinuationGeneration;
    services.readContinuations.delete(resumed);
    const runGoal = resumed && !resumed.historyRetry ? resumed.goal : goal;
    const isScheduled = Boolean(options?.isScheduled);
    const mcp = options?.mcp === true;
    const separateRun = mcp || isScheduled;
    if (!separateRun && (resumed?.historyRetry || options?.isolateConversation)) {
      services.bridgeClient.endConversation(state.conversationId);
      state.preparedStandby = false;
      request.conversationId = state.conversationId = api.newConversationId();
      state.threadTurns = [];
    }
    const priorTurns = separateRun || resumed?.historyRetry || options?.isolateConversation
      ? []
      : state.threadTurns.filter((entry) => entry !== resumed?.entry).slice(-4);
    const replayPath = resumed ? null : options?.replayPath || null;
    const resultSchema = options?.resultSchema ?? resumed?.resultSchema ?? null;

    let maxSteps = options?.maxSteps;
    let maxDurationMs = options?.maxDurationMs;
    let maxTokens = options?.maxTokens;

    let loop = null;
    let executionStarted = false;
    const notifyOnCompletion = !separateRun && !options.mcpRun && !options.batchMeta;
    let endedAt;
    let panelVisible;
    const captureCompletion = () => {
      if (endedAt !== undefined) return;
      endedAt = Date.now();
      if (notifyOnCompletion) panelVisible = document.visibilityState === 'visible';
    };

    try {
      if (!isScheduled) {
        const storedKeys = [];
        if (maxSteps === undefined) storedKeys.push('interactiveMaxSteps');
        if (maxDurationMs === undefined) storedKeys.push('interactiveMaxMinutes');
        if (maxTokens === undefined) storedKeys.push('interactiveMaxTokens');
        if (storedKeys.length > 0) {
          const storedLimit = await chrome.storage.local.get(storedKeys);
          ensureSubmitNotStopped(request, options);
          if (maxSteps === undefined && storedLimit.interactiveMaxSteps) {
            maxSteps = Number(storedLimit.interactiveMaxSteps);
          }
          if (maxDurationMs === undefined && storedLimit.interactiveMaxMinutes) {
            maxDurationMs = Number(storedLimit.interactiveMaxMinutes) * 60000;
          }
          if (maxTokens === undefined) {
            maxTokens = positiveTokenBudget(storedLimit.interactiveMaxTokens);
          }
        }
      } else {
        maxTokens = positiveTokenBudget(maxTokens);
      }
      const storedRun = await chrome.storage.local.get([
        'confirmRiskyActions', 'previewPlanBeforeRun', RISKY_HOST_RULES_KEY,
        'execScope', 'visionEnabled', 'modelScreenEnabled',
        'bridgePort', 'bridgeToken',
      ]);
      ensureSubmitNotStopped(request, options);
      if (!api.isCurrentBridgeSettings(storedRun)) {
        api.applyBridgeSettings({ bridgePort: storedRun.bridgePort, bridgeToken: storedRun.bridgeToken });
        throw new Error(t('refuse.bridgeOffline'));
      }
      const runScope = mcp || isScheduled ? DEFAULT_EXEC_SCOPE : normalizeExecScope(storedRun.execScope);
      if (runScope === 'computer') {
        if (!options.agent.supportsImages) throw new Error(t('scope.computerBackendUnsupported'));
        await api.refreshSecretVault();
        ensureSubmitNotStopped(request, options);
        if (state.secretVault.entries.length > 0) throw new Error(t('scope.computerSecretsBlocked'));
      }
      if (options.attachments?.length && !imageAttachmentsAllowed(runScope)) {
        throw new Error(t('attach.scopeDenied'));
      }
      const runConfirmRisky = resolveConfirmRiskyActions(storedRun.confirmRiskyActions);
      const runRiskyHostRules = normalizeRiskyHostRules(storedRun[RISKY_HOST_RULES_KEY]);
      const runPreviewPlan = !isScheduled && storedRun.previewPlanBeforeRun === true;
      const LoopClass = services.AgentLoopClass || AgentLoop;
      loop = new LoopClass({
        cdpController: services.cdpController,
        isScheduled,
        maxSteps,
        maxDurationMs,
        maxTokens,
        confirmRiskyActions: runConfirmRisky,
        riskyHostRules: runRiskyHostRules,
        allowRisky: options?.allowRisky === true,
        allowedHosts: options.mcpGoal ? [] : (options?.allowedHosts || []),
        onConfirmRisky: isScheduled ? null : (info) => api.promptUserRiskyConfirmation(turn, info),
        previewPlanBeforeRun: runPreviewPlan,
        onConfirmPlan: isScheduled ? null : (plan) => api.promptUserPlanConfirmation(turn, plan),
        onStepLog: (entry) => {
          api.handleStepLog(entry, turn);
          services.mcpRuns.progress(options.mcpRun, loop.safeStatus, loop.currentStep);
        },
        onObservation: (view) => api.updateRunView(view, turn),
        onMetrics: api.createTurnMetricsRenderer(turn),
        onStatusChange: (statusInfo) => {
          api.setTurnStatus(turn, statusInfo.text);
          services.mcpRuns.progress(options.mcpRun, loop.safeStatus, loop.currentStep);
        },
        onPauseStateChange: (pauseState) => updateTurnPauseUI(turn, isScheduled, pauseState),
      });

      if (options.mcpRun && !services.mcpRuns.bind(options.mcpRun, loop)) {
        throw Object.assign(new Error(t('mcp.refusal.stopped')), { outcome: 'stopped' });
      }
      api.hideExtractSaveTools();
      state.currentAgentLoop = loop;
      const runPromise = loop.start({
        goal: runGoal,
        targetTabId: options.targetTabId,
        bridgeClient: services.bridgeClient,
        backend: options.agent.backend,
        model: options.agent.model,
        effort: options.agent.effort,
        scope: runScope,
        mcp,
        mcpGoal: options.mcpGoal === true,
        runId: options.mcpRun?.runId,
        vision: !options.mcpGoal && storedRun.visionEnabled !== false,
        screenToModel: !mcp && options.agent.supportsImages && storedRun.modelScreenEnabled === true,
        threadContext: priorTurns.map((entry) => state.secretVault.redact(entry)),
        conversationId: separateRun ? '' : request.conversationId,
        resume: resumed ? { history: resumed.history, step: resumed.step, historyRetry: resumed.historyRetry } : undefined,
        readContinuation: continuationGeneration === state.readContinuationGeneration ? continuation : undefined,
        isScheduled,
        onStarted: options?.onRunStarted,
        maxSteps,
        maxDurationMs,
        maxTokens,
        closeTabsOnSuccess: options?.closeTabsOnSuccess === true,
        ...(replayPath ? { replayPath, replayInputs: options?.replayInputs || {} } : {}),
        attachments: options?.attachments,
        userInstructions: instructionsForRun({
          userInstructions: state.userInstructions,
          isScheduled,
          applyToScheduled: state.applyUserInstructionsToScheduled,
        }),
        confirmRiskyActions: runConfirmRisky,
        riskyHostRules: runRiskyHostRules,
        allowRisky: options?.allowRisky === true,
        allowedHosts: options?.allowedHosts || [],
        confirmedOrigins: options?.confirmedOrigins || resumed?.confirmedOrigins || [],
        resultSchema,
        onExecutionStarted: options.batchMeta ? () => {
          executionStarted = true;
          return options.onExecutionStarted?.();
        } : options.onExecutionStarted,
      });
      request.preparedScheduledTabId = null;
      renderSubmitControls();
      const result = await runPromise;
      executionStarted = Boolean(executionStarted || result.executionStarted);
      captureCompletion();
      const reply = redactReply(describeRunResult(result));
      turn.replayPath = reply.ok && !resumed ? result.replayPath || null : null;
      turn.structured = reply.structured ?? null;
      if (reply.metrics) turn.metrics = reply.metrics;
      const entry = separateRun || options?.isolateConversation ? null : { goal: runGoal, result: reply.text };
      if (entry) {
        state.threadTurns = state.threadTurns.filter((item) => item !== resumed?.entry);
        state.threadTurns.push(entry);
        if (state.threadTurns.length > 8) state.threadTurns.shift();
      }
      turn.resumeFrom = {
        goal: runGoal,
        history: loop.history,
        step: loop.currentStep,
        entry,
        targetTabId: loop.targetTabId,
        allowedHosts: [...(loop.actionGuard?.allowedHosts || [])],
        confirmedOrigins: [...(loop.actionGuard?.riskyState?.confirmedOrigins || [])],
        permissionGeneration: continuationGeneration,
        resultSchema,
      };
      if (reply.ok) {
        api.renderInThreadDone(reply.text, turn, undefined, reply.structured, reply.notice);
      } else {
        const canContinue = !isScheduled && isLimitOutcome(reply.outcome);
        const value = loop.takeReadContinuation();
        if (canContinue && value && continuationGeneration === state.readContinuationGeneration) {
          services.readContinuations.set(turn.resumeFrom, { conversationId: request.conversationId, value });
          if (services.readContinuations.size > 8) services.readContinuations.delete(services.readContinuations.keys().next().value);
        }
        const resumeTab = canContinue ? await chrome.tabs.get(loop.targetTabId).catch(() => null) : null;
        api.renderInThreadError(reply.text, turn, { outcome: reply.outcome, canContinue, resumeTab, mcp, mcpGoal: options.mcpGoal });
      }
      options?.onComplete?.(mcp ? { ...reply, agent: options.agent } : reply);
      request.completedNormally = reply.ok === true && !submitStopped(request, options);
      return result.executionStarted;
    } catch (err) {
      captureCompletion();
      const outcome = loop?.isStopped ? (loop.stopOutcome || 'stopped') : (err.outcome || 'error');
      api.renderInThreadError(err.message, turn, { outcome });
      options?.onComplete?.({ ok: false, outcome, text: state.secretVault.redact(err.message), metrics: null, ...(mcp ? { agent: options.agent } : {}) });
      return options.batchMeta ? executionStarted : false;
    } finally {
      if (state.currentAgentLoop === loop) {
        if (loop?.runId) services.lateRunUsage.remember(loop.runId, loop.createLateUsageHandler());
        state.currentAgentLoop = null;
      }
      if (!separateRun && options?.isolateConversation) {
        services.bridgeClient.endConversation(state.conversationId);
        state.conversationId = api.newConversationId();
        state.threadTurns = [];
      }
      state.runActive = false;
      if (!separateRun) state.preparedStandby = false;
      if (state.bridgeSettingsDeferred) api.applyBridgeSettings({});
      if (!services.submitQueue.length) releaseSubmit(request);
      if (state.activeBatch) setRunningUI(true);
      else setRunningUI(false);
      turn.card.classList.remove('is-paused');
      api.showExtractSaveTool(turn, loop);
      api.finishTurn(turn);
      const outcome = turn.outcome || 'error';
      const { thread: savedThread, historySaveFailed, turnData } = options.batchMeta && !executionStarted
        ? { thread: null }
        : await api.saveTurnToHistory(turn, {
          isScheduled,
          shortcutId: options.shortcutId,
          batchMeta: options.batchMeta || null,
          historyContext: isScheduled || mcp || options.forceNewThread === true ? null : historyContext,
          async prepareTurn() {
            await api.refreshSecretVault().catch(() => {});
            return state.secretVault.redact({
              goal,
              startedAt: turn.startedAt,
              endedAt,
              outcome,
              label: turn.failureLabel,
              result: outcome === 'done' ? turn.answerText : turn.errorText,
              stepCount: turn.stepCount,
              steps: turn.historySteps,
              observedHosts: loop ? [...loop.observedHosts] : [],
              metrics: turn.runMetrics,
              model: options.agent.model || 'default',
              replayPath: turn.replayPath,
              effort: options.agent.effort,
              ...(resultSchema ? { resultSchema } : {}),
              ...(turn.structured ? { structured: turn.structured } : {}),
            });
          },
        });
      if (savedThread) {
        turn.historyRecord = { threadId: savedThread.id, startedAt: turnData.startedAt };
        if (turn.runMetrics && turn.runMetrics !== turnData.metrics) {
          services.runHistoryStore.updateTurnMetrics(savedThread.id, turnData.startedAt, turn.runMetrics).catch(() => {});
        }
      }
      options?.onSaved?.(savedThread);
      if (isScheduled) {
        if (options.shouldNotifyScheduledResult?.() !== false) {
          notifyScheduledRunFinished({
            shortcutId: options.shortcutId,
            title: options.shortcutTitle,
            outcome,
            threadId: savedThread?.id ?? null,
            historyNotice: historySaveFailed ? 'save_failed' : savedThread ? undefined : 'not_saved',
            comparisonStatus: savedThread?.comparison?.status ?? 'unavailable',
            notifyOnChangeOnly: options.notifyOnChangeOnly === true,
            tabId: services.boundTabId,
          });
        }
        const fallbackRecord = savedThread || options.saveOnComplete !== true
          ? null
          : buildTurnRecord({
            ...turnData,
            maskInputs: (await chrome.storage.local.get('historyMaskInputs').catch(() => ({}))).historyMaskInputs !== false,
          });
        const exportThread = savedThread || (fallbackRecord ? {
          id: null,
          goal: fallbackRecord.goal,
          scheduled: true,
          shortcutId: options.shortcutId ?? null,
          createdAt: turn.startedAt || endedAt,
          updatedAt: endedAt,
          turns: [fallbackRecord],
        } : null);
        const hasSecret = containsSecretReference(turnData)
          || containsSecretReference(state.secretVault.redact(turn.thoughtBody?.textContent))
          || containsSecretReference(state.secretVault.redact(turn.consolePre?.textContent))
          || containsSecretReference(state.secretVault.redact(turn.networkPre?.textContent));
        options?.onFinished?.({ outcome, thread: exportThread, hasSecret });
      } else if (notifyOnCompletion) {
        notifyInteractiveRun({
          outcome,
          threadId: savedThread?.id ?? null,
          durationMs: Math.max(0, endedAt - (Number(turn.startedAt) || endedAt)),
          panelVisible,
        });
      }
      await api.finishRunGif(turn);
      await api.refreshActiveTab();
    }
  }

  function redactReply(reply) {
    return {
      ...reply,
      text: state.secretVault.redact(reply.text),
      ...(reply.notice ? { notice: state.secretVault.redact(reply.notice) } : {}),
      ...(reply.structured !== undefined ? { structured: state.secretVault.redact(reply.structured) } : {}),
    };
  }

  async function saveTurnToHistory(turn, { isScheduled, shortcutId, batchMeta, historyContext, prepareTurn }) {
    const previous = historyContext?.pending;
    const queued = historyContext ? Promise.withResolvers() : null;
    if (queued) historyContext.pending = queued.promise;

    try {
      if (previous) await previous;
      const turnData = await prepareTurn();
      try {
        const thread = await services.runHistoryStore.recordTurn({
          threadId: historyContext?.threadId ?? null,
          scheduled: isScheduled,
          shortcutId: isScheduled ? shortcutId : null,
          batchMeta: isScheduled ? null : batchMeta,
          turn: turnData,
        });
        if (thread && historyContext) historyContext.threadId = thread.id;
        return { thread, historySaveFailed: false, turnData };
      } catch (err) {
        console.warn('[RunHistory] Turn save failed:', err?.message);
        turn.saveNotice.textContent = t('turn.historySaveFailed');
        turn.saveNotice.classList.remove('hidden');
        return { thread: null, historySaveFailed: true, turnData };
      }
    } finally {
      if (queued) {
        if (historyContext.pending === queued.promise) delete historyContext.pending;
        queued.resolve();
      }
    }
  }

  function isUsableReplayValue(value) {
    const text = value.trim();
    return text !== '' && !text.includes(MASKED_INPUT) && !MASKED_REPLAY_VALUE.test(text);
  }

  function collectReplayInputs(replayPath, linkedInputs = {}) {
    const inputs = {};
    for (const slot of replayInputSlots(replayPath)) {
      const linkedValue = linkedInputs[slot];
      if (typeof linkedValue === 'string' && isUsableReplayValue(linkedValue)) {
        inputs[slot] = linkedValue;
        continue;
      }
      const value = window.prompt(t('replay.prompt', { slot }), '');
      if (value === null) return null;
      if (isUsableReplayValue(value)) inputs[slot] = value;
    }
    return inputs;
  }

  function releaseSubmit(request) {
    if (state.activeSubmit !== request) return;
    if (request.ownsGate) services.submitGate.leave();
    state.activeSubmit = null;
    renderSubmitControls();
  }

  function submitStopped(request, options) {
    return request.cancelled || options.mcpRun?.cancelled || (options.batchMeta && state.activeBatch?.cancelled);
  }

  function ensureSubmitNotStopped(request, options) {
    if (submitStopped(request, options)) {
      throw Object.assign(new Error(t('mcp.refusal.stopped')), { outcome: 'stopped' });
    }
  }

  function submitBusy() {
    return Boolean(state.activeSubmit || state.runActive || state.activeBatch || state.currentAgentLoop?.isRunning);
  }

  function canSteer() {
    const loop = state.currentAgentLoop;
    return Boolean(loop?.isRunning && !loop.isStopped && !loop.isPaused && !loop.pauseRequested
      && !loop.isScheduled && !state.activeBatch && !state.activeSubmit?.mcp && !state.activeSubmit?.cancelled);
  }

  function renderSubmitControls() {
    const busy = submitBusy();
    api.renderSendKeyHints();
    dom.btnSend.disabled = !busy && state.currentConnectionState !== 'ready';
    dom.btnStop.classList.toggle('hidden', !busy);
    dom.btnSteer.classList.toggle('hidden', !canSteer());
    renderSubmitQueue();
  }

  function removeQueuedSubmit(entry) {
    const index = services.submitQueue.indexOf(entry);
    if (index < 0) return;
    services.submitQueue.splice(index, 1);
    if (state.queueEdit?.entry === entry) state.queueEdit = null;
    if (!services.submitQueue.length) state.queueHeld = false;
  }

  function renderSubmitQueue() {
    const focused = document.activeElement;
    const focusedInQueue = Boolean(focused && typeof dom.submitQueueList?.contains === 'function' && dom.submitQueueList.contains(focused));
    const restoreEditor = focused?.tagName === 'TEXTAREA' && dom.submitQueuePanel.contains(focused);
    const restoreActionKey = focusedInQueue && focused.tagName === 'BUTTON' ? focused.dataset.queueAction || null : null;
    const restoreEntryIndex = focusedInQueue ? Number(focused.closest('li')?.dataset.queueIndex) : -1;
    const restoreEntry = Number.isInteger(restoreEntryIndex) && restoreEntryIndex >= 0 ? services.submitQueue[restoreEntryIndex] : null;
    let queuedEditor;
    let restoredButton;
    dom.submitQueuePanel.classList.toggle('hidden', !services.submitQueue.length);
    dom.submitQueueStatus.textContent = services.submitQueue.length
      ? t(state.queueHeld ? 'queue.held' : 'queue.count', { count: services.submitQueue.length }) : '';
    const rows = services.submitQueue.map((entry, index) => {
      const row = document.createElement('li');
      row.dataset.queueIndex = String(index);
      const addAction = (key, action) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn btn-secondary btn-sm';
        button.dataset.queueAction = key;
        button.textContent = t(key);
        button.setAttribute('aria-label', t('queue.itemAction', { action: t(key), index: index + 1 }));
        button.onclick = action;
        row.append(button);
        if (restoreActionKey && entry === restoreEntry && key === restoreActionKey) {
          restoredButton = button;
        }
        return button;
      };
      if (state.queueEdit?.entry === entry) {
        const editor = document.createElement('textarea');
        editor.className = 'field';
        editor.rows = 2;
        editor.value = state.queueEdit.text;
        queuedEditor = editor;
        editor.setAttribute('aria-label', t('queue.itemAction', { action: t('queue.edit'), index: index + 1 }));
        editor.oninput = () => {
          state.queueEdit.text = editor.value;
          save.disabled = !editor.value.trim();
        };
        row.append(editor);
        const save = addAction('queue.save', () => {
          if (!editor.value.trim()) return;
          entry.draft = { ...entry.draft, prompt: editor.value.trim(), retry: null, shortcut: null };
          state.queueEdit = null;
          renderSubmitQueue();
          dom.promptInput.focus();
        });
        save.disabled = !editor.value.trim();
        addAction('queue.cancelEdit', () => {
          state.queueEdit = null;
          renderSubmitQueue();
          dom.promptInput.focus();
        });
        return row;
      }
      const text = document.createElement('p');
      text.textContent = state.secretVault.redact(entry.draft.prompt);
      if (entry.draft.images.length) text.textContent += ` · ${t('queue.images', { count: entry.draft.images.length })}`;
      row.append(text);
      if (entry.starting) return row;
      addAction('queue.edit', () => {
        state.queueEdit = { entry, text: entry.draft.prompt };
        renderSubmitQueue();
        dom.submitQueueList.querySelector('textarea')?.focus();
      });
      addAction('queue.delete', () => {
        removeQueuedSubmit(entry);
        renderSubmitQueue();
        dom.promptInput.focus();
      });
      if (canSteer() && !entry.draft.images.length) {
        addAction('queue.steer', async () => {
          const draft = entry.draft;
          if (await steerCurrentExecution(draft.prompt) && entry.draft === draft) {
            removeQueuedSubmit(entry);
            renderSubmitQueue();
            dom.promptInput.focus();
          }
        });
      }
      if (!submitBusy() && index === 0) {
        addAction('queue.run', () => {
          dom.promptInput.focus();
          void runQueuedSubmit(true);
        }).disabled = state.currentConnectionState !== 'ready';
      }
      return row;
    });
    dom.submitQueueList.replaceChildren(...rows);
    if (restoreEditor && queuedEditor) {
      queuedEditor.focus({ preventScroll: true });
      queuedEditor.setSelectionRange(focused.selectionStart, focused.selectionEnd);
    } else if (restoredButton && !restoredButton.disabled) {
      restoredButton.focus({ preventScroll: true });
    } else if (restoreActionKey && rows.length > 0) {
      const fallbackRow = rows[Math.min(Math.max(restoreEntryIndex, 0), rows.length - 1)];
      fallbackRow?.querySelector('button:not(:disabled)')?.focus({ preventScroll: true });
    }
  }

  async function runQueuedSubmit(manual = false) {
    const entry = services.submitQueue[0];
    if (!entry || submitBusy() || (!manual && state.queueHeld)) return;
    if (state.queueEdit?.entry === entry || state.currentConnectionState !== 'ready') {
      state.queueHeld = true;
      renderSubmitQueue();
      return;
    }
    state.queueHeld = false;
    api.setAttachmentHint('');
    const initialHint = dom.attachmentHint.textContent;
    entry.starting = true;
    entry.cancelled = false;
    let started;
    try {
      started = await handleUserSubmit(entry.draft.prompt, { queueEntry: entry, silentRefusal: true });
    } catch {
      started = false;
    } finally {
      entry.starting = false;
      renderSubmitQueue();
      if (!started && services.submitQueue.includes(entry) && !entry.cancelled && dom.attachmentHint.textContent === initialHint) {
        api.setAttachmentHint(t('queue.startFailed'));
      }
    }
  }

  function composerDraft() {
    return {
      prompt: dom.promptInput.value,
      revision: state.promptRevision,
      images: state.pendingImages,
      retry: state.composerRetry,
      shortcut: state.composerShortcut,
      hosts: dom.allowedHostsInput?.value ?? '',
    };
  }

  function enqueueSubmit({ prompt, revision = 0, images = [], retry = null, shortcut = null, hosts = '' }) {
    const targetTabId = state.selectedTargetTabId ?? services.boundTabId;
    services.submitQueue.push({
      draft: { prompt, revision, images, retry, shortcut, hosts },
      targetTabId,
      activeTab: targetTabId ? null : chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => tab, () => null),
    });
    renderSubmitQueue();
  }

  function clearQueuedComposerDraft() {
    dom.promptInput.value = '';
    state.promptRevision += 1;
    state.composerShortcut = null;
    api.clearComposerRetry();
    api.clearPendingImages();
    if (dom.allowedHostsInput && !dom.allowedHostsInput.disabled) dom.allowedHostsInput.value = '';
    api.resizePromptInput();
    api.hideSlashPopup();
  }

  async function steerCurrentExecution(note) {
    const fromComposer = note === undefined;
    const prompt = note ?? dom.promptInput.value;
    const revision = state.promptRevision;
    const text = prompt.trim();
    if (!text || state.steering || !canSteer()) return false;
    if (fromComposer && (state.pendingImages.length || state.preparingImageCount)) {
      api.setAttachmentHint(t('queue.textOnly'));
      return false;
    }
    const loop = state.currentAgentLoop;
    state.steering = true;
    let result;
    try {
      result = await loop.steer(text);
    } finally {
      state.steering = false;
    }
    if (state.currentAgentLoop !== loop) return false;
    if (result !== 'accepted') {
      api.setAttachmentHint(result === 'limitExceeded'
        ? t('queue.steerLimitExceeded', { limit: USER_NOTE_LIMIT })
        : t('queue.steerUnavailable'));
      return false;
    }
    if (fromComposer && revision === state.promptRevision && prompt === dom.promptInput.value
      && !state.pendingImages.length && !state.preparingImageCount) clearQueuedComposerDraft();
    else api.setAttachmentHint('');
    return true;
  }

  async function handleUserSubmit(promptText, options = {}) {
    const fromComposer = promptText === undefined;
    const rawGoal = (promptText ?? dom.promptInput.value).trim();
    if (options.mcpRun?.cancelled) {
      options.onRefused?.('stopped');
      return false;
    }
    if (fromComposer && state.preparingImageCount > 0) {
      api.setAttachmentHint(t('attach.preparing'));
      return false;
    }
    const entry = options.queueEntry;
    const draft = fromComposer ? composerDraft() : entry?.draft ?? null;
    if (fromComposer && !rawGoal) {
      if (draft.images.length) api.setAttachmentHint(t('attach.needGoal'));
      return false;
    }
    if (state.activeSubmit || state.runActive || state.currentAgentLoop?.isRunning || (state.activeBatch && !options.batchMeta)) {
      if (fromComposer) {
        if (state.activeSubmit?.draft?.revision === draft.revision && state.activeSubmit.draft.prompt === draft.prompt
          && state.activeSubmit.draft.images === draft.images) return false;
        if (state.confirmRiskyActions && dom.allowedHostsInput) {
          try {
            parseAllowedHosts(draft.hosts);
          } catch (err) {
            api.setAttachmentHint(err.message);
            return false;
          }
        }
        enqueueSubmit(draft);
        clearQueuedComposerDraft();
        return true;
      }
      if (rawGoal && (state.activeBatch || state.runActive) && !options.silentRefusal) api.showBusySubmitRefusal(state.secretVault.redact(rawGoal), options.note, !options?.isScheduled && !options?.mcp);
      options.onRefused?.('busy');
      return false;
    }

    const selectedTabId = !entry && !options.mcp && !options.isScheduled && !options.resumeFrom && !draft?.retry
      ? state.selectedTargetTabId : null;
    const targetTabId = entry ? entry.targetTabId
      : options.mcpTargetTabId ?? options.resumeFrom?.targetTabId ?? selectedTabId ?? (services.boundTabId || null);
    const request = {
      conversationId: state.conversationId,
      draft: fromComposer ? draft : null,
      queueEntry: entry,
      mcp: Boolean(options.mcp),
      targetTabId,
      activeTab: entry ? entry.activeTab : !targetTabId && !options.isScheduled && !options.resumeFrom
        ? chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => tab, () => null)
        : null,
      cancelled: false,
      ownsGate: false,
      preparedScheduledTabId: null,
    };
    state.activeSubmit = request;
    try {
      renderSubmitControls();
      return await prepareAgentSubmit(rawGoal, draft, selectedTabId, { ...options }, request);
    } finally {
      if (request.preparedScheduledTabId !== null) {
        await chrome.tabs.remove(request.preparedScheduledTabId).catch(() => {});
      }
      if (state.activeSubmit === request) {
        if (services.submitQueue.length && !options.batchMeta && !request.completedNormally) state.queueHeld = true;
        releaseSubmit(request);
        if (request.completedNormally && !request.cancelled && !options.batchMeta) void runQueuedSubmit();
      }
    }
  }

  async function prepareAgentSubmit(rawGoal, draft, selectedTabId, options, request) {
    const refuseIfStopped = () => {
      if (!submitStopped(request, options)) return false;
      options.onRefused?.('stopped');
      return true;
    };
    if (!state.secretVaultLoaded || options.mcp) await api.refreshSecretVault();
    if (refuseIfStopped()) return false;
    const goal = state.secretVault.redact(rawGoal);
    const images = draft?.images || [];
    if (images.length > 0 && !goal) {
      api.setAttachmentHint(t('attach.needGoal'));
      return false;
    }
    const storedBridge = await chrome.storage.local.get(['bridgePort', 'bridgeToken']);
    if (refuseIfStopped()) return false;
    if (!api.isCurrentBridgeSettings(storedBridge)) {
      api.applyBridgeSettings({ bridgePort: storedBridge.bridgePort, bridgeToken: storedBridge.bridgeToken });
    }
    if (state.agentCheckPending) {
      api.setAttachmentHint(t('attach.checkingAgy', { cli: agentCliName(api.effectiveAgentBackend()) }));
      try {
        while (state.agentCheckPending && !submitStopped(request, options)) await state.agentCheckPending;
      } finally {
        if (state.activeSubmit === request) api.setAttachmentHint('');
      }
    }
    if (refuseIfStopped()) return false;

    let allowedHosts = options.allowedHosts;
    if (draft && state.confirmRiskyActions && dom.allowedHostsInput) {
      try {
        allowedHosts = parseAllowedHosts(draft.hosts);
      } catch (err) {
        api.setAttachmentHint(err.message);
        return false;
      }
    }
    options.agent = api.selectedAgent();
    if (images.length > 0 && !options.agent.supportsImages) {
      api.setAttachmentHint(t('attach.backendDenied', { cli: agentCliName(options.agent.backend) }));
      return false;
    }
    const valid = await validateSubmitPrerequisites(goal, options, request);
    if (refuseIfStopped() || !valid) return false;
    if (options.beforeBatchRowStart) {
      const ready = await options.beforeBatchRowStart();
      if (refuseIfStopped() || !ready) return false;
    }
    if (images.length > 0 && state.secretVault.entries.length > 0) {
      api.setAttachmentHint(t('attach.secretBlocked'));
      return false;
    }
    if (images.length > 0 && !imageAttachmentsAllowed(normalizeExecScope((await chrome.storage.local.get('execScope')).execScope))) {
      api.setAttachmentHint(t('attach.scopeDenied'));
      return false;
    }
    if (refuseIfStopped()) return false;

    const retry = draft?.retry;
    if (retry) {
      options.resumeFrom = {
        step: retry.step,
        history: [],
        historyRetry: true,
        ...(retry.resultSchema ? { resultSchema: retry.resultSchema } : {}),
      };
    }
    const shortcut = draft?.shortcut?.prompt === goal ? draft.shortcut : null;
    const replayPath = draft ? (retry || shortcut?.resultSchema ? null : shortcut?.replayPath) : options.replayPath || null;
    const resultSchema = draft ? (retry || shortcut)?.resultSchema || null : options.resultSchema || null;
    const replayInputs = replayPath && draft ? collectReplayInputs(replayPath, shortcut?.replayInputs) : options.replayInputs || {};
    if (replayInputs === null) return false;

    const consumeDraft = request.draft && draft.prompt === dom.promptInput.value && draft.revision === state.promptRevision
      && draft.images === state.pendingImages && draft.retry === state.composerRetry && draft.shortcut === state.composerShortcut
      && draft.hosts === (dom.allowedHostsInput?.value ?? '') && state.preparingImageCount === 0;
    if (consumeDraft) {
      state.composerShortcut = null;
      api.clearComposerRetry();
      api.clearPendingImages();
      if (dom.allowedHostsInput) dom.allowedHostsInput.value = '';
    } else if (!draft && !options.isScheduled && !options.mcp) {
      api.clearComposerRetry();
    }
    if ((selectedTabId && state.selectedTargetTabId === selectedTabId) || (retry && consumeDraft)) state.selectedTargetTabId = null;
    const attachments = images.map(({ mimeType, data }) => ({ mimeType, data }));
    await options?.onStarted?.();
    if (submitStopped(request, options)) return false;
    if (options.queueEntry) removeQueuedSubmit(options.queueEntry);
    request.draft = null;
    request.queueEntry = null;
    state.runActive = true;
    const turn = prepareSubmitUI(goal, { ...options, attachments, consumeDraft });
    const executionStarted = await executeAgentTurn(goal, turn, { ...options, allowedHosts, attachments, replayPath, replayInputs, resultSchema }, request);
    return executionStarted !== false;
  }

  function pauseCurrentExecution() {
    if (!state.currentAgentLoop?.isRunning || state.currentAgentLoop.isScheduled) return;
    state.currentAgentLoop.pause();
  }

  function resumeCurrentExecution() {
    if (!state.currentAgentLoop?.isRunning || !state.currentAgentLoop.isPaused) return;
    const decision = decideResumeDraft(state.pausedDraftSnapshot ?? '', dom.promptInput.value);
    dom.promptInput.value = decision.composer;
    api.resizePromptInput();
    api.setAttachmentHint('');
    api.hideSlashPopup();
    if (decision.note) state.composerShortcut = null;
    state.currentAgentLoop.resume(decision.note);
  }

  function stopAgentExecution(loop) {
    state.preparedStandby = false;
    loop?.stop();
    services.bridgeClient.stop();
    api.setTurnStatus(state.currentTurnElements, t('turn.stopping'));
  }

  function stopCurrentExecution() {
    if (services.submitQueue.length) state.queueHeld = true;
    if (state.activeSubmit) {
      state.activeSubmit.cancelled = true;
      if (state.activeSubmit.queueEntry) state.activeSubmit.queueEntry.cancelled = true;
    }
    clearReadContinuation();
    if (state.activeBatch) state.activeBatch.cancelled = true;
    if (services.mcpRuns.cancel().status !== 'not_running') {
      renderSubmitControls();
      return;
    }
    if (state.activeSubmit && !state.currentAgentLoop) {
      if (state.runActive) api.setTurnStatus(state.currentTurnElements, t('turn.stopping'));
      else {
        releaseSubmit(state.activeSubmit);
        api.setAttachmentHint('');
      }
      renderSubmitControls();
      return;
    }
    stopAgentExecution(state.currentAgentLoop);
    renderSubmitControls();
  }

  function startNewChat() {
    if (state.runActive || state.currentAgentLoop?.isRunning || state.activeBatch) return;
    if (state.activeSubmit) {
      state.activeSubmit.cancelled = true;
      releaseSubmit(state.activeSubmit);
    }
    services.submitQueue.length = 0;
    state.queueHeld = false;
    state.queueEdit = null;
    renderSubmitControls();
    state.chatGeneration += 1;
    state.preparingImageCount = 0;
    services.bridgeClient.endConversation(state.conversationId);
    state.preparedStandby = false;
    clearMessageArea();
    state.threadTurns = [];
    state.composerShortcut = null;
    api.clearComposerRetry();
    state.chatHistory = {};
    state.pendingBatchViewReset = false;
    state.conversationId = api.newConversationId();
    api.clearPendingImages();
    state.selectedTargetTabId = null;
    if (dom.allowedHostsInput) dom.allowedHostsInput.value = '';
    dom.promptInput.value = '';
    api.resizePromptInput();
    api.refreshActiveTab();
    if (dom.welcomeHero) dom.welcomeHero.classList.remove('hidden');
    api.hideSlashPopup();
    dom.promptInput.focus();
  }

  function fillContextGoal(message) {
    if (message.tabId !== services.boundTabId || typeof message.goal !== 'string') return;
    const goal = message.goal.slice(0, GOAL_CHAR_LIMIT).trim();
    if (!goal) return;
    if (state.activeBatch || state.runActive || state.currentAgentLoop?.isRunning || state.activeSubmit || !services.submitGate.tryEnter()) {
      api.showBusySubmitRefusal(state.secretVault.redact(goal));
      return;
    }
    services.submitGate.leave();
    if (!dom.settingsDrawer.classList.contains('hidden')) api.closeSettingsDrawer();
    if (services.historyView.isOpen()) services.historyView.close();
    state.composerDraftGeneration += 1;
    state.preparingImageCount = 0;
    state.selectedTargetTabId = null;
    state.composerShortcut = null;
    api.clearComposerRetry();
    api.closeTabPicker();
    api.clearPendingImages();
    if (dom.allowedHostsInput) dom.allowedHostsInput.value = '';
    dom.promptInput.value = goal;
    api.resizePromptInput();
    api.hideSlashPopup();
    api.refreshActiveTab();
    dom.promptInput.focus();
  }


  function notifyInteractiveRun(details) {
    if (!state.interactiveNotificationsEnabled) return;
    (services.notifyInteractiveRunFinished || notifyInteractiveRunFinished)({
      ...details,
      tabId: services.boundTabId,
    });
  }

  function armInteractiveConfirmNotice(pending, signal) {
    if (!state.interactiveNotificationsEnabled || signal?.aborted) return () => {};
    const send = () => {
      if (pending.confirmationId || !state.interactiveNotificationsEnabled || document.visibilityState === 'visible') return;
      pending.confirmationId = crypto.randomUUID();
      notifyInteractiveRun({
        outcome: 'needs_confirm', waiting: true, panelVisible: false, confirmationId: pending.confirmationId,
      });
    };
    document.addEventListener('visibilitychange', send);
    send();
    return () => {
      document.removeEventListener('visibilitychange', send);
      if (pending.confirmationId) {
        chrome.runtime.sendMessage({
          type: 'CLEAR_INTERACTIVE_CONFIRMATION', confirmationId: pending.confirmationId,
        }).catch(() => {});
      }
    };
  }

  return {
    armInteractiveConfirmNotice,
    canSteer,
    clearMessageArea,
    clearQueuedComposerDraft,
    clearReadContinuation,
    collectReplayInputs,
    composerDraft,
    enqueueSubmit,
    ensureSubmitNotStopped,
    executeAgentTurn,
    fillContextGoal,
    handleUserSubmit,
    notifyInteractiveRun,
    pauseCurrentExecution,
    prepareAgentSubmit,
    prepareSubmitUI,
    redactReply,
    releaseSubmit,
    removeQueuedSubmit,
    renderPromptPlaceholder,
    renderSubmitControls,
    renderSubmitQueue,
    resumeCurrentExecution,
    runQueuedSubmit,
    saveTurnToHistory,
    setRunningUI,
    startNewChat,
    steerCurrentExecution,
    stopAgentExecution,
    stopCurrentExecution,
    submitBusy,
    submitStopped,
    validateSubmitPrerequisites,
  };
}
