import { decideResumeDraft } from './resume-draft.js';
import { effectiveTheme, normalizeThemePreference } from './ui-theme.js';
import { bindCodeCopyButtons, copyWithFeedback } from './copy-feedback.js';
import { serializeAnswerTables } from './answer-tables.js';
import { BridgeClient } from './bridge-client.js';
import { CdpController } from './agent/cdp-controller.js';
import { DuplicateShortcutError, isExpiredOnceSchedule, SchedulerManager, positiveTokenBudget } from './agent/scheduler.js';
import { AgentLoop, describeRunResult } from './agent/agent-loop.js';
import { parseResultSchemaInput } from './agent/result-schema.js';
import { LIMIT_OUTCOME } from './agent/limit-outcomes.js';
import { MASKED_REPLAY_VALUE, buildReplayScript, normalizeReplayPath, replayInputSlots, replayScriptStoppedStep } from './agent/replay.js';
import { describeTokenSuffix, formatDuration } from './agent/run-metrics.js';
import { buildMetricsHeader, fillMetricsRows } from './metrics-table.js';
import { GOAL_CHAR_LIMIT, HISTORY_INDEX_KEY, HISTORY_SETTING_KEYS, MASKED_INPUT, RunHistoryStore, buildTurnRecord, createHistoryEnabledTracker, normalizeHistorySettings } from './run-history.js';
import { bindHistoryLimitInput } from './history-limit-settings.js';
import { createHistoryView } from './history-view.js';
import { renderHistorySummary } from './history-summary.js';
import { findOpenDrawer, focusFirstAvailable, syncBackgroundInert, syncConfirmationPendingBanner, trapTabFocus } from './drawer-focus.js';
import { isNearChatBottom, shouldAutoScrollChat, shouldReleaseChatFocusHold, shouldShowChatJumpButton } from './chat-scroll.js';
import { encodeGifInWorker } from './agent/gif-worker-client.js';
import { GIF_FRAME_DELAY_CS, GIF_MAX_FRAMES, rasterizeGifFrames } from './agent/gif-frames.js';
import { assignGifObjectUrl, revokeGifObjectUrl, revokeGifUrlsUnder } from './gif-object-url.js';
import { createSubmitGate, evaluateSubmitPrerequisites } from './submit-gate.js';
import { slashQuery } from './slash-query.js';
import { parseShortcutTemplate, resolveShortcutPrompt, resolveShortcutReplayPath, shortcutReplayInputs } from './shortcut-template.js';
import { createBatchTabTracker, formatBatchRefusalReason, prepareBatchRuns, runBatchSequentially, summarizeBatchOutcome } from './shortcut-batch.js';
import { headerTabId } from './header-tab.js';
import { containsSecretReference, createScheduledRunner, createScheduledRunPortTracker, notifyInteractiveRunFinished, notifyScheduledRunFinished } from './scheduled-runner.js';
import { watchTextExpression } from './scheduled-watch.js';
import { icon } from './ui-icons.js';
import { createStatusVerifier } from './status-verifier.js';
import { renderMarkdown } from './markdown.js';
import { EFFORT_LEVELS, baseModelIds, nearestEffort, resolveSelectedModel, supportedEfforts } from './model-options.js';
import { DEFAULT_EXEC_SCOPE, imageAttachmentsAllowed, isWiderScope, normalizeExecScope } from './agent/exec-scope.js';
import { applyTranslations, normalizeLocalePreference, numberLocale, onLocaleChange, resolveLocale, setLocale, t } from './i18n.js';
import { USER_IMAGE_MAX_COUNT } from './user-images.js';
import { prepareUserImage } from './user-image-input.js';
import { modelScreenAllowed } from './agent/screen-capture.js';
import { createMcpRunController, formatRunResult, handleMcpPanelRequest, mcpNotice, mcpRefusalText } from './mcp-panel.js';
import { USER_INSTRUCTIONS_LIMIT, instructionsForRun } from './user-instructions.js';
import {
  EXPORTED_SETTING_KEYS, buildSettingsExport, parseSettingsFile, saveSettingsImport,
  ScheduleImportReviewStaleError, SettingsImportReviewStaleError, shouldEnableImportedSchedule,
} from './settings-transfer.js';
import { clipSnippet } from './agent/page-tools.js';
import { SITE_NOTES_KEY, countDroppedSiteNotes, countReplacedSiteNotes, mergeSiteNotes, normalizeSiteNotes } from './site-notes.js';
import { createSecretVault } from './secret-values.js';
import { createSiteNoteSettings } from './site-note-settings.js';
import { createRiskyHostSettings } from './risky-host-settings.js';
import { createSecretSettings, loadSecretEntries } from './secret-settings.js';
import { parseAllowedHosts, resolveConfirmRiskyActions } from './agent/risky-actions.js';
import { codexModelGuidance, renderDiagnosticRows, runConnectionDiagnostics } from './connection-diagnostics.js';
import { RISKY_HOST_RULES_KEY, normalizeRiskyHostRules, riskyHostBlocksRunStart } from './risky-host-rules.js';
import { AGENT_BACKENDS, AGENT_MODEL_SETTING_KEYS, agentCliName, agentCliPathEnv, agentSettingKey, normalizeAgentBackend } from './agent-backend.js';
let previewPlanBeforeRun = false;
let activeBatch = null;
const historyEnabledTracker = createHistoryEnabledTracker();

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

const globalStatusDot = document.getElementById('globalStatusDot');
const btnNewChat = document.getElementById('btnNewChat');
const btnOpenHistory = document.getElementById('btnOpenHistory');
const btnOpenSettings = document.getElementById('btnOpenSettings');

const chatViewport = document.getElementById('chatViewport');
const btnJumpToBottom = document.getElementById('btnJumpToBottom');
let chatFollowingBottom = true;
let chatFocusScrollHeld = false;
const welcomeHero = document.getElementById('welcomeHero');
const messageStream = document.getElementById('messageStream');
const turnsByLogs = new WeakMap();
if (messageStream && typeof MutationObserver === 'function') {
  new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.removedNodes) revokeGifUrlsUnder(node);
    }
  }).observe(messageStream, { childList: true, subtree: true });
}

const connectionBanner = document.getElementById('connectionBanner');
const connectionBannerIcon = document.getElementById('connectionBannerIcon');
const connectionBannerTitle = document.getElementById('connectionBannerTitle');
const connectionBannerText = document.getElementById('connectionBannerText');
const connectionBannerMeta = document.getElementById('connectionBannerMeta');
const btnBannerRetry = document.getElementById('btnBannerRetry');
const btnBannerSettings = document.getElementById('btnBannerSettings');
const slashPopup = document.getElementById('slashPopup');
const slashPopupList = document.getElementById('slashPopupList');
const slashPopupLabel = document.getElementById('slashPopupLabel');
const slashPopupHints = document.getElementById('slashPopupHints');
const slashPopupStatus = document.getElementById('slashPopupStatus');
let slashFillOpen = false;
let slashFillLocaleRefresh = null;
const promptCombobox = document.getElementById('promptCombobox');
const promptInput = document.getElementById('promptInput');
const attachmentStrip = document.getElementById('attachmentStrip');
const attachmentHint = document.getElementById('attachmentHint');
const allowedHostsRow = document.getElementById('allowedHostsRow');
const allowedHostsInput = document.getElementById('allowedHostsInput');
const dockNoteText = document.getElementById('dockNoteText');
const tabContextPill = document.getElementById('tabContextPill');
const tabPicker = document.getElementById('tabPicker');
const tabPickerList = document.getElementById('tabPickerList');
const tabPickerStatus = document.getElementById('tabPickerStatus');
const btnResetTargetTab = document.getElementById('btnResetTargetTab');
const contextIcon = document.getElementById('contextIcon');
const contextHost = document.getElementById('contextHost');
const composerModelSelect = document.getElementById('composerModelSelect');
const composerEffortSelect = document.getElementById('composerEffortSelect');
const modelCatalogHint = document.getElementById('modelCatalogHint');
const composerScopeSelect = document.getElementById('composerScopeSelect');
const composerScopeChip = document.getElementById('composerScopeChip');
const btnPause = document.getElementById('btnPause');
const btnResume = document.getElementById('btnResume');
const btnSend = document.getElementById('btnSend');
const btnStop = document.getElementById('btnStop');

const settingsDrawer = document.getElementById('settingsDrawer');
const drawerLocaleSelect = document.getElementById('drawerLocaleSelect');
const drawerSendKey = document.getElementById('drawerSendKey');
const drawerThemeSelect = document.getElementById('drawerThemeSelect');
const btnCloseSettings = document.getElementById('btnCloseSettings');
const bridgeDot = document.getElementById('bridgeDot');
const bridgeAddrText = document.getElementById('bridgeAddrText');
const agyDot = document.getElementById('agyDot');
const agyDrawerBadge = document.getElementById('agyDrawerBadge');
const drawerBackendSelect = document.getElementById('drawerBackendSelect');
const grokBackendOption = drawerBackendSelect.querySelector('option[value="grok"]');
const grokBackendHint = document.getElementById('grokBackendHint');
const drawerCliLabel = document.getElementById('drawerCliLabel');
const drawerPortInput = document.getElementById('drawerPortInput');
const drawerPortError = document.getElementById('drawerPortError');
const btnSaveDrawerPort = document.getElementById('btnSaveDrawerPort');
const drawerTokenInput = document.getElementById('drawerTokenInput');
const btnSaveDrawerToken = document.getElementById('btnSaveDrawerToken');
const btnRunDiagnostics = document.getElementById('btnRunDiagnostics');
const btnRunDiagnosticsForce = document.getElementById('btnRunDiagnosticsForce');
const diagResult = document.getElementById('diagResult');
const diagTableBody = document.getElementById('diagTableBody');
const advancedConnection = document.getElementById('advancedConnection');
const drawerVisionToggle = document.getElementById('drawerVisionToggle');
const drawerModelScreenToggle = document.getElementById('drawerModelScreenToggle');
const drawerModelScreenHint = document.getElementById('drawerModelScreenHint');
const drawerConfirmRiskyActionsToggle = document.getElementById('drawerConfirmRiskyActionsToggle');
const drawerPreviewPlanToggle = document.getElementById('drawerPreviewPlanToggle');
const drawerMaxStepsInput = document.getElementById('drawerMaxStepsInput');
const drawerMaxMinutesInput = document.getElementById('drawerMaxMinutesInput');
const drawerMaxTokensInput = document.getElementById('drawerMaxTokensInput');
const drawerUserInstructions = document.getElementById('drawerUserInstructions');
const drawerUserInstructionsCount = document.getElementById('drawerUserInstructionsCount');
const drawerUserInstructionsScheduled = document.getElementById('drawerUserInstructionsScheduled');
const drawerScheduledNotificationsToggle = document.getElementById('drawerScheduledNotificationsToggle');
const drawerInteractiveNotificationsToggle = document.getElementById('drawerInteractiveNotificationsToggle');
let interactiveNotificationsEnabled = false;
const drawerHistoryToggle = document.getElementById('drawerHistoryToggle');
const drawerHistoryMaskToggle = document.getElementById('drawerHistoryMaskToggle');
const drawerHistoryMaxEntriesInput = document.getElementById('drawerHistoryMaxEntriesInput');
const drawerHistoryMaxDaysInput = document.getElementById('drawerHistoryMaxDaysInput');
const btnClearHistorySettings = document.getElementById('btnClearHistorySettings');
const historySummary = document.getElementById('historySummary');

const historyDrawer = document.getElementById('historyDrawer');
const btnCloseHistory = document.getElementById('btnCloseHistory');
const historyTitle = document.getElementById('historyTitle');
const btnClearHistory = document.getElementById('btnClearHistory');
const historySearch = document.getElementById('historySearch');
const historyOpenNotice = document.getElementById('historyOpenNotice');
const historyListView = document.getElementById('historyListView');
const historyList = document.getElementById('historyList');
const historyDetailView = document.getElementById('historyDetailView');
const historyOutcomeFilter = document.getElementById('historyOutcomeFilter');
const historyPeriodFilter = document.getElementById('historyPeriodFilter');
const historyDateRange = document.getElementById('historyDateRange');
const historyDateFrom = document.getElementById('historyDateFrom');
const historyDateTo = document.getElementById('historyDateTo');
const historyDateError = document.getElementById('historyDateError');

const savedShortcutsList = document.getElementById('savedShortcutsList');
const secretList = document.getElementById('secretList');
const secretName = document.getElementById('secretName');
const secretValue = document.getElementById('secretValue');
const secretDomains = document.getElementById('secretDomains');
const secretFormError = document.getElementById('secretFormError');
const btnSaveSecret = document.getElementById('btnSaveSecret');
const btnCancelSecret = document.getElementById('btnCancelSecret');
const siteNoteList = document.getElementById('siteNoteList');
const siteNoteHost = document.getElementById('siteNoteHost');
const siteNoteText = document.getElementById('siteNoteText');
const siteNoteCount = document.getElementById('siteNoteCount');
const siteNoteFormError = document.getElementById('siteNoteFormError');
const btnSaveSiteNote = document.getElementById('btnSaveSiteNote');
const btnCancelSiteNote = document.getElementById('btnCancelSiteNote');
const riskyHostList = document.getElementById('riskyHostList');
const riskyHostInput = document.getElementById('riskyHostInput');
const riskyHostMode = document.getElementById('riskyHostMode');
const riskyHostSubdomains = document.getElementById('riskyHostSubdomains');
const riskyHostFormError = document.getElementById('riskyHostFormError');
const btnSaveRiskyHost = document.getElementById('btnSaveRiskyHost');
const btnClearRiskyHost = document.getElementById('btnClearRiskyHost');
const schedFormTitle = document.getElementById('schedFormTitle');
const schedCmd = document.getElementById('schedCmd');
const schedTitle = document.getElementById('schedTitle');
const schedPrompt = document.getElementById('schedPrompt');
const schedResultSchema = document.getElementById('schedResultSchema');
const schedType = document.getElementById('schedType');
const schedTimeField = document.getElementById('schedTimeField');
const schedTime = document.getElementById('schedTime');
const schedMaxTokensField = document.getElementById('schedMaxTokensField');
const schedMaxTokens = document.getElementById('schedMaxTokens');
const schedCloseTabsField = document.getElementById('schedCloseTabsField');
const schedCloseTabs = document.getElementById('schedCloseTabs');
const schedNotifyChangesField = document.getElementById('schedNotifyChangesField');
const schedNotifyChanges = document.getElementById('schedNotifyChanges');
const schedSaveFileField = document.getElementById('schedSaveFileField');
const schedSaveFile = document.getElementById('schedSaveFile');
const schedSaveFileFirstUseHint = document.getElementById('schedSaveFileFirstUseHint');
const schedAllowRiskyField = document.getElementById('schedAllowRiskyField');
const schedAllowRisky = document.getElementById('schedAllowRisky');
const schedDayOfWeekField = document.getElementById('schedDayOfWeekField');
const schedDayOfMonthField = document.getElementById('schedDayOfMonthField');
const schedDayOfMonth = document.getElementById('schedDayOfMonth');
const schedDateField = document.getElementById('schedDateField');
const schedDate = document.getElementById('schedDate');
const schedIntervalField = document.getElementById('schedIntervalField');
const schedIntervalHours = document.getElementById('schedIntervalHours');
const schedWindowField = document.getElementById('schedWindowField');
const schedWindowStart = document.getElementById('schedWindowStart');
const schedWindowEnd = document.getElementById('schedWindowEnd');
const schedWatchField = document.getElementById('schedWatchField');
const schedWatchUrl = document.getElementById('schedWatchUrl');
const schedWatchPhrase = document.getElementById('schedWatchPhrase');
const schedWatchSelector = document.getElementById('schedWatchSelector');
const schedWatchCondition = document.getElementById('schedWatchCondition');
const schedWatchThreshold = document.getElementById('schedWatchThreshold');
const schedWatchInterval = document.getElementById('schedWatchInterval');
const schedTokenHint = document.getElementById('schedTokenHint');
const schedFormError = document.getElementById('schedFormError');
const btnCancelShortcut = document.getElementById('btnCancelShortcut');
const btnCreateShortcut = document.getElementById('btnCreateShortcut');
let editingShortcutId = null;
let editingScheduleState = null;
let savingShortcut = false;
const btnExportSettings = document.getElementById('btnExportSettings');
const btnImportSettings = document.getElementById('btnImportSettings');
const settingsImportInput = document.getElementById('settingsImportInput');
const settingsTransferError = document.getElementById('settingsTransferError');
const settingsTransferStatus = document.getElementById('settingsTransferStatus');
const settingsImportReview = document.getElementById('settingsImportReview');
const importShortcutChoices = document.getElementById('importShortcutChoices');
const importSiteNoteChoices = document.getElementById('importSiteNoteChoices');
const importSiteNotesSummary = document.getElementById('importSiteNotesSummary');
const importSettingChoices = document.getElementById('importSettingChoices');
const importHistoryImpact = document.getElementById('importHistoryImpact');
const importSettingsImpact = document.getElementById('importSettingsImpact');
const importScheduleImpact = document.getElementById('importScheduleImpact');
const importReviewStatus = document.getElementById('importReviewStatus');
const importSiteNotesTargets = document.getElementById('importSiteNotesTargets');
const importEnableSchedules = document.getElementById('importEnableSchedules');

let confirmRiskyActions = true;
let scheduledSaveFileNoticeShown = false;

