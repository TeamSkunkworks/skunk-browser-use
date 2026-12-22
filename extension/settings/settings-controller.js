import { effectiveTheme, normalizeThemePreference } from '../ui/ui-theme.js';
import { chooseBridgeTokenFile } from '../connection/bridge-token-file.js';
import { DuplicateShortcutError } from '../schedule/scheduler.js';
import { parseResultSchemaInput } from '../shared/result-schema.js';
import { fillMetricsRows } from '../history/metrics-table.js';
import { HISTORY_SETTING_KEYS, normalizeHistorySettings } from '../history/run-history.js';
import { bindHistoryLimitInput } from '../history/history-limit-settings.js';
import { renderHistorySummary } from '../history/history-summary.js';
import { focusFirstAvailable, syncBackgroundInert, trapTabFocus } from '../ui/drawer-focus.js';
import { slashQuery } from '../ui/slash-query.js';
import { clockToMinutes, isValidBridgePort, schedRunsGoal } from '../schedule/schedule-form-utils.js';
import { icon } from '../ui/ui-icons.js';
import { EFFORT_LEVELS, baseModelIds, nearestEffort, resolveSelectedModel, supportedEfforts } from '../shared/model-options.js';
import { DEFAULT_EXEC_SCOPE, imageAttachmentsAllowed, isWiderScope, normalizeExecScope } from '../shared/exec-scope.js';
import { applyTranslations, normalizeLocalePreference, resolveLocale, setLocale, t } from '../shared/i18n.js';
import { USER_INSTRUCTIONS_LIMIT } from '../settings/user-instructions.js';
import { EXPORTED_SETTING_KEYS, buildSettingsExport } from '../settings/settings-transfer.js';
import { codexModelGuidance, renderDiagnosticRows } from '../connection/connection-diagnostics.js';
import { AGENT_MODEL_SETTING_KEYS, agentCliName, agentSettingKey } from '../shared/agent-backend.js';