function renderConfirmRiskyActionsUI() {
  if (!confirmRiskyActions && schedAllowRisky) schedAllowRisky.checked = false;
  if (drawerConfirmRiskyActionsToggle) {
    drawerConfirmRiskyActionsToggle.checked = confirmRiskyActions;
  }
  if (drawerPreviewPlanToggle) {
    drawerPreviewPlanToggle.checked = previewPlanBeforeRun;
  }
  if (allowedHostsRow) {
    allowedHostsRow.classList.toggle('hidden', !confirmRiskyActions);
  }
  toggleSchedFields();
  if (dockNoteText) {
    dockNoteText.textContent = t(confirmRiskyActions ? 'dock.confirm' : 'dock.note');
  }
}
function modelChipLabel(id) {
  if (!id || id === 'default') {
    const backend = effectiveAgentBackend();
    if (backend === 'agy') return t('model.default');
    if (backend === 'codex' && agentState.loggedIn) {
      return agentState.defaultModel
        ? t('model.cliDefaultNamed', { model: agentState.defaultModel })
        : t('model.cliDefaultUnnamed');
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
  if (!composerModelSelect) return;
  composerModelSelect.innerHTML = '';
  for (const id of ids) {
    const opt = document.createElement('option');
    opt.value = id;
    if (id !== 'default') opt.textContent = modelChipLabel(id);
    composerModelSelect.appendChild(opt);
  }
  renderDefaultModelOption();
}

function renderDefaultModelOption() {
  const option = composerModelSelect?.querySelector('option[value="default"]');
  if (!option) return;
  option.textContent = modelChipLabel('default');
  const guidance = codexModelGuidance(agentState);
  composerModelSelect.title = guidance;
  modelCatalogHint.textContent = guidance;
  modelCatalogHint.classList.toggle('hidden', !guidance);
}

function setModelValue(value) {
  if (composerModelSelect) composerModelSelect.value = value;
}

function selectedModel() {
  return composerModelSelect?.value || 'default';
}

let agentBackendPreference = '';
const agentModelSettings = {};

function effectiveAgentBackend() {
  return agentState.backend || agentBackendPreference || 'agy';
}

function renderGrokAvailability() {
  const isGrok = effectiveAgentBackend() === 'grok';
  const ready = isGrok && agentState.loggedIn;
  grokBackendOption.textContent = ready ? 'Grok' : t('settings.backendGrokCheck');
  grokBackendHint.classList.toggle('hidden', !isGrok || agentState.reason !== 'unsupported');
}

function renderAgentSettingAvailability(running = runningUiState.running) {
  const disabled = running || !(agentState.backend || agentBackendPreference) || agentState.reason === 'unsupported';
  if (composerModelSelect) composerModelSelect.disabled = disabled;
  if (composerEffortSelect) composerEffortSelect.disabled = disabled;
}

function renderAgentModels() {
  const backend = effectiveAgentBackend();
  const models = agentState.loggedIn && Array.isArray(agentState.availableModels) ? agentState.availableModels : [];
  const saved = agentModelSettings[agentSettingKey(backend, 'preferredModel')];
  const ids = backend === 'agy'
    ? baseModelIds(models)
    : [...new Set(models.filter((id) => typeof id === 'string' && id && id !== 'default'))];
  renderModelOptions(ids);
  const model = backend === 'agy' ? resolveSelectedModel(ids, saved, agentState.defaultModel)
    : ids.includes(saved) ? saved : 'default';
  setModelValue(model);
  renderEffortOptions();
}

function agentEffortOptions(backend) {
  if (backend === 'agy') return supportedEfforts(agentState.availableModels, selectedModel());
  if (backend === 'codex') {
    const selected = selectedModel();
    const model = selected === 'default' ? agentState.defaultModel : selected;
    const catalog = agentState.modelEfforts;
    const reported = model && catalog && Object.hasOwn(catalog, model) ? catalog[model] : undefined;
    return Array.isArray(reported) ? ['default', ...reported] : ['default'];
  }
  return backend === 'grok' && !agentState.loggedIn ? ['default'] : ['default', ...EFFORT_LEVELS];
}

function renderEffortOptions() {
  if (!composerEffortSelect) return;
  const backend = effectiveAgentBackend();
  const efforts = agentEffortOptions(backend);
  const saved = agentModelSettings[agentSettingKey(backend, 'preferredEffort')];
  composerEffortSelect.innerHTML = '';
  for (const effort of efforts) {
    const opt = document.createElement('option');
    opt.value = effort;
    const key = `effort.${effort}`;
    const label = t(key);
    opt.textContent = label === key ? effort : label;
    composerEffortSelect.appendChild(opt);
  }
  composerEffortSelect.value = backend === 'agy' ? nearestEffort(efforts, saved) : efforts.includes(saved) ? saved : 'default';
}

function selectedEffort() {
  const effort = composerEffortSelect?.value;
  return effectiveAgentBackend() === 'agy' ? effort || 'low' : effort === 'default' ? undefined : effort;
}

function selectedAgent() {
  const backend = effectiveAgentBackend();
  const model = selectedModel();
  return {
    backend,
    model: backend === 'agy' || model !== 'default' ? model : undefined,
    effort: selectedEffort(),
    supportsImages: agentState.supportsImages === true,
  };
}

let execScope = DEFAULT_EXEC_SCOPE;

function renderModelScreenAvailability() {
  if (!drawerModelScreenToggle) return;
  const scopeAllows = imageAttachmentsAllowed(execScope);
  const backendAllows = agentState.supportsImages === true;
  drawerModelScreenToggle.disabled = !scopeAllows || !backendAllows;
  if (drawerModelScreenHint) {
    const key = !scopeAllows ? 'settings.modelScreenHintDisabled'
      : !agentState.backend ? 'settings.checking'
      : !backendAllows ? 'settings.modelScreenHintBackend'
      : 'settings.modelScreenHint';
    drawerModelScreenHint.textContent = t(key, { cli: agentCliName(effectiveAgentBackend()) });
  }
}

function renderExecScope() {
  renderModelScreenAvailability();
  if (!composerScopeSelect) return;
  composerScopeSelect.value = execScope;
  composerScopeChip?.classList.toggle('is-elevated', isWiderScope(execScope, DEFAULT_EXEC_SCOPE));
}

function radioValue(name) {
  return document.querySelector(`input[name="${name}"]:checked`)?.value ?? '';
}

function setRadioValue(name, value) {
  const input = document.querySelector(`input[name="${name}"][value="${value}"]`);
  if (input) input.checked = true;
}

const cdpController = new CdpController();
const scheduler = new SchedulerManager();
const bridgeClient = new BridgeClient({ statusTimeoutMs: 22000 });
const runsById = new Map();
bridgeClient.onMcpRequest = (msg, socket) => {
  handleIncomingMcp(msg, socket).catch((err) => {
    bridgeClient.replyMcp({ id: msg?.id, ok: false, error: secretVault.redact(err?.message || t('panel.requestFailed')) }, socket);
  });
};

const queryTabId = typeof location !== 'undefined' && location.search ? Number(new URLSearchParams(location.search).get('tabId')) : null;
const boundTabId = Number.isInteger(queryTabId) && queryTabId > 0 ? queryTabId : null;
let currentTab = null;
let selectedTargetTabId = null;
let currentAgentLoop = null;
let composerShortcut = null;
let composerRetry = null;
let formReplay = null;
const submitGate = createSubmitGate();
const mcpRuns = createMcpRunController({
  onProgress: (id, status, socket) => bridgeClient.send({ type: 'mcp_progress', id, status }, socket),
  onStop: (loop) => stopAgentExecution(loop),
});
bridgeClient.onMcpDisconnect = () => mcpRuns.cancel();
let bgPort = null;
const scheduledRunTracker = createScheduledRunPortTracker({
  postMessage: (message) => bgPort?.postMessage(message),
});

function settleScheduledRun(item) {
  scheduledRunTracker.settle(item);
}

function announceScheduledRun(item) {
  return scheduledRunTracker.announce(item);
}

const scheduledRunner = createScheduledRunner({
  submit: (prompt, { onStarted, ...opts }) => handleUserSubmit(prompt, {
    ...opts, onRunStarted: onStarted, silentRefusal: true,
  }),
  validateOccurrence: (shortcut) => scheduler.validateScheduledOccurrence(shortcut),
  saveWatchDigest: (shortcutId, digest, watch) => scheduler.saveWatchDigest(shortcutId, digest, watch),
  beginWatchRun: (shortcutId, digest, watch, occurrenceTimestamp, previousDigest) =>
    scheduler.beginWatchRun(shortcutId, digest, watch, occurrenceTimestamp, previousDigest),
  markWatchRunExecutionStarted: (shortcutId, watch, occurrenceTimestamp) =>
    scheduler.markWatchRunExecutionStarted(shortcutId, watch, occurrenceTimestamp),
  finishWatchRun: (shortcutId, watch, occurrenceTimestamp, didStart) =>
    scheduler.finishWatchRun(shortcutId, watch, occurrenceTimestamp, didStart),
  createWatchTab: async (url, ownerTabId) => {
    const response = await chrome.runtime.sendMessage({
      type: 'CREATE_SCHEDULED_WATCH_TAB', url, ownerTabId,
    });
    if (!response?.ok || !Number.isInteger(response.tabId)) throw new Error('감시 임시 탭을 등록하지 못했습니다.');
    return { id: response.tabId };
  },
  unregisterWatchTab: (watchTabId) => chrome.runtime.sendMessage({
    type: 'UNREGISTER_SCHEDULED_WATCH_TAB', watchTabId,
  }).catch(() => {}),
  readWatchedText: (tabId, selector, { signal } = {}) => cdpController.withSession(tabId, (target) => cdpController.evaluate(target, watchTextExpression(selector), { signal })),
  reloadStoredShortcut: async (shortcutId) => {
    const shortcuts = await scheduler.getShortcuts();
    return shortcuts.find((item) => (item.id || item.command || item.prompt) === shortcutId) ?? null;
  },
  downloadBlob,
  prepareExport: (value) => secretVault.redact(value),
  onStarted: (item) => scheduler.markScheduledOccurrenceStarted(item),
  onFinished: async (item, outcome) => {
    await scheduler.finishScheduledOccurrence(item, outcome);
    settleScheduledRun(item);
  },
});
let runActive = false;
let preparedStandby = false;
let lastStandbyPrepareAt = 0;
let lastPreparedUrl = '';

function newConversationId() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}
let conversationId = newConversationId();
let userInstructions = '';
let applyUserInstructionsToScheduled = false;

function renderUserInstructionsCount() {
  if (!drawerUserInstructionsCount) return;
  const length = drawerUserInstructions ? drawerUserInstructions.value.length : 0;
  drawerUserInstructionsCount.textContent = `${length}/${USER_INSTRUCTIONS_LIMIT}`;
}


function maybePrepareSession() {
  if (runActive || !bridgeClient.isConnected || !secretVaultLoaded || !agentState.loggedIn) return;
  const now = performance.now();
  const rawUrl = currentTab?.url || '';
  if (preparedStandby && rawUrl === lastPreparedUrl && now - lastStandbyPrepareAt < 20000) return;
  preparedStandby = true;
  lastStandbyPrepareAt = now;
  lastPreparedUrl = rawUrl;
  const hasSecrets = secretVault.entries.length > 0;
  const { backend, model, effort, supportsImages } = selectedAgent();
  bridgeClient.prepareSession({
    backend,
    model,
    effort,
    scope: execScope,
    conversationId,
    url: secretVault.redact(rawUrl),
    screenToModel: supportsImages && !hasSecrets && modelScreenAllowed({ enabled: drawerModelScreenToggle?.checked === true, scope: execScope, isScheduled: false }),
    userInstructions: secretVault.redact(userInstructions),
  });
}
let agentState = { installed: false, loggedIn: false };
let agentCheckPending = null;
let activeSubmit = null;
let promptRevision = 0;
let currentTurnElements = null;
let pendingImages = [];
let preparingImageCount = 0;
let chatGeneration = 0;
let composerDraftGeneration = 0;
let threadTurns = [];
let historyThreadId = null;
let pendingBatchViewReset = false;
const runHistoryStore = new RunHistoryStore();
let secretVault = createSecretVault([]);
let secretVaultLoaded = false;
const secretSettings = createSecretSettings({
  elements: {
    list: secretList,
    nameInput: secretName,
    valueInput: secretValue,
    domainsInput: secretDomains,
    error: secretFormError,
    saveButton: btnSaveSecret,
    cancelButton: btnCancelSecret,
  },
  onChange: (entries) => {
    secretVault = createSecretVault(entries);
    secretVaultLoaded = true;
  },
});
const siteNoteSettings = createSiteNoteSettings({
  elements: {
    list: siteNoteList,
    hostInput: siteNoteHost,
    noteInput: siteNoteText,
    count: siteNoteCount,
    error: siteNoteFormError,
    saveButton: btnSaveSiteNote,
    cancelButton: btnCancelSiteNote,
  },
});
const riskyHostSettings = createRiskyHostSettings({
  elements: {
    list: riskyHostList,
    hostInput: riskyHostInput,
    modeInput: riskyHostMode,
    subdomainsInput: riskyHostSubdomains,
    error: riskyHostFormError,
    saveButton: btnSaveRiskyHost,
    cancelButton: btnClearRiskyHost,
  },
});
async function refreshSecretVault() {
  secretVault = createSecretVault(await loadSecretEntries());
  secretVaultLoaded = true;
  return secretVault;
}
const historyView = createHistoryView({
  store: runHistoryStore,
  elements: {
    drawer: historyDrawer,
    title: historyTitle,
    btnBack: btnCloseHistory,
    btnClear: btnClearHistory,
    search: historySearch,
    outcomeFilter: historyOutcomeFilter,
    periodFilter: historyPeriodFilter,
    dateRange: historyDateRange,
    dateFrom: historyDateFrom,
    dateTo: historyDateTo,
    dateError: historyDateError,
    listView: historyListView,
    openNotice: historyOpenNotice,
    list: historyList,
    detailView: historyDetailView,
    detailScroll: historyDetailView.parentElement,
    opener: btnOpenHistory,
  },
  renderStep: (entry) => buildStepItem(entry),
  downloadBlob,
  prepareExport: (threads) => secretVault.redact(threads),
  canRetryStep: () => !runActive && !currentAgentLoop?.isRunning,
  onRetryStep: (turn, entry) => {
    composerRetry = { step: entry.step - 1, retryStep: entry.step, resultSchema: turn.resultSchema || null };
    composerShortcut = null;
    selectedTargetTabId = null;
    refreshActiveTab();
    promptInput.value = turn.goal;
    resizePromptInput();
    setAttachmentHint('');
    promptInput.focus();
  },
  onSaveShortcut: ({ prompt, replayPath, resultSchema }) => openShortcutForm({ prompt, replayPath, resultSchema, trigger: btnOpenHistory }),
  onReuseGoal: (goal) => {
    clearComposerRetry();
    promptInput.value = goal;
    resizePromptInput();
    promptInput.focus();
  },
  onDrawerToggle: () => renderConfirmationPendingBanner(),
});

function connectionStates() {
  const retryReconnect = t('conn.retryReconnect');
  const retryCheck = t('conn.retryCheck');
  const backend = effectiveAgentBackend();
  const params = { cli: agentCliName(backend) };
  return {
    ready: { dot: 'online', title: t('conn.ready.title', params) },
    connecting: { dot: 'connecting', title: t('topbar.connecting') },
    offline: {
      dot: 'offline',
      title: t('conn.offline.title'),
      banner: {
        icon: 'plug',
        title: t('conn.offline.bannerTitle'),
        text: [
          t('conn.offline.textBefore'), { code: 'npm start' }, t('conn.offline.textAfter'),
          ' ', t('diag.bridge.extensionId', { extensionId: chrome.runtime.id }),
        ],
        retry: retryReconnect,
      },
    },
    token: {
      dot: 'offline',
      title: t('conn.token.title'),
      banner: {
        icon: 'key',
        title: t('conn.token.bannerTitle'),
        text: [t('conn.token.textBefore'), { code: 'bridge/secret.token' }, t('conn.token.textAfter')],
        retry: retryReconnect,
      },
    },
    notInstalled: {
      dot: 'offline',
      title: t('conn.missing.title', params),
      banner: {
        icon: 'terminal',
        title: t('conn.missing.bannerTitle', params),
        text: [t('conn.missing.textBefore', params), { code: agentCliPathEnv(backend) }, t('conn.missing.textAfter')],
        retry: retryCheck,
      },
    },
    notLoggedIn: {
      dot: 'warning',
      title: t('conn.login.title', params),
      banner: { icon: 'key', title: t('conn.login.bannerTitle', params), text: [t('conn.login.text', params)], retry: retryCheck },
    },
    checkTimeout: {
      dot: 'warning',
      title: t('conn.timeout.title', params),
      banner: { icon: 'alert', title: t('conn.timeout.bannerTitle', params), text: [t('conn.timeout.text')], retry: retryCheck },
    },
    unsupported: {
      dot: 'warning',
      title: t('diag.login.unsupported'),
      banner: { icon: 'alert', title: t('conn.unsupported.title', params), text: [t('conn.unsupported.text', params)], retry: retryCheck },
    },
    incompatible: {
      dot: 'warning',
      title: t('diag.login.unsupported'),
      banner: { icon: 'alert', title: t('diag.login.unsupported'), text: [t('conn.incompatible.text', params)], retry: retryCheck },
    },
    checkFailed: {
      dot: 'warning',
      title: t('conn.failed.title', params),
      banner: {
        icon: 'alert',
        title: t('conn.failed.bannerTitle', params),
        text: [t(agentState.reason === 'backendMismatch' ? 'conn.backendMismatch' : 'conn.failed.text', params)],
        retry: retryCheck,
      },
    },
    error: {
      dot: 'offline',
      title: t('conn.error.title', params),
      banner: { icon: 'alert', title: t('conn.error.bannerTitle', params), text: [t('conn.error.text')], retry: retryCheck },
    },
  };
}

function renderBannerText(target, parts) {
  const nodes = parts.map((part) => {
    if (typeof part === 'string') return document.createTextNode(part);
    const code = document.createElement('code');
    code.textContent = part.code;
    return code;
  });
  target.replaceChildren(...nodes);
}

let currentConnectionState = 'connecting';

function setConnectionState(state) {
  currentConnectionState = state;
  const states = connectionStates();
  const config = states[state] || states.error;
  globalStatusDot.className = `status-dot ${config.dot}`;
  globalStatusDot.title = config.title;
  btnSend.disabled = state !== 'ready';
  if (state === 'token' && advancedConnection) advancedConnection.open = true;

  const banner = config.banner;
  if (!banner) {
    connectionBanner.classList.add('hidden');
    return;
  }
  connectionBannerIcon.innerHTML = icon(banner.icon, 16);
  connectionBannerTitle.textContent = banner.title;
  renderBannerText(connectionBannerText, banner.text);
  connectionBannerMeta.textContent = `${bridgeClient.host}:${bridgeClient.port}`;
  const retryLabel = document.createElement('span');
  retryLabel.textContent = banner.retry;
  btnBannerRetry.innerHTML = icon('refresh', 14);
  btnBannerRetry.append(retryLabel);
  connectionBanner.classList.remove('hidden');
}

function setBridgeIndicator(connected) {
  bridgeDot.className = `status-dot ${connected ? 'online' : 'offline'}`;
  bridgeAddrText.textContent = `ws://${bridgeClient.host}:${bridgeClient.port}`;
}

const AGY_BADGE_KEYS = [
  'settings.checking',
  'agy.badge.offline',
  'conn.token.title',
  'agy.badge.notInstalled',
  'agy.badge.checkFailed',
  'diag.login.unsupported',
  'agy.badge.notLoggedIn',
  'agy.badge.loggedIn',
];
let agyBadgeKey = 'settings.checking';
let agyBadgeTone = '';

function setAgyBadge(text, tone) {
  agyBadgeKey = AGY_BADGE_KEYS.find((key) => t(key) === text) || null;
  agyBadgeTone = tone || '';
  agyDot.className = tone ? `status-dot ${tone}` : 'status-dot';
  agyDrawerBadge.textContent = text;
}

function localeFor(preference) {
  return resolveLocale(preference, globalThis.chrome?.i18n?.getUILanguage?.());
}

function setUiLocalePreference(value) {
  const preference = normalizeLocalePreference(value);
  if (drawerLocaleSelect) drawerLocaleSelect.value = preference;
  setLocale(localeFor(preference));
}

const isMac = /^Mac/i.test(navigator.userAgentData?.platform || navigator.platform);
const modifiedEnterLabel = isMac ? 'Cmd+Enter' : 'Ctrl+Enter';
let sendKey = 'enter';

function renderSendKeyHints() {
  const shortcut = sendKey === 'mod-enter' ? modifiedEnterLabel : 'Enter';
  btnSend.title = t('composer.sendTitle', { shortcut });
  btnResume.title = t('composer.resumeTitle', { shortcut });
}

function applySendKey(value) {
  sendKey = value === 'mod-enter' ? value : 'enter';
  setRadioValue('sendKey', sendKey);
  renderSendKeyHints();
}

const themeQuery = globalThis.matchMedia?.('(prefers-color-scheme: light)') ?? null;
let uiThemePreference = 'dark';

function applyUiTheme(value) {
  uiThemePreference = normalizeThemePreference(value);
  document.documentElement.dataset.theme = effectiveTheme(uiThemePreference, themeQuery?.matches === true);
  if (drawerThemeSelect) drawerThemeSelect.value = uiThemePreference;
}

themeQuery?.addEventListener?.('change', () => applyUiTheme(uiThemePreference));

function renderLocale() {
  applyTranslations();
  if (diagnostics && !diagResult.classList.contains('hidden')) {
    renderDiagnosticRows(diagTableBody, diagnostics.rows());
  }
  for (const logs of messageStream.querySelectorAll('.turn-logs')) {
    const turn = turnsByLogs.get(logs);
    if (turn?.runMetrics && turn.metricsFoot.children.length) {
      fillMetricsRows(turn.metricsBody, turn.metricsFoot, turn.runMetrics);
    }
  }
  renderConfirmRiskyActionsUI();
  renderPromptPlaceholder();
  renderSendKeyHints();
  renderDefaultModelOption();
  renderEffortOptions();
  renderGrokAvailability();
  renderModelScreenAvailability();
  setConnectionState(currentConnectionState);
  if (agyBadgeKey) setAgyBadge(t(agyBadgeKey), agyBadgeTone);
  secretSettings.refresh();
  siteNoteSettings.refresh();
  riskyHostSettings.refresh();
  syncShortcutFormMode();
  historyView.refresh();
  renderConfirmationPendingBanner();
  if (composerRetry) setAttachmentHint('');
  renderAttachmentStrip();
  closeTabPicker();
  if (slashFillOpen && slashFillLocaleRefresh) slashFillLocaleRefresh();
  else if (!slashPopup.classList.contains('hidden')) hideSlashPopup();
  renderShortcutsList();
  if (!settingsDrawer.classList.contains('hidden')) refreshHistorySummary();
  refreshActiveTab();
}

const bridgeSettings = { bridgePort: 8765, bridgeToken: '' };
let bridgeSettingsDeferred = false;

function isCurrentBridgeSettings(stored) {
  return (Number(stored.bridgePort) || 8765) === bridgeClient.port
    && (stored.bridgeToken || '') === bridgeClient.token;
}

function applyBridgeSettings(settings) {
  if (Object.hasOwn(settings, 'bridgePort')) {
    bridgeSettings.bridgePort = Number(settings.bridgePort) || 8765;
    if (drawerPortInput) drawerPortInput.value = bridgeSettings.bridgePort;
    setDrawerPortError(false);
  }
  if (Object.hasOwn(settings, 'bridgeToken')) {
    bridgeSettings.bridgeToken = settings.bridgeToken || '';
    drawerTokenInput.value = bridgeSettings.bridgeToken;
  }
  if (currentAgentLoop) {
    bridgeSettingsDeferred = true;
    return;
  }
  bridgeSettingsDeferred = false;
  const revision = bridgeClient.endpointRevision;
  bridgeClient.setPort(bridgeSettings.bridgePort);
  bridgeClient.setToken(bridgeSettings.bridgeToken);
  bridgeAddrText.textContent = `ws://${bridgeClient.host}:${bridgeClient.port}`;
  if (revision !== bridgeClient.endpointRevision) {
    preparedStandby = false;
    if (bridgeClient.onStatusChange) void connectBridge();
  }
}

async function init() {
  const stored = await chrome.storage.local.get([
    'bridgeToken',
    'bridgePort',
    'agentBackend',
    ...AGENT_MODEL_SETTING_KEYS,
    'visionEnabled',
    'interactiveMaxSteps',
    'interactiveMaxMinutes',
    'interactiveMaxTokens',
    'execScope',
    'modelScreenEnabled',
    'userInstructions',
    'applyUserInstructionsToScheduled',
    'scheduledNotificationsEnabled',
    'interactiveNotificationsEnabled',
    'scheduledSaveFileNoticeShown',
    'confirmRiskyActions',
    'previewPlanBeforeRun',
    'uiLocale',
    'sendKey',
    'uiTheme',
  ]);
  applyUiTheme(stored.uiTheme);
  const initialLocalePreference = normalizeLocalePreference(stored.uiLocale);
  if (drawerLocaleSelect) drawerLocaleSelect.value = initialLocalePreference;
  setLocale(localeFor(initialLocalePreference));
  applyTranslations();
  drawerSendKey.querySelector('input[value="mod-enter"] + span').textContent = modifiedEnterLabel;
  applySendKey(stored.sendKey);
  onLocaleChange(renderLocale);
  applyBridgeSettings({ bridgePort: stored.bridgePort, bridgeToken: stored.bridgeToken });
  contextIcon.innerHTML = icon('globe', 14);

  agentBackendPreference = normalizeAgentBackend(stored.agentBackend);
  drawerBackendSelect.value = agentBackendPreference;
  renderGrokAvailability();
  drawerCliLabel.textContent = `${agentCliName(effectiveAgentBackend())} CLI`;
  for (const key of AGENT_MODEL_SETTING_KEYS) agentModelSettings[key] = stored[key];
  renderEffortOptions();
  renderAgentSettingAvailability();
  execScope = normalizeExecScope(stored.execScope);
  renderExecScope();
  if (drawerVisionToggle) {
    drawerVisionToggle.checked = stored.visionEnabled !== false;
  }
  if (drawerModelScreenToggle) {
    drawerModelScreenToggle.checked = stored.modelScreenEnabled === true;
  }
  confirmRiskyActions = resolveConfirmRiskyActions(stored.confirmRiskyActions);
  previewPlanBeforeRun = stored.previewPlanBeforeRun === true;
  renderConfirmRiskyActionsUI();
  if (drawerMaxStepsInput && stored.interactiveMaxSteps) {
    drawerMaxStepsInput.value = stored.interactiveMaxSteps;
  }
  if (drawerMaxMinutesInput && stored.interactiveMaxMinutes) {
    drawerMaxMinutesInput.value = stored.interactiveMaxMinutes;
  }
  if (drawerMaxTokensInput && stored.interactiveMaxTokens) {
    drawerMaxTokensInput.value = stored.interactiveMaxTokens;
  }
  userInstructions = typeof stored.userInstructions === 'string' ? stored.userInstructions : '';
  applyUserInstructionsToScheduled = stored.applyUserInstructionsToScheduled === true;
  if (drawerUserInstructions) drawerUserInstructions.value = userInstructions;
  if (drawerUserInstructionsScheduled) drawerUserInstructionsScheduled.checked = applyUserInstructionsToScheduled;
  if (drawerScheduledNotificationsToggle) drawerScheduledNotificationsToggle.checked = stored.scheduledNotificationsEnabled !== false;
  interactiveNotificationsEnabled = stored.interactiveNotificationsEnabled === true;
  if (drawerInteractiveNotificationsToggle) drawerInteractiveNotificationsToggle.checked = interactiveNotificationsEnabled;
  scheduledSaveFileNoticeShown = stored.scheduledSaveFileNoticeShown === true;
  renderUserInstructionsCount();
  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.bridgePort || changes.bridgeToken) {
      const settings = {};
      if (changes.bridgePort) settings.bridgePort = changes.bridgePort.newValue;
      if (changes.bridgeToken) settings.bridgeToken = changes.bridgeToken.newValue;
      applyBridgeSettings(settings);
    }
    if (changes.execScope) {
      execScope = normalizeExecScope(changes.execScope.newValue);
      renderExecScope();
      preparedStandby = false;
    }
    if (changes.visionEnabled && drawerVisionToggle) drawerVisionToggle.checked = changes.visionEnabled.newValue !== false;
    if (changes.modelScreenEnabled) {
      if (drawerModelScreenToggle) drawerModelScreenToggle.checked = changes.modelScreenEnabled.newValue === true;
      preparedStandby = false;
    }
    if (changes.historyEnabled && drawerHistoryToggle) {
      drawerHistoryToggle.checked = historyEnabledTracker.observe(normalizeHistorySettings({ historyEnabled: changes.historyEnabled.newValue }).enabled);
    }
    if (changes.historyMaskInputs) drawerHistoryMaskToggle.checked = changes.historyMaskInputs.newValue !== false;
    const modelChanges = AGENT_MODEL_SETTING_KEYS.filter((key) => changes[key] && agentModelSettings[key] !== changes[key].newValue);
    for (const key of modelChanges) agentModelSettings[key] = changes[key].newValue;
    if (changes.agentBackend) applyAgentBackendPreference(changes.agentBackend.newValue);
    if (modelChanges.length) renderAgentModels();
    if (changes.userInstructions && document.activeElement !== drawerUserInstructions) {
      userInstructions = String(changes.userInstructions.newValue || '');
      if (drawerUserInstructions) drawerUserInstructions.value = userInstructions;
      renderUserInstructionsCount();
      preparedStandby = false;
    }
    if (changes.applyUserInstructionsToScheduled) {
      applyUserInstructionsToScheduled = changes.applyUserInstructionsToScheduled.newValue === true;
      if (drawerUserInstructionsScheduled) drawerUserInstructionsScheduled.checked = applyUserInstructionsToScheduled;
    }
    if (changes.uiLocale) setUiLocalePreference(changes.uiLocale.newValue);
    if (changes.sendKey) applySendKey(changes.sendKey.newValue);
    if (changes.uiTheme) applyUiTheme(changes.uiTheme.newValue);
    if (changes.scheduledNotificationsEnabled && drawerScheduledNotificationsToggle) {
      drawerScheduledNotificationsToggle.checked = changes.scheduledNotificationsEnabled.newValue !== false;
    }
    if (changes.interactiveNotificationsEnabled) {
      interactiveNotificationsEnabled = changes.interactiveNotificationsEnabled.newValue === true;
      if (drawerInteractiveNotificationsToggle) drawerInteractiveNotificationsToggle.checked = interactiveNotificationsEnabled;
    }
    if (changes.scheduledSaveFileNoticeShown) {
      scheduledSaveFileNoticeShown = changes.scheduledSaveFileNoticeShown.newValue === true;
      syncSaveFileFirstUseHint();
    }
    if (changes.confirmRiskyActions) {
      confirmRiskyActions = resolveConfirmRiskyActions(changes.confirmRiskyActions.newValue);
    }
    if (changes.previewPlanBeforeRun) {
      previewPlanBeforeRun = changes.previewPlanBeforeRun.newValue === true;
    }
    if (changes.confirmRiskyActions || changes.previewPlanBeforeRun) {
      renderConfirmRiskyActionsUI();
    }
  });
  await secretSettings.load();
  await siteNoteSettings.load();
  await riskyHostSettings.load();
  await loadHistorySettings();
  toggleSchedFields();

  bridgeClient.onStatusChange = handleBridgeStatus;
  bridgeClient.onAgentAuthFailure = (backend) => statusVerifier.markLoginRequired(backend, agentState);
  bridgeClient.onLateUsage = (msg) => {
    const targetLoop = msg?.runId ? runsById.get(msg.runId) : null;
    if (targetLoop) targetLoop.recordLateUsage(msg.usage, msg.step, msg.queryId);
  };

  setupEventListeners();
  setupBackgroundCommunication();
  refreshActiveTab();
  await connectBridge();
}

async function loadHistorySettings({ prune = true } = {}) {
  const observedSeqBeforeLoad = historyEnabledTracker.observedSeq;
  const stored = await chrome.storage.local.get(HISTORY_SETTING_KEYS);
  const settings = normalizeHistorySettings(stored);
  if (historyEnabledTracker.observedSeq === observedSeqBeforeLoad) {
    drawerHistoryToggle.checked = historyEnabledTracker.observe(settings.enabled);
  }
  drawerHistoryMaskToggle.checked = settings.maskInputs;
  drawerHistoryMaxEntriesInput.value = stored.historyMaxEntries ? settings.maxEntries : '';
  drawerHistoryMaxDaysInput.value = stored.historyMaxDays ? settings.maxDays : '';
  if (prune) runHistoryStore.prune().catch(() => {});
}

let historySummarySeq = 0;

async function refreshHistorySummary() {
  const seq = ++historySummarySeq;
  try {
    await runHistoryStore.prune();
    const [entries, settings] = await Promise.all([runHistoryStore.list(), runHistoryStore.getSettings()]);
    if (seq !== historySummarySeq) return;
    renderHistorySummary(historySummary, entries, settings);
  } catch {
    if (seq === historySummarySeq) historySummary.textContent = t('settings.historySummaryFailed');
  }
}

let reconnectTimer = null;
let reconnectDelayMs = 5000;

async function fetchBridgeToken() {
  try {
    const port = bridgeClient.port || 8765;
    const resp = await fetch(`http://127.0.0.1:${port}/token`, {
      signal: AbortSignal.timeout(5000),
    });
    if (resp.ok) {
      const data = await resp.json();
      return data.token || null;
    }
    if (resp.status === 401 || resp.status === 403) {
      return { denied: true };
    }
  } catch {}
  return null;
}

function resetAutoReconnect() {
  reconnectDelayMs = 5000;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleAutoReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    if (bridgeClient.isConnected) {
      resetAutoReconnect();
      return;
    }
    const revision = bridgeClient.endpointRevision;
    try {
      const fetched = await fetchBridgeToken();
      if (revision !== bridgeClient.endpointRevision) return;
      if (typeof fetched === 'string' && fetched !== bridgeClient.token) {
        bridgeClient.setToken(fetched);
        bridgeSettings.bridgeToken = fetched;
        if (drawerTokenInput) drawerTokenInput.value = fetched;
        const updatedRevision = bridgeClient.endpointRevision;
        await chrome.storage.local.set({ bridgeToken: fetched });
        if (updatedRevision !== bridgeClient.endpointRevision) return;
      }
      await connectBridge(true);
    } catch {}

    if (!bridgeClient.isConnected) {
      reconnectDelayMs = Math.min(reconnectDelayMs * 2, 30000);
      scheduleAutoReconnect();
    } else {
      resetAutoReconnect();
    }
  }, reconnectDelayMs);
}

function connectBridge(silent = false) {
  const attempt = connectBridgeOnce(silent);
  return silent ? attempt : trackAgentCheck(attempt);
}

let skipOpenStatusCheck = false;

async function openBridgeSocket(skipStatus) {
  const revision = bridgeClient.endpointRevision;
  skipOpenStatusCheck = skipStatus;
  try {
    await bridgeClient.connect();
  } finally {
    if (revision === bridgeClient.endpointRevision) skipOpenStatusCheck = false;
  }
}

async function connectBridgeOnce(silent, { skipStatus = false } = {}) {
  let revision = bridgeClient.endpointRevision;
  if (!silent) {
    setConnectionState('connecting');
  }

  if (bridgeClient.token) {
    try {
      await openBridgeSocket(skipStatus);
      if (revision !== bridgeClient.endpointRevision || !bridgeClient.isConnected) return false;
      resetAutoReconnect();

      setBridgeIndicator(true);
      if (!skipStatus) await verifyAgentStatus();
      return revision === bridgeClient.endpointRevision && bridgeClient.isConnected;
    } catch {
      if (revision !== bridgeClient.endpointRevision) return false;
    }
  }

  let tokenMismatch = false;
  const previousInput = drawerTokenInput.value;
  const fetched = await fetchBridgeToken();
  if (revision !== bridgeClient.endpointRevision) return false;
  if (typeof fetched === 'string' && fetched !== bridgeClient.token) {
    bridgeClient.setToken(fetched);
    bridgeSettings.bridgeToken = fetched;
    revision = bridgeClient.endpointRevision;
    if (drawerTokenInput.value === previousInput) drawerTokenInput.value = fetched;
    await chrome.storage.local.set({ bridgeToken: fetched });
    if (revision !== bridgeClient.endpointRevision) return false;
    try {
      await openBridgeSocket(skipStatus);
      if (revision !== bridgeClient.endpointRevision || !bridgeClient.isConnected) return false;
      resetAutoReconnect();
      setBridgeIndicator(true);
      if (!skipStatus) await verifyAgentStatus();
      return revision === bridgeClient.endpointRevision && bridgeClient.isConnected;
    } catch {
      if (revision !== bridgeClient.endpointRevision) return false;
      tokenMismatch = true;
    }
  } else if (typeof fetched === 'string' && fetched === bridgeClient.token) {
    tokenMismatch = true;
  }

  if (!silent) {
    setBridgeIndicator(false);
    if (tokenMismatch) {
      setAgyBadge(t('conn.token.title'), 'offline');
      setConnectionState('token');
    } else {
      setAgyBadge(t('agy.badge.offline'));
      setConnectionState('offline');
    }
    scheduleAutoReconnect();
  }
  return false;
}

function handleBridgeStatus(connected, endpointChanged = false) {
  if (!connected) {
    statusVerifier.reset();
    setAgentStatus();
    setBridgeIndicator(false);
    diagResult.classList.add('hidden');
    if (endpointChanged) {
      skipOpenStatusCheck = false;
      resetAutoReconnect();
      setAgyBadge(t('settings.checking'));
      setConnectionState('connecting');
      return;
    }
    setAgyBadge(t('agy.badge.offline'));
    setConnectionState('offline');
    scheduleAutoReconnect();
  } else {
    resetAutoReconnect();
    setBridgeIndicator(true);
    announcePanel();
    if (!skipOpenStatusCheck) verifyAgentStatus();
  }
}

const statusVerifier = createStatusVerifier({
  bridgeClient,
  onStateChange: (state) => {
    setConnectionState(state);
    if (state === 'ready' && promptInput.value.trim()) maybePrepareSession();
  },
  onBadgeChange: (text, tone) => setAgyBadge(text, tone),
  onStatus: setAgentStatus,
});

function setAgentStatus(status = { installed: false, loggedIn: false }) {
  if (agentState.backend !== status.backend || !status.loggedIn) preparedStandby = false;
  agentState = status;
  drawerCliLabel.textContent = `${agentCliName(effectiveAgentBackend())} CLI`;
  renderGrokAvailability();
  renderAgentModels();
  renderAgentSettingAvailability();
  renderModelScreenAvailability();
}

function applyAgentBackendPreference(value) {
  const next = normalizeAgentBackend(value);
  drawerBackendSelect.value = next;
  if (next === agentBackendPreference) return;
  agentBackendPreference = next;
  statusVerifier.reset();
  preparedStandby = false;
  setAgentStatus();
  diagResult.classList.add('hidden');
  if (bridgeClient.isConnected) {
    setAgyBadge(t('settings.checking'));
    setConnectionState('connecting');
    verifyAgentStatus();
  }
}

function trackAgentCheck(promise) {
  const tracked = promise.finally(() => {
    if (agentCheckPending === tracked) agentCheckPending = null;
  });
  agentCheckPending = tracked;
  return tracked;
}

function verifyAgentStatus(options) {
  return trackAgentCheck(statusVerifier.verify({ ...options, backend: agentBackendPreference || undefined }));
}

async function retryConnection() {
  if (bridgeClient.isConnected) {
    await verifyAgentStatus({ force: true });
  } else {
    await connectBridge();
  }
}

let diagnosticsRunning = false;
let diagnostics = null;

async function runDiagnostics(force) {
  if (diagnosticsRunning) return;
  diagnosticsRunning = true;
  btnRunDiagnostics.disabled = true;
  btnRunDiagnosticsForce.disabled = true;
  try {
    const preference = agentBackendPreference;
    let revision = bridgeClient.endpointRevision;
    let socket = bridgeClient.ws;
    const result = await runConnectionDiagnostics({
      bridgeClient,
      connect: async () => {
        const connected = await connectBridgeOnce(true, { skipStatus: true });
        if (connected && bridgeClient.isConnected) {
          revision = bridgeClient.endpointRevision;
          socket = bridgeClient.ws;
          return true;
        }
        return false;
      },
      fetchBridgeToken,
      extensionId: chrome.runtime.id,
      checkStatus: (options) => socket === bridgeClient.ws && bridgeClient.isConnected ? verifyAgentStatus(options) : undefined,
      backend: effectiveAgentBackend(),
      historyStore: runHistoryStore,
      tokenBudget: positiveTokenBudget(drawerMaxTokensInput.value),
      force,
    });
    if (preference !== agentBackendPreference || revision !== bridgeClient.endpointRevision) return;
    if (result.connected && (socket !== bridgeClient.ws || !bridgeClient.isConnected)) return;
    diagnostics = result;
    renderDiagnosticRows(diagTableBody, diagnostics.rows());
    diagResult.classList.remove('hidden');
  } finally {
    diagnosticsRunning = false;
    btnRunDiagnostics.disabled = false;
    btnRunDiagnosticsForce.disabled = false;
  }
}

function showTabIcon(tab, container = contextIcon) {
  container.innerHTML = '';
  if (tab?.favIconUrl && tab.favIconUrl.startsWith('http')) {
    const img = document.createElement('img');
    img.src = tab.favIconUrl;
    img.alt = '';
    img.width = 14;
    img.height = 14;
    img.onerror = () => {
      container.innerHTML = icon('globe', 14);
    };
    container.appendChild(img);
  } else {
    container.innerHTML = icon('globe', 14);
  }
}

function tabDomain(tab) {
  try {
    return new URL(tab.url).hostname || tab.url;
  } catch {
    return tab.url || 'browser';
  }
}

function closeTabPicker() {
  tabPicker.classList.add('hidden');
  tabContextPill.setAttribute('aria-expanded', 'false');
}

async function openTabPicker({ onSelect, targetTabId, returnFocus = tabContextPill } = {}) {
  if (runActive || currentAgentLoop?.isRunning) return;
  if (!tabPicker.classList.contains('hidden')) {
    closeTabPicker();
    return;
  }
  tabPicker.classList.remove('hidden');
  tabContextPill.setAttribute('aria-expanded', 'true');
  tabPickerList.replaceChildren();
  btnResetTargetTab.classList.toggle('hidden', Boolean(onSelect));
  tabPickerStatus.textContent = t('tabPicker.loading');
  try {
    const tabs = await chrome.tabs.query({ currentWindow: true });
    if (tabPicker.classList.contains('hidden')) return;
    for (const tab of tabs) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'tab-picker-option';
      button.dataset.tabId = tab.id;
      button.setAttribute('aria-pressed', String(tab.id === (onSelect ? targetTabId : selectedTargetTabId || currentTab?.id)));
      const favicon = document.createElement('span');
      favicon.className = 'tab-chip-icon';
      showTabIcon(tab, favicon);
      const copy = document.createElement('span');
      copy.className = 'tab-picker-copy';
      const title = document.createElement('span');
      title.className = 'tab-chip-host';
      title.textContent = tab.title || tabDomain(tab);
      const domain = document.createElement('span');
      domain.className = 'tab-picker-domain tab-chip-host';
      domain.textContent = tabDomain(tab);
      copy.append(title, domain);
      button.append(favicon, copy);
      button.addEventListener('click', () => {
        closeTabPicker();
        if (onSelect) {
          onSelect(tab);
        } else {
          selectedTargetTabId = tab.id;
          refreshActiveTab();
        }
        returnFocus.focus();
      });
      tabPickerList.appendChild(button);
    }
    tabPickerStatus.textContent = t(tabs.length ? 'tabPicker.hint' : 'tabPicker.empty');
    if (onSelect) tabPickerList.firstElementChild?.focus();
    else btnResetTargetTab.focus();
  } catch {
    tabPickerStatus.textContent = t('tabPicker.failed');
  }
}

async function refreshActiveTab() {
  try {
    const running = Boolean(currentAgentLoop?.isRunning && currentAgentLoop.targetTabId);
    let active = null;
    if (!running) {
      if (boundTabId) {
        try {
          active = await chrome.tabs.get(boundTabId);
        } catch {
          active = null;
        }
      } else {
        const [queried] = await chrome.tabs.query({ active: true, currentWindow: true });
        active = queried || null;
      }
    }
    const tabId = headerTabId({
      running,
      targetTabId: currentAgentLoop?.targetTabId,
      activeTabId: active?.id,
    });
    if (!tabId) {
      if (!running) {
        currentTab = null;
        contextHost.textContent = t('tab.none');
        showTabIcon(null);
      }
      return;
    }
    let tab = active;
    if (running) {
      try {
        tab = await chrome.tabs.get(tabId);
      } catch {
        tab = currentTab?.id === tabId ? currentTab : null;
      }
    }
    if (!tab) {
      if (!running) contextHost.textContent = t('tab.none');
      return;
    }
    if (!running) {
      currentTab = tab;
      if (promptInput.value.trim()) maybePrepareSession();
    }
    if (!running && selectedTargetTabId) {
      try {
        tab = await chrome.tabs.get(selectedTargetTabId);
      } catch {
        contextHost.textContent = t('tab.oneShotClosed');
        tabContextPill.title = t('tab.closedTitle');
        showTabIcon(null);
        return;
      }
    }

    const oneShot = !running && selectedTargetTabId;
    contextHost.textContent = `${oneShot ? t('tab.oneShotPrefix') : ''}${tabDomain(tab)}`;
    const label = t(oneShot ? 'tab.oneShotLabel' : 'composer.targetTab');
    tabContextPill.title = tab.title ? `${label} · ${tab.title}` : label;
    showTabIcon(tab);
  } catch {
    contextHost.textContent = t('tab.error');
  }
}

async function validateSubmitPrerequisites(goal, options, request) {
  const batchBusy = Boolean(activeBatch && !options?.batchMeta);
  const evaluation = evaluateSubmitPrerequisites({
    runActive: runActive || batchBusy,
    isLoopRunning: Boolean(currentAgentLoop?.isRunning),
    submitGate: options.mcpRun ? null : submitGate,
    goal,
    isConnected: Boolean(bridgeClient?.isConnected),
    agyState: { installed: agentState.installed, loggedIn: currentConnectionState === 'ready' && agentState.loggedIn },
  });

  if (!evaluation.ok) {
    if (evaluation.reason === 'busy') {
      if (goal && (runActive || currentAgentLoop?.isRunning || batchBusy) && !options?.silentRefusal) {
        showBusySubmitRefusal(goal, options?.note, !options?.isScheduled && !options?.mcp);
      }
    } else if (evaluation.reason === 'bridge_offline') {
      if (!options?.silentRefusal) {
        showSubmitRefusal(goal, t('refuse.bridgeOffline'), {
          badge: t('refuse.badge'),
          title: t('refuse.title'),
          note: options?.note || '',
          forceScroll: !options?.isScheduled && !options?.mcp,
        });
      }
    } else if (evaluation.reason === 'agy_not_ready') {
      if (!options?.silentRefusal) {
        showSubmitRefusal(goal, t('refuse.agyNotReady', { cli: agentCliName(options.agent.backend) }), {
          badge: t('refuse.badge'),
          title: t('refuse.title'),
          note: options?.note || '',
          forceScroll: !options?.isScheduled && !options?.mcp,
        });
      }
    }
    options?.onRefused?.(evaluation.reason);
    return false;
  }
  request.ownsGate = !options.mcpRun;
  if (options.isScheduled) {
    try {
      const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
      if (!tab?.id) throw new Error('no_tab');
      options.targetTabId = tab.id;
    } catch {
      if (request.cancelled) return false;
      options.onRefused?.('scheduled_tab_failed');
      return false;
    }
  } else if (options.resumeFrom) {
    const tab = await chrome.tabs.get(request.targetTabId).catch(() => null);
    if (request.cancelled) return false;
    const available = tab && await cdpController.withDebugger(tab.id, () => chrome.tabs.get(tab.id)).catch(() => null);
    if (request.cancelled) return false;
    if (!available) {
      options.onResumeTabUnavailable();
      return false;
    }
    options.targetTabId = tab.id;
  } else {
    const targetTabId = request.targetTabId ?? (await request.activeTab)?.id;
    if (request.cancelled) return false;
    const tab = targetTabId ? await chrome.tabs.get(targetTabId).catch(() => null) : null;
    options.targetTabId = tab?.id;
  }
  if (request.cancelled || options.mcpRun?.cancelled) return false;
  if (!options.targetTabId) {
    if (!options?.silentRefusal) {
      showSubmitRefusal(goal, t('refuse.noTab'), {
        badge: t('refuse.badge'),
        title: t('refuse.title'),
        note: options?.note || '',
        forceScroll: !options?.isScheduled && !options?.mcp,
      });
    }
    options?.onRefused?.('no_tab');
    return false;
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
  btnSend.classList.toggle('hidden', running);
  btnStop.classList.toggle('hidden', !running);
  const showPause = running && !isScheduled && pauseState !== 'paused';
  const showResume = running && !isScheduled && pauseState === 'paused';
  if (btnPause) {
    btnPause.classList.toggle('hidden', !showPause);
    btnPause.disabled = pauseState === 'pausing';
  }
  if (btnResume) {
    btnResume.classList.toggle('hidden', !showResume);
  }
  btnNewChat.disabled = running;
  drawerBackendSelect.disabled = running;
  renderAgentSettingAvailability(running);
  if (composerScopeSelect) composerScopeSelect.disabled = running;
  tabContextPill.classList.toggle('is-live', running);
  tabContextPill.disabled = running;
  if (running) closeTabPicker();
  if (allowedHostsInput) allowedHostsInput.disabled = running;
  if (pauseState === 'paused' && runningUiState.pauseState !== 'paused') pausedDraftSnapshot = promptInput.value;
  else if (pauseState !== 'paused') pausedDraftSnapshot = null;
  runningUiState = { running, isScheduled, pauseState };
  renderPromptPlaceholder();
  historyView.syncRetryState();
}

let pausedDraftSnapshot = null;
let runningUiState = { running: false, isScheduled: false, pauseState: 'none' };

function renderPromptPlaceholder() {
  const { running, isScheduled, pauseState } = runningUiState;
  let key = 'composer.promptPlaceholder';
  if (running) {
    if (isScheduled) key = 'composer.placeholderScheduled';
    else if (pauseState === 'paused') key = 'composer.placeholderPaused';
    else if (pauseState === 'pausing') key = 'composer.placeholderPausing';
    else key = 'composer.placeholderRunning';
  }
  promptInput.placeholder = t(key);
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
    if (pendingImages.length > 0) {
      setAttachmentHint(t('attach.pausedKeep'));
    }
    promptInput.focus();
  } else if (pauseState === 'none') {
    setAttachmentHint('');
  }
}

function clearMessageArea() {
  messageStream.innerHTML = '';
  currentTurnElements = null;
  chatFollowingBottom = true;
  chatFocusScrollHeld = false;
  syncChatJumpButton();
  chatViewport.scrollTop = 0;
}

function prepareSubmitUI(goal, options) {
  if (options?.clearViewOnStart || (pendingBatchViewReset && !options?.batchMeta && !options?.isScheduled && !options?.mcp)) {
    pendingBatchViewReset = false;
    clearMessageArea();
  }
  if (options.consumeDraft) {
    promptInput.value = '';
    resizePromptInput();
    hideSlashPopup();
  }

  if (welcomeHero) {
    welcomeHero.classList.add('hidden');
  }

  const forceScroll = !options?.isScheduled && !options?.mcp;
  appendUserMessage(goal, options?.attachments?.length || 0, options?.note || '', forceScroll);

  const turn = createAssistantTurn(forceScroll);
  turn.goal = goal;
  currentTurnElements = turn;

  setRunningUI(true, { isScheduled: Boolean(options?.isScheduled) });
  options?.onAccepted?.();

  return turn;
}

async function executeAgentTurn(goal, turn, options, request) {
  const historyContext = { threadId: historyThreadId, generation: chatGeneration };
  const resumed = options?.resumeFrom || null;
  const runGoal = resumed && !resumed.historyRetry ? resumed.goal : goal;
  const isScheduled = Boolean(options?.isScheduled);
  const mcp = options?.mcp === true;
  const separateRun = mcp || isScheduled;
  if (!separateRun && (resumed?.historyRetry || options?.isolateConversation)) {
    bridgeClient.endConversation(conversationId);
    preparedStandby = false;
    request.conversationId = conversationId = newConversationId();
    threadTurns = [];
  }
  const priorTurns = separateRun || resumed?.historyRetry || options?.isolateConversation
    ? []
    : threadTurns.filter((entry) => entry !== resumed?.entry).slice(-4);
  const replayPath = resumed ? null : options?.replayPath || null;
  const resultSchema = options?.resultSchema ?? resumed?.resultSchema ?? null;

  let maxSteps = options?.maxSteps;
  let maxDurationMs = options?.maxDurationMs;
  let maxTokens = options?.maxTokens;

  let loop = null;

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
    if (!isCurrentBridgeSettings(storedRun)) {
      applyBridgeSettings({ bridgePort: storedRun.bridgePort, bridgeToken: storedRun.bridgeToken });
      throw new Error(t('refuse.bridgeOffline'));
    }
    const runScope = mcp || isScheduled ? DEFAULT_EXEC_SCOPE : normalizeExecScope(storedRun.execScope);
    if (options.attachments?.length && !imageAttachmentsAllowed(runScope)) {
      throw new Error(t('attach.scopeDenied'));
    }
    const runConfirmRisky = resolveConfirmRiskyActions(storedRun.confirmRiskyActions);
    const runRiskyHostRules = normalizeRiskyHostRules(storedRun[RISKY_HOST_RULES_KEY]);
    const runPreviewPlan = !isScheduled && storedRun.previewPlanBeforeRun === true;
    loop = new AgentLoop({
      cdpController,
      isScheduled,
      maxSteps,
      maxDurationMs,
      maxTokens,
      confirmRiskyActions: runConfirmRisky,
      riskyHostRules: runRiskyHostRules,
      allowRisky: options?.allowRisky === true,
      allowedHosts: options.mcpGoal ? [] : (options?.allowedHosts || []),
      onConfirmRisky: isScheduled ? null : (info) => promptUserRiskyConfirmation(turn, info),
      previewPlanBeforeRun: runPreviewPlan,
      onConfirmPlan: isScheduled ? null : (plan) => promptUserPlanConfirmation(turn, plan),
      onStepLog: (entry) => {
        handleStepLog(entry, turn);
        mcpRuns.progress(options.mcpRun, loop.safeStatus, loop.currentStep);
      },
      onObservation: (view) => updateRunView(view, turn),
      onMetrics: (metrics) => renderRunMetrics(turn, metrics),
      onStatusChange: (statusInfo) => {
        setTurnStatus(turn, statusInfo.text);
        mcpRuns.progress(options.mcpRun, loop.safeStatus, loop.currentStep);
      },
      onPauseStateChange: (pauseState) => updateTurnPauseUI(turn, isScheduled, pauseState),
    });

    if (options.mcpRun && !mcpRuns.bind(options.mcpRun, loop)) {
      throw Object.assign(new Error(t('mcp.refusal.stopped')), { outcome: 'stopped' });
    }
    hideExtractSaveTools();
    currentAgentLoop = loop;
    const runPromise = loop.start({
      goal: runGoal,
      targetTabId: options.targetTabId,
      bridgeClient,
      backend: options.agent.backend,
      model: options.agent.model,
      effort: options.agent.effort,
      scope: runScope,
      mcp,
      mcpGoal: options.mcpGoal === true,
      runId: options.mcpRun?.runId,
      vision: !options.mcpGoal && storedRun.visionEnabled !== false,
      screenToModel: !mcp && options.agent.supportsImages && storedRun.modelScreenEnabled === true,
      threadContext: priorTurns.map((entry) => secretVault.redact(entry)),
      conversationId: separateRun ? '' : request.conversationId,
      resume: resumed ? { history: resumed.history, step: resumed.step, historyRetry: resumed.historyRetry } : undefined,
      isScheduled,
      onStarted: options?.onRunStarted,
      maxSteps,
      maxDurationMs,
      maxTokens,
      closeTabsOnSuccess: options?.closeTabsOnSuccess === true,
      ...(replayPath ? { replayPath, replayInputs: options?.replayInputs || {} } : {}),
      attachments: options?.attachments,
      userInstructions: instructionsForRun({
        userInstructions,
        isScheduled,
        applyToScheduled: applyUserInstructionsToScheduled,
      }),
      confirmRiskyActions: runConfirmRisky,
      riskyHostRules: runRiskyHostRules,
      allowRisky: options?.allowRisky === true,
      allowedHosts: options?.allowedHosts || [],
      confirmedOrigins: options?.confirmedOrigins || resumed?.confirmedOrigins || [],
      resultSchema,
      onExecutionStarted: options?.onExecutionStarted,
    });
    if (loop.runId) {
      runsById.set(loop.runId, loop);
      if (runsById.size > 32) {
        const oldestKey = runsById.keys().next().value;
        runsById.delete(oldestKey);
      }
    }
    const result = await runPromise;
    const reply = redactReply(describeRunResult(result));
    turn.replayPath = reply.ok && !resumed ? result.replayPath || null : null;
    turn.structured = reply.structured ?? null;
    if (reply.metrics) turn.metrics = reply.metrics;
    const entry = separateRun || options?.isolateConversation ? null : { goal: runGoal, result: reply.text };
    if (entry) {
      threadTurns = threadTurns.filter((item) => item !== resumed?.entry);
      threadTurns.push(entry);
      if (threadTurns.length > 8) threadTurns.shift();
    }
    turn.resumeFrom = {
      goal: runGoal,
      history: loop.history,
      step: loop.currentStep,
      entry,
      targetTabId: loop.targetTabId,
      allowedHosts: [...(loop.allowedHosts || [])],
      confirmedOrigins: [...(loop.riskyState?.confirmedOrigins || [])],
      resultSchema,
    };
    if (reply.ok) {
      renderInThreadDone(reply.text, turn, undefined, reply.structured, reply.notice);
    } else {
      const canContinue = !isScheduled && LIMIT_OUTCOMES.has(reply.outcome);
      const resumeTab = canContinue ? await chrome.tabs.get(loop.targetTabId).catch(() => null) : null;
      renderInThreadError(reply.text, turn, { outcome: reply.outcome, canContinue, resumeTab, mcp, mcpGoal: options.mcpGoal });
    }
    options?.onComplete?.(reply);
    return result.executionStarted;
  } catch (err) {
    const outcome = loop?.isStopped ? (loop.stopOutcome || 'stopped') : (err.outcome || 'error');
    renderInThreadError(err.message, turn, { outcome });
    options?.onComplete?.({ ok: false, outcome, text: secretVault.redact(err.message), metrics: null });
  } finally {
    if (currentAgentLoop === loop) currentAgentLoop = null;
    if (!separateRun && options?.isolateConversation) {
      bridgeClient.endConversation(conversationId);
      conversationId = newConversationId();
      threadTurns = [];
    }
    runActive = false;
    if (!separateRun) preparedStandby = false;
    if (bridgeSettingsDeferred) applyBridgeSettings({});
    if (activeBatch) setRunningUI(true);
    else setRunningUI(false);
    releaseSubmit(request);
    turn.card.classList.remove('is-paused');
    showExtractSaveTool(turn, loop);
    finishTurn(turn);
    await refreshSecretVault().catch(() => {});
    const endedAt = Date.now();
    const outcome = turn.outcome || 'error';
    const turnData = secretVault.redact({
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
    const { thread: savedThread, historySaveFailed } = await saveTurnToHistory(turn, {
      goal,
      isScheduled,
      shortcutId: options.shortcutId,
      turnData,
      forceNewThread: mcp || options.forceNewThread === true,
      batchMeta: options.batchMeta || null,
      historyContext,
    });
    if (savedThread) {
      turn.historyRecord = { threadId: savedThread.id, startedAt: turnData.startedAt };
      if (turn.runMetrics && turn.runMetrics !== turnData.metrics) {
        runHistoryStore.updateTurnMetrics(savedThread.id, turnData.startedAt, turn.runMetrics).catch(() => {});
      }
    }
    options?.onSaved?.(savedThread);
    if (isScheduled) {
      notifyScheduledRunFinished({
        shortcutId: options.shortcutId,
        title: options.shortcutTitle,
        outcome,
        threadId: savedThread?.id ?? null,
        historyNotice: historySaveFailed ? 'save_failed' : savedThread ? undefined : 'not_saved',
        comparisonStatus: savedThread?.comparison?.status ?? 'unavailable',
        notifyOnChangeOnly: options.notifyOnChangeOnly === true,
        tabId: boundTabId,
      });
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
        || containsSecretReference(secretVault.redact(turn.thoughtBody?.textContent))
        || containsSecretReference(secretVault.redact(turn.consolePre?.textContent))
        || containsSecretReference(secretVault.redact(turn.networkPre?.textContent));
      options?.onFinished?.({ outcome, thread: exportThread, hasSecret });
    } else if (!mcp && !options.mcpRun && !options.batchMeta) {
      notifyInteractiveRun({
        outcome,
        threadId: savedThread?.id ?? null,
        durationMs: Math.max(0, endedAt - (Number(turn.startedAt) || endedAt)),
      });
    }
    await finishRunGif(turn);
    await refreshActiveTab();
  }
}

function redactReply(reply) {
  return {
    ...reply,
    text: secretVault.redact(reply.text),
    ...(reply.notice ? { notice: secretVault.redact(reply.notice) } : {}),
    ...(reply.structured !== undefined ? { structured: secretVault.redact(reply.structured) } : {}),
  };
}

const pendingHistoryThreads = new Map();

function settleHistoryThreadClaim(claim, threadId) {
  if (!claim) return;
  if (pendingHistoryThreads.get(claim.generation) === claim.promise) pendingHistoryThreads.delete(claim.generation);
  claim.resolve(threadId ?? null);
}

async function historyThreadIdForSave(historyContext, separateThread) {
  if (separateThread) return { threadId: null, claim: null };
  if (historyContext.threadId) return { threadId: historyContext.threadId, claim: null };
  let pending = pendingHistoryThreads.get(historyContext.generation);
  while (pending) {
    const createdId = await pending;
    if (createdId) return { threadId: createdId, claim: null };
    if (pendingHistoryThreads.get(historyContext.generation) === pending) {
      pendingHistoryThreads.delete(historyContext.generation);
    }
    pending = pendingHistoryThreads.get(historyContext.generation);
  }
  if (historyContext.generation !== chatGeneration) return { threadId: null, claim: null };
  if (historyThreadId) return { threadId: historyThreadId, claim: null };
  let resolveClaim;
  const promise = new Promise((resolve) => { resolveClaim = resolve; });
  const claim = { generation: historyContext.generation, promise, resolve: resolveClaim };
  pendingHistoryThreads.set(claim.generation, promise);
  return { threadId: null, claim };
}

async function saveTurnToHistory(turn, { goal, isScheduled, shortcutId, turnData, forceNewThread = false, batchMeta = null, historyContext }) {
  const separateThread = isScheduled || forceNewThread;
  let claim = null;
  try {
    const resolved = await historyThreadIdForSave(historyContext, separateThread);
    claim = resolved.claim;
    const thread = await runHistoryStore.recordTurn({
      threadId: resolved.threadId,
      scheduled: isScheduled,
      shortcutId: isScheduled ? shortcutId : null,
      batchMeta: !isScheduled && batchMeta ? batchMeta : null,
      turn: turnData || secretVault.redact({
        goal,
        startedAt: turn.startedAt,
        endedAt: Date.now(),
        outcome: turn.outcome || 'error',
        label: turn.failureLabel,
        result: turn.outcome === 'done' ? turn.answerText : turn.errorText,
        stepCount: turn.stepCount,
        steps: turn.historySteps,
        metrics: turn.runMetrics,
        model: selectedModel(),
        effort: selectedEffort(),
        ...(turn.structured ? { structured: turn.structured } : {}),
        ...(turn.resumeFrom?.resultSchema ? { resultSchema: turn.resumeFrom.resultSchema } : {}),
      }),
    });
    if (thread && !separateThread && historyContext.generation === chatGeneration) historyThreadId = thread.id;
    settleHistoryThreadClaim(claim, thread?.id ?? null);
    return { thread, historySaveFailed: false };
  } catch (err) {
    settleHistoryThreadClaim(claim, null);
    console.warn('[RunHistory] Turn save failed:', err?.message);
    turn.saveNotice.textContent = t('turn.historySaveFailed');
    turn.saveNotice.classList.remove('hidden');
    return { thread: null, historySaveFailed: true };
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
  if (activeSubmit !== request) return;
  if (request.ownsGate) submitGate.leave();
  activeSubmit = null;
}

function submitStopped(request, options) {
  return request.cancelled || options.mcpRun?.cancelled || (options.batchMeta && activeBatch?.cancelled);
}

function ensureSubmitNotStopped(request, options) {
  if (submitStopped(request, options)) {
    throw Object.assign(new Error(t('mcp.refusal.stopped')), { outcome: 'stopped' });
  }
}

async function handleUserSubmit(promptText, options = {}) {
  const fromComposer = promptText === undefined;
  const rawGoal = (promptText ?? promptInput.value).trim();
  if (options.mcpRun?.cancelled) {
    options.onRefused?.('stopped');
    return false;
  }
  if (activeSubmit || (activeBatch && !options.batchMeta)) {
    if (fromComposer && activeBatch) setAttachmentHint(t('refuse.busy'));
    else if (rawGoal && (activeBatch || runActive) && !options.silentRefusal) showBusySubmitRefusal(secretVault.redact(rawGoal), options.note, !options?.isScheduled && !options?.mcp);
    options.onRefused?.('busy');
    return false;
  }
  if (fromComposer && preparingImageCount > 0) {
    setAttachmentHint(t('attach.preparing'));
    return false;
  }

  const draft = fromComposer ? {
    prompt: promptInput.value,
    revision: promptRevision,
    images: pendingImages,
    retry: composerRetry,
    shortcut: composerShortcut,
    hosts: allowedHostsInput?.value,
  } : null;
  const selectedTabId = !options.mcp && !options.isScheduled && !options.resumeFrom && !draft?.retry
    ? selectedTargetTabId : null;
  const targetTabId = options.resumeFrom?.targetTabId ?? selectedTabId ?? (boundTabId || null);
  const request = {
    conversationId,
    targetTabId,
    activeTab: !targetTabId && !options.isScheduled && !options.resumeFrom
      ? chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => tab, () => null)
      : null,
    cancelled: false,
    ownsGate: false,
  };
  activeSubmit = request;
  try {
    return await prepareAgentSubmit(rawGoal, draft, selectedTabId, { ...options }, request);
  } finally {
    releaseSubmit(request);
  }
}

async function prepareAgentSubmit(rawGoal, draft, selectedTabId, options, request) {
  const refuseIfStopped = () => {
    if (!submitStopped(request, options)) return false;
    options.onRefused?.('stopped');
    return true;
  };
  if (!secretVaultLoaded || options.mcp) await refreshSecretVault();
  if (refuseIfStopped()) return false;
  const goal = secretVault.redact(rawGoal);
  const images = draft?.images || [];
  if (images.length > 0 && !goal) {
    setAttachmentHint(t('attach.needGoal'));
    return false;
  }
  const storedBridge = await chrome.storage.local.get(['bridgePort', 'bridgeToken']);
  if (refuseIfStopped()) return false;
  if (!isCurrentBridgeSettings(storedBridge)) {
    applyBridgeSettings({ bridgePort: storedBridge.bridgePort, bridgeToken: storedBridge.bridgeToken });
  }
  if (agentCheckPending) {
    setAttachmentHint(t('attach.checkingAgy', { cli: agentCliName(effectiveAgentBackend()) }));
    try {
      while (agentCheckPending && !submitStopped(request, options)) await agentCheckPending;
    } finally {
      if (activeSubmit === request) setAttachmentHint('');
    }
  }
  if (refuseIfStopped()) return false;

  let allowedHosts = options.allowedHosts;
  if (draft && confirmRiskyActions && allowedHostsInput) {
    try {
      allowedHosts = parseAllowedHosts(draft.hosts);
    } catch (err) {
      setAttachmentHint(err.message);
      return false;
    }
  }
  options.agent = selectedAgent();
  if (images.length > 0 && !options.agent.supportsImages) {
    setAttachmentHint(t('attach.backendDenied', { cli: agentCliName(options.agent.backend) }));
    return false;
  }
  const valid = await validateSubmitPrerequisites(goal, options, request);
  if (refuseIfStopped() || !valid) return false;
  if (options.beforeBatchRowStart && !await options.beforeBatchRowStart()) {
    options.onRefused?.('stopped');
    return false;
  }
  if (refuseIfStopped()) return false;
  if (images.length > 0 && secretVault.entries.length > 0) {
    setAttachmentHint(t('attach.secretBlocked'));
    return false;
  }
  if (images.length > 0 && !imageAttachmentsAllowed(normalizeExecScope((await chrome.storage.local.get('execScope')).execScope))) {
    setAttachmentHint(t('attach.scopeDenied'));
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

  const consumeDraft = draft && draft.prompt === promptInput.value && draft.revision === promptRevision
    && draft.images === pendingImages && draft.retry === composerRetry && draft.shortcut === composerShortcut
    && draft.hosts === allowedHostsInput?.value && preparingImageCount === 0;
  if (consumeDraft) {
    composerShortcut = null;
    clearComposerRetry();
    clearPendingImages();
    if (allowedHostsInput) allowedHostsInput.value = '';
  } else if (!draft && !options.isScheduled && !options.mcp) {
    clearComposerRetry();
  }
  if ((selectedTabId && selectedTargetTabId === selectedTabId) || (retry && consumeDraft)) selectedTargetTabId = null;
  const attachments = images.map(({ mimeType, data }) => ({ mimeType, data }));
  await options?.onStarted?.();
  if (submitStopped(request, options)) return false;
  runActive = true;
  const turn = prepareSubmitUI(goal, { ...options, attachments, consumeDraft });
  const executionStarted = await executeAgentTurn(goal, turn, { ...options, allowedHosts, attachments, replayPath, replayInputs, resultSchema }, request);
  return executionStarted !== false;
}

function pauseCurrentExecution() {
  if (!currentAgentLoop?.isRunning || currentAgentLoop.isScheduled) return;
  currentAgentLoop.pause();
}

function resumeCurrentExecution() {
  if (!currentAgentLoop?.isRunning || !currentAgentLoop.isPaused) return;
  const decision = decideResumeDraft(pausedDraftSnapshot ?? '', promptInput.value);
  promptInput.value = decision.composer;
  resizePromptInput();
  setAttachmentHint('');
  hideSlashPopup();
  if (decision.note) composerShortcut = null;
  currentAgentLoop.resume(decision.note);
}

function stopAgentExecution(loop) {
  preparedStandby = false;
  loop?.stop();
  bridgeClient.stop();
  setTurnStatus(currentTurnElements, t('turn.stopping'));
}

function stopCurrentExecution() {
  if (activeBatch) activeBatch.cancelled = true;
  if (mcpRuns.cancel().status !== 'not_running') return;
  if (activeSubmit && !currentAgentLoop) {
    activeSubmit.cancelled = true;
    if (runActive) setTurnStatus(currentTurnElements, t('turn.stopping'));
    else {
      releaseSubmit(activeSubmit);
      setAttachmentHint('');
    }
    return;
  }
  stopAgentExecution(currentAgentLoop);
}

function startNewChat() {
  if (runActive || currentAgentLoop?.isRunning || activeBatch) return;
  if (activeSubmit) {
    activeSubmit.cancelled = true;
    releaseSubmit(activeSubmit);
  }
  chatGeneration += 1;
  preparingImageCount = 0;
  bridgeClient.endConversation(conversationId);
  preparedStandby = false;
  clearMessageArea();
  threadTurns = [];
  composerShortcut = null;
  clearComposerRetry();
  historyThreadId = null;
  pendingBatchViewReset = false;
  conversationId = newConversationId();
  clearPendingImages();
  selectedTargetTabId = null;
  if (allowedHostsInput) allowedHostsInput.value = '';
  promptInput.value = '';
  resizePromptInput();
  refreshActiveTab();
  if (welcomeHero) welcomeHero.classList.remove('hidden');
  hideSlashPopup();
  promptInput.focus();
}

const ACTION_ICONS = {
  click: 'pointer',
  double_click: 'pointer',
  right_click: 'pointer',
  click_at: 'pointer',
  drag: 'move',
  hover: 'target',
  type: 'type',
  form_input: 'type',
  press_key: 'keyboard',
  scroll: 'scroll',
  navigate: 'navigate',
  history: 'undo',
  snapshot: 'eye',
  read: 'file',
  extract_table: 'file',
  find: 'search',
  find_search: 'search',
  wait: 'clock',
  javascript: 'code',
  read_console: 'terminal',
  read_network: 'activity',
  list_tools: 'wrench',
  call_tool: 'wrench',
  upload: 'upload',
  dialog: 'message',
  list_tabs: 'list',
  switch_tab: 'swap',
  new_tab: 'tabPlus',
  close_tab: 'x',
  save_pdf: 'download',
  save_download: 'download',
  user_note: 'message',
  timeout: 'clock',
};

const STEP_STATUS_KEYS = Object.freeze({
  '재시도': 'step.retry',
  '토큰 초과': 'step.status.tokens',
  '스텝 초과': 'step.status.steps',
  '시간 초과': 'step.status.time',
  '읽기 한도': 'step.status.read',
  '진전 없음': 'step.status.stall',
  '실패': 'step.status.failed',
  '실패로 종료': 'step.status.aborted',
  '확인 필요': 'step.status.confirm',
  '중지됨': 'step.status.stopped',
});
const DONE_FALLBACK_MESSAGE = '작업 완료';
const TERMINAL_STEP_ACTIONS = new Set(['error', 'timeout', 'stall', 'read_limit', 'budget']);

function describeAction(actionText) {
  const raw = String(actionText || '').trim();
  const [type = '', ...rest] = raw.split(/\s+/);
  const ref = raw.match(/\[Ref ([^\]]+)\]/);
  let detail = rest.join(' ').replace(/\[Ref [^\]]+\]/g, '').replace(/https?:\/\//g, '').trim();
  if (!detail && ref) detail = `ref ${ref[1]}`;
  const actionKey = type.toLowerCase();
  const iconName = ACTION_ICONS[actionKey] || 'zap';
  const verb = ACTION_ICONS[actionKey] ? t(`action.${actionKey}`) : (type || t('action.fallback'));
  return { verb, iconName, detail };
}

function formatClock(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function appendUserMessage(text, imageCount = 0, note = '', forceScroll = true) {
  const div = document.createElement('div');
  div.className = 'user-msg';
  div.textContent = text;
  if (note) {
    const label = document.createElement('div');
    label.className = 'user-msg-note';
    label.textContent = note;
    div.appendChild(label);
  }
  if (imageCount > 0) {
    const imageNote = document.createElement('div');
    imageNote.className = 'user-msg-note';
    imageNote.textContent = t('turn.imageCount', { count: imageCount });
    div.appendChild(imageNote);
  }
  messageStream.appendChild(div);
  scrollChatToBottom(forceScroll);
}

function createAssistantTurn(forceScroll = true) {
  const turnCard = document.createElement('section');
  turnCard.className = 'agent-turn is-running';
  turnCard.setAttribute('aria-label', t('turn.aria'));

  turnCard.innerHTML = `
    <div class="sr-only turn-live-status" role="status" aria-live="polite"></div>
    <div class="sr-only turn-live-result" role="status" aria-live="polite"></div>
    <div class="sr-only turn-live-recording" role="status" aria-live="polite"></div>
    <button type="button" class="turn-summary" aria-expanded="true" disabled>
      <span class="turn-summary-icon"><span class="spinner"></span></span>
      <span class="turn-status-text">${t('turn.thinking')}</span>
      <span class="turn-meta">STEP 00 · 0:00</span>
      ${icon('chevronDown', 14, 'turn-chevron')}
    </button>
    <div class="turn-trace">
      <details class="turn-thought hidden">
        <summary><span data-i18n="turn.thoughtSummary"></span> ${icon('chevronRight', 14)}</summary>
        <div class="thought-body"></div>
      </details>
      <ol class="step-list"></ol>
    </div>
    <div class="turn-result"></div>
    <div class="turn-tools hidden">
      <button type="button" class="tool-btn tool-copy" data-i18n-aria-label="turn.copyAnswer" data-i18n-title="turn.copyAnswer">${icon('copy', 16)}</button>
      <button type="button" class="tool-btn tool-copy-table hidden" data-i18n-aria-label="turn.copyTableAria" data-i18n-title="turn.copyTableTitle">${icon('copy', 16)}<span data-i18n="turn.copyTableAria"></span></button>
      <button type="button" class="tool-btn tool-save-csv hidden" data-i18n-aria-label="turn.saveCsvAria" data-i18n-title="turn.saveCsvTitle">${icon('download', 16)}<span data-i18n="turn.saveCsvAria"></span></button>
      <button type="button" class="tool-btn tool-save-extract hidden" data-i18n-aria-label="turn.saveExtractAria" data-i18n-title="turn.saveExtractTitle">${icon('download', 16)}<span data-i18n="turn.saveExtractAria"></span></button>
      <button type="button" class="tool-btn tool-save">${icon('bookmark', 16)}<span data-i18n="turn.saveShortcut"></span></button>
      <button type="button" class="tool-btn tool-recording hidden" data-i18n-aria-label="turn.recording" data-i18n-title="turn.recording" aria-pressed="true">${icon('film', 16)}</button>
      <button type="button" class="tool-btn tool-logs" data-i18n-aria-label="turn.logsAria" data-i18n-title="turn.logsTitle" aria-pressed="false">${icon('terminal', 16)}</button>
    </div>
    <div class="turn-save-notice hidden" role="status"></div>
    <div class="turn-recording hidden">
      <button type="button" class="recording-thumb" data-i18n-aria-label="turn.recordingEnlarge" data-i18n-title="turn.enlarge"><img class="run-gif" data-i18n-alt="turn.recording" hidden /></button>
      <div class="recording-info">
        <span class="recording-title" data-i18n="turn.recording"></span>
        <span class="recording-meta"></span>
        <span class="recording-omission hidden" data-i18n="turn.recordingFramesOmitted"></span>
      </div>
      <button type="button" class="tool-btn recording-play hidden"><span data-i18n="turn.recordingPlay"></span></button>
      <button type="button" class="icon-btn recording-download" data-i18n-aria-label="turn.recordingSave" data-i18n-title="turn.recordingSave">${icon('download', 16)}</button>
    </div>
    <div class="turn-logs hidden">
      <div class="log-label">Steps</div>
      <div class="metrics-scroll">
        <table class="step-metrics">
          <tbody></tbody>
          <tfoot></tfoot>
        </table>
      </div>
      <div class="log-label">Console</div>
      <pre class="console-log">${t('turn.noLog')}</pre>
      <div class="log-label">Network</div>
      <pre class="network-log">${t('turn.noLog')}</pre>
    </div>
  `;

  applyTranslations(turnCard);
  turnCard.querySelector('.step-metrics').prepend(buildMetricsHeader());
  messageStream.appendChild(turnCard);
  scrollChatToBottom(forceScroll);

  const turn = {
    card: turnCard,
    summary: turnCard.querySelector('.turn-summary'),
    summaryIcon: turnCard.querySelector('.turn-summary-icon'),
    statusBadge: turnCard.querySelector('.turn-status-text'),
    statusLive: turnCard.querySelector('.turn-live-status'),
    resultLive: turnCard.querySelector('.turn-live-result'),
    metaText: turnCard.querySelector('.turn-meta'),
    trace: turnCard.querySelector('.turn-trace'),
    thoughtDetails: turnCard.querySelector('.turn-thought'),
    thoughtBody: turnCard.querySelector('.thought-body'),
    actionTimeline: turnCard.querySelector('.step-list'),
    cardsContainer: turnCard.querySelector('.turn-result'),
    tools: turnCard.querySelector('.turn-tools'),
    saveNotice: turnCard.querySelector('.turn-save-notice'),
    recording: turnCard.querySelector('.turn-recording'),
    recordingMeta: turnCard.querySelector('.recording-meta'),
    logs: turnCard.querySelector('.turn-logs'),
    consolePre: turnCard.querySelector('.console-log'),
    metricsBody: turnCard.querySelector('.step-metrics tbody'),
    metricsFoot: turnCard.querySelector('.step-metrics tfoot'),
    metrics: null,
    runMetrics: null,
    historySteps: [],
    errorText: '',
    networkPre: turnCard.querySelector('.network-log'),
    gifImg: turnCard.querySelector('.run-gif'),
    gifFrames: [],
    gifFramesOmitted: false,
    gifBlob: null,
    gifPreview: '',
    answerText: '',
    structured: null,
    extractLoop: null,
    replayPath: null,
    startedAt: Date.now(),
    step: 0,
    stepCount: 0,
    outcome: null,
    isComplete: false,
    finished: false,
    timer: null,
  };
  turnsByLogs.set(turn.logs, turn);
  turn.timer = setInterval(() => updateTurnMeta(turn), 1000);
  wireTurnControls(turn);
  return turn;
}

function wireTurnControls(turn) {
  const copyBtn = turn.tools.querySelector('.tool-copy');
  copyBtn.onclick = () => copyWithFeedback(copyBtn, turn.answerText || '', 16);
  const copyTableBtn = turn.tools.querySelector('.tool-copy-table');
  copyTableBtn.onclick = () => {
    if (turn.doneCard?.querySelector('table')) {
      return copyWithFeedback(copyTableBtn, serializeAnswerTables(turn.doneCard, '\t'), 16);
    }
  };
  turn.tools.querySelector('.tool-save-csv').onclick = () => {
    if (!turn.doneCard?.querySelector('table')) return;
    const csv = serializeAnswerTables(turn.doneCard, ',');
    downloadBlob(new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' }), `agy-tables-${Date.now()}.csv`);
  };
  const saveExtractBtn = turn.tools.querySelector('.tool-save-extract');
  saveExtractBtn.onclick = () => saveExtractedResult(turn, saveExtractBtn);

  turn.tools.querySelector('.tool-save').onclick = (event) => openShortcutForm({
    prompt: turn.goal || currentAgentLoop?.goal || '',
    replayPath: turn.replayPath,
    resultSchema: turn.resumeFrom?.resultSchema || null,
    trigger: event.currentTarget,
  });

  const recordingBtn = turn.tools.querySelector('.tool-recording');
  recordingBtn.onclick = () => togglePanel(recordingBtn, turn.recording);
  const logsBtn = turn.tools.querySelector('.tool-logs');
  logsBtn.onclick = () => {
    if (turn.logs.classList.contains('hidden') && turn.runMetrics) {
      fillMetricsRows(turn.metricsBody, turn.metricsFoot, turn.runMetrics);
    }
    togglePanel(logsBtn, turn.logs);
  };

  turn.card.querySelector('.recording-thumb').onclick = () => {
    turn.recording.classList.toggle('is-expanded');
  };
  const playBtn = turn.recording.querySelector('.recording-play');
  const playLabel = playBtn.firstElementChild;
  playBtn.onclick = () => {
    if (!turn.gifBlob || !turn.gifPreview) return;
    const playing = turn.gifImg.src !== turn.gifPreview;
    if (playing) {
      revokeGifObjectUrl(turn.gifImg);
      turn.gifImg.src = turn.gifPreview;
    } else {
      assignGifObjectUrl(turn.gifImg, turn.gifBlob);
    }
    playLabel.dataset.i18n = playing ? 'turn.recordingPlay' : 'turn.recordingStop';
    applyTranslations(playBtn);
  };
  turn.card.querySelector('.recording-download').onclick = () => {
    if (turn.gifBlob) downloadBlob(turn.gifBlob, `agy-run-${Date.now()}.gif`);
  };

  turn.summary.onclick = () => {
    if (turn.summary.disabled) return;
    setTraceOpen(turn, turn.summary.getAttribute('aria-expanded') !== 'true');
  };
}

function syncTableTools(turn) {
  const hasTable = Boolean(turn.doneCard?.querySelector('table'));
  for (const button of turn.tools.querySelectorAll('.tool-copy-table, .tool-save-csv')) {
    button.classList.toggle('hidden', !hasTable);
  }
}

let visibleExtractSaveTurn = null;

function showExtractSaveTool(turn, loop) {
  turn.extractLoop = loop;
  const visible = Boolean(loop?.availableDownloadSource());
  turn.tools.querySelector('.tool-save-extract').classList.toggle('hidden', !visible);
  visibleExtractSaveTurn = visible ? turn : null;
}

function hideExtractSaveTools() {
  for (const button of messageStream.querySelectorAll('.tool-save-extract')) button.classList.add('hidden');
  visibleExtractSaveTurn = null;
}

function hideExtractSaveToolOnTabChange(tabId) {
  const turn = visibleExtractSaveTurn;
  if (!turn || turn.extractLoop?.targetTabId !== tabId) return;
  turn.tools.querySelector('.tool-save-extract').classList.add('hidden');
  visibleExtractSaveTurn = null;
}

function formatExtractTime(ms) {
  return new Date(ms).toLocaleTimeString(numberLocale(), { hour: '2-digit', minute: '2-digit' });
}

function saveExtractMessage(result, storedAt) {
  if (result?.ok) return t('turn.saveExtractDone', { time: formatExtractTime(storedAt) });
  if (result?.reason === 'no_source_result') return t(result.detail ? 'turn.saveExtractPageChanged' : 'turn.saveExtractNoSource');
  if (result?.reason === 'tab_closed') return t('turn.saveExtractTabClosed');
  if (result?.reason === 'incomplete_source') return t('turn.saveExtractIncomplete');
  if (result?.reason === 'secret_values_registered') return t('turn.saveExtractSecret');
  if (result?.reason === 'size_limit_exceeded') return t('turn.saveExtractTooLarge');
  return t('turn.saveExtractFailed');
}

async function saveExtractedResult(turn, button) {
  const loop = turn.extractLoop;
  const source = loop?.availableDownloadSource();
  if (!source || runActive || currentAgentLoop?.isRunning) return;
  const storedAt = loop.availableDownloadSourceStoredAt();
  button.disabled = true;
  try {
    const result = await loop.refreshSecretVault()
      .then(() => loop.saveDownloadFromSource(loop.targetTabId, {
        source,
        format: source === 'extract_table' ? 'csv' : 'md',
      }))
      .catch((error) => ({ ok: false, reason: secretVault.redact(error?.message || 'unknown') }));
    turn.saveNotice.textContent = saveExtractMessage(result, storedAt);
    turn.saveNotice.classList.remove('hidden');
  } finally {
    button.disabled = false;
    showExtractSaveTool(turn, loop);
  }
}

function renderAnswer(container, message) {
  container.replaceChildren(renderMarkdown(message, document));
  bindCodeCopyButtons(container);
}

function togglePanel(button, panel) {
  const open = panel.classList.toggle('hidden') === false;
  button.setAttribute('aria-pressed', String(open));
  if (open) panel.scrollIntoView({ block: 'nearest', behavior: reducedMotion.matches ? 'instant' : 'smooth' });
}

function setTraceOpen(turn, open) {
  turn.summary.setAttribute('aria-expanded', String(open));
  turn.trace.classList.toggle('hidden', !open);
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function writeTurnStatus(turn, text) {
  turn.statusBadge.textContent = text;
  turn.statusLive.textContent = text;
}

function setTurnStatus(turn, text) {
  if (!turn?.statusBadge || turn.finished || !text) return;
  writeTurnStatus(turn, text);
}

function updateTurnMeta(turn) {
  if (!turn?.metaText || turn.finished) return;
  const tokens = describeTokenSuffix(turn.metrics);
  turn.metaText.textContent = `STEP ${String(turn.step).padStart(2, '0')} · ${formatClock(Date.now() - turn.startedAt)}${tokens ? ` · ${tokens}` : ''}`;
}

function renderRunMetrics(turn, metrics) {
  if (!turn?.metricsBody || !metrics) return;
  turn.metrics = metrics.totals;
  turn.runMetrics = {
    ...metrics,
    steps: metrics.steps.map((step) => ({ ...step, usage: step.usage ? { ...step.usage } : null })),
  };
  if (!turn.logs.classList.contains('hidden')) fillMetricsRows(turn.metricsBody, turn.metricsFoot, metrics);
  if (turn.finished) renderFinishedTurnStatus(turn);
  else updateTurnMeta(turn);
  if (turn.historyRecord) {
    runHistoryStore.updateTurnMetrics(turn.historyRecord.threadId, turn.historyRecord.startedAt, turn.runMetrics).catch(() => {});
  }
}

function renderFinishedTurnStatus(turn) {
  const steps = turn.stepCount;
  const outcome = turn.outcome || 'error';
  const elapsed = turn.finishedElapsed;
  const tokenNote = describeTokenSuffix(turn.metrics);
  const suffix = tokenNote ? ` · ${tokenNote}` : '';
  const stepsLabel = t(steps === 1 ? 'turn.steps.one' : 'turn.steps.other', { steps });
  let summaryText;
  if (outcome === 'done') {
    summaryText = steps ? t('turn.summaryDone', { steps: stepsLabel, elapsed, suffix }) : t('turn.summaryDoneNoSteps', { elapsed });
  } else {
    let label;
    if (outcome === 'stopped') label = t('turn.stoppedLabel');
    else if (outcome === 'paused' || outcome === 'needs_confirm') label = turn.failureLabel || t(`outcome.${outcome}`);
    else label = turn.failureLabel || t('turn.abortedLabel');
    summaryText = steps ? t('turn.summaryLabeled', { steps: stepsLabel, label, suffix }) : label;
  }
  if (turn.statusBadge.textContent !== summaryText) writeTurnStatus(turn, summaryText);
}

function finishTurn(turn) {
  if (!turn || turn.finished) return;
  turn.finished = true;
  turn.finishedElapsed = formatDuration(Date.now() - turn.startedAt);
  clearInterval(turn.timer);
  turn.card.classList.remove('is-running');

  const steps = turn.stepCount;
  const outcome = turn.outcome || 'error';
  let summaryIcon = 'alert';
  if (outcome === 'done') summaryIcon = 'check';
  else if (outcome === 'stopped') summaryIcon = 'stop';
  else if (outcome === 'paused' || outcome === 'needs_confirm') summaryIcon = 'info';
  turn.summaryIcon.innerHTML = icon(summaryIcon, 14);
  turn.summaryIcon.dataset.tone = outcome;
  renderFinishedTurnStatus(turn);

  const hasTrace = steps > 0 || !turn.thoughtDetails.classList.contains('hidden');
  if (hasTrace) {
    turn.card.classList.add('is-collapsible');
    turn.summary.disabled = false;
    setTraceOpen(turn, outcome !== 'done');
  } else {
    turn.summary.classList.add('hidden');
    turn.trace.classList.add('hidden');
  }

  const done = outcome === 'done';
  turn.tools.querySelector('.tool-copy').classList.toggle('hidden', !done);
  turn.tools.querySelector('.tool-save').classList.toggle('hidden', !done);
  if (done && buildReplayScript(turn.replayPath) && !turn.tools.querySelector('.tool-save-script')) {
    const scriptBtn = document.createElement('button');
    scriptBtn.type = 'button';
    scriptBtn.className = 'tool-btn tool-save-script';
    scriptBtn.innerHTML = `${icon('code', 16)}<span data-i18n="turn.saveScript"></span>`;
    applyTranslations(scriptBtn);
    scriptBtn.onclick = () => {
      const script = buildReplayScript(turn.replayPath);
      if (!script) return;
      const stoppedStep = replayScriptStoppedStep(turn.replayPath);
      if (stoppedStep && !globalThis.confirm(t('turn.saveScriptStopped', stoppedStep))) return;
      downloadBlob(new Blob([script], { type: 'text/javascript;charset=utf-8' }), `agy-replay-scaffold-${Date.now()}.js`);
    };
    turn.tools.querySelector('.tool-save').after(scriptBtn);
  }
  if (done || steps > 0) turn.tools.classList.remove('hidden');
}

function updateRunView(view, turn) {
  if (!turn || !view) return;
  if (view.consoleText && turn.consolePre) turn.consolePre.textContent = secretVault.redact(view.consoleText);
  if (view.networkText && turn.networkPre) turn.networkPre.textContent = secretVault.redact(view.networkText);
  if (!view.screenshot || turn.gifFrames.at(-1) === view.screenshot) return;
  if (turn.gifFrames.length < GIF_MAX_FRAMES) {
    turn.gifFrames.push(view.screenshot);
  } else {
    turn.gifFrames[GIF_MAX_FRAMES - 1] = view.screenshot;
    turn.gifFramesOmitted = true;
  }
}

async function finishRunGif(turn) {
  const frames = turn?.gifFrames || [];
  if (!frames.length || !turn.gifImg) {
    if (turn?.gifFrames) turn.gifFrames = [];
    return;
  }
  turn.gifFrames = [];
  try {
    const firstFrame = frames[0];
    const encoded = await rasterizeGifFrames(frames);
    if (!encoded.length) return;
    const bytes = await encodeGifInWorker(encoded, { delayCs: GIF_FRAME_DELAY_CS });
    const blob = new Blob([bytes], { type: 'image/gif' });
    if (reducedMotion.matches) {
      turn.gifPreview = `data:image/jpeg;base64,${firstFrame}`;
      turn.gifImg.src = turn.gifPreview;
      turn.gifImg.hidden = false;
      turn.recording.querySelector('.recording-play').classList.remove('hidden');
    } else {
      assignGifObjectUrl(turn.gifImg, blob);
    }
    turn.gifBlob = blob;
    turn.recordingMeta.textContent = `GIF · ${encoded.length} FRAMES`;
    if (turn.gifFramesOmitted) {
      turn.recording.querySelector('.recording-omission').classList.remove('hidden');
      turn.card.querySelector('.turn-live-recording').textContent = t('turn.recordingFramesOmitted');
    }
    turn.recording.classList.remove('hidden');
    turn.tools.classList.remove('hidden');
    turn.tools.querySelector('.tool-recording').classList.remove('hidden');
  } catch {}
}

function attachStepShot(turn, entry) {
  if (!turn || !entry?.screenshot) return;
  let img = turn.card.querySelector('.step-shot');
  if (!img) {
    img = document.createElement('img');
    img.className = 'step-shot';
    img.alt = t('step.alt');
    turn.thoughtDetails.appendChild(img);
  }
  turn.thoughtDetails.classList.remove('hidden');
  img.src = `data:image/jpeg;base64,${entry.screenshot}`;
}

function appendThought(turn, line) {
  if (turn.thoughtBody.dataset.filled === '1') {
    turn.thoughtBody.textContent += `\n${line}`;
  } else {
    turn.thoughtBody.textContent = line;
    turn.thoughtBody.dataset.filled = '1';
  }
  turn.thoughtDetails.classList.remove('hidden');
}

function stepStatusKey(status) {
  if (!status) return 'step.retry';
  return STEP_STATUS_KEYS[status] || '';
}

function stepStatusLabel(status) {
  const key = stepStatusKey(status);
  return key ? t(key) : status;
}

function buildStepItem(entry) {
  const { verb, iconName, detail } = describeAction(entry.action);
  const failed = entry.badge === 'blocked';
  const retrying = failed && stepStatusKey(entry.status) === 'step.retry';
  const item = document.createElement('li');
  item.className = failed ? `step is-failed${retrying ? '' : ' is-fatal'}` : 'step';
  item.innerHTML = `
    <span class="step-icon">${icon(failed ? 'alert' : iconName, 15)}</span>
    <div class="step-body">
      <div class="step-head">
        <span class="step-verb">${escapeHtml(verb)}</span>
        ${detail ? `<span class="step-target" title="${escapeHtml(detail)}">${escapeHtml(detail)}</span>` : ''}
      </div>
      ${entry.reason ? `<div class="step-reason">${escapeHtml(entry.reason)}</div>` : ''}
    </div>
    ${failed
      ? `<span class="step-tag">${escapeHtml(stepStatusLabel(entry.status))}</span>`
      : `<span class="step-state" title="${t('step.done')}">${icon('check', 14)}</span>`}
  `;
  return item;
}

function redactStepEntry(entry) {
  return {
    ...entry,
    action: secretVault.redact(entry.action),
    reason: secretVault.redact(entry.reason),
    thought: secretVault.redact(entry.thought),
    message: secretVault.redact(entry.message),
    ...(entry.notice ? { notice: secretVault.redact(entry.notice) } : {}),
  };
}

function handleStepLog(rawEntry, turn) {
  if (!turn) return;
  const entry = redactStepEntry(rawEntry);
  attachStepShot(turn, entry);

  const thoughtText = entry.thought || (entry.badge !== 'done' ? entry.reason : '');
  if (thoughtText && entry.action !== 'user_note') {
    appendThought(turn, `Step ${entry.step} · ${thoughtText}`);
  }

  if (entry.badge === 'done') {
    renderInThreadDone(entry.message || entry.reason || t('turn.doneFallback'), turn, entry.followups, entry.structured, entry.notice);
    return;
  }

  if (!TERMINAL_STEP_ACTIONS.has(entry.action) && entry.action !== 'user_note') {
    turn.historySteps.push({
      step: entry.step,
      action: entry.action,
      reason: entry.reason,
      badge: entry.badge,
      status: entry.status,
    });
    turn.step = entry.step || turn.step;
    turn.stepCount += 1;
    updateTurnMeta(turn);
  }
  turn.actionTimeline.appendChild(buildStepItem(entry));
  scrollChatToBottom();
}

function showBusySubmitRefusal(goal, note = '', forceScroll = true) {
  showSubmitRefusal(goal, t('refuse.busy'), {
    badge: t('refuse.busyBadge'),
    title: t('refuse.busyTitle'),
    tone: 'neutral',
    note,
    forceScroll,
  });
}

function fillContextGoal(message) {
  if (message.tabId !== boundTabId || typeof message.goal !== 'string') return;
  const goal = message.goal.slice(0, GOAL_CHAR_LIMIT).trim();
  if (!goal) return;
  if (activeBatch || runActive || currentAgentLoop?.isRunning || activeSubmit || !submitGate.tryEnter()) {
    showBusySubmitRefusal(secretVault.redact(goal));
    return;
  }
  submitGate.leave();
  composerDraftGeneration += 1;
  preparingImageCount = 0;
  selectedTargetTabId = null;
  composerShortcut = null;
  clearComposerRetry();
  closeTabPicker();
  clearPendingImages();
  if (allowedHostsInput) allowedHostsInput.value = '';
  promptInput.value = goal;
  resizePromptInput();
  hideSlashPopup();
  refreshActiveTab();
  promptInput.focus();
}

function showSubmitRefusal(goal, message, options) {
  if (welcomeHero) welcomeHero.classList.add('hidden');
  hideSlashPopup();
  const forceScroll = options?.forceScroll !== false;
  if (goal) appendUserMessage(goal, 0, options?.note || '', forceScroll);
  const turn = createAssistantTurn(forceScroll);
  renderInThreadError(message, turn, options);
  finishTurn(turn);
}

function renderFollowups(turn, followups) {
  if (turn.followupsEl || !Array.isArray(followups)) return;
  const items = followups
    .filter((item) => typeof item === 'string' && item.trim())
    .slice(0, 3)
    .map((item) => secretVault.redact(item.trim()));
  if (!items.length) return;
  const list = document.createElement('div');
  list.className = 'suggestions followups';
  for (const text of items) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'suggestion';
    chip.textContent = text;
    chip.onclick = () => {
      clearComposerRetry();
      promptInput.value = text;
      promptInput.dispatchEvent(new Event('input', { bubbles: true }));
      promptInput.focus();
    };
    list.appendChild(chip);
  }
  turn.followupsEl = list;
  turn.cardsContainer.appendChild(list);
}

function renderSchemaFailureBadge(turn, structured) {
  if (!structured || structured.ok !== false) return;
  if (turn.cardsContainer.querySelector('.turn-schema-error')) return;
  const badge = document.createElement('div');
  badge.className = 'turn-schema-error';
  badge.setAttribute('role', 'status');
  badge.textContent = structured.reason
    ? `${t('turn.schemaValidationFailed')}: ${secretVault.redact(structured.reason)}`
    : t('turn.schemaValidationFailed');
  turn.cardsContainer.insertBefore(badge, turn.doneCard || null);
}

function renderDoneNotice(turn, notice, message) {
  const text = typeof notice === 'string' ? secretVault.redact(notice.trim()) : '';
  if (!text || (typeof message === 'string' && message.includes(text))) return;
  if (turn.cardsContainer.querySelector('.turn-done-notice')) return;
  const el = document.createElement('div');
  el.className = 'turn-done-notice';
  el.setAttribute('role', 'status');
  el.textContent = text;
  turn.cardsContainer.insertBefore(el, turn.doneCard?.nextSibling || null);
}

function renderInThreadDone(message, turn, followups, structured, notice) {
  message = secretVault.redact(message);
  if (structured !== undefined) turn.structured = structured;
  if (turn.doneCard) {
    if (message && message !== DONE_FALLBACK_MESSAGE && message !== t('turn.doneFallback')) {
      renderAnswer(turn.doneCard, message);
      syncTableTools(turn);
      turn.answerText = message;
      turn.resultLive.textContent = turn.doneCard.textContent;
    }
    renderSchemaFailureBadge(turn, structured);
    renderDoneNotice(turn, notice, message);
    renderFollowups(turn, followups);
    return;
  }
  if (turn.isComplete) return;
  turn.isComplete = true;
  turn.outcome = 'done';

  const answer = document.createElement('div');
  answer.className = 'turn-answer';
  renderAnswer(answer, message);
  turn.answerText = message;
  turn.doneCard = answer;
  turn.cardsContainer.appendChild(answer);
  renderSchemaFailureBadge(turn, structured);
  renderDoneNotice(turn, notice, message);
  syncTableTools(turn);
  renderFollowups(turn, followups);
  turn.resultLive.textContent = answer.textContent;
  scrollChatToBottom();
}

function notifyInteractiveRun(details) {
  if (!interactiveNotificationsEnabled) return;
  notifyInteractiveRunFinished({
    ...details,
    tabId: boundTabId,
    panelVisible: document.visibilityState === 'visible',
  });
}

function armInteractiveConfirmNotice(signal) {
  if (!interactiveNotificationsEnabled || signal?.aborted) return () => {};
  let sent = false;
  const send = () => {
    if (sent || document.visibilityState === 'visible') return;
    sent = true;
    notifyInteractiveRun({ outcome: 'needs_confirm', durationMs: 0, waiting: true });
  };
  const onHide = () => send();
  const stop = () => {
    document.removeEventListener('visibilitychange', onHide);
    signal?.removeEventListener('abort', stop);
  };
  document.addEventListener('visibilitychange', onHide);
  signal?.addEventListener('abort', stop);
  send();
  return stop;
}

let confirmationCardSequence = 0;

function linkConfirmationCardDescription(card) {
  const id = `confirm-card-${++confirmationCardSequence}`;
  const title = card.querySelector('.confirm-card-title');
  const description = card.querySelector('.confirm-card-meta');
  title.id = `${id}-title`;
  description.id = `${id}-description`;
  card.setAttribute('aria-labelledby', title.id);
  card.setAttribute('aria-describedby', description.id);
}

function restoreConfirmationFocus(target) {
  if (target && target !== document.body && target.isConnected && !target.matches(':disabled') && !target.closest('.hidden,[hidden]')) {
    target.focus();
    if (document.activeElement === target) return;
  }
  promptInput.focus();
}

let pendingConfirmation = null;

function renderConfirmationPendingBanner() {
  syncConfirmationPendingBanner(
    [...document.querySelectorAll('[data-confirmation-pending-banner]')].map((root) => ({
      root,
      text: root.querySelector('[data-confirmation-pending-text]'),
      button: root.querySelector('[data-confirmation-pending-jump]'),
    })),
    pendingConfirmation
      ? { text: t(pendingConfirmation.textKey), onJump: jumpToPendingConfirmation }
      : null,
  );
}

function jumpToPendingConfirmation() {
  const pending = pendingConfirmation;
  if (!pending) return;
  if (!settingsDrawer.classList.contains('hidden')) closeSettingsDrawer();
  if (historyView.isOpen()) historyView.close();
  scrollChatToBottom(true);
  focusFirstAvailable(pending.safeButton);
}

function promptUserPlanConfirmation(turn, plan) {
  setTurnStatus(turn, t('plan.waiting'));
  const goalText = secretVault.redact(plan.goalSummary || t('plan.unknown'));
  const hostsText = secretVault.redact(
    Array.isArray(plan.expectedHosts) && plan.expectedHosts.length
      ? plan.expectedHosts.join(', ')
      : t('plan.unknown'),
  );
  const stepsText = plan.estimatedSteps != null ? String(plan.estimatedSteps) : t('plan.unknown');

  const returnFocus = document.activeElement;
  const card = document.createElement('div');
  card.className = 'confirm-card';
  card.setAttribute('role', 'alertdialog');
  card.innerHTML = `
    <div class="confirm-card-head">
      <span class="confirm-card-icon">${icon('alert', 14)}</span>
      <div class="confirm-card-body">
        <div class="confirm-card-title">${escapeHtml(t('plan.title'))}</div>
        <div class="confirm-card-meta">
          <span>${escapeHtml(t('plan.goal'))} ${escapeHtml(goalText)}</span>
          <span>${escapeHtml(t('plan.hosts'))} <span class="confirm-card-host">${escapeHtml(hostsText)}</span></span>
          <span>${escapeHtml(t('plan.steps'))} ${escapeHtml(stepsText)}</span>
          <span class="row-hint">${escapeHtml(t('plan.disclaimer'))}</span>
        </div>
      </div>
    </div>
    <div class="confirm-card-actions">
      <button type="button" class="btn btn-primary btn-sm" data-decision="approve">${escapeHtml(t('plan.approve'))}</button>
      <button type="button" class="btn btn-secondary btn-sm" data-decision="stop">${escapeHtml(t('plan.stop'))}</button>
    </div>
    <div class="confirm-card-status hidden" role="status" aria-live="polite" aria-atomic="true"></div>
  `;

  linkConfirmationCardDescription(card);
  turn.cardsContainer.appendChild(card);
  scrollChatToBottom(true);
  const safeButton = card.querySelector('[data-decision="stop"]');
  const pending = { textKey: 'plan.waiting', safeButton };
  pendingConfirmation = pending;
  renderConfirmationPendingBanner();
  if (!findOpenDrawer(settingsDrawer.parentElement)) safeButton?.focus();

  const buttons = Array.from(card.querySelectorAll('button[data-decision]'));
  const statusEl = card.querySelector('.confirm-card-status');
  const decisionLabels = {
    approve: t('plan.approved'),
    stop: t('plan.stopped'),
  };

  return new Promise((resolve) => {
    const stopNotice = armInteractiveConfirmNotice(plan?.signal);
    let settled = false;
    const settle = (decision) => {
      if (settled) return;
      settled = true;
      stopNotice();
      if (pendingConfirmation === pending) pendingConfirmation = null;
      renderConfirmationPendingBanner();
      plan?.signal?.removeEventListener('abort', onAbort);
      if (decision === 'paused') {
        card.remove();
        promptInput.focus();
        resolve(decision);
        return;
      }
      card.classList.add('is-resolved');
      for (const button of buttons) button.disabled = true;
      if (statusEl) {
        statusEl.textContent = decisionLabels[decision] || t('plan.stopped');
        statusEl.classList.remove('hidden');
      }
      if (decision === 'approve') setTurnStatus(turn, t('plan.running'));
      card.removeAttribute('role');
      card.removeAttribute('aria-labelledby');
      card.removeAttribute('aria-describedby');
      restoreConfirmationFocus(returnFocus);
      resolve(decision);
    };
    const onAbort = () => settle(plan.signal.reason === 'paused' ? 'paused' : 'stop');
    if (plan?.signal?.aborted) {
      onAbort();
      return;
    }
    plan?.signal?.addEventListener('abort', onAbort, { once: true });
    for (const button of buttons) {
      button.addEventListener('click', () => settle(button.dataset.decision || 'stop'));
    }
  });
}

function riskyActionReview(info) {
  const review = info?.reviewDetails;
  if (!review) return null;
  const targetSource = String(review.targetSource || t('risk.unknown'));
  let payload;
  if (info.action === 'javascript') {
    payload = `${t('risk.script')}\n${String(review.script ?? '')}`;
  } else if (info.action === 'call_tool') {
    const args = review.hasArgs ? JSON.stringify(review.args, null, 2) : t('risk.noArguments');
    payload = `${t('risk.tool')}: ${String(review.tool || '')}\n\n${t('risk.arguments')}\n${args}`;
  } else {
    return null;
  }
  return {
    targetSource,
    payload,
    copyText: `${t('risk.targetSource')}: ${targetSource}\n\n${payload}`,
  };
}

function promptUserRiskyConfirmation(turn, info) {
  const returnFocus = document.activeElement;
  setTurnStatus(turn, t('risk.waiting'));
  const actionText = secretVault.redact(info.detail ? `${info.actionLabel} — ${info.detail}` : info.actionLabel);
  const hostText = secretVault.redact(info.targetHost || t('risk.unknown'));
  const review = riskyActionReview(info);

  const skipButton = info.action === 'observe_origin' ? '' : `<button type="button" class="btn btn-secondary btn-sm" data-decision="skip">${escapeHtml(t('risk.skip'))}</button>`;
  const card = document.createElement('div');
  card.className = 'confirm-card';
  card.setAttribute('role', 'alertdialog');
  card.innerHTML = `
    <div class="confirm-card-head">
      <span class="confirm-card-icon">${icon('alert', 14)}</span>
      <div class="confirm-card-body">
        <div class="confirm-card-title">${escapeHtml(t('risk.title'))}</div>
        <div class="confirm-card-meta">
          <span class="confirm-card-action">${escapeHtml(t('risk.action'))} ${escapeHtml(actionText)}</span>
          <span>${escapeHtml(t('risk.host'))} <span class="confirm-card-host">${escapeHtml(hostText)}</span></span>
        </div>
      </div>
    </div>
    ${review ? `<details class="confirm-card-review">
      <summary>${escapeHtml(t('risk.details'))}</summary>
      <div class="confirm-card-review-body">
        <div class="confirm-card-review-source">
          <span>${escapeHtml(t('risk.targetSource'))}</span>
          <code class="confirm-card-review-target"></code>
        </div>
        <pre class="confirm-card-review-data"></pre>
        <button type="button" class="btn btn-secondary btn-sm confirm-card-review-copy" data-copy-risk-review>${escapeHtml(t('risk.copyDetails'))}</button>
      </div>
    </details>` : ''}
    <div class="confirm-card-actions">
      <button type="button" class="btn btn-primary btn-sm" data-decision="allow">${escapeHtml(t('risk.allow'))}</button>
      ${skipButton}
      <button type="button" class="btn btn-secondary btn-sm" data-decision="stop">${escapeHtml(t('risk.stop'))}</button>
    </div>
    <div class="confirm-card-status hidden" role="status" aria-live="polite" aria-atomic="true"></div>
  `;

  if (review) {
    card.querySelector('.confirm-card-review-target').textContent = review.targetSource;
    card.querySelector('.confirm-card-review-data').textContent = review.payload;
  }

  linkConfirmationCardDescription(card);
  turn.cardsContainer.appendChild(card);
  scrollChatToBottom(true);
  const safeButton = card.querySelector('[data-decision="skip"]') || card.querySelector('[data-decision="stop"]');
  const pending = { textKey: 'risk.waiting', safeButton };
  pendingConfirmation = pending;
  renderConfirmationPendingBanner();
  if (!findOpenDrawer(settingsDrawer.parentElement)) safeButton?.focus();

  const buttons = Array.from(card.querySelectorAll('button[data-decision]'));
  const statusEl = card.querySelector('.confirm-card-status');
  const copyButton = card.querySelector('[data-copy-risk-review]');
  if (copyButton) {
    copyButton.onclick = async () => {
      try {
        if (!navigator.clipboard?.writeText) throw new Error('clipboard_unavailable');
        await navigator.clipboard.writeText(review.copyText);
        statusEl.textContent = t('risk.copied');
      } catch {
        statusEl.textContent = t('risk.copyFailed');
      }
      statusEl.classList.remove('hidden');
    };
  }

  const decisionLabels = {
    allow: t('risk.allowed'),
    skip: t('risk.skipped'),
    stop: t('risk.stopped'),
  };

  return new Promise((resolve) => {
    const stopNotice = armInteractiveConfirmNotice(info?.signal);
    let settled = false;
    const settle = (decision) => {
      if (settled) return;
      settled = true;
      stopNotice();
      if (pendingConfirmation === pending) pendingConfirmation = null;
      renderConfirmationPendingBanner();
      info?.signal?.removeEventListener('abort', onAbort);
      if (decision === 'paused') {
        card.remove();
        promptInput.focus();
        resolve(decision);
        return;
      }
      card.classList.add('is-resolved');
      for (const button of buttons) button.disabled = true;
      if (statusEl) {
        statusEl.textContent = decisionLabels[decision] || t('risk.resolved');
        statusEl.classList.remove('hidden');
      }
      card.removeAttribute('role');
      card.removeAttribute('aria-labelledby');
      card.removeAttribute('aria-describedby');
      restoreConfirmationFocus(returnFocus);
      resolve(decision);
    };
    const onAbort = () => settle(info.signal.reason === 'paused' ? 'paused' : 'stop');
    if (info?.signal?.aborted) {
      onAbort();
      return;
    }
    info?.signal?.addEventListener('abort', onAbort, { once: true });
    for (const button of buttons) {
      button.onclick = () => settle(button.dataset.decision);
    }
  });
}

const LIMIT_OUTCOMES = new Set(Object.values(LIMIT_OUTCOME));

function renderInThreadError(errorMessage, turn, options = {}) {
  errorMessage = secretVault.redact(errorMessage);
  if (!turn || turn.isComplete) return;
  turn.isComplete = true;
  turn.errorText = String(errorMessage || '');
  const outcome = options.outcome || 'error';
  const limitReached = LIMIT_OUTCOMES.has(outcome);
  const promptContinue = limitReached && options.canContinue;
  turn.outcome = limitReached ? (promptContinue ? 'paused' : 'error') : outcome;
  const title = options.title || t(`outcome.${limitReached && !promptContinue ? 'error' : outcome}`);
  turn.failureLabel = options.badge || t(`outcome.${turn.outcome}`);
  const neutral = turn.outcome === 'stopped' || turn.outcome === 'paused' || turn.outcome === 'needs_confirm' || options.tone === 'neutral';

  const row = document.createElement('div');
  row.className = neutral ? 'turn-error is-neutral' : 'turn-error';
  row.setAttribute('role', neutral ? 'status' : 'alert');
  row.innerHTML = `
    <span class="turn-error-icon">${icon(turn.outcome === 'stopped' ? 'stop' : neutral ? 'info' : 'alert', 15)}</span>
    <div class="turn-error-body">
      <span class="turn-error-title">${escapeHtml(title)}</span>
      <span class="turn-error-text">${escapeHtml(errorMessage)}</span>
      ${promptContinue ? `<span class="continue-target" aria-live="polite"></span>
        <div class="turn-error-actions" style="margin-top: 8px;">
          <button type="button" class="btn btn-secondary btn-continue-turn" style="padding: 4px 10px; font-size: 12px;">${t('turn.continue')}</button>
          <button type="button" class="btn btn-secondary btn-reselect-continue-tab hidden" style="padding: 4px 10px; font-size: 12px;">${t('turn.reselectTab')}</button>
        </div>` : ''}
    </div>
  `;

  turn.cardsContainer.appendChild(row);
  scrollChatToBottom();

  if (promptContinue) {
    const continueBtn = row.querySelector('.btn-continue-turn');
    const reselectBtn = row.querySelector('.btn-reselect-continue-tab');
    const targetLabel = row.querySelector('.continue-target');
    const showTarget = (tab) => {
      const domain = tab ? tabDomain(tab) : '';
      const label = tab?.title ? `${tab.title} · ${domain}` : domain;
      targetLabel.textContent = tab
        ? t('turn.continueTarget', { tab: secretVault.redact(label) })
        : t('turn.continueTabUnavailable');
      continueBtn.classList.toggle('hidden', !tab);
      reselectBtn.classList.toggle('hidden', Boolean(tab));
    };
    showTarget(options.resumeTab);
    reselectBtn.onclick = (event) => {
      event.stopPropagation();
      closeTabPicker();
      openTabPicker({
        targetTabId: turn.resumeFrom.targetTabId,
        returnFocus: continueBtn,
        onSelect: (tab) => {
          turn.resumeFrom.targetTabId = tab.id;
          showTarget(tab);
        },
      });
    };
    continueBtn.onclick = () => {
      handleUserSubmit(t('turn.continuePrompt'), {
        resumeFrom: turn.resumeFrom,
        mcp: options.mcp,
        mcpGoal: options.mcpGoal,
        allowedHosts: turn.resumeFrom.allowedHosts,
        confirmedOrigins: turn.resumeFrom.confirmedOrigins,
        resultSchema: turn.resumeFrom.resultSchema,
        onResumeTabUnavailable: () => {
          showTarget(null);
          reselectBtn.focus();
        },
      });
    };
  }
}

function syncChatJumpButton() {
  if (!btnJumpToBottom) return;
  btnJumpToBottom.classList.toggle('hidden', !shouldShowChatJumpButton({
    following: chatFollowingBottom,
    focusHeld: chatFocusScrollHeld,
  }));
}

function focusInMessageStream() {
  const active = document.activeElement;
  return Boolean(messageStream && active && messageStream.contains(active));
}

function releaseChatFocusHold(event) {
  if (!shouldReleaseChatFocusHold({
    focusHeld: chatFocusScrollHeld,
    focusTargetInMessages: messageStream.contains(event.relatedTarget),
    focusTargetIsJumpButton: event.relatedTarget === btnJumpToBottom,
  })) return;
  chatFocusScrollHeld = false;
  syncChatJumpButton();
}

function scrollChatToBottom(force = false) {
  const focusInMessages = focusInMessageStream();
  const follow = shouldAutoScrollChat({
    following: chatFollowingBottom,
    focusInMessages,
    force,
  });
  if (!follow) {
    if (focusInMessages) chatFocusScrollHeld = true;
    syncChatJumpButton();
    return;
  }
  chatFollowingBottom = true;
  chatFocusScrollHeld = false;
  syncChatJumpButton();
  requestAnimationFrame(() => {
    if (!force && !chatFollowingBottom) return;
    if (!force && focusInMessageStream()) {
      chatFocusScrollHeld = true;
      syncChatJumpButton();
      return;
    }
    chatViewport.scrollTop = chatViewport.scrollHeight;
    chatFollowingBottom = true;
    chatFocusScrollHeld = false;
    syncChatJumpButton();
  });
}

function jumpChatToLatest() {
  const hadFocus = document.activeElement === btnJumpToBottom;
  scrollChatToBottom(true);
  if (hadFocus) promptInput.focus();
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

let slashSelectedIndex = -1;
let slashCurrentItems = [];
let slashSearchSeq = 0;
let slashCurrentQuery = null;

const WEEKDAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function describeSchedule(schedule) {
  if (schedule?.type === 'once') {
    const state = schedule.enabled ? '' : t(schedule.lastRunTimestamp != null ? 'sched.desc.onceAccepted' : 'sched.desc.onceOff');
    return t('sched.desc.once', { date: schedule.date, time: schedule.time, state });
  }
  if (!schedule) return t('sched.desc.none');
  if (schedule.type === 'daily') return t('sched.desc.daily', { time: schedule.time });
  if (schedule.type === 'weekly') return t('sched.desc.weekly', { day: t(`day.${WEEKDAY_KEYS[schedule.dayOfWeek ?? 1]}`), time: schedule.time });
  if (schedule.type === 'monthly') return t('sched.desc.monthly', { day: schedule.dayOfMonth || 1, time: schedule.time });
  if (schedule.type === 'interval') return t('sched.desc.interval', { hours: schedule.intervalHours, start: schedule.startTime, end: schedule.endTime });
  if (schedule.type === 'watch') return t('sched.desc.watch', { minutes: schedule.intervalMinutes, action: t(schedule.mode === 'run' ? 'sched.desc.watchRun' : 'sched.desc.watchNotify') });
  return t('sched.desc.none');
}

function describeShortcutMeta(item) {
  const parts = [describeSchedule(item.schedule)];
  const budget = positiveTokenBudget(item.maxTokens);
  if (budget) parts.push(t('sched.meta.tokens', { count: budget.toLocaleString(numberLocale()) }));
  if (item.schedule?.enabled && item.closeTabsOnSuccess === true) parts.push(t('sched.meta.closeTabs'));
  if (item.notifyOnChangeOnly === true) parts.push(t('sched.notifyChanges'));
  if (item.saveOnComplete === true) parts.push(t('sched.saveFile'));
  if (item.schedule?.enabled && item.allowRisky === true) parts.push(t('risk.scheduleAllowed'));
  if (item.replayPath && !item.resultSchema) parts.push(t('sched.meta.replay'));
  return parts.join(' · ');
}

function resizePromptInput() {
  promptInput.style.height = 'auto';
  promptInput.style.height = Math.min(promptInput.scrollHeight, 160) + 'px';
}

function clearComposerRetry() {
  if (!composerRetry) return;
  composerRetry = null;
  setAttachmentHint('');
}

function setAttachmentHint(message) {
  const text = message || (composerRetry ? t('history.retryNotice', { step: composerRetry.retryStep }) : '');
  attachmentHint.textContent = text;
  attachmentHint.classList.toggle('hidden', !text);
}

function renderAttachmentStrip() {
  attachmentStrip.innerHTML = '';
  pendingImages.forEach((image, index) => {
    const item = document.createElement('div');
    item.className = 'attachment-item';
    const preview = document.createElement('img');
    preview.src = image.previewUrl;
    preview.alt = t('attach.alt', { n: index + 1 });
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'attachment-remove';
    remove.title = t('attach.remove');
    remove.setAttribute('aria-label', t('attach.removeAria', { n: index + 1 }));
    remove.innerHTML = icon('x', 12);
    remove.onclick = () => removePendingImage(image.id);
    item.append(preview, remove);
    attachmentStrip.appendChild(item);
  });
  attachmentStrip.classList.toggle('hidden', pendingImages.length === 0);
}

function removePendingImage(id) {
  const image = pendingImages.find((item) => item.id === id);
  if (!image) return;
  URL.revokeObjectURL(image.previewUrl);
  pendingImages = pendingImages.filter((item) => item.id !== id);
  setAttachmentHint('');
  renderAttachmentStrip();
  promptInput.focus();
}

function clearPendingImages() {
  for (const image of pendingImages) URL.revokeObjectURL(image.previewUrl);
  pendingImages = [];
  setAttachmentHint('');
  renderAttachmentStrip();
}

async function addPendingImages(files) {
  const generation = chatGeneration;
  const draftGeneration = composerDraftGeneration;
  for (const file of files) {
    if (chatGeneration !== generation || composerDraftGeneration !== draftGeneration) return;
    if (pendingImages.length + preparingImageCount >= USER_IMAGE_MAX_COUNT) {
      setAttachmentHint(t('attach.max', { max: USER_IMAGE_MAX_COUNT }));
      return;
    }
    preparingImageCount += 1;
    try {
      const prepared = await prepareUserImage(file);
      if (chatGeneration !== generation || composerDraftGeneration !== draftGeneration) {
        URL.revokeObjectURL(prepared.previewUrl);
        return;
      }
      pendingImages = [...pendingImages, { ...prepared, id: crypto.randomUUID() }];
      setAttachmentHint('');
      renderAttachmentStrip();
    } catch (err) {
      if (chatGeneration === generation && composerDraftGeneration === draftGeneration) {
        setAttachmentHint(err.message);
      }
    } finally {
      if (chatGeneration === generation && composerDraftGeneration === draftGeneration) {
        preparingImageCount = Math.max(0, preparingImageCount - 1);
      }
    }
  }
}

function handlePromptPaste(e) {
  const files = [...(e.clipboardData?.items || [])]
    .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
    .map((item) => item.getAsFile())
    .filter(Boolean);
  if (files.length === 0) return;
  if (currentAgentLoop?.isPaused) {
    setAttachmentHint(t('attach.pausedTextOnly'));
    return;
  }
  if (agentState.supportsImages === false) {
    setAttachmentHint(t('attach.backendDenied', { cli: agentCliName(effectiveAgentBackend()) }));
    return;
  }
  addPendingImages(files);
}

async function handlePromptInput() {
  promptRevision += 1;
  if (runningUiState.pauseState !== 'paused') composerShortcut = null;
  resizePromptInput();
  if (runActive || currentAgentLoop?.isRunning) {
    hideSlashPopup();
    return;
  }
  const text = promptInput.value;
  if (text.trim().length > 0) maybePrepareSession();
  const query = slashQuery(text, promptInput.selectionStart);
  if (!query) {
    hideSlashPopup();
    return;
  }

  resetSlashPopup();

  slashCurrentQuery = query;
  const requestSeq = slashSearchSeq;
  const matches = await scheduler.searchShortcuts(query);
  if (requestSeq !== slashSearchSeq) return;
  if (query !== slashQuery(promptInput.value, promptInput.selectionStart)) {
    hideSlashPopup();
    return;
  }
  renderSlashPopup(matches);
}

function renderSlashPopup(items) {
  if (!items || items.length === 0) {
    hideSlashPopup();
    return;
  }

  slashCurrentItems = items;
  slashSelectedIndex = 0;
  restoreSlashPopupChrome();
  slashPopupList.innerHTML = '';

  items.forEach((item, idx) => {
    const option = document.createElement('button');
    option.type = 'button';
    option.id = `slash-option-${idx}`;
    option.tabIndex = -1;
    option.className = idx === 0 ? 'slash-item selected' : 'slash-item';
    option.setAttribute('role', 'option');
    option.setAttribute('aria-selected', String(idx === 0));
    option.innerHTML = `
      <span class="slash-cmd">${escapeHtml(item.command)}</span>
      <span class="slash-title">${escapeHtml(item.title)}</span>
      ${item.schedule?.enabled ? `<span class="slash-sched">${icon('clock', 12)}${escapeHtml(describeSchedule(item.schedule))}</span>` : ''}
    `;
    option.onmousedown = (e) => e.preventDefault();
    option.onclick = () => selectSlashItem(item);
    slashPopupList.appendChild(option);
  });

  slashPopup.classList.remove('hidden');
  promptCombobox.setAttribute('aria-controls', slashPopupList.id);
  promptCombobox.setAttribute('aria-expanded', 'true');
  promptInput.setAttribute('aria-controls', slashPopupList.id);
  promptInput.setAttribute('aria-activedescendant', slashPopupList.firstElementChild.id);
  setSlashListStatus('slash.listOpened');
}

function setSlashListStatus(key) {
  if (slashPopupStatus.getAttribute('data-i18n') === key) return;
  slashPopupStatus.setAttribute('data-i18n', key);
  slashPopupStatus.textContent = t(key);
}

function selectSlashItem(item) {
  const cursorPos = promptInput.selectionStart;
  const query = slashQuery(promptInput.value, cursorPos);
  if (!query || query !== slashCurrentQuery || !slashCurrentItems.includes(item)) return;
  const range = { start: cursorPos - query.length, end: cursorPos };
  if (parseShortcutTemplate(item.prompt).slots.length > 0) {
    openSlashFill(item, range);
    return;
  }
  insertSlashPrompt(item.prompt, range, { replayPath: item.replayPath, resultSchema: item.resultSchema });
}

function insertSlashPrompt(text, range, meta) {
  const replayPath = typeof meta === 'string' ? meta : (meta?.replayPath || null);
  const resultSchema = typeof meta === 'object' ? (meta?.resultSchema || null) : null;
  const replayInputs = typeof meta === 'object' ? (meta?.replayInputs || {}) : {};
  promptInput.setRangeText(text, range.start, range.end, 'end');
  composerShortcut = (replayPath || resultSchema)
    ? { prompt: String(text || '').trim(), replayPath, replayInputs, resultSchema }
    : null;
  clearComposerRetry();
  if (!composerShortcut && promptInput.value.trim().length > 0) maybePrepareSession();
  resizePromptInput();
  hideSlashPopup();
  promptInput.focus();
}

function updateSlashSelection() {
  const children = slashPopupList.querySelectorAll('.slash-item');
  children.forEach((child, idx) => {
    const selected = idx === slashSelectedIndex;
    child.classList.toggle('selected', selected);
    child.setAttribute('aria-selected', String(selected));
    if (selected) {
      promptInput.setAttribute('aria-activedescendant', child.id);
      child.scrollIntoView({ block: 'nearest' });
    }
  });
}

function hideSlashPopup() {
  resetSlashPopup();
  setSlashListStatus('slash.listClosed');
}

function resetSlashPopup() {
  slashSearchSeq += 1;
  slashCurrentQuery = null;
  promptInput.removeAttribute('aria-activedescendant');
  promptInput.removeAttribute('aria-controls');
  promptCombobox.setAttribute('aria-expanded', 'false');
  promptCombobox.removeAttribute('aria-controls');
  slashSelectedIndex = -1;
  slashCurrentItems = [];
  restoreSlashPopupChrome();
  slashPopup.classList.add('hidden');
}

async function runBatchShortcut(item, rows, options = {}) {
  if (activeBatch || runActive || currentAgentLoop?.isRunning) return;
  let allowedHosts = options.allowedHosts;
  if (allowedHosts === undefined && confirmRiskyActions && allowedHostsInput) {
    try {
      allowedHosts = parseAllowedHosts(allowedHostsInput.value);
      allowedHostsInput.value = '';
    } catch (err) {
      setAttachmentHint(err.message);
      return;
    }
  }
  const batchId = `b_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const batchState = { cancelled: false };
  const batchTabTracker = createBatchTabTracker({
    onCurrentTabRemoved: () => {
      batchState.cancelled = true;
      if (runActive) stopAgentExecution(currentAgentLoop);
    },
  });
  const onBatchTabRemoved = (tabId) => {
    batchTabTracker.handleTabRemoved(tabId);
  };
  let batchStartedAt = 0;
  let batchOutcome = null;
  let batchThread = null;
  activeBatch = batchState;
  const executeBatch = async () => {
    setRunningUI(true);
    const createdAt = Date.now();
    batchStartedAt = createdAt;
    await refreshSecretVault().catch(() => {});
    const batchRows = rows.map((row) => ({
      index: row.index,
      input: secretVault.redact(row.input),
      status: 'cancelled',
      outcome: 'stopped',
    }));
    const saveBatch = async (inProgress, outcome) => {
      try {
        const saved = await runHistoryStore.recordBatch({
          batchId,
          threadId: batchThread?.id ?? null,
          goal: t('slash.batchSummaryGoal', { command: item.command, count: rows.length }),
          command: item.command,
          totalRows: rows.length,
          rows: batchRows,
          outcome,
          inProgress,
          createdAt,
        });
        if (!saved && batchThread) return false;
        batchThread = saved;
        return true;
      } catch (err) {
        if (err?.message) setAttachmentHint(err.message);
        return false;
      }
    };
    if (!await saveBatch(true, 'stopped')) return;

    let results;
    let stopReason = null;
    let rowStarted = false;
    try {
      ({ results, stopReason } = await runBatchSequentially({
        rows,
        isCancelled: () => batchState.cancelled,
        onRowFinish: (row, i) => {
          batchRows[i] = { ...row, input: secretVault.redact(row.input), result: secretVault.redact(row.result) };
        },
        runRow: async (row, i) => {
          let reply = null;
          let savedThread = null;
          let refusedReason = null;
          try {
            const started = await handleUserSubmit(row.prompt, {
              note: t('slash.batchRowNote', { command: item.command, row: row.index, total: rows.length }),
              allowedHosts,
              ...(item.resultSchema ? { resultSchema: item.resultSchema } : {}),
              forceNewThread: true,
              isolateConversation: true,
              clearViewOnStart: !rowStarted,
              beforeBatchRowStart: async () => {
                if (batchState.cancelled) return false;
                if (batchThread) {
                  batchRows[i].status = 'running';
                  if (!await saveBatch(true, 'stopped')) return false;
                }
                return !batchState.cancelled;
              },
              batchMeta: {
                batchId,
                parentThreadId: batchThread?.id ?? null,
                rowIndex: row.index,
                totalRows: rows.length,
                input: secretVault.redact(row.input),
              },
              onComplete: (info) => { reply = info; },
              onRefused: (reason) => { refusedReason = reason; },
              onSaved: (thread) => { savedThread = thread; },
              onStarted: () => { rowStarted = true; },
              onTargetTabResolved: (tabId) => batchTabTracker.setCurrentTabId(tabId),
            });
            if (!started) {
              return {
                ok: false,
                outcome: refusedReason === 'stopped' ? 'stopped' : 'error',
                text: formatBatchRefusalReason(refusedReason, agentCliName(effectiveAgentBackend())),
                threadId: null,
                abortBatch: true,
              };
            }
            const savedTurn = savedThread?.turns?.at(-1);
            const tokenTotals = savedTurn?.metrics?.totals;
            const hasTokens = Boolean(tokenTotals?.tokenReports) && Number.isFinite(tokenTotals.totalTokens);
            return {
              ok: Boolean(reply?.ok),
              outcome: reply?.ok ? 'done' : (reply?.outcome || 'error'),
              text: reply?.text || '',
              stepCount: savedTurn?.stepCount || 0,
              totalTokens: hasTokens ? tokenTotals.totalTokens : 0,
              hasTokens,
              threadId: savedThread?.id ?? null,
            };
          } finally {
            batchTabTracker.clearCurrentTabId();
          }
        },
      }));
    } finally {
      if (rowStarted) {
        historyThreadId = null;
        pendingBatchViewReset = true;
      }
    }
    batchOutcome = summarizeBatchOutcome(results, stopReason);
    if (batchThread) await saveBatch(false, batchOutcome);
  };
  chrome.tabs.onRemoved.addListener(onBatchTabRemoved);
  try {
    await runHistoryStore.withActiveBatch(batchId, executeBatch);
  } finally {
    chrome.tabs.onRemoved.removeListener(onBatchTabRemoved);
    if (activeBatch === batchState) {
      activeBatch = null;
      setRunningUI(false);
    }
    if (batchOutcome && batchStartedAt) {
      notifyInteractiveRun({
        outcome: batchOutcome,
        threadId: batchThread?.id ?? null,
        durationMs: Math.max(0, Date.now() - batchStartedAt),
      });
    }
  }
}

function openSlashFill(item, range) {
  const { slots } = parseShortcutTemplate(item.prompt);
  hideSlashPopup();
  slashFillOpen = true;
  slashPopupLabel.textContent = t('slash.fillLabel', { command: item.command });
  slashPopupList.setAttribute('role', 'group');
  slashPopupList.setAttribute('aria-label', slashPopupLabel.textContent);
  slashPopupHints.classList.add('hidden');
  slashPopupList.innerHTML = '';
  slashPopup.classList.remove('hidden');

  const form = document.createElement('form');
  form.className = 'slash-fill';

  const modeRow = document.createElement('div');
  modeRow.className = 'slash-fill-mode';
  const batchLabel = document.createElement('label');
  batchLabel.className = 'slash-fill-toggle';
  const batchCheck = document.createElement('input');
  batchCheck.type = 'checkbox';
  batchCheck.className = 'slash-fill-batch-check';
  const batchText = document.createElement('span');
  batchText.textContent = t('slash.batchToggle');
  batchLabel.append(batchCheck, batchText);
  modeRow.appendChild(batchLabel);

  let batchSlotName = slots[0].name;
  let slotSelect = null;
  if (slots.length > 1) {
    slotSelect = document.createElement('select');
    slotSelect.className = 'field slash-fill-slot-select hidden';
    slotSelect.setAttribute('aria-label', t('slash.batchSlotLabel'));
    for (const slot of slots) {
      const opt = document.createElement('option');
      opt.value = slot.name;
      opt.textContent = `{{${slot.name}}}`;
      slotSelect.appendChild(opt);
    }
    modeRow.appendChild(slotSelect);
  }
  form.appendChild(modeRow);

  const controls = new Map();
  for (const slot of slots) {
    const field = document.createElement('label');
    field.className = 'slash-fill-field';
    const name = document.createElement('span');
    name.className = 'slash-fill-name';
    name.textContent = `{{${slot.name}}}`;
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'field';
    input.dataset.slot = slot.name;
    input.value = slot.defaultValue ?? '';
    if (slot.defaultValue === null) input.placeholder = t('slash.valuePlaceholder');
    field.append(name, input);
    form.appendChild(field);
    controls.set(slot.name, { field, slot, el: input });
  }

  const warning = document.createElement('p');
  warning.className = 'slash-fill-warning hidden';
  warning.setAttribute('role', 'status');
  warning.textContent = t('slash.batchRiskyWarning');

  const error = document.createElement('p');
  error.className = 'slash-fill-error';
  error.setAttribute('role', 'alert');
  const actions = document.createElement('div');
  actions.className = 'slash-fill-actions';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'btn btn-secondary btn-sm';
  cancel.textContent = t('slash.cancel');
  cancel.onclick = closeSlashFill;
  const apply = document.createElement('button');
  apply.type = 'submit';
  apply.className = 'btn btn-primary btn-sm';
  apply.textContent = t('slash.insert');
  actions.append(cancel, apply);
  form.append(warning, error, actions);

  const setControlMode = (slotName, multiLine) => {
    const entry = controls.get(slotName);
    if (!entry) return;
    const isTextarea = entry.el.tagName === 'TEXTAREA';
    if (isTextarea === multiLine) return;
    const next = document.createElement(multiLine ? 'textarea' : 'input');
    if (multiLine) {
      entry.singleValue = entry.el.value;
      next.rows = 4;
      next.className = 'field slash-fill-textarea';
      next.placeholder = t('slash.batchPlaceholder');
      next.value = entry.batchValue ?? entry.singleValue;
    } else {
      entry.batchValue = entry.el.value;
      next.type = 'text';
      next.className = 'field';
      next.value = entry.singleValue;
      if (entry.slot.defaultValue === null) next.placeholder = t('slash.valuePlaceholder');
    }
    next.dataset.slot = slotName;
    entry.el.replaceWith(next);
    entry.el = next;
  };

  const syncBatchMode = () => {
    const batchMode = batchCheck.checked;
    if (slotSelect) slotSelect.classList.toggle('hidden', !batchMode);
    for (const [slotName] of controls) {
      setControlMode(slotName, batchMode && slotName === batchSlotName);
    }
    warning.classList.toggle('hidden', !(batchMode && confirmRiskyActions));
    apply.textContent = t(batchMode ? 'slash.runBatch' : 'slash.insert');
    error.textContent = '';
    controls.get(batchSlotName)?.el.focus();
  };

  batchCheck.onchange = syncBatchMode;
  if (slotSelect) {
    slotSelect.onchange = () => {
      batchSlotName = slotSelect.value;
      syncBatchMode();
    };
  }

  slashFillLocaleRefresh = () => {
    slashPopupLabel.textContent = t('slash.fillLabel', { command: item.command });
    slashPopupList.setAttribute('aria-label', slashPopupLabel.textContent);
    batchText.textContent = t('slash.batchToggle');
    if (slotSelect) slotSelect.setAttribute('aria-label', t('slash.batchSlotLabel'));
    for (const entry of controls.values()) {
      if (entry.el.tagName === 'TEXTAREA') entry.el.placeholder = t('slash.batchPlaceholder');
      else if (entry.slot.defaultValue === null) entry.el.placeholder = t('slash.valuePlaceholder');
    }
    warning.textContent = t('slash.batchRiskyWarning');
    cancel.textContent = t('slash.cancel');
    apply.textContent = t(batchCheck.checked ? 'slash.runBatch' : 'slash.insert');
  };

  form.onkeydown = (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    closeSlashFill();
  };
  form.oninput = () => {
    error.textContent = '';
  };
  form.onsubmit = (e) => {
    e.preventDefault();
    if (!batchCheck.checked) {
      const values = Object.fromEntries([...controls.entries()].map(([name, entry]) => [name, entry.el.value]));
      const resolved = resolveShortcutPrompt(item.prompt, values);
      if (!resolved.ok) {
        error.textContent = resolved.error;
        return;
      }
      const replayInputs = shortcutReplayInputs(item.prompt, values, replayInputSlots(item.replayPath));
      insertSlashPrompt(resolved.text, range, {
        replayPath: resolveShortcutReplayPath(item.prompt, resolved.text, item.replayPath, replayInputs),
        replayInputs,
        resultSchema: item.resultSchema,
      });
      return;
    }

    if (activeBatch || runActive || currentAgentLoop?.isRunning || activeSubmit) {
      error.textContent = t('refuse.busy');
      return;
    }

    const sharedValues = {};
    for (const [name, entry] of controls) {
      if (name !== batchSlotName) sharedValues[name] = entry.el.value;
    }
    const rawRowsText = controls.get(batchSlotName)?.el.value || '';
    const prepared = prepareBatchRuns({
      template: item.prompt,
      batchSlotName,
      rawRowsText,
      sharedValues,
    });
    if (!prepared.ok) {
      error.textContent = prepared.error;
      return;
    }
    let allowedHosts;
    if (confirmRiskyActions && allowedHostsInput) {
      try {
        allowedHosts = parseAllowedHosts(allowedHostsInput.value);
      } catch (err) {
        error.textContent = err.message;
        setAttachmentHint(err.message);
        return;
      }
      allowedHostsInput.value = '';
    }
    promptInput.setRangeText('', range.start, range.end, 'end');
    resizePromptInput();
    hideSlashPopup();
    void runBatchShortcut(item, prepared.rows, { allowedHosts }).catch(() => {});
  };
  slashPopupList.appendChild(form);
  controls.get(slots[0].name)?.el.focus();
}

function closeSlashFill() {
  hideSlashPopup();
  promptInput.focus();
}

function restoreSlashPopupChrome() {
  slashFillOpen = false;
  slashFillLocaleRefresh = null;
  slashPopupLabel.textContent = t('slash.savedShortcuts');
  slashPopupList.setAttribute('role', 'listbox');
  slashPopupList.setAttribute('aria-label', t('slash.savedShortcuts'));
  slashPopupHints.classList.remove('hidden');
}

let settingsOpener = null;

function openSettingsDrawer({ trigger = btnOpenSettings, watchResult } = {}) {
  if (settingsDrawer.classList.contains('hidden')) settingsOpener = trigger;
  settingsDrawer.classList.remove('hidden');
  syncBackgroundInert(settingsDrawer);
  renderConfirmationPendingBanner();
  renderShortcutsList(undefined, watchResult);
  refreshHistorySummary();
  btnCloseSettings.focus();
}

async function openShortcutForm({ prompt, replayPath = null, resultSchema = null, trigger = btnOpenSettings } = {}) {
  if (savingShortcut) return;
  if (historyView.isOpen()) historyView.close();
  openSettingsDrawer({ trigger });
  resetShortcutForm();
  const goal = String(prompt || '');
  formReplay = replayPath ? { prompt: goal.trim(), replayPath } : null;
  if (schedPrompt) schedPrompt.value = goal;
  if (schedTitle) schedTitle.value = t('turn.savedTitlePrefix') + goal.slice(0, 20);
  if (schedResultSchema) schedResultSchema.value = resultSchema ? JSON.stringify(resultSchema, null, 2) : '';
  if (schedCmd) {
    schedCmd.value = await scheduler.suggestTaskCommand();
    schedCmd.focus();
  }
}

function closeSettingsDrawer() {
  settingsDrawer.classList.add('hidden');
  syncBackgroundInert(settingsDrawer);
  renderConfirmationPendingBanner();
  focusFirstAvailable(settingsOpener, btnOpenSettings);
  settingsOpener = null;
}

function openScheduledHistory({ threadId = null, view, historyNotice } = {}) {
  if (historyView.isOpen()) historyView.close();
  if (!threadId && view === 'shortcuts') {
    openSettingsDrawer();
    return;
  }
  if (view === 'chat') {
    if (!settingsDrawer.classList.contains('hidden')) closeSettingsDrawer();
    return;
  }
  if (!settingsDrawer.classList.contains('hidden')) closeSettingsDrawer();
  const notice = historyNotice === 'save_failed' ? t('turn.historySaveFailed')
    : historyNotice === 'not_saved' ? t('history.runNotSaved')
      : historyNotice === 'missing' ? t('history.runMissing') : '';
  historyView.open({ threadId, notice });
}

async function renderShortcutsList(focusScheduleId, watchResult) {
  const list = await scheduler.getShortcuts();
  const runRecords = await scheduler.getScheduledRunRecords();
  const latestRuns = new Map();
  for (const record of runRecords) {
    const previous = latestRuns.get(record.id);
    if (!previous || record.occurrenceTimestamp > previous.occurrenceTimestamp) {
      latestRuns.set(record.id, record);
    }
  }
  savedShortcutsList.innerHTML = '';
  const watchItem = watchResult && list.find((item) => item.id === watchResult.shortcutId && item.schedule?.type === 'watch');
  if (watchResult && !watchItem) {
    const notice = document.createElement('li');
    notice.setAttribute('role', 'status');
    notice.textContent = `${watchResult.shortcutTitle} · ${watchResult.text}`;
    savedShortcutsList.append(notice);
    notice.scrollIntoView({ block: 'nearest' });
  }

  if (list.length === 0) {
    if (!watchResult) savedShortcutsList.innerHTML = `<li class="shortcut-empty">${t('slash.empty')}</li>`;
    return;
  }

  for (const item of list) {
    const row = document.createElement('li');
    row.className = 'shortcut';
    row.dataset.shortcutId = item.id;
    row.title = item.prompt || '';
    const scheduled = Boolean(item.schedule?.enabled);
    const isEditing = editingShortcutId === item.id;
    const toggleLabel = t('slash.scheduleAria', { command: item.command });

    row.innerHTML = `
      <div class="shortcut-main">
        <div class="shortcut-head">
          <span class="shortcut-cmd">${escapeHtml(item.command)}</span>
          <span class="shortcut-title">${escapeHtml(item.title)}</span>
        </div>
        <span class="shortcut-sched">${scheduled ? icon('clock', 12) : ''}${escapeHtml(describeShortcutMeta(item))}</span>
        ${item.schedule ? '<p class="form-error hidden" role="alert"></p>' : ''}
      </div>
      ${item.schedule ? `<input type="checkbox" class="switch" role="switch" aria-label="${escapeHtml(toggleLabel)}" title="${escapeHtml(toggleLabel)}"${scheduled ? ' checked' : ''}${isEditing ? ' disabled' : ''}>` : ''}
      <button type="button" class="btn btn-secondary btn-sm btn-edit" aria-label="${escapeHtml(t('slash.editAria', { command: item.command }))}"${savingShortcut ? ' disabled' : ''}>${escapeHtml(t('slash.edit'))}</button>
      <button type="button" class="icon-btn btn-del" aria-label="${escapeHtml(t('slash.deleteAria', { command: item.command }))}" title="${t('common.delete')}"${savingShortcut ? ' disabled' : ''}>${icon('trash', 16)}</button>
    `;

    row.querySelector('.btn-edit').onclick = () => {
      if (savingShortcut) return;
      startEditShortcut(item);
    };

    row.querySelector('.btn-del').onclick = async () => {
      if (savingShortcut) return;
      await scheduler.deleteShortcut(item.id);
      if (editingShortcutId === item.id) resetShortcutForm();
      renderShortcutsList();
    };

    savedShortcutsList.appendChild(row);
    if (latestRuns.get(item.id)?.status === 'interrupted') {
      const notice = document.createElement('div');
      notice.className = 'shortcut-watch-detail';
      notice.setAttribute('role', 'status');
      notice.textContent = t('sched.runInterrupted');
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
        if (savingShortcut || editingShortcutId === item.id) return;
        const enabled = toggle.checked;
        toggle.disabled = true;
        try {
          await scheduler.setScheduleEnabled(item.id, enabled);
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
  const editing = Boolean(editingShortcutId);
  if (schedFormTitle) schedFormTitle.textContent = t(editing ? 'settings.editShortcut' : 'settings.newShortcut');
  if (btnCreateShortcut) {
    btnCreateShortcut.textContent = t(editing ? 'sched.saveEdit' : 'sched.create');
    btnCreateShortcut.disabled = savingShortcut;
  }
  if (btnCancelShortcut) {
    btnCancelShortcut.classList.toggle('hidden', !editing);
    btnCancelShortcut.disabled = savingShortcut;
  }
  if (savedShortcutsList) {
    for (const row of savedShortcutsList.querySelectorAll('.shortcut[data-shortcut-id]')) {
      const toggle = row.querySelector('input.switch');
      if (toggle) toggle.disabled = savingShortcut || row.dataset.shortcutId === editingShortcutId;
      const editBtn = row.querySelector('.btn-edit');
      if (editBtn) editBtn.disabled = savingShortcut;
      const delBtn = row.querySelector('.btn-del');
      if (delBtn) delBtn.disabled = savingShortcut;
    }
  }
}

function resetShortcutForm() {
  if (savingShortcut) return;
  editingShortcutId = null;
  editingScheduleState = null;
  formReplay = null;
  schedCmd.value = '';
  schedTitle.value = '';
  schedPrompt.value = '';
  if (schedResultSchema) schedResultSchema.value = '';
  if (schedMaxTokens) schedMaxTokens.value = '';
  if (schedCloseTabs) schedCloseTabs.checked = false;
  if (schedNotifyChanges) schedNotifyChanges.checked = false;
  if (schedSaveFile) schedSaveFile.checked = false;
  schedWatchUrl.value = '';
  schedWatchPhrase.value = '';
  schedWatchSelector.value = '';
  schedWatchCondition.value = '';
  schedWatchThreshold.value = '';
  schedWatchInterval.value = '';
  setRadioValue('schedWatchMode', 'notify');
  if (schedAllowRisky) schedAllowRisky.checked = false;
  schedDate.value = '';
  schedTime.value = '09:00';
  setRadioValue('schedDayOfWeek', '1');
  schedDayOfMonth.value = '1';
  schedIntervalHours.value = '';
  schedWindowStart.value = '09:00';
  schedWindowEnd.value = '18:00';
  setRadioValue('schedType', 'none');
  showFormError('');
  toggleSchedFields();
  syncShortcutFormMode();
}

function startEditShortcut(item) {
  if (savingShortcut) return;
  editingShortcutId = item.id;
  editingScheduleState = item.schedule
    ? {
        schedule: { ...item.schedule },
        maxTokens: item.maxTokens ?? null,
        closeTabsOnSuccess: item.closeTabsOnSuccess === true,
        notifyOnChangeOnly: item.notifyOnChangeOnly === true,
        saveOnComplete: item.saveOnComplete === true,
        allowRisky: item.allowRisky === true,
      }
    : null;
  formReplay = item.replayPath ? { prompt: String(item.prompt || '').trim(), replayPath: item.replayPath } : null;
  schedCmd.value = item.command || '';
  schedTitle.value = item.title || '';
  schedPrompt.value = item.prompt || '';
  if (schedResultSchema) schedResultSchema.value = item.resultSchema ? JSON.stringify(item.resultSchema, null, 2) : '';
  const schedule = item.schedule;
  const sType = schedule?.enabled ? (schedule.type || 'daily') : 'none';
  setRadioValue('schedType', sType);
  schedDate.value = schedule?.date || '';
  schedTime.value = schedule?.time || '09:00';
  setRadioValue('schedDayOfWeek', String(schedule?.dayOfWeek ?? 1));
  schedDayOfMonth.value = String(schedule?.dayOfMonth ?? 1);
  schedIntervalHours.value = schedule?.intervalHours != null ? String(schedule.intervalHours) : '';
  schedWindowStart.value = schedule?.startTime || '09:00';
  schedWindowEnd.value = schedule?.endTime || '18:00';
  schedWatchUrl.value = schedule?.url || '';
  schedWatchPhrase.value = schedule?.phrase || '';
  schedWatchSelector.value = schedule?.selector || '';
  schedWatchCondition.value = schedule?.condition?.kind || '';
  schedWatchThreshold.value = schedule?.condition?.value != null ? String(schedule.condition.value) : '';
  schedWatchInterval.value = schedule?.intervalMinutes != null ? String(schedule.intervalMinutes) : '';
  setRadioValue('schedWatchMode', schedule?.mode || 'notify');
  if (schedMaxTokens) schedMaxTokens.value = item.maxTokens != null ? String(item.maxTokens) : '';
  if (schedCloseTabs) schedCloseTabs.checked = item.closeTabsOnSuccess === true;
  if (schedNotifyChanges) schedNotifyChanges.checked = item.notifyOnChangeOnly === true;
  if (schedSaveFile) schedSaveFile.checked = item.saveOnComplete === true;
  if (schedAllowRisky) schedAllowRisky.checked = item.allowRisky === true;
  showFormError('');
  toggleSchedFields();
  syncShortcutFormMode();
  schedFormTitle?.scrollIntoView?.({ block: 'nearest' });
  schedPrompt.focus();
}

function showFormError(message) {
  schedFormError.textContent = message;
  schedFormError.classList.toggle('hidden', !message);
}

function clockToMinutes(value) {
  const [hours, minutes] = value.split(':').map(Number);
  return hours * 60 + minutes;
}

function buildScheduleFromForm(sType) {
  if (sType === 'once') {
    const date = schedDate.value;
    const time = schedTime.value;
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
    const url = schedWatchUrl.value.trim();
    const phrase = schedWatchPhrase.value.trim();
    const selector = schedWatchSelector.value.trim();
    const conditionKind = schedWatchCondition.value;
    const thresholdRaw = schedWatchThreshold.value.trim();
    const raw = schedWatchInterval.value.trim();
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
    const raw = schedIntervalHours.value.trim();
    const intervalHours = Number(raw);
    const startTime = schedWindowStart.value;
    const endTime = schedWindowEnd.value;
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
      time: schedTime.value || '09:00',
      dayOfWeek: parseInt(radioValue('schedDayOfWeek') || '1', 10),
      dayOfMonth: sType === 'monthly' ? Number(schedDayOfMonth.value) : 1,
    },
  };
}

async function handleCreateShortcut() {
  if (savingShortcut) return;
  const targetShortcutId = editingShortcutId;
  const targetScheduleState = editingScheduleState;
  const targetReplay = formReplay;
  const cmd = schedCmd.value.trim();
  const rawTitle = schedTitle.value.trim();
  const rawPrompt = schedPrompt.value.trim();
  const rawResultSchema = schedResultSchema?.value || '';
  const sType = radioValue('schedType') || 'none';
  const scheduled = sType !== 'none';
  const runsGoal = schedRunsGoal(sType);
  const preserveSchedule = sType === 'none' && Boolean(targetShortcutId && targetScheduleState);
  const formMaxTokens = schedMaxTokens?.value;
  const formCloseTabs = schedCloseTabs?.checked === true;
  const formNotifyChanges = schedNotifyChanges?.checked === true;
  const formSaveFile = schedSaveFile?.checked === true;
  const formAllowRisky = schedAllowRisky?.checked === true;
  const dayOfMonth = sType === 'monthly' ? Number(schedDayOfMonth.value) : 1;
  const built = preserveSchedule
    ? { schedule: { ...targetScheduleState.schedule, enabled: false } }
    : buildScheduleFromForm(sType);

  savingShortcut = true;
  syncShortcutFormMode();
  let saved = false;
  try {
    await refreshSecretVault();
    const title = secretVault.redact(rawTitle);
    const prompt = secretVault.redact(rawPrompt);
    const parsedSchema = parseResultSchemaInput(rawResultSchema);
    if (!parsedSchema.ok) {
      showFormError(parsedSchema.error);
      return;
    }
    const resultSchema = parsedSchema.schema;
    const replayPath = !resultSchema && targetReplay && targetReplay.prompt === prompt ? targetReplay.replayPath : null;
    const maxTokens = preserveSchedule ? targetScheduleState.maxTokens
      : runsGoal ? positiveTokenBudget(formMaxTokens) : null;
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
      await scheduler.withShortcutLock(async () => {
        const storedRisky = await chrome.storage.local.get('confirmRiskyActions');
        const latestConfirmRisky = resolveConfirmRiskyActions(
          storedRisky.confirmRiskyActions ?? confirmRiskyActions,
        );
        const latestEditingShortcut = preserveSchedule
          ? (await scheduler.readShortcutsBody()).find((item) => item.id === targetShortcutId) || null
          : null;
        const allowRisky = preserveSchedule
          ? latestConfirmRisky && latestEditingShortcut?.allowRisky === true
          : runsGoal && latestConfirmRisky && formAllowRisky;

        await scheduler.saveShortcutBody({
          ...(targetShortcutId ? { id: targetShortcutId } : {}),
          command: cmd.startsWith('/') ? cmd : '/' + cmd,
          title: title || cmd,
          prompt,
          resultSchema,
          replayPath,
          maxTokens,
          closeTabsOnSuccess,
          notifyOnChangeOnly,
          saveOnComplete,
          allowRisky,
          schedule: built.schedule,
        });
      });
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
    if (!preserveSchedule && saveOnComplete && !scheduledSaveFileNoticeShown) {
      scheduledSaveFileNoticeShown = true;
      await chrome.storage.local.set({ scheduledSaveFileNoticeShown: true });
    }
    saved = true;
  } finally {
    savingShortcut = false;
    syncShortcutFormMode();
    if (!settingsDrawer.classList.contains('hidden') && !settingsDrawer.contains(document.activeElement)) {
      btnCreateShortcut?.focus();
    }
  }
  if (saved) {
    resetShortcutForm();
    renderShortcutsList();
  }
}

function schedRunsGoal(type) {
  return type !== 'none' && !(type === 'watch' && radioValue('schedWatchMode') !== 'run');
}

function syncSaveFileFirstUseHint() {
  if (!schedSaveFileFirstUseHint) return;
  const runsGoal = schedRunsGoal(radioValue('schedType') || 'none');
  schedSaveFileFirstUseHint.classList.toggle('hidden', !runsGoal || !schedSaveFile?.checked || scheduledSaveFileNoticeShown);
}

function toggleSchedFields() {
  const type = radioValue('schedType') || 'none';
  schedDateField.classList.toggle('hidden', type !== 'once');
  schedTimeField.classList.toggle('hidden', type === 'none' || type === 'interval' || type === 'watch');
  schedDayOfWeekField.classList.toggle('hidden', type !== 'weekly');
  schedDayOfMonthField.classList.toggle('hidden', type !== 'monthly');
  schedIntervalField.classList.toggle('hidden', type !== 'interval');
  schedWindowField.classList.toggle('hidden', type !== 'interval');
  schedTokenHint.classList.toggle('hidden', type !== 'interval');
  const runsGoal = schedRunsGoal(type);
  if (schedMaxTokensField) schedMaxTokensField.classList.toggle('hidden', !runsGoal);
  if (schedCloseTabsField) schedCloseTabsField.classList.toggle('hidden', !runsGoal);
  if (schedNotifyChangesField) schedNotifyChangesField.classList.toggle('hidden', type === 'none' || type === 'watch');
  if (schedSaveFileField) schedSaveFileField.classList.toggle('hidden', !runsGoal);
  syncSaveFileFirstUseHint();
  schedWatchField.classList.toggle('hidden', type !== 'watch');
  if (schedAllowRiskyField) schedAllowRiskyField.classList.toggle('hidden', !runsGoal || !confirmRiskyActions);
}

function handlePromptKeydown(e) {
  if (e.isComposing || e.keyCode === 229) return;
  const plainKey = !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey;
  const isSubmitEnter = e.key === 'Enter' && !e.shiftKey;
  const usesModEnter = sendKey === 'mod-enter';
  const isModEnter = usesModEnter && isSubmitEnter && !e.altKey
    && (isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey);

  if (slashCurrentQuery && e.key === 'Escape' && plainKey) {
    e.preventDefault();
    hideSlashPopup();
    return;
  }
  if (slashCurrentQuery && slashCurrentQuery !== slashQuery(promptInput.value, promptInput.selectionStart)) {
    hideSlashPopup();
  }
  if (plainKey && slashCurrentItems.length > 0) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      slashSelectedIndex = (slashSelectedIndex + 1) % slashCurrentItems.length;
      updateSlashSelection();
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      slashSelectedIndex = (slashSelectedIndex - 1 + slashCurrentItems.length) % slashCurrentItems.length;
      updateSlashSelection();
      return;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      selectSlashItem(slashCurrentItems[slashSelectedIndex]);
      return;
    }
  }

  if (isSubmitEnter && (usesModEnter ? isModEnter : plainKey)) {
    e.preventDefault();
    if (currentAgentLoop?.isPaused) {
      resumeCurrentExecution();
      return;
    }
    handleUserSubmit();
  }
}

async function handleModelChange(e) {
  setModelValue(e.target.value);
  renderEffortOptions();
  await saveAgentModelSetting('preferredModel', e.target.value);
  preparedStandby = false;
  if (promptInput.value.trim().length > 0) maybePrepareSession();
}

async function handleEffortChange(e) {
  await saveAgentModelSetting('preferredEffort', e.target.value);
  preparedStandby = false;
  if (promptInput.value.trim().length > 0) maybePrepareSession();
}

async function saveAgentModelSetting(name, value) {
  const key = agentSettingKey(effectiveAgentBackend(), name);
  agentModelSettings[key] = value;
  await chrome.storage.local.set({ [key]: value });
}

async function handleScopeChange(e) {
  const next = normalizeExecScope(e.target.value);
  if (isWiderScope(next, execScope) && !globalThis.confirm(t(`scope.confirm.${next}`))) {
    renderExecScope();
    return;
  }
  execScope = next;
  renderExecScope();
  await chrome.storage.local.set({ execScope });
  preparedStandby = false;
  if (promptInput.value.trim().length > 0) maybePrepareSession();
}

function withSlash(command) {
  return command.startsWith('/') ? command : '/' + command;
}

function showSettingsTransferMessage(message, isError = false) {
  settingsTransferError.textContent = isError ? message : '';
  settingsTransferError.classList.toggle('hidden', !isError);
  settingsTransferStatus.textContent = isError ? '' : message;
  settingsTransferStatus.classList.toggle('hidden', isError);
}

async function handleExportSettings() {
  try {
    const stored = await chrome.storage.local.get(EXPORTED_SETTING_KEYS);
    const shortcuts = await scheduler.getShortcuts();
    const data = buildSettingsExport(stored, shortcuts);
    downloadBlob(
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
  for (const key of modelChanges) agentModelSettings[key] = settings[key];
  if (settings.agentBackend !== undefined) applyAgentBackendPreference(settings.agentBackend);
  if (modelChanges.length) renderAgentModels();
  if (settings.execScope !== undefined) execScope = settings.execScope;
  if (settings.sendKey !== undefined) applySendKey(settings.sendKey);
  renderExecScope();
  await loadHistorySettings({ prune: false });
  if (settings.siteNotes !== undefined) await siteNoteSettings.load();
  const sessionChanged = modelChanges.length > 0 || settings.execScope !== undefined;
  if (sessionChanged) {
    preparedStandby = false;
    if (promptInput.value.trim().length > 0) maybePrepareSession();
  }
}

async function readStoredSiteNotes() {
  const stored = await chrome.storage.local.get(SITE_NOTES_KEY);
  return normalizeSiteNotes(stored[SITE_NOTES_KEY]);
}

async function previewHistoryDeletions(settings) {
  const stored = await chrome.storage.local.get(HISTORY_SETTING_KEYS);
  return runHistoryStore.previewPrune(normalizeHistorySettings({ ...stored, ...settings }));
}

function importedSettingLabel(key) {
  const labels = {
    agentBackend: 'settings.backend',
    execScope: 'composer.scope',
    uiLocale: 'settings.language',
    sendKey: 'settings.sendKey',
    historyEnabled: 'settings.historyEnabled',
    historyMaskInputs: 'settings.historyMask',
    historyMaxEntries: 'settings.historyMaxEntries',
    historyMaxDays: 'settings.historyMaxDays',
  };
  if (labels[key]) return t(labels[key]);
  for (const backend of AGENT_BACKENDS) {
    if (key === agentSettingKey(backend, 'preferredModel')) {
      return t('backup.settingModel', { backend: agentCliName(backend) });
    }
    if (key === agentSettingKey(backend, 'preferredEffort')) {
      return t('backup.settingEffort', { backend: agentCliName(backend) });
    }
  }
  return key;
}

function importedSettingValue(key, value) {
  if (key === 'agentBackend') return value ? agentCliName(value) : t('settings.backendAuto');
  if (key === 'execScope') {
    const scopeKey = value === 'read-only' ? 'readOnly' : value === 'local-read' ? 'localRead' : value;
    return t(`scope.${scopeKey}`);
  }
  if (key === 'uiLocale') return t(`settings.language.${value}`);
  if (key === 'sendKey') return t(value === 'mod-enter' ? 'backup.valueModEnter' : 'backup.valueEnter');
  if (key === 'historyEnabled' || key === 'historyMaskInputs') {
    return t(value ? 'backup.valueOn' : 'backup.valueOff');
  }
  if (key.startsWith('preferredEffort')) {
    const localized = t(`effort.${value}`);
    return localized === `effort.${value}` ? String(value) : localized;
  }
  if (typeof value === 'number') return value.toLocaleString(numberLocale());
  return String(value);
}

function renderImportedSettings(settings) {
  const rows = document.createDocumentFragment();
  const entries = Object.entries(settings).filter(([key]) => key !== 'siteNotes');
  if (!entries.length) {
    const empty = document.createElement('p');
    empty.className = 'section-hint';
    empty.textContent = t('backup.noSettings');
    rows.append(empty);
  } else {
    for (const [key, value] of entries) {
      const row = document.createElement('div');
      const name = document.createElement('bdi');
      const settingValue = document.createElement('bdi');
      row.className = 'import-review-setting';
      name.textContent = importedSettingLabel(key);
      settingValue.textContent = importedSettingValue(key, value);
      row.append(name, settingValue);
      rows.append(row);
    }
  }
  importSettingChoices.replaceChildren(rows);
}

function appendReviewText(parent, text) {
  const value = String(text ?? '');
  if (value.length > 200) {
    const disclosure = document.createElement('details');
    const summary = document.createElement('summary');
    const full = document.createElement('bdi');
    summary.textContent = clipSnippet(value, 200);
    full.textContent = value;
    disclosure.append(summary, full);
    parent.append(disclosure);
    return;
  }
  const line = document.createElement('bdi');
  line.textContent = value;
  parent.append(line);
}

function appendReviewDisclosure(parent, label, value) {
  if (!value) return;
  const disclosure = document.createElement('details');
  const summary = document.createElement('summary');
  const content = document.createElement('pre');
  summary.textContent = label;
  content.textContent = value;
  disclosure.append(summary, content);
  parent.append(disclosure);
}

function describeImportedReplayPath(path) {
  const replayPath = normalizeReplayPath(path);
  if (!replayPath) return '';
  return replayPath.steps.map((step, index) => {
    const action = step.action.action === 'navigate'
      ? `${t('backup.replayNavigate')}: ${step.action.url}`
      : `${step.action.action} · ${step.target.role} · ${step.target.name}${step.target.href ? ` · ${step.target.href}` : ''}`;
    return `${index + 1}. ${step.before.url} → ${action} → ${step.after.url}`;
  }).join('\n');
}

function renderShortcutReviewDetails(parent, item, index, scheduleStates) {
  appendReviewText(parent, item.prompt);
  const scheduleDescription = document.createElement('bdi');
  scheduleDescription.textContent = describeSchedule(item.schedule);
  parent.append(scheduleDescription);
  if (item.title) {
    const title = document.createElement('bdi');
    title.textContent = t('backup.shortcutTitle', { title: item.title });
    parent.append(title);
  }
  const metadata = [];
  const budget = positiveTokenBudget(item.maxTokens);
  if (budget) metadata.push(t('sched.meta.tokens', { count: budget.toLocaleString(numberLocale()) }));
  if (item.closeTabsOnSuccess === true) metadata.push(t('sched.meta.closeTabs'));
  if (item.notifyOnChangeOnly === true) metadata.push(t('sched.notifyChanges'));
  if (item.saveOnComplete === true) metadata.push(t('sched.saveFile'));
  if (metadata.length) {
    const line = document.createElement('bdi');
    line.textContent = metadata.join(' · ');
    parent.append(line);
  }
  if (item.schedule) {
    const schedule = { ...item.schedule };
    delete schedule.lastRunKey;
    delete schedule.lastRunTimestamp;
    appendReviewDisclosure(parent, t('backup.scheduleDetails'), JSON.stringify(schedule, null, 2));
    const status = document.createElement('bdi');
    status.className = 'import-review-schedule-state';
    scheduleStates.push({ index, item, element: status });
    parent.append(status);
  }
  const replayPath = describeImportedReplayPath(item.replayPath);
  if (replayPath) appendReviewDisclosure(parent, t('backup.replayDetails'), replayPath);
  if (item.resultSchema) {
    appendReviewDisclosure(parent, t('backup.resultSchemaDetails'), JSON.stringify(item.resultSchema, null, 2));
  }
}

function renderImportChoices(group, items, idPrefix, labelForItem, renderDetails, selectedIndexes) {
  const rows = document.createDocumentFragment();
  const choices = items.map((item, index) => {
    const row = document.createElement('div');
    const checkbox = document.createElement('input');
    const label = document.createElement('label');
    const details = document.createElement('div');
    checkbox.id = `import-${idPrefix}-${index}`;
    checkbox.type = 'checkbox';
    checkbox.checked = selectedIndexes === undefined || selectedIndexes.includes(index);
    label.htmlFor = checkbox.id;
    label.textContent = labelForItem(item);
    label.className = 'import-review-label';
    details.className = 'import-review-choice-details';
    row.className = 'import-review-choice';
    renderDetails(details, item, index);
    row.append(checkbox, label, details);
    rows.append(row);
    return checkbox;
  });
  group.hidden = choices.length === 0;
  group.querySelector('.import-review-choices').replaceChildren(rows);
  return choices;
}

async function reviewSettingsImport(settings, shortcuts, siteNotes, options = {}) {
  const existing = siteNotes.length ? await readStoredSiteNotes() : [];
  const historyDeletions = await previewHistoryDeletions(settings);
  const scheduleStates = [];
  renderImportedSettings(settings);
  const reviewNotices = [
    options.siteNotesChanged ? t('backup.siteNotesChanged') : '',
    options.historyImpactChanged ? t('backup.historyImpactChanged') : '',
  ].filter(Boolean);
  importReviewStatus.hidden = reviewNotices.length === 0;
  importReviewStatus.textContent = reviewNotices.join('\n');
  importHistoryImpact.textContent = historyDeletions
    ? t('backup.historyDeleteImpact', { count: historyDeletions.toLocaleString(numberLocale()) })
    : t('backup.historyNoDeleteImpact');
  const impacts = [];
  if (settings.historyEnabled === false) impacts.push(t('backup.historyDisabledImpact'));
  if (settings.historyMaskInputs === false) impacts.push(t('backup.historyMaskDisabledImpact'));
  if (settings.execScope && isWiderScope(settings.execScope, execScope)) impacts.push(t('backup.scopeWidenedImpact'));
  importSettingsImpact.hidden = impacts.length === 0;
  importSettingsImpact.textContent = impacts.join('\n');
  const shortcutInputs = renderImportChoices(
    importShortcutChoices,
    shortcuts,
    'shortcut',
    (item) => withSlash(item.command),
    (parent, item, index) => renderShortcutReviewDetails(parent, item, index, scheduleStates),
    options.selectedShortcutIndexes,
  );
  const noteInputs = renderImportChoices(
    importSiteNoteChoices,
    siteNotes,
    'site-note',
    (item) => item.host,
    (parent, item) => appendReviewText(parent, item.note),
    options.selectedSiteNoteIndexes,
  );
  const selectedSiteNotes = () => siteNotes.filter((_, index) => noteInputs[index].checked);
  let scheduleReviewNow;
  const updateSchedules = () => {
    const now = new Date();
    scheduleReviewNow = now;
    const eligible = shortcuts.filter((item, index) =>
      shortcutInputs[index].checked && item.schedule?.enabled === true &&
      !isExpiredOnceSchedule(item.schedule, now)).length;
    importEnableSchedules.disabled = eligible === 0;
    if (importEnableSchedules.disabled) importEnableSchedules.checked = false;
    importEnableSchedules.parentElement.hidden = importEnableSchedules.disabled;
    importScheduleImpact.hidden = eligible === 0;
    importScheduleImpact.textContent = eligible
      ? importEnableSchedules.checked
        ? t('backup.schedulesEnabledImpact', { count: eligible.toLocaleString(numberLocale()) })
        : t('backup.schedulesDisabledImpact', { count: eligible.toLocaleString(numberLocale()) })
      : '';
    for (const { index, item, element } of scheduleStates) {
      element.hidden = !shortcutInputs[index].checked;
      element.textContent = item.schedule.enabled
        ? isExpiredOnceSchedule(item.schedule, now)
          ? t('backup.scheduleExpired')
          : importEnableSchedules.checked && shortcutInputs[index].checked
            ? t('backup.scheduleWillEnable')
            : t('backup.scheduleDefaultOff')
        : t('backup.scheduleFileOff');
    }
  };
  const updateSiteNotesSummary = () => {
    const selected = selectedSiteNotes();
    importSiteNotesSummary.hidden = selected.length === 0;
    importSiteNotesTargets.hidden = selected.length === 0;
    if (!selected.length) {
      importSiteNotesSummary.textContent = '';
      importSiteNotesTargets.textContent = '';
      return;
    }
    const merged = mergeSiteNotes(existing, selected);
    const replaced = countReplacedSiteNotes(existing, selected);
    const dropped = countDroppedSiteNotes(existing, merged);
    const key = dropped > 0 ? 'backup.siteNotesMergeDrop' : 'backup.siteNotesMerge';
    importSiteNotesSummary.textContent = t(key, { count: selected.length, existing: existing.length, replaced, dropped });
    const importedHosts = new Set(selected.map((item) => item.host));
    const mergedHosts = new Set(merged.map((item) => item.host));
    const replacedHosts = existing.filter((item) => importedHosts.has(item.host)).map((item) => item.host);
    const droppedHosts = existing.filter((item) => !mergedHosts.has(item.host)).map((item) => item.host);
    importSiteNotesTargets.textContent = [
      replacedHosts.length ? t('backup.siteNotesReplaceTargets', { hosts: replacedHosts.join(', ') }) : '',
      droppedHosts.length ? t('backup.siteNotesDropTargets', { hosts: droppedHosts.join(', ') }) : '',
    ].filter(Boolean).join('\n');
  };
  importEnableSchedules.checked = options.enableSchedules === true;
  updateSchedules();
  updateSiteNotesSummary();
  importEnableSchedules.onchange = updateSchedules;
  importShortcutChoices.onchange = updateSchedules;
  settingsImportReview.onsubmit = updateSchedules;
  importSiteNoteChoices.onchange = updateSiteNotesSummary;
  settingsImportReview.returnValue = '';
  settingsImportReview.showModal();
  await new Promise((resolve) => settingsImportReview.addEventListener('close', resolve, { once: true }));
  importEnableSchedules.onchange = null;
  importShortcutChoices.onchange = null;
  settingsImportReview.onsubmit = null;
  importSiteNoteChoices.onchange = null;
  if (settingsImportReview.returnValue !== 'import') return null;
  const selectedShortcutIndexes = shortcutInputs.flatMap((input, index) => input.checked ? [index] : []);
  const selectedSiteNoteIndexes = noteInputs.flatMap((input, index) => input.checked ? [index] : []);
  const selectedShortcuts = shortcuts.filter((_, index) => shortcutInputs[index].checked).map((item) => {
    if (!item.schedule) return item;
    return {
      ...item,
      schedule: {
        ...item.schedule,
        enabled: shouldEnableImportedSchedule(item.schedule, importEnableSchedules.checked, scheduleReviewNow),
      },
    };
  });
  return {
    historyDeletions,
    shortcuts: selectedShortcuts,
    siteNotes: selectedSiteNotes(),
    existingSiteNotes: existing,
    selectedShortcutIndexes,
    selectedSiteNoteIndexes,
    enableSchedules: importEnableSchedules.checked,
  };
}

async function handleImportSettingsFile() {
  const file = settingsImportInput.files?.[0];
  if (!file) return;
  btnImportSettings.disabled = true;
  try {
    const { settings: parsedSettings, shortcuts: fileShortcuts } = parseSettingsFile(await file.text());
    const baseSettings = { ...parsedSettings };
    const fileSiteNotes = baseSettings.siteNotes ?? [];
    delete baseSettings.siteNotes;
    let reviewOptions;
    let settings;
    let shortcuts;
    let added;
    let pruneError;
    while (true) {
      const reviewed = await reviewSettingsImport(baseSettings, fileShortcuts, fileSiteNotes, reviewOptions);
      if (!reviewed) return;
      settings = { ...baseSettings };
      if (reviewed.siteNotes.length) settings.siteNotes = reviewed.siteNotes;
      if (settings.execScope && isWiderScope(settings.execScope, execScope) && !globalThis.confirm(t(`scope.confirm.${settings.execScope}`))) {
        delete settings.execScope;
      }
      try {
        const result = await runHistoryStore.applyReviewedPrune(
          settings,
          reviewed.historyDeletions,
          () => saveSettingsImport(
            scheduler,
            settings,
            reviewed.shortcuts,
            {
              ...(reviewed.siteNotes.length ? { expectedSiteNotes: reviewed.existingSiteNotes } : {}),
              scheduleReview: {
                sourceShortcuts: fileShortcuts,
                selectedIndexes: reviewed.selectedShortcutIndexes,
                enableSchedules: reviewed.enableSchedules,
              },
            },
          ),
        );
        if (result.reviewRequired) {
          reviewOptions = {
            selectedShortcutIndexes: reviewed.selectedShortcutIndexes,
            selectedSiteNoteIndexes: reviewed.selectedSiteNoteIndexes,
            enableSchedules: reviewed.enableSchedules,
            siteNotesChanged: reviewOptions?.siteNotesChanged === true,
            historyImpactChanged: true,
          };
          continue;
        }
        added = result.result;
        shortcuts = reviewed.shortcuts;
        pruneError = result.pruneError;
        break;
      } catch (err) {
        if (err instanceof ScheduleImportReviewStaleError) {
          reviewOptions = {
            selectedShortcutIndexes: reviewed.selectedShortcutIndexes,
            selectedSiteNoteIndexes: reviewed.selectedSiteNoteIndexes,
            enableSchedules: reviewed.enableSchedules,
            siteNotesChanged: reviewOptions?.siteNotesChanged === true,
            historyImpactChanged: reviewOptions?.historyImpactChanged === true,
          };
          continue;
        }
        if (!(err instanceof SettingsImportReviewStaleError)) throw err;
        reviewOptions = {
          selectedShortcutIndexes: reviewed.selectedShortcutIndexes,
          selectedSiteNoteIndexes: reviewed.selectedSiteNoteIndexes,
          enableSchedules: reviewed.enableSchedules,
          siteNotesChanged: true,
          historyImpactChanged: reviewOptions?.historyImpactChanged === true,
        };
      }
    }
    const renamed = added.filter((item, index) => item.command !== withSlash(shortcuts[index].command)).length;
    const armed = added.filter((item) => item.schedule?.enabled).length;
    const parts = [t('backup.imported', { settings: Object.keys(settings).length, shortcuts: shortcuts.length })];
    if (renamed) parts.push(t('backup.renamed', { count: renamed }));
    if (pruneError) parts.push(t('backup.importPruneFailed', { message: pruneError.message }));
    if (armed) parts.push(t('backup.armed', { count: armed }));
    try {
      await applyImportedSettings(settings);
      await renderShortcutsList();
    } catch (err) {
      parts.push(t('backup.importRefreshFailed', { message: err.message }));
    }
    showSettingsTransferMessage(parts.join(' '));
  } catch (err) {
    showSettingsTransferMessage(t('backup.importFailed', { message: err.message }), true);
  } finally {
    settingsImportInput.value = '';
    btnImportSettings.disabled = false;
    if (!settingsDrawer.classList.contains('hidden')) focusFirstAvailable(btnImportSettings);
  }
}

function setupPromptListeners() {
  promptInput.addEventListener('input', handlePromptInput);
  promptInput.addEventListener('keydown', handlePromptKeydown);
  promptInput.addEventListener('blur', () => {
    if (slashCurrentQuery) hideSlashPopup();
  });
  const handleSelectionChange = () => {
    if (slashCurrentQuery && document.activeElement === promptInput
      && slashCurrentQuery !== slashQuery(promptInput.value, promptInput.selectionStart)) {
      hideSlashPopup();
    }
  };
  promptInput.addEventListener('selectionchange', handleSelectionChange);
  document.addEventListener('selectionchange', handleSelectionChange);
  promptInput.addEventListener('paste', handlePromptPaste);
  promptInput.addEventListener('focus', () => {
    if (slashFillOpen) hideSlashPopup();
    if (promptInput.value.trim().length > 0) maybePrepareSession();
  });

  if (btnPause) btnPause.onclick = pauseCurrentExecution;
  if (btnResume) btnResume.onclick = resumeCurrentExecution;
  btnSend.onclick = () => handleUserSubmit();
  btnStop.onclick = stopCurrentExecution;
  btnNewChat.onclick = startNewChat;
  btnOpenHistory.onclick = (event) => historyView.open({ trigger: event.currentTarget });
  btnBannerRetry.onclick = retryConnection;
  btnBannerSettings.onclick = (event) => openSettingsDrawer({ trigger: event.currentTarget });

  if (composerModelSelect) composerModelSelect.onchange = handleModelChange;
  if (composerEffortSelect) composerEffortSelect.onchange = handleEffortChange;
  if (composerScopeSelect) composerScopeSelect.onchange = handleScopeChange;

  document.querySelectorAll('.suggestion').forEach((chip) => {
    chip.onclick = () => handleUserSubmit(chip.getAttribute('data-prompt'));
  });

  document.addEventListener('click', (e) => {
    if (!slashPopup.contains(e.target) && e.target !== promptInput) {
      hideSlashPopup();
    }
  });
}

function isValidBridgePort(port) {
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

function setDrawerPortError(invalid) {
  drawerPortInput.setAttribute('aria-invalid', String(invalid));
  drawerPortError.classList.toggle('hidden', !invalid);
}

function setupSettingsDrawerListeners() {
  btnOpenSettings.onclick = (event) => openSettingsDrawer({ trigger: event.currentTarget });
  btnCloseSettings.onclick = closeSettingsDrawer;
  drawerBackendSelect.onchange = async () => {
    applyAgentBackendPreference(drawerBackendSelect.value);
    await chrome.storage.local.set({ agentBackend: agentBackendPreference });
  };
  settingsDrawer.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeSettingsDrawer();
    trapTabFocus(settingsDrawer, e);
  });

  if (btnSaveDrawerPort) {
    drawerPortInput.addEventListener('input', () => setDrawerPortError(false));
    btnSaveDrawerPort.onclick = async () => {
      const p = Number(drawerPortInput.value);
      if (!isValidBridgePort(p)) {
        setDrawerPortError(true);
        drawerPortInput.focus();
        return;
      }
      setDrawerPortError(false);
      await chrome.storage.local.set({ bridgePort: p });
    };
  }

  btnSaveDrawerToken.onclick = async () => {
    const token = drawerTokenInput.value.trim();
    if (token) await chrome.storage.local.set({ bridgeToken: token });
  };
  btnRunDiagnostics.onclick = () => runDiagnostics(false);
  btnRunDiagnosticsForce.onclick = () => runDiagnostics(true);

  if (drawerVisionToggle) {
    drawerVisionToggle.onchange = async () => {
      await chrome.storage.local.set({ visionEnabled: drawerVisionToggle.checked });
    };
  }
  if (drawerModelScreenToggle) {
    drawerModelScreenToggle.onchange = async () => {
      preparedStandby = false;
      await chrome.storage.local.set({ modelScreenEnabled: drawerModelScreenToggle.checked });
    };
  }
  if (drawerPreviewPlanToggle) {
    drawerPreviewPlanToggle.onchange = async () => {
      const enabled = drawerPreviewPlanToggle.checked;
      drawerPreviewPlanToggle.disabled = true;
      const previous = previewPlanBeforeRun;
      previewPlanBeforeRun = enabled;
      try {
        await chrome.storage.local.set({ previewPlanBeforeRun: enabled });
      } catch {
        previewPlanBeforeRun = previous;
        drawerPreviewPlanToggle.checked = previous;
      } finally {
        drawerPreviewPlanToggle.disabled = false;
      }
    };
  }
  if (drawerConfirmRiskyActionsToggle) {
    drawerConfirmRiskyActionsToggle.onchange = async () => {
      const enabled = drawerConfirmRiskyActionsToggle.checked;
      drawerConfirmRiskyActionsToggle.disabled = true;
      const previous = confirmRiskyActions;
      confirmRiskyActions = enabled;
      renderConfirmRiskyActionsUI();
      try {
        await scheduler.setConfirmRiskyActions(enabled);
      } catch (error) {
        confirmRiskyActions = previous;
        renderConfirmRiskyActionsUI();
        throw error;
      } finally {
        drawerConfirmRiskyActionsToggle.disabled = false;
      }
      if (!enabled) await renderShortcutsList();
    };
  }
  if (drawerMaxStepsInput) {
    drawerMaxStepsInput.addEventListener('change', async () => {
      const val = parseInt(drawerMaxStepsInput.value, 10);
      if (val > 0) {
        await chrome.storage.local.set({ interactiveMaxSteps: val });
      } else {
        await chrome.storage.local.remove('interactiveMaxSteps');
        drawerMaxStepsInput.value = '';
      }
    });
  }
  if (drawerMaxMinutesInput) {
    drawerMaxMinutesInput.addEventListener('change', async () => {
      const val = parseInt(drawerMaxMinutesInput.value, 10);
      if (val > 0) {
        await chrome.storage.local.set({ interactiveMaxMinutes: val });
      } else {
        await chrome.storage.local.remove('interactiveMaxMinutes');
        drawerMaxMinutesInput.value = '';
      }
    });
  }
  if (drawerMaxTokensInput) {
    drawerMaxTokensInput.addEventListener('change', async () => {
      const val = positiveTokenBudget(drawerMaxTokensInput.value);
      if (val) {
        await chrome.storage.local.set({ interactiveMaxTokens: val });
        drawerMaxTokensInput.value = String(val);
      } else {
        await chrome.storage.local.remove('interactiveMaxTokens');
        drawerMaxTokensInput.value = '';
      }
    });
  }
  if (drawerUserInstructions) {
    drawerUserInstructions.addEventListener('input', async () => {
      userInstructions = drawerUserInstructions.value;
      renderUserInstructionsCount();
      preparedStandby = false;
      await chrome.storage.local.set({ userInstructions });
      if (promptInput.value.trim().length > 0) maybePrepareSession();
    });
  }
  if (drawerUserInstructionsScheduled) {
    drawerUserInstructionsScheduled.onchange = async () => {
      applyUserInstructionsToScheduled = drawerUserInstructionsScheduled.checked;
      await chrome.storage.local.set({ applyUserInstructionsToScheduled });
    };
  }


  drawerHistoryToggle.onchange = async () => {
    const nextEnabled = drawerHistoryToggle.checked;
    const observedSeqBeforeSave = historyEnabledTracker.observedSeq;
    try {
      await chrome.storage.local.set({ historyEnabled: nextEnabled });
    } catch {
      try {
        const observedSeqBeforeGet = historyEnabledTracker.observedSeq;
        const stored = await chrome.storage.local.get(['historyEnabled']);
        drawerHistoryToggle.checked = historyEnabledTracker.resolveAfterFailedSave({
          sinceSeq: observedSeqBeforeGet,
          fetchedEnabled: normalizeHistorySettings(stored).enabled,
          fallbackEnabled: !nextEnabled,
        });
        if (historyEnabledTracker.observedSeq === observedSeqBeforeGet) {
          historyEnabledTracker.observe(drawerHistoryToggle.checked);
        }
      } catch {
        drawerHistoryToggle.checked = historyEnabledTracker.resolveAfterFailedSave({
          sinceSeq: observedSeqBeforeSave,
          fallbackEnabled: !nextEnabled,
        });
      }
    }
  };
  drawerHistoryMaskToggle.onchange = async () => {
    await chrome.storage.local.set({ historyMaskInputs: drawerHistoryMaskToggle.checked });
  };
  drawerLocaleSelect.onchange = async () => {
    const uiLocale = normalizeLocalePreference(drawerLocaleSelect.value);
    setUiLocalePreference(uiLocale);
    await chrome.storage.local.set({ uiLocale });
  };
  drawerSendKey.onchange = async () => {
    applySendKey(radioValue('sendKey'));
    await chrome.storage.local.set({ sendKey });
  };
  drawerThemeSelect.onchange = async () => {
    applyUiTheme(drawerThemeSelect.value);
    await chrome.storage.local.set({ uiTheme: uiThemePreference });
  };
  drawerScheduledNotificationsToggle.onchange = async () => {
    await chrome.storage.local.set({ scheduledNotificationsEnabled: drawerScheduledNotificationsToggle.checked });
  };
  drawerInteractiveNotificationsToggle.onchange = async () => {
    interactiveNotificationsEnabled = drawerInteractiveNotificationsToggle.checked;
    await chrome.storage.local.set({ interactiveNotificationsEnabled });
  };
  const applyHistoryLimit = async () => {
    await runHistoryStore.prune().catch(() => {});
    await refreshHistorySummary();
  };
  bindHistoryLimitInput(drawerHistoryMaxEntriesInput, 'historyMaxEntries', applyHistoryLimit);
  bindHistoryLimitInput(drawerHistoryMaxDaysInput, 'historyMaxDays', applyHistoryLimit);
  btnClearHistorySettings.onclick = async () => {
    if (!(await historyView.clearAll())) return;
    await refreshHistorySummary();
    btnClearHistorySettings.textContent = t('settings.historyCleared');
    setTimeout(() => {
      btnClearHistorySettings.textContent = t('common.clearAll');
    }, 1500);
  };

  schedType.addEventListener('change', toggleSchedFields);
  schedWatchField.addEventListener('change', toggleSchedFields);
  schedSaveFile?.addEventListener('change', syncSaveFileFirstUseHint);
  btnCreateShortcut.onclick = handleCreateShortcut;
  if (btnCancelShortcut) btnCancelShortcut.onclick = resetShortcutForm;
  btnExportSettings.onclick = handleExportSettings;
  btnImportSettings.onclick = () => settingsImportInput.click();
  settingsImportInput.onchange = handleImportSettingsFile;
}

function setupBackgroundCommunication() {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || settingsDrawer.classList.contains('hidden')) return;
    if (HISTORY_INDEX_KEY in changes || HISTORY_SETTING_KEYS.some((key) => key in changes)) {
      refreshHistorySummary();
    }
  });
  function connectBackgroundPort() {
    if (!chrome.runtime?.connect) return;
    try {
      const portName = boundTabId ? `agy-sidepanel-${boundTabId}` : 'agy-sidepanel';
      bgPort = chrome.runtime.connect({ name: portName });
      cdpController.onSessionChange = (tabId, attached) => {
        try {
          bgPort?.postMessage({
            type: attached ? 'PANEL_DEBUGGER_ATTACHED' : 'PANEL_DEBUGGER_DETACHED',
            tabId,
          });
        } catch {}
      };
      if (cdpController.session) cdpController.onSessionChange(cdpController.session.tabId, true);
      bgPort.onMessage.addListener((message) => {
        if (message?.type === 'FOCUS_PROMPT') promptInput.focus();
        if (message?.type === 'FILL_CONTEXT_GOAL') fillContextGoal(message);
        if (message?.type === 'TRIGGER_SCHEDULED_RUN' && message.shortcut) {
          const tracked = announceScheduledRun(message.shortcut);
          scheduledRunner.run(message.shortcut, (resp) => {
            scheduledRunTracker.respond(message.shortcut, resp, tracked);
          }, boundTabId || currentTab?.id);
        }
        if (message?.type === 'SCHEDULED_RUN_REFUSAL_ACK') {
          scheduledRunTracker.acknowledgeRefusal(message);
        }
        if (message?.type === 'SCHEDULED_RUN_REFUSAL_FAILED') {
          scheduledRunTracker.retryRefusal(message);
        }
        if (message?.type === 'OPEN_SCHEDULED_HISTORY') openScheduledHistory(message);
        if (message?.type === 'OPEN_SCHEDULED_WATCH') {
          if (historyView.isOpen()) historyView.close();
          openSettingsDrawer({ watchResult: message.watchResult });
        }
      });
      bgPort.onDisconnect.addListener(() => {
        bgPort = null;
        setTimeout(connectBackgroundPort, 1000);
      });
      scheduledRunTracker.syncOnConnect(bgPort);
      try {
        bgPort.postMessage({ type: 'SCHEDULED_HISTORY_READY' });
      } catch {}
    } catch {
      bgPort = null;
    }
  }
  connectBackgroundPort();
  window.addEventListener('pagehide', () => {
    const session = cdpController.session;
    if (session) chrome.debugger.detach(session.target).catch(() => {});
  });

  setInterval(() => {
    chrome.runtime.sendMessage({ type: 'CHECK_SCHEDULES_NOW' }).catch(() => {});
  }, 30000);
}

function announcePanel() {
  bridgeClient.announcePanel({
    tabId: boundTabId || currentTab?.id || null,
    active: typeof document === 'undefined' || document.visibilityState !== 'hidden',
  });
}

function appendMcpNotice(text) {
  if (welcomeHero) welcomeHero.classList.add('hidden');
  const div = document.createElement('div');
  div.className = 'mcp-notice';
  div.textContent = secretVault.redact(text);
  messageStream.appendChild(div);
  scrollChatToBottom();
}

function tryMcpLock() {
  if (activeSubmit || runActive || currentAgentLoop?.isRunning) return null;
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
      cdpController.secretVault = secretVault;
    }
    const outcome = await handleMcpPanelRequest(msg, {
      notify: appendMcpNotice,
      getShortcuts: () => scheduler.getShortcuts(),
      redact: (value) => secretVault.redact(value),
      getRunStatus: () => mcpRuns.getStatus(currentAgentLoop),
      cancelRun: (runId) => mcpRuns.cancel(runId),
      listHistory: async () => secretVault.redact(await runHistoryStore.list()),
      getThread: async (id) => secretVault.redact(await runHistoryStore.get(id)),
      tryLock: tryMcpLock,
      observeTab: async () => {
        await refreshActiveTab();
        if (!currentTab?.id) return null;
        return secretVault.redact(await cdpController.takeSnapshot(currentTab.id));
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
    bridgeClient.replyMcp({ id: msg.id, ...(control ? outcome : secretVault.redact(outcome)) }, socket);
  } catch (error) {
    if (run) mcpRuns.complete(run, false);
    bridgeClient.replyMcp({ id: msg.id, ok: false, error: secretVault.redact(error?.message || t('run.failed')) }, socket);
  } finally {
    if (run) mcpRuns.release(run);
    release?.();
  }
}

function setupTabListeners() {
  chrome.tabs.onActivated.addListener((activeInfo) => {
    if (!boundTabId || activeInfo.tabId === boundTabId) {
      refreshActiveTab().finally(announcePanel);
    }
  });
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.url) hideExtractSaveToolOnTabChange(tabId);
    const watched = headerTabId({
      running: Boolean(currentAgentLoop?.isRunning && currentAgentLoop.targetTabId),
      targetTabId: currentAgentLoop?.targetTabId,
      activeTabId: selectedTargetTabId || boundTabId || currentTab?.id,
    });
    if ((changeInfo.status === 'complete' || changeInfo.url || changeInfo.title || changeInfo.favIconUrl) && watched && tabId === watched) {
      refreshActiveTab();
    }
  });
}

function setupEventListeners() {
  setupPromptListeners();
  setupSettingsDrawerListeners();
  setupTabListeners();
  chatViewport.addEventListener('scroll', () => {
    chatFollowingBottom = isNearChatBottom(chatViewport);
    syncChatJumpButton();
  }, { passive: true });
  messageStream.addEventListener('focusout', releaseChatFocusHold);
  btnJumpToBottom?.addEventListener('focusout', releaseChatFocusHold);
  chatViewport.addEventListener('keydown', (event) => {
    if (event.key !== 'End' || !focusInMessageStream()) return;
    event.preventDefault();
    scrollChatToBottom(true);
    promptInput.focus();
  });
  btnJumpToBottom?.addEventListener('click', jumpChatToLatest);
  tabContextPill.addEventListener('click', () => openTabPicker());
  btnResetTargetTab.addEventListener('click', () => {
    selectedTargetTabId = null;
    closeTabPicker();
    refreshActiveTab();
    tabContextPill.focus();
  });
  document.addEventListener('click', (event) => {
    if (!tabPicker.contains(event.target) && !tabContextPill.contains(event.target)) closeTabPicker();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !tabPicker.classList.contains('hidden')) {
      event.preventDefault();
      closeTabPicker();
      tabContextPill.focus();
    }
  });
  document.addEventListener('visibilitychange', announcePanel);
}

init();