export function createSettingsController({ state, dom, services, api }) {
  function renderConfirmRiskyActionsUI() {
    if (!state.confirmRiskyActions && dom.schedAllowRisky) dom.schedAllowRisky.checked = false;
    if (dom.drawerConfirmRiskyActionsToggle) {
      dom.drawerConfirmRiskyActionsToggle.checked = state.confirmRiskyActions;
    }
    if (dom.drawerPreviewPlanToggle) {
      dom.drawerPreviewPlanToggle.checked = state.previewPlanBeforeRun;
    }
    if (dom.allowedHostsRow) {
      dom.allowedHostsRow.classList.toggle('hidden', !state.confirmRiskyActions);
    }
    toggleSchedFields();
    if (dom.dockNoteText) {
      dom.dockNoteText.textContent = t(state.confirmRiskyActions ? 'dock.confirm' : 'dock.note');
    }
  }
  function modelChipLabel(id) {
    if (!id || id === 'default') {
      const backend = effectiveAgentBackend();
      if (backend === 'agy') return t('model.default');
      if (backend === 'codex' && state.agentState.loggedIn) {
        return state.agentState.defaultModel
          ? t('model.cliDefaultNamed', { model: state.agentState.defaultModel })
          : t('model.cliDefaultUnnamed');
      }
      if (backend === 'grok' && state.agentState.loggedIn && state.agentState.defaultModel) {
        return t('model.cliDefaultNamed', { model: state.agentState.defaultModel });
      }
      return t('model.cliDefault');
    }
    if (effectiveAgentBackend() !== 'agy') return id;
    const words = [];
    for (const part of String(id).split('-')) {
      const prev = words[words.length - 1];
      if (/^\d+$/.test(part) && prev && /^\d+(\.\d+)*$/.test(prev)) {
        words[words.length - 1] = `${prev}.${part}`;
      } else {
        words.push(/^[a-z]/.test(part) ? part[0].toUpperCase() + part.slice(1) : part);
      }
    }
    return words.join(' ');
  }

  function renderModelOptions(baseModels) {
    const ids = [...baseModels, 'default'];
    if (!dom.composerModelSelect) return;
    dom.composerModelSelect.innerHTML = '';
    for (const id of ids) {
      const opt = document.createElement('option');
      opt.value = id;
      if (id !== 'default') opt.textContent = modelChipLabel(id);
      dom.composerModelSelect.appendChild(opt);
    }
    renderDefaultModelOption();
  }

  function renderDefaultModelOption() {
    const option = dom.composerModelSelect?.querySelector('option[value="default"]');
    if (!option) return;
    option.textContent = modelChipLabel('default');
    const guidance = codexModelGuidance(state.agentState);
    dom.composerModelSelect.title = guidance;
    dom.modelCatalogHint.textContent = guidance;
    dom.modelCatalogHint.classList.toggle('hidden', !guidance);
  }

  function setModelValue(value) {
    if (dom.composerModelSelect) dom.composerModelSelect.value = value;
  }

  function selectedModel() {
    return dom.composerModelSelect?.value || 'default';
  }

  function effectiveAgentBackend() {
    return state.agentState.backend || state.agentBackendPreference || 'agy';
  }

  function renderGrokAvailability() {
    const isGrok = effectiveAgentBackend() === 'grok';
    const ready = isGrok && state.agentState.loggedIn;
    const showHint = isGrok && state.agentState.reason === 'unsupported';
    services.grokBackendOption.textContent = ready ? 'Grok' : t('settings.backendGrokCheck');
    dom.grokBackendHint.classList.toggle('hidden', !showHint);
    if (showHint) dom.drawerBackendSelect.setAttribute('aria-describedby', 'grokBackendHint');
    else dom.drawerBackendSelect.removeAttribute('aria-describedby');
  }

  function renderAgentSettingAvailability(running = state.runningUiState.running) {
    const disabled = running || !(state.agentState.backend || state.agentBackendPreference) || state.agentState.reason === 'unsupported';
    if (dom.composerModelSelect) dom.composerModelSelect.disabled = disabled;
    if (dom.composerEffortSelect) dom.composerEffortSelect.disabled = disabled;
  }

  function renderAgentModels() {
    const backend = effectiveAgentBackend();
    const models = state.agentState.loggedIn && Array.isArray(state.agentState.availableModels) ? state.agentState.availableModels : [];
    const saved = services.agentModelSettings[agentSettingKey(backend, 'preferredModel')];
    const ids = backend === 'agy'
      ? baseModelIds(models)
      : [...new Set(models.filter((id) => typeof id === 'string' && id && id !== 'default'))];
    renderModelOptions(ids);
    const model = backend === 'agy' ? resolveSelectedModel(ids, saved, state.agentState.defaultModel)
      : ids.includes(saved) ? saved : 'default';
    setModelValue(model);
    renderEffortOptions();
  }

  function agentEffortOptions(backend) {
    if (backend === 'agy') return supportedEfforts(state.agentState.availableModels, selectedModel());
    if (backend === 'codex') {
      const selected = selectedModel();
      const model = selected === 'default' ? state.agentState.defaultModel : selected;
      const catalog = state.agentState.modelEfforts;
      const reported = model && catalog && Object.hasOwn(catalog, model) ? catalog[model] : undefined;
      if (Array.isArray(reported)) return ['default', ...reported];
      return state.agentState.loggedIn && state.agentState.modelCatalogReason === 'configuration'
        ? ['default', ...EFFORT_LEVELS]
        : ['default'];
    }
    return backend === 'grok' && !state.agentState.loggedIn ? ['default'] : ['default', ...EFFORT_LEVELS];
  }

  function renderEffortOptions() {
    if (!dom.composerEffortSelect) return;
    const backend = effectiveAgentBackend();
    const efforts = agentEffortOptions(backend);
    const saved = services.agentModelSettings[agentSettingKey(backend, 'preferredEffort')];
    dom.composerEffortSelect.innerHTML = '';
    for (const effort of efforts) {
      const opt = document.createElement('option');
      opt.value = effort;
      const key = `effort.${effort}`;
      const label = t(key);
      opt.textContent = label === key ? effort : label;
      dom.composerEffortSelect.appendChild(opt);
    }
    dom.composerEffortSelect.value = backend === 'agy' ? nearestEffort(efforts, saved) : efforts.includes(saved) ? saved : 'default';
  }

  function selectedEffort() {
    const effort = dom.composerEffortSelect?.value;
    return effectiveAgentBackend() === 'agy' ? effort || 'low' : effort === 'default' ? undefined : effort;
  }

  function selectedAgent() {
    const backend = effectiveAgentBackend();
    const model = selectedModel();
    return {
      backend,
      model: backend === 'agy' || model !== 'default' ? model : undefined,
      effort: selectedEffort(),
      supportsImages: state.agentState.supportsImages === true,
    };
  }

  function renderModelScreenAvailability() {
    if (!dom.drawerModelScreenToggle) return;
    const scopeAllows = imageAttachmentsAllowed(state.execScope);
    const backendAllows = state.agentState.supportsImages === true;
    dom.drawerModelScreenToggle.disabled = !scopeAllows || !backendAllows;
    if (dom.drawerModelScreenHint) {
      const key = !scopeAllows ? 'settings.modelScreenHintDisabled'
        : !state.agentState.backend ? 'settings.checking'
        : !backendAllows ? 'settings.modelScreenHintBackend'
        : 'settings.modelScreenHint';
      dom.drawerModelScreenHint.textContent = t(key, { cli: agentCliName(effectiveAgentBackend()) });
    }
  }

  function renderExecScope() {
    renderModelScreenAvailability();
    if (!dom.composerScopeSelect) return;
    dom.composerScopeSelect.value = state.execScope;
    dom.composerScopeChip?.classList.toggle('is-elevated', isWiderScope(state.execScope, DEFAULT_EXEC_SCOPE));
  }

  function radioValue(name) {
    return document.querySelector(`input[name="${name}"]:checked`)?.value ?? '';
  }

  function setRadioValue(name, value) {
    const input = document.querySelector(`input[name="${name}"][value="${value}"]`);
    if (input) input.checked = true;
  }


  const USER_INSTRUCTIONS_SAVE_DELAY_MS = 400;
  function renderUserInstructionsCount() {
    if (!dom.drawerUserInstructionsCount) return;
    const length = dom.drawerUserInstructions ? dom.drawerUserInstructions.value.length : 0;
    dom.drawerUserInstructionsCount.textContent = `${length}/${USER_INSTRUCTIONS_LIMIT}`;
  }

  function syncUserInstructionsEditor() {
    if (dom.drawerUserInstructions && dom.drawerUserInstructions.value !== state.userInstructions) {
      dom.drawerUserInstructions.value = state.userInstructions;
    }
    dom.drawerUserInstructionsNotice?.classList.add('hidden');
    renderUserInstructionsCount();
  }

  function applySavedUserInstructions(value) {
    const saved = typeof value === 'string' ? value : '';
    if (state.savedUserInstructions !== saved) state.preparedStandby = false;
    state.savedUserInstructions = saved;
    state.userInstructions = saved;
    if (dom.drawerUserInstructions && document.activeElement === dom.drawerUserInstructions) {
      dom.drawerUserInstructionsNotice?.classList.toggle('hidden', dom.drawerUserInstructions.value === saved);
    } else {
      syncUserInstructionsEditor();
    }
  }


  function flushUserInstructions() {
    if (state.userInstructionsSaveTimer === null) return;
    clearTimeout(state.userInstructionsSaveTimer);
    state.userInstructionsSaveTimer = null;
    state.userInstructions = dom.drawerUserInstructions.value;
    if (state.userInstructions === state.savedUserInstructions) return;
    state.savedUserInstructions = state.userInstructions;
    state.preparedStandby = false;
    void chrome.storage.local.set({ userInstructions: state.userInstructions }).catch((error) => console.error('Could not save user instructions', error));
    if (dom.promptInput.value.trim()) api.maybePrepareSession();
  }

  function localeFor(preference) {
    return resolveLocale(preference, globalThis.chrome?.i18n?.getUILanguage?.());
  }

  function setUiLocalePreference(value) {
    const preference = normalizeLocalePreference(value);
    if (dom.drawerLocaleSelect) dom.drawerLocaleSelect.value = preference;
    setLocale(localeFor(preference));
  }

  const isMac = /^Mac/i.test(navigator.userAgentData?.platform || navigator.platform);
  const modifiedEnterLabel = isMac ? 'Cmd+Enter' : 'Ctrl+Enter';
  function renderSendKeyHints() {
    const shortcut = state.sendKey === 'mod-enter' ? modifiedEnterLabel : 'Enter';
    const busy = api.submitBusy();
    dom.btnSend.title = t(busy ? (state.currentAgentLoop?.isPaused ? 'queue.send' : 'queue.sendTitle') : 'composer.sendTitle', { shortcut });
    dom.btnSend.setAttribute('aria-label', t(busy ? 'queue.send' : 'composer.send'));
    dom.btnResume.title = t('composer.resumeTitle', { shortcut });
  }

  function applySendKey(value) {
    state.sendKey = value === 'mod-enter' ? value : 'enter';
    setRadioValue('sendKey', state.sendKey);
    renderSendKeyHints();
  }

  const themeQuery = globalThis.matchMedia?.('(prefers-color-scheme: light)') ?? null;
  function applyUiTheme(value) {
    state.uiThemePreference = normalizeThemePreference(value);
    document.documentElement.dataset.theme = effectiveTheme(state.uiThemePreference, themeQuery?.matches === true);
    if (dom.drawerThemeSelect) dom.drawerThemeSelect.value = state.uiThemePreference;
  }

  themeQuery?.addEventListener?.('change', () => applyUiTheme(state.uiThemePreference));

  function renderLocale() {
    applyTranslations();
    if (state.diagnostics && !dom.diagResult.classList.contains('hidden')) {
      renderDiagnosticRows(dom.diagTableBody, state.diagnostics.rows());
    }
    for (const logs of dom.messageStream.querySelectorAll('.turn-logs')) {
      const turn = services.turnsByLogs.get(logs);
      if (turn?.runMetrics && turn.metricsFoot.children.length) {
        fillMetricsRows(turn.metricsBody, turn.metricsFoot, turn.runMetrics);
      }
    }
    renderConfirmRiskyActionsUI();
    api.renderPromptPlaceholder();
    renderSendKeyHints();
    renderDefaultModelOption();
    renderEffortOptions();
    renderGrokAvailability();
    renderModelScreenAvailability();
    api.setConnectionState(state.currentConnectionState);
    if (state.agyBadgeKey) api.setAgyBadge(t(state.agyBadgeKey), state.agyBadgeTone);
    services.secretSettings.refresh();
    services.siteNoteSettings.refresh();
    services.riskyHostSettings.refresh();
    syncShortcutFormMode();
    services.historyView.refresh();
    api.renderConfirmationPendingBanner();
    if (state.composerRetry) api.setAttachmentHint('');
    api.renderAttachmentStrip();
    api.closeTabPicker();
    if (state.slashFillOpen && state.slashFillLocaleRefresh) state.slashFillLocaleRefresh();
    else if (!dom.slashPopup.classList.contains('hidden')) api.hideSlashPopup();
    renderShortcutsList();
    if (!dom.settingsDrawer.classList.contains('hidden')) refreshHistorySummary();
    api.refreshActiveTab();
  }


  const interactiveLimitInputs = {
    interactiveMaxSteps: dom.drawerMaxStepsInput,
    interactiveMaxMinutes: dom.drawerMaxMinutesInput,
    interactiveMaxTokens: dom.drawerMaxTokensInput,
  };

  function setInteractiveLimitInput(input, value) {
    input.value = value ?? '';
    validateInteractiveLimit(input);
  }


  async function loadHistorySettings({ prune = true } = {}) {
    const observedSeqBeforeLoad = services.historyEnabledTracker.observedSeq;
    const stored = await chrome.storage.local.get(HISTORY_SETTING_KEYS);
    const settings = normalizeHistorySettings(stored);
    if (services.historyEnabledTracker.observedSeq === observedSeqBeforeLoad) {
      dom.drawerHistoryToggle.checked = services.historyEnabledTracker.observe(settings.enabled);
    }
    dom.drawerHistoryMaskToggle.checked = settings.maskInputs;
    setHistoryLimitInput(dom.drawerHistoryMaxEntriesInput, 'historyMaxEntries', stored.historyMaxEntries);
    setHistoryLimitInput(dom.drawerHistoryMaxDaysInput, 'historyMaxDays', stored.historyMaxDays);
    if (prune) services.runHistoryStore.prune().catch(() => {});
  }

  function setHistoryLimitInput(input, key, value) {
    const settings = normalizeHistorySettings({ [key]: value });
    input.value = value ? (key === 'historyMaxEntries' ? settings.maxEntries : settings.maxDays) : '';
    input.setCustomValidity('');
  }

  async function refreshHistorySummary() {
    const seq = ++state.historySummarySeq;
    try {
      await services.runHistoryStore.prune();
      const [entries, settings] = await Promise.all([services.runHistoryStore.list(), services.runHistoryStore.getSettings()]);
      if (seq !== state.historySummarySeq) return;
      renderHistorySummary(dom.historySummary, entries, settings);
    } catch {
      if (seq === state.historySummarySeq) dom.historySummary.textContent = t('settings.historySummaryFailed');
    }
  }


  function openSettingsDrawer({ trigger = dom.btnOpenSettings, watchResult } = {}) {
    if (dom.settingsDrawer.classList.contains('hidden')) state.settingsOpener = trigger;
    dom.settingsDrawer.classList.remove('hidden');
    syncBackgroundInert(dom.settingsDrawer);
    api.renderConfirmationPendingBanner();
    state.settingsWatchResult = watchResult;
    renderShortcutsList();
    refreshHistorySummary();
    dom.btnCloseSettings.focus();
  }

  async function openShortcutForm({ prompt, replayPath = null, resultSchema = null, trigger = dom.btnOpenSettings } = {}) {
    if (state.savingShortcut) return;
    if (services.historyView.isOpen()) services.historyView.close();
    openSettingsDrawer({ trigger });
    resetShortcutForm();
    const goal = String(prompt || '');
    state.formReplay = replayPath ? { prompt: goal.trim(), replayPath } : null;
    if (dom.schedPrompt) dom.schedPrompt.value = goal;
    if (dom.schedTitle) dom.schedTitle.value = t('turn.savedTitlePrefix') + goal.slice(0, 20);
    if (dom.schedResultSchema) dom.schedResultSchema.value = resultSchema ? JSON.stringify(resultSchema, null, 2) : '';
    if (dom.schedCmd) {
      dom.schedCmd.value = await services.scheduler.suggestTaskCommand();
      dom.schedCmd.focus();
    }
  }

  function closeSettingsDrawer() {
    dom.settingsDrawer.classList.add('hidden');
    state.settingsWatchResult = undefined;
    state.shortcutsRenderSeq += 1;
    syncBackgroundInert(dom.settingsDrawer);
    api.renderConfirmationPendingBanner();
    focusFirstAvailable(state.settingsOpener, dom.btnOpenSettings);
    state.settingsOpener = null;
  }

  function openScheduledHistory({ threadId = null, view, historyNotice, confirmationId } = {}) {
    if (confirmationId) {
      if (state.pendingConfirmation?.confirmationId === confirmationId) api.jumpToPendingConfirmation();
      return;
    }
    if (services.historyView.isOpen()) services.historyView.close();
    if (!threadId && view === 'shortcuts') {
      openSettingsDrawer();
      return;
    }
    if (view === 'chat') {
      if (!dom.settingsDrawer.classList.contains('hidden')) closeSettingsDrawer();
      return;
    }
    if (!dom.settingsDrawer.classList.contains('hidden')) closeSettingsDrawer();
    const notice = historyNotice === 'save_failed' ? t('turn.historySaveFailed')
      : historyNotice === 'not_saved' ? t('history.runNotSaved')
        : historyNotice === 'missing' ? t('history.runMissing') : '';
    services.historyView.open({ threadId, notice });
  }

  async function renderShortcutsList(focusScheduleId) {
    const seq = ++state.shortcutsRenderSeq;
    const approvalEpoch = state.riskyApprovalEpoch;
    const [list, runRecords] = await Promise.all([services.scheduler.getShortcuts(), services.scheduler.getScheduledRunRecords()]);
    if (seq !== state.shortcutsRenderSeq) return;
    const watchResult = state.settingsWatchResult;
    const focused = document.activeElement;
    if (!focusScheduleId && dom.savedShortcutsList.contains(focused) && focused.matches('input.switch')) {
      focusScheduleId = focused.closest('li').dataset.shortcutId;
    }
    const latestRuns = new Map();
    for (const record of runRecords) {
      const previous = latestRuns.get(record.id);
      if (!previous || record.occurrenceTimestamp > previous.occurrenceTimestamp) {
        latestRuns.set(record.id, record);
      }
    }
    dom.savedShortcutsList.innerHTML = '';
    const watchItem = watchResult && list.find((item) => item.id === watchResult.shortcutId && item.schedule?.type === 'watch');
    if (watchResult && !watchItem) {
      const notice = document.createElement('li');
      notice.setAttribute('role', 'status');
      notice.textContent = `${watchResult.shortcutTitle} · ${watchResult.text}`;
      dom.savedShortcutsList.append(notice);
      notice.scrollIntoView({ block: 'nearest' });
    }

    if (list.length === 0) {
      if (!watchResult) dom.savedShortcutsList.innerHTML = `<li class="shortcut-empty">${t('slash.empty')}</li>`;
      return;
    }

    for (const item of list) {
      const row = document.createElement('li');
      row.className = 'shortcut';
      row.dataset.shortcutId = item.id;
      row.title = item.prompt || '';
      const scheduled = Boolean(item.schedule?.enabled);
      const isEditing = state.editingShortcutId === item.id;
      const toggleLabel = t('slash.scheduleAria', { command: item.command });

      row.innerHTML = `
        <div class="shortcut-main">
          <div class="shortcut-head">
            <span class="shortcut-cmd">${api.escapeHtml(item.command)}</span>
            <span class="shortcut-title">${api.escapeHtml(item.title)}</span>
          </div>
          <span class="shortcut-sched">${scheduled ? icon('clock', 12) : ''}${api.escapeHtml(api.describeShortcutMeta(item))}</span>
          ${item.schedule ? '<p class="form-error hidden" role="alert"></p>' : ''}
        </div>
        ${item.schedule ? `<input type="checkbox" class="switch" role="switch" aria-label="${api.escapeHtml(toggleLabel)}" title="${api.escapeHtml(toggleLabel)}"${scheduled ? ' checked' : ''}${isEditing ? ' disabled' : ''}>` : ''}
        <button type="button" class="btn btn-secondary btn-sm btn-edit" aria-label="${api.escapeHtml(t('slash.editAria', { command: item.command }))}"${state.savingShortcut ? ' disabled' : ''}>${api.escapeHtml(t('slash.edit'))}</button>
        <button type="button" class="icon-btn btn-del" aria-label="${api.escapeHtml(t('slash.deleteAria', { command: item.command }))}" title="${t('common.delete')}"${state.savingShortcut ? ' disabled' : ''}>${icon('trash', 16)}</button>
      `;

      row.querySelector('.btn-edit').onclick = () => {
        if (state.savingShortcut) return;
        startEditShortcut(item, approvalEpoch);
      };

      row.querySelector('.btn-del').onclick = async () => {
        if (state.savingShortcut) return;
        if (!globalThis.confirm(t('slash.deleteConfirm', { command: item.command }))) return;
        const rows = [...dom.savedShortcutsList.querySelectorAll('.shortcut[data-shortcut-id]')];
        const currentIndex = rows.indexOf(row);
        const fallbackRow = rows[currentIndex + 1] || rows[currentIndex - 1] || null;
        const nextFocusId = fallbackRow?.dataset?.shortcutId || null;
        await services.scheduler.deleteShortcut(item.id);
        if (state.editingShortcutId === item.id) resetShortcutForm();
        await renderShortcutsList();
        if (nextFocusId) {
          const targetRow = dom.savedShortcutsList.querySelector(`.shortcut[data-shortcut-id="${CSS.escape ? CSS.escape(nextFocusId) : nextFocusId}"]`);
          (targetRow?.querySelector('.btn-del') || targetRow?.querySelector('.btn-edit') || dom.schedPrompt)?.focus?.();
        } else {
          dom.schedPrompt?.focus?.();
        }
      };

      dom.savedShortcutsList.appendChild(row);
      const latestRun = latestRuns.get(item.id);
      if (latestRun?.status === 'interrupted') {
        const notice = document.createElement('div');
        notice.className = 'shortcut-watch-detail';
        notice.setAttribute('role', 'status');
        notice.textContent = latestRun.error
          ? `${t('sched.runInterrupted')} (${latestRun.error})`
          : t('sched.runInterrupted');
        row.querySelector('.shortcut-main').append(notice);
      } else if (latestRun?.status === 'failed' && latestRun.error) {
        const notice = document.createElement('div');
        notice.className = 'shortcut-watch-detail';
        notice.setAttribute('role', 'status');
        notice.textContent = `${t('sched.runFailed')} (${latestRun.error})`;
        row.querySelector('.shortcut-main').append(notice);
      }
      const toggle = row.querySelector('input');
      if (item === watchItem) {
        const { url, phrase, selector, condition } = item.schedule;
        const main = row.querySelector('.shortcut-main');
        const details = [
          ['sched.watchUrl', url],
          ['sched.watchPhrase', phrase],
          ['sched.watchSelector', selector],
          ['sched.watchCondition', condition?.kind === 'absent' ? t('sched.watchConditionAbsent')
            : condition ? `${t(condition.kind === 'lte' ? 'sched.watchConditionLte' : 'sched.watchConditionGte')} (${condition.value})` : null],
        ];
        for (const [label, value] of details) {
          if (!value) continue;
          const detail = document.createElement('div');
          detail.className = 'shortcut-watch-detail';
          detail.textContent = `${t(label)}: ${value}`;
          main.append(detail);
        }
        const notice = document.createElement('div');
        notice.setAttribute('role', 'status');
        notice.textContent = watchResult.text;
        main.append(notice);
        row.scrollIntoView({ block: 'nearest' });
      }
      if (toggle) {
        if (item.id === focusScheduleId) toggle.focus();
        toggle.onchange = async () => {
          if (state.savingShortcut || state.editingShortcutId === item.id) return;
          const enabled = toggle.checked;
          toggle.disabled = true;
          try {
            await services.scheduler.setScheduleEnabled(item.id, enabled);
            await renderShortcutsList(item.id);
          } catch (error) {
            toggle.checked = scheduled;
            toggle.disabled = false;
            toggle.focus();
            const message = row.querySelector('.form-error');
            message.textContent = error instanceof RangeError ? error.message : t('slash.scheduleFailed');
            message.classList.remove('hidden');
          }
        };
      }
    }
  }

  function syncShortcutFormMode() {
    const editing = Boolean(state.editingShortcutId);
    if (dom.schedFormTitle) dom.schedFormTitle.textContent = t(editing ? 'settings.editShortcut' : 'settings.newShortcut');
    if (dom.btnCreateShortcut) {
      dom.btnCreateShortcut.textContent = t(editing ? 'sched.saveEdit' : 'sched.create');
      dom.btnCreateShortcut.disabled = state.savingShortcut;
    }
    if (dom.btnCancelShortcut) {
      dom.btnCancelShortcut.classList.toggle('hidden', !editing);
      dom.btnCancelShortcut.disabled = state.savingShortcut;
    }
    if (dom.savedShortcutsList) {
      for (const row of dom.savedShortcutsList.querySelectorAll('.shortcut[data-shortcut-id]')) {
        const toggle = row.querySelector('input.switch');
        if (toggle) toggle.disabled = state.savingShortcut || row.dataset.shortcutId === state.editingShortcutId;
        const editBtn = row.querySelector('.btn-edit');
        if (editBtn) editBtn.disabled = state.savingShortcut;
        const delBtn = row.querySelector('.btn-del');
        if (delBtn) delBtn.disabled = state.savingShortcut;
      }
    }
  }

  function resetShortcutForm() {
    if (state.savingShortcut) return;
    state.editingShortcutId = null;
    state.editingScheduleState = null;
    state.formReplay = null;
    dom.schedCmd.value = '';
    dom.schedTitle.value = '';
    dom.schedPrompt.value = '';
    if (dom.schedResultSchema) dom.schedResultSchema.value = '';
    if (dom.schedMaxTokens) dom.schedMaxTokens.value = '';
    if (dom.schedCloseTabs) dom.schedCloseTabs.checked = false;
    if (dom.schedNotifyChanges) dom.schedNotifyChanges.checked = false;
    if (dom.schedSaveFile) dom.schedSaveFile.checked = false;
    dom.schedWatchUrl.value = '';
    dom.schedWatchPhrase.value = '';
    dom.schedWatchSelector.value = '';
    dom.schedWatchCondition.value = '';
    dom.schedWatchThreshold.value = '';
    dom.schedWatchInterval.value = '';
    setRadioValue('schedWatchMode', 'notify');
    if (dom.schedAllowRisky) dom.schedAllowRisky.checked = false;
    dom.schedDate.value = '';
    dom.schedTime.value = '09:00';
    setRadioValue('schedDayOfWeek', '1');
    dom.schedDayOfMonth.value = '1';
    dom.schedIntervalHours.value = '';
    dom.schedWindowStart.value = '09:00';
    dom.schedWindowEnd.value = '18:00';
    setRadioValue('schedType', 'none');
    showFormError('');
    toggleSchedFields();
    syncShortcutFormMode();
  }

  function startEditShortcut(item, approvalEpoch) {
    if (state.savingShortcut) return;
    state.editingShortcutId = item.id;
    state.editingScheduleState = item.schedule
      ? {
          schedule: { ...item.schedule },
          closeTabsOnSuccess: item.closeTabsOnSuccess === true,
          notifyOnChangeOnly: item.notifyOnChangeOnly === true,
          saveOnComplete: item.saveOnComplete === true,
        }
      : null;
    state.formReplay = item.replayPath ? { prompt: String(item.prompt || '').trim(), replayPath: item.replayPath } : null;
    dom.schedCmd.value = item.command || '';
    dom.schedTitle.value = item.title || '';
    dom.schedPrompt.value = item.prompt || '';
    if (dom.schedResultSchema) dom.schedResultSchema.value = item.resultSchema ? JSON.stringify(item.resultSchema, null, 2) : '';
    const schedule = item.schedule;
    const sType = schedule?.enabled ? (schedule.type || 'daily') : 'none';
    setRadioValue('schedType', sType);
    dom.schedDate.value = schedule?.date || '';
    dom.schedTime.value = schedule?.time || '09:00';
    setRadioValue('schedDayOfWeek', String(schedule?.dayOfWeek ?? 1));
    dom.schedDayOfMonth.value = String(schedule?.dayOfMonth ?? 1);
    dom.schedIntervalHours.value = schedule?.intervalHours != null ? String(schedule.intervalHours) : '';
    dom.schedWindowStart.value = schedule?.startTime || '09:00';
    dom.schedWindowEnd.value = schedule?.endTime || '18:00';
    dom.schedWatchUrl.value = schedule?.url || '';
    dom.schedWatchPhrase.value = schedule?.phrase || '';
    dom.schedWatchSelector.value = schedule?.selector || '';
    dom.schedWatchCondition.value = schedule?.condition?.kind || '';
    dom.schedWatchThreshold.value = schedule?.condition?.value != null ? String(schedule.condition.value) : '';
    dom.schedWatchInterval.value = schedule?.intervalMinutes != null ? String(schedule.intervalMinutes) : '';
    setRadioValue('schedWatchMode', schedule?.mode || 'notify');
    if (dom.schedMaxTokens) dom.schedMaxTokens.value = item.maxTokens != null ? String(item.maxTokens) : '';
    if (dom.schedCloseTabs) dom.schedCloseTabs.checked = item.closeTabsOnSuccess === true;
    if (dom.schedNotifyChanges) dom.schedNotifyChanges.checked = item.notifyOnChangeOnly === true;
    if (dom.schedSaveFile) dom.schedSaveFile.checked = item.saveOnComplete === true;
    if (dom.schedAllowRisky) {
      dom.schedAllowRisky.checked = state.confirmRiskyActions && approvalEpoch === state.riskyApprovalEpoch && item.allowRisky === true;
    }
    showFormError('');
    toggleSchedFields();
    syncShortcutFormMode();
    dom.schedFormTitle?.scrollIntoView?.({ block: 'nearest' });
    dom.schedPrompt.focus();
  }

  function showFormError(message, invalidBudget = false) {
    dom.schedFormError.textContent = message;
    dom.schedFormError.classList.toggle('hidden', !message);
    dom.schedMaxTokens.setAttribute('aria-invalid', String(invalidBudget));
  }

  function readBudgetInput(input) {
    if (input.validity.badInput || input.validity.rangeOverflow) return NaN;
    if (input.value === '') return null;
    const value = input.valueAsNumber;
    return Number.isInteger(value) && value > 0 ? value : NaN;
  }

  const interactiveLimitErrorIds = {
    drawerMaxStepsInput: 'drawerMaxStepsInputError',
    drawerMaxMinutesInput: 'drawerMaxMinutesInputError',
    drawerMaxTokensInput: 'drawerMaxTokensInputError',
  };

  function validateInteractiveLimit(input) {
    const value = readBudgetInput(input);
    const invalid = Number.isNaN(value);
    const errorId = interactiveLimitErrorIds[input.id];
    input.setAttribute('aria-invalid', String(invalid));
    if (errorId) {
      document.getElementById(errorId)?.classList.toggle('hidden', !invalid);
      if (invalid) input.setAttribute('aria-describedby', errorId);
      else input.removeAttribute('aria-describedby');
    }
    return value;
  }

  function buildScheduleFromForm(sType) {
    if (sType === 'once') {
      const date = dom.schedDate.value;
      const time = dom.schedTime.value;
      if (!date) return { error: t('sched.err.date') };
      if (!time) return { error: t('sched.err.time') };
      const [year, month, day] = date.split('-').map(Number);
      const [hours, minutes] = time.split(':').map(Number);
      if (new Date(year, month - 1, day, hours, minutes, 0, 0).getTime() <= Date.now()) {
        return { error: t('sched.err.past') };
      }
      return { schedule: { enabled: true, type: 'once', date, time } };
    }
    if (sType === 'watch') {
      const url = dom.schedWatchUrl.value.trim();
      const phrase = dom.schedWatchPhrase.value.trim();
      const selector = dom.schedWatchSelector.value.trim();
      const conditionKind = dom.schedWatchCondition.value;
      const thresholdRaw = dom.schedWatchThreshold.value.trim();
      const raw = dom.schedWatchInterval.value.trim();
      const intervalMinutes = Number(raw);
      if (!url) return { error: t('sched.err.watchUrl') };
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(intervalMinutes) || intervalMinutes < 15) {
        return { error: t('sched.err.watchInterval') };
      }
      if (selector) {
        try {
          document.createDocumentFragment().querySelector(selector);
        } catch {
          return { error: t('sched.err.watchSelector') };
        }
      }
      if (conditionKind && !phrase) return { error: t('sched.err.watchCondition') };
      if (conditionKind && conditionKind !== 'absent' && (thresholdRaw === '' || !Number.isFinite(Number(thresholdRaw)))) {
        return { error: t('sched.err.watchThreshold') };
      }
      const condition = conditionKind === 'absent'
        ? { kind: 'absent' }
        : conditionKind ? { kind: conditionKind, value: Number(thresholdRaw) } : null;
      return {
        schedule: {
          enabled: true,
          type: 'watch',
          url,
          ...(phrase ? { phrase } : {}),
          ...(selector ? { selector } : {}),
          ...(condition ? { condition } : {}),
          intervalMinutes,
          mode: radioValue('schedWatchMode') || 'notify',
        },
      };
    }
    if (sType === 'interval') {
      const raw = dom.schedIntervalHours.value.trim();
      const intervalHours = Number(raw);
      const startTime = dom.schedWindowStart.value;
      const endTime = dom.schedWindowEnd.value;
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(intervalHours) || intervalHours < 1) {
        return { error: t('sched.err.interval') };
      }
      if (!startTime || !endTime) return { error: t('sched.err.window') };
      if (clockToMinutes(startTime) >= clockToMinutes(endTime)) {
        return { error: t('sched.err.windowOrder') };
      }
      return { schedule: { enabled: true, type: 'interval', intervalHours, startTime, endTime } };
    }
    return {
      schedule: {
        enabled: sType !== 'none',
        type: sType !== 'none' ? sType : 'daily',
        time: dom.schedTime.value || '09:00',
        dayOfWeek: parseInt(radioValue('schedDayOfWeek') || '1', 10),
        dayOfMonth: sType === 'monthly' ? Number(dom.schedDayOfMonth.value) : 1,
      },
    };
  }

  async function handleCreateShortcut() {
    if (state.savingShortcut) return;
    const targetShortcutId = state.editingShortcutId;
    const targetScheduleState = state.editingScheduleState;
    const targetReplay = state.formReplay;
    const cmd = dom.schedCmd.value.trim();
    const rawTitle = dom.schedTitle.value.trim();
    const rawPrompt = dom.schedPrompt.value.trim();
    const rawResultSchema = dom.schedResultSchema?.value || '';
    const sType = radioValue('schedType') || 'none';
    const scheduled = sType !== 'none';
    const runsGoal = schedRunsGoal(sType, sType === 'watch' ? radioValue('schedWatchMode') : '');
    const preserveSchedule = sType === 'none' && Boolean(targetShortcutId && targetScheduleState);
    const maxTokens = runsGoal ? readBudgetInput(dom.schedMaxTokens) : null;
    if (Number.isNaN(maxTokens)) {
      showFormError(t('settings.budgetError'), true);
      dom.schedMaxTokens.focus();
      return;
    }
    const formCloseTabs = dom.schedCloseTabs?.checked === true;
    const formNotifyChanges = dom.schedNotifyChanges?.checked === true;
    const formSaveFile = dom.schedSaveFile?.checked === true;
    const formAllowRisky = state.confirmRiskyActions && dom.schedAllowRisky?.checked === true;
    const approvalEpoch = state.riskyApprovalEpoch;
    const dayOfMonth = sType === 'monthly' ? Number(dom.schedDayOfMonth.value) : 1;
    const built = preserveSchedule
      ? { schedule: { ...targetScheduleState.schedule, enabled: false } }
      : buildScheduleFromForm(sType);

    state.savingShortcut = true;
    syncShortcutFormMode();
    let saved = false;
    try {
      await api.refreshSecretVault();
      const title = state.secretVault.redact(rawTitle);
      const prompt = state.secretVault.redact(rawPrompt);
      const parsedSchema = parseResultSchemaInput(rawResultSchema);
      if (!parsedSchema.ok) {
        showFormError(parsedSchema.error);
        return;
      }
      const resultSchema = parsedSchema.schema;
      const replayPath = !resultSchema && targetReplay && targetReplay.prompt === prompt ? targetReplay.replayPath : null;
      const closeTabsOnSuccess = preserveSchedule ? targetScheduleState.closeTabsOnSuccess
        : runsGoal && formCloseTabs;
      const notifyOnChangeOnly = preserveSchedule ? targetScheduleState.notifyOnChangeOnly
        : scheduled && sType !== 'watch' && formNotifyChanges;
      const saveOnComplete = preserveSchedule ? targetScheduleState.saveOnComplete
        : runsGoal && formSaveFile;

      if (!cmd || !prompt) {
        showFormError(t('sched.err.required'));
        return;
      }
      if (sType === 'monthly' && (!Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31)) {
        showFormError(t('sched.err.dayOfMonth'));
        return;
      }
      if (built.error) {
        showFormError(built.error);
        return;
      }
      showFormError('');

      try {
        await services.scheduler.saveShortcut({
          ...(targetShortcutId ? { id: targetShortcutId } : {}),
          command: cmd.startsWith('/') ? cmd : '/' + cmd,
          title: title || cmd,
          prompt,
          resultSchema,
          replayPath,
          ...(!preserveSchedule ? { maxTokens, allowRisky: runsGoal && formAllowRisky } : {}),
          closeTabsOnSuccess,
          notifyOnChangeOnly,
          saveOnComplete,
          schedule: built.schedule,
        }, new Date(), approvalEpoch);
      } catch (error) {
        if (error instanceof DuplicateShortcutError) {
          showFormError(t('sched.err.duplicate'));
          return;
        }
        if (error instanceof RangeError) {
          showFormError(error.message);
          return;
        }
        throw error;
      }
      if (!preserveSchedule && saveOnComplete && !state.scheduledSaveFileNoticeShown) {
        state.scheduledSaveFileNoticeShown = true;
        await chrome.storage.local.set({ scheduledSaveFileNoticeShown: true });
      }
      saved = true;
    } finally {
      state.savingShortcut = false;
      syncShortcutFormMode();
      if (!dom.settingsDrawer.classList.contains('hidden') && !dom.settingsDrawer.contains(document.activeElement)) {
        dom.btnCreateShortcut?.focus();
      }
    }
    if (saved) {
      resetShortcutForm();
      renderShortcutsList();
    }
  }

  function syncSaveFileFirstUseHint() {
    if (!dom.schedSaveFileFirstUseHint) return;
    const type = radioValue('schedType') || 'none';
    const runsGoal = schedRunsGoal(type, type === 'watch' ? radioValue('schedWatchMode') : '');
    dom.schedSaveFileFirstUseHint.classList.toggle('hidden', !runsGoal || !dom.schedSaveFile?.checked || state.scheduledSaveFileNoticeShown);
  }

  function toggleSchedFields() {
    const type = radioValue('schedType') || 'none';
    dom.schedDateField.classList.toggle('hidden', type !== 'once');
    dom.schedTimeField.classList.toggle('hidden', type === 'none' || type === 'interval' || type === 'watch');
    dom.schedDayOfWeekField.classList.toggle('hidden', type !== 'weekly');
    dom.schedDayOfMonthField.classList.toggle('hidden', type !== 'monthly');
    dom.schedIntervalField.classList.toggle('hidden', type !== 'interval');
    dom.schedWindowField.classList.toggle('hidden', type !== 'interval');
    dom.schedTokenHint.classList.toggle('hidden', type !== 'interval');
    const runsGoal = schedRunsGoal(type, type === 'watch' ? radioValue('schedWatchMode') : '');
    if (dom.schedMaxTokensField) dom.schedMaxTokensField.classList.toggle('hidden', !runsGoal);
    if (dom.schedCloseTabsField) dom.schedCloseTabsField.classList.toggle('hidden', !runsGoal);
    if (dom.schedNotifyChangesField) dom.schedNotifyChangesField.classList.toggle('hidden', type === 'none' || type === 'watch');
    if (dom.schedSaveFileField) dom.schedSaveFileField.classList.toggle('hidden', !runsGoal);
    syncSaveFileFirstUseHint();
    dom.schedWatchField.classList.toggle('hidden', type !== 'watch');
    if (dom.schedWatchThresholdField) {
      const conditionKind = dom.schedWatchCondition?.value || '';
      dom.schedWatchThresholdField.classList.toggle('hidden', type !== 'watch' || (conditionKind !== 'lte' && conditionKind !== 'gte'));
    }
    if (dom.schedAllowRiskyField) dom.schedAllowRiskyField.classList.toggle('hidden', !runsGoal || !state.confirmRiskyActions);
  }


  async function handleModelChange(e) {
    setModelValue(e.target.value);
    renderEffortOptions();
    await saveAgentModelSetting('preferredModel', e.target.value);
    state.preparedStandby = false;
    if (dom.promptInput.value.trim().length > 0) api.maybePrepareSession();
  }

  async function handleEffortChange(e) {
    await saveAgentModelSetting('preferredEffort', e.target.value);
    state.preparedStandby = false;
    if (dom.promptInput.value.trim().length > 0) api.maybePrepareSession();
  }

  async function saveAgentModelSetting(name, value) {
    const key = agentSettingKey(effectiveAgentBackend(), name);
    services.agentModelSettings[key] = value;
    await chrome.storage.local.set({ [key]: value });
  }

  async function handleScopeChange(e) {
    const next = normalizeExecScope(e.target.value);
    if (isWiderScope(next, state.execScope) && !globalThis.confirm(t(`scope.confirm.${next}`))) {
      renderExecScope();
      return;
    }
    state.execScope = next;
    renderExecScope();
    await chrome.storage.local.set({ execScope: state.execScope });
    state.preparedStandby = false;
    if (dom.promptInput.value.trim().length > 0) api.maybePrepareSession();
  }

  function showSettingsTransferMessage(message, isError = false) {
    dom.settingsTransferError.textContent = isError ? message : '';
    dom.settingsTransferError.classList.toggle('hidden', !isError);
    dom.settingsTransferStatus.textContent = isError ? '' : message;
    dom.settingsTransferStatus.classList.toggle('hidden', isError);
  }

  async function handleExportSettings() {
    try {
      const stored = await chrome.storage.local.get(EXPORTED_SETTING_KEYS);
      const shortcuts = await services.scheduler.getShortcuts();
      const data = buildSettingsExport(stored, shortcuts);
      api.downloadBlob(
        new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }),
        `agy-settings-${data.exportedAt.slice(0, 10)}.json`,
      );
      showSettingsTransferMessage(t('backup.exported', { settings: Object.keys(data.settings).length, shortcuts: data.shortcuts.length }));
    } catch (err) {
      showSettingsTransferMessage(t('backup.exportFailed', { message: err.message }), true);
    }
  }

  async function applyImportedSettings(settings) {
    const modelChanges = AGENT_MODEL_SETTING_KEYS.filter((key) => settings[key] !== undefined);
    for (const key of modelChanges) services.agentModelSettings[key] = settings[key];
    if (settings.agentBackend !== undefined) api.applyAgentBackendPreference(settings.agentBackend);
    if (modelChanges.length) renderAgentModels();
    if (settings.execScope !== undefined) state.execScope = settings.execScope;
    if (settings.sendKey !== undefined) applySendKey(settings.sendKey);
    renderExecScope();
    await loadHistorySettings({ prune: false });
    if (settings.siteNotes !== undefined) await services.siteNoteSettings.load();
    const sessionChanged = modelChanges.length > 0 || settings.execScope !== undefined;
    if (sessionChanged) {
      state.preparedStandby = false;
      if (dom.promptInput.value.trim().length > 0) api.maybePrepareSession();
    }
  }

  function setupPromptListeners() {
    dom.promptInput.addEventListener('input', api.handlePromptInput);
    dom.promptInput.addEventListener('keydown', api.handlePromptKeydown);
    dom.promptInput.addEventListener('blur', () => {
      if (state.slashCurrentQuery) api.hideSlashPopup();
    });
    const handleSelectionChange = () => {
      if (state.slashCurrentQuery && document.activeElement === dom.promptInput
        && state.slashCurrentQuery !== slashQuery(dom.promptInput.value, dom.promptInput.selectionStart)) {
        api.hideSlashPopup();
      }
    };
    dom.promptInput.addEventListener('selectionchange', handleSelectionChange);
    document.addEventListener('selectionchange', handleSelectionChange);
    dom.promptInput.addEventListener('paste', api.handlePromptPaste);
    dom.promptInput.addEventListener('focus', () => {
      if (state.slashFillOpen) api.hideSlashPopup();
      if (dom.promptInput.value.trim().length > 0) api.maybePrepareSession();
    });

    if (dom.btnPause) dom.btnPause.onclick = api.pauseCurrentExecution;
    if (dom.btnResume) dom.btnResume.onclick = api.resumeCurrentExecution;
    dom.btnSend.onclick = () => api.handleUserSubmit();
    dom.btnSteer.onclick = () => api.steerCurrentExecution();
    dom.btnStop.onclick = api.stopCurrentExecution;
    dom.btnNewChat.onclick = api.startNewChat;
    dom.btnOpenHistory.onclick = (event) => services.historyView.open({ trigger: event.currentTarget });
    dom.btnBannerRetry.onclick = api.retryConnection;
    dom.btnBannerSettings.onclick = (event) => openSettingsDrawer({ trigger: event.currentTarget });

    if (dom.composerModelSelect) dom.composerModelSelect.onchange = handleModelChange;
    if (dom.composerEffortSelect) dom.composerEffortSelect.onchange = handleEffortChange;
    if (dom.composerScopeSelect) dom.composerScopeSelect.onchange = handleScopeChange;

    document.querySelectorAll('.suggestion').forEach((chip) => {
      chip.onclick = () => {
        const prompt = chip.getAttribute('data-prompt')?.trim();
        if (prompt && api.submitBusy()) api.enqueueSubmit({ prompt, images: [] });
        else if (prompt) api.handleUserSubmit(prompt);
      };
    });

    document.addEventListener('click', (e) => {
      if (!dom.slashPopup.contains(e.target) && e.target !== dom.promptInput) {
        api.hideSlashPopup();
      }
    });
  }

  function setDrawerPortError(invalid) {
    dom.drawerPortInput.setAttribute('aria-invalid', String(invalid));
    dom.drawerPortError.classList.toggle('hidden', !invalid);
    if (invalid) dom.drawerPortInput.setAttribute('aria-describedby', 'drawerPortError');
    else dom.drawerPortInput.removeAttribute('aria-describedby');
  }

  function setupSettingsDrawerListeners() {
    dom.btnOpenSettings.onclick = (event) => openSettingsDrawer({ trigger: event.currentTarget });
    dom.btnCloseSettings.onclick = closeSettingsDrawer;
    dom.drawerBackendSelect.onchange = async () => {
      api.applyAgentBackendPreference(dom.drawerBackendSelect.value);
      await chrome.storage.local.set({ agentBackend: state.agentBackendPreference });
    };
    dom.settingsDrawer.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeSettingsDrawer();
      trapTabFocus(dom.settingsDrawer, e);
    });

    if (dom.btnSaveDrawerPort) {
      dom.drawerPortInput.addEventListener('input', () => setDrawerPortError(false));
      dom.btnSaveDrawerPort.onclick = async () => {
        const p = Number(dom.drawerPortInput.value);
        if (!isValidBridgePort(p)) {
          setDrawerPortError(true);
          dom.drawerPortInput.focus();
          return;
        }
        setDrawerPortError(false);
        await api.saveBridgeSetting('bridgePort', p);
      };
    }

    dom.btnChooseBridgeTokenFile.onclick = async () => {
      dom.bridgeTokenFileError.classList.add('hidden');
      try {
        await chooseBridgeTokenFile();
      } catch (err) {
        if (err?.name !== 'AbortError') dom.bridgeTokenFileError.classList.remove('hidden');
        return;
      }
      await api.connectBridge();
    };

    dom.btnSaveDrawerToken.onclick = async () => {
      const token = dom.drawerTokenInput.value.trim();
      if (token) await api.saveBridgeSetting('bridgeToken', token);
    };
    dom.btnRunDiagnostics.onclick = () => api.runDiagnostics(false);
    dom.btnRunDiagnosticsForce.onclick = () => api.runDiagnostics(true);

    if (dom.drawerVisionToggle) {
      dom.drawerVisionToggle.onchange = async () => {
        await chrome.storage.local.set({ visionEnabled: dom.drawerVisionToggle.checked });
      };
    }
    if (dom.drawerModelScreenToggle) {
      dom.drawerModelScreenToggle.onchange = async () => {
        state.preparedStandby = false;
        await chrome.storage.local.set({ modelScreenEnabled: dom.drawerModelScreenToggle.checked });
      };
    }
    if (dom.drawerPreviewPlanToggle) {
      dom.drawerPreviewPlanToggle.onchange = async () => {
        const enabled = dom.drawerPreviewPlanToggle.checked;
        dom.drawerPreviewPlanToggle.disabled = true;
        const previous = state.previewPlanBeforeRun;
        state.previewPlanBeforeRun = enabled;
        try {
          await chrome.storage.local.set({ previewPlanBeforeRun: enabled });
        } catch {
          state.previewPlanBeforeRun = previous;
          dom.drawerPreviewPlanToggle.checked = previous;
        } finally {
          dom.drawerPreviewPlanToggle.disabled = false;
        }
      };
    }
    if (dom.drawerConfirmRiskyActionsToggle) {
      dom.drawerConfirmRiskyActionsToggle.onchange = async () => {
        const enabled = dom.drawerConfirmRiskyActionsToggle.checked;
        dom.drawerConfirmRiskyActionsToggle.disabled = true;
        const previous = state.confirmRiskyActions;
        state.confirmRiskyActions = enabled;
        renderConfirmRiskyActionsUI();
        try {
          await services.scheduler.setConfirmRiskyActions(enabled);
        } catch (error) {
          state.confirmRiskyActions = previous;
          renderConfirmRiskyActionsUI();
          throw error;
        } finally {
          dom.drawerConfirmRiskyActionsToggle.disabled = false;
        }
        if (!enabled) await renderShortcutsList();
      };
    }
    for (const [key, input] of Object.entries(interactiveLimitInputs)) {
      if (!input) continue;
      input.addEventListener('input', () => validateInteractiveLimit(input));
      input.addEventListener('change', async () => {
        const value = validateInteractiveLimit(input);
        if (Number.isNaN(value)) return;
        if (value === null) await chrome.storage.local.remove(key);
        else await chrome.storage.local.set({ [key]: value });
      });
    }
    if (dom.drawerUserInstructions) {
      dom.drawerUserInstructions.addEventListener('input', () => {
        state.userInstructions = dom.drawerUserInstructions.value;
        dom.drawerUserInstructionsNotice?.classList.add('hidden');
        renderUserInstructionsCount();
        clearTimeout(state.userInstructionsSaveTimer);
        state.userInstructionsSaveTimer = setTimeout(flushUserInstructions, USER_INSTRUCTIONS_SAVE_DELAY_MS);
      });
      dom.drawerUserInstructions.addEventListener('blur', () => {
        flushUserInstructions();
        syncUserInstructionsEditor();
      });
      window.addEventListener('pagehide', flushUserInstructions);
    }
    if (dom.drawerUserInstructionsScheduled) {
      dom.drawerUserInstructionsScheduled.onchange = async () => {
        state.applyUserInstructionsToScheduled = dom.drawerUserInstructionsScheduled.checked;
        await chrome.storage.local.set({ applyUserInstructionsToScheduled: state.applyUserInstructionsToScheduled });
      };
    }


    dom.drawerHistoryToggle.onchange = async () => {
      const nextEnabled = dom.drawerHistoryToggle.checked;
      const observedSeqBeforeSave = services.historyEnabledTracker.observedSeq;
      try {
        await chrome.storage.local.set({ historyEnabled: nextEnabled });
      } catch {
        try {
          const observedSeqBeforeGet = services.historyEnabledTracker.observedSeq;
          const stored = await chrome.storage.local.get(['historyEnabled']);
          dom.drawerHistoryToggle.checked = services.historyEnabledTracker.resolveAfterFailedSave({
            sinceSeq: observedSeqBeforeGet,
            fetchedEnabled: normalizeHistorySettings(stored).enabled,
            fallbackEnabled: !nextEnabled,
          });
          if (services.historyEnabledTracker.observedSeq === observedSeqBeforeGet) {
            services.historyEnabledTracker.observe(dom.drawerHistoryToggle.checked);
          }
        } catch {
          dom.drawerHistoryToggle.checked = services.historyEnabledTracker.resolveAfterFailedSave({
            sinceSeq: observedSeqBeforeSave,
            fallbackEnabled: !nextEnabled,
          });
        }
      }
    };
    dom.drawerHistoryMaskToggle.onchange = async () => {
      await chrome.storage.local.set({ historyMaskInputs: dom.drawerHistoryMaskToggle.checked });
    };
    dom.drawerLocaleSelect.onchange = async () => {
      const uiLocale = normalizeLocalePreference(dom.drawerLocaleSelect.value);
      setUiLocalePreference(uiLocale);
      await chrome.storage.local.set({ uiLocale });
    };
    dom.drawerSendKey.onchange = async () => {
      applySendKey(radioValue('sendKey'));
      await chrome.storage.local.set({ sendKey: state.sendKey });
    };
    dom.drawerThemeSelect.onchange = async () => {
      applyUiTheme(dom.drawerThemeSelect.value);
      await chrome.storage.local.set({ uiTheme: state.uiThemePreference });
    };
    dom.drawerScheduledNotificationsToggle.onchange = async () => {
      await chrome.storage.local.set({ scheduledNotificationsEnabled: dom.drawerScheduledNotificationsToggle.checked });
    };
    dom.drawerInteractiveNotificationsToggle.onchange = async () => {
      state.interactiveNotificationsEnabled = dom.drawerInteractiveNotificationsToggle.checked;
      await chrome.storage.local.set({ interactiveNotificationsEnabled: state.interactiveNotificationsEnabled });
    };
    const applyHistoryLimit = async () => {
      await services.runHistoryStore.prune().catch(() => {});
      await refreshHistorySummary();
    };
    bindHistoryLimitInput(dom.drawerHistoryMaxEntriesInput, 'historyMaxEntries', applyHistoryLimit);
    bindHistoryLimitInput(dom.drawerHistoryMaxDaysInput, 'historyMaxDays', applyHistoryLimit);
    dom.btnClearHistorySettings.onclick = async () => {
      if (!(await services.historyView.clearAll())) return;
      await refreshHistorySummary();
      dom.btnClearHistorySettings.textContent = t('settings.historyCleared');
      setTimeout(() => {
        dom.btnClearHistorySettings.textContent = t('common.clearAll');
      }, 1500);
    };

    dom.schedType.addEventListener('change', toggleSchedFields);
    dom.schedWatchField.addEventListener('change', toggleSchedFields);
    dom.schedSaveFile?.addEventListener('change', syncSaveFileFirstUseHint);
    dom.btnCreateShortcut.onclick = handleCreateShortcut;
    if (dom.btnCancelShortcut) dom.btnCancelShortcut.onclick = resetShortcutForm;
    dom.btnExportSettings.onclick = handleExportSettings;
    dom.btnImportSettings.onclick = () => dom.settingsImportInput.click();
    dom.settingsImportInput.onchange = services.settingsTransferUi.handleImportSettingsFile;
  }

  return {
    agentEffortOptions,
    applyImportedSettings,
    applySavedUserInstructions,
    applySendKey,
    applyUiTheme,
    buildScheduleFromForm,
    closeSettingsDrawer,
    effectiveAgentBackend,
    flushUserInstructions,
    handleCreateShortcut,
    handleEffortChange,
    handleExportSettings,
    handleModelChange,
    handleScopeChange,
    loadHistorySettings,
    localeFor,
    modelChipLabel,
    openScheduledHistory,
    openSettingsDrawer,
    openShortcutForm,
    radioValue,
    readBudgetInput,
    refreshHistorySummary,
    renderAgentModels,
    renderAgentSettingAvailability,
    renderConfirmRiskyActionsUI,
    renderDefaultModelOption,
    renderEffortOptions,
    renderExecScope,
    renderGrokAvailability,
    renderLocale,
    renderModelOptions,
    renderModelScreenAvailability,
    renderSendKeyHints,
    renderShortcutsList,
    renderUserInstructionsCount,
    resetShortcutForm,
    saveAgentModelSetting,
    selectedAgent,
    selectedEffort,
    selectedModel,
    setDrawerPortError,
    setHistoryLimitInput,
    setInteractiveLimitInput,
    setModelValue,
    setRadioValue,
    setUiLocalePreference,
    setupPromptListeners,
    setupSettingsDrawerListeners,
    showFormError,
    showSettingsTransferMessage,
    startEditShortcut,
    syncSaveFileFirstUseHint,
    syncShortcutFormMode,
    syncUserInstructionsEditor,
    toggleSchedFields,
    validateInteractiveLimit,
  };
}