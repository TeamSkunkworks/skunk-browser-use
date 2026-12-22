import { BridgeClient } from './connection/bridge-client.js';
import { createConnectionController } from './connection/sidepanel-connection.js';
import { CdpController } from './agent/cdp/cdp-controller.js';
import { SchedulerManager } from './schedule/scheduler.js';
import { HISTORY_INDEX_KEY, HISTORY_SETTING_KEYS, RunHistoryStore, createHistoryEnabledTracker, normalizeHistorySettings } from './history/run-history.js';
import { createHistoryView } from './history/history-view.js';
import { isNearChatBottom } from './ui/chat-scroll.js';
import { createLateRunUsageRouter } from './ui/late-run-usage.js';
import { revokeGifUrlsUnder } from './ui/gif-object-url.js';
import { createSubmitGate } from './ui/submit-gate.js';
import { slashQuery } from './ui/slash-query.js';
import { headerTabId } from './ui/header-tab.js';
import { createScheduledRunPortTracker, createScheduledRunner } from './schedule/scheduled-runner.js';
import { watchTextExpression } from './schedule/scheduled-watch.js';
import { icon } from './ui/ui-icons.js';
import { normalizeExecScope } from './shared/exec-scope.js';
import { applyTranslations, normalizeLocalePreference, onLocaleChange, setLocale, t } from './shared/i18n.js';
import { createMcpRunController } from './mcp/mcp-panel.js';
import { createSettingsTransferUi } from './settings/settings-transfer-ui.js';
import { createSidepanelMcp, getFocusedMcpTabId } from './mcp/sidepanel-mcp.js';
import { createSecretVault } from './settings/secret-values.js';
import { createSiteNoteSettings } from './settings/site-note-settings.js';
import { createRiskyHostSettings } from './settings/risky-host-settings.js';
import { createSecretSettings, loadSecretEntries } from './settings/secret-settings.js';
import { resolveConfirmRiskyActions } from './agent/risky-actions.js';
import { RISKY_HOST_RULES_KEY } from './settings/risky-host-rules.js';
import { AGENT_MODEL_SETTING_KEYS, agentCliName, normalizeAgentBackend } from './shared/agent-backend.js';
import { subscribeStorageChanges } from './shared/storage-hub.js';
import { createSidepanelState, newConversationId } from './ui/sidepanel-state.js';
import { createTabPickerController } from './ui/tab-picker.js';
import { createTurnRenderer } from './ui/turn-renderer.js';
import { createSlashBatchController } from './ui/slash-batch-controller.js';
import { createRunController } from './ui/run-controller.js';
import { createSettingsController } from './settings/settings-controller.js';

const state = createSidepanelState();

const dom = {
  globalStatusDot: document.getElementById('globalStatusDot'),
  btnNewChat: document.getElementById('btnNewChat'),
  btnOpenHistory: document.getElementById('btnOpenHistory'),
  btnOpenSettings: document.getElementById('btnOpenSettings'),
  chatViewport: document.getElementById('chatViewport'),
  btnJumpToBottom: document.getElementById('btnJumpToBottom'),
  welcomeHero: document.getElementById('welcomeHero'),
  messageStream: document.getElementById('messageStream'),
  connectionBanner: document.getElementById('connectionBanner'),
  connectionBannerIcon: document.getElementById('connectionBannerIcon'),
  connectionBannerTitle: document.getElementById('connectionBannerTitle'),
  connectionBannerText: document.getElementById('connectionBannerText'),
  connectionBannerMeta: document.getElementById('connectionBannerMeta'),
  btnBannerRetry: document.getElementById('btnBannerRetry'),
  btnBannerSettings: document.getElementById('btnBannerSettings'),
  slashPopup: document.getElementById('slashPopup'),
  slashPopupList: document.getElementById('slashPopupList'),
  slashPopupLabel: document.getElementById('slashPopupLabel'),
  slashPopupHints: document.getElementById('slashPopupHints'),
  slashPopupStatus: document.getElementById('slashPopupStatus'),
  promptCombobox: document.getElementById('promptCombobox'),
  promptInput: document.getElementById('promptInput'),
  attachmentStrip: document.getElementById('attachmentStrip'),
  attachmentHint: document.getElementById('attachmentHint'),
  btnAttachImage: document.getElementById('btnAttachImage'),
  promptImageInput: document.getElementById('promptImageInput'),
  allowedHostsRow: document.getElementById('allowedHostsRow'),
  allowedHostsInput: document.getElementById('allowedHostsInput'),
  dockNoteText: document.getElementById('dockNoteText'),
  tabContextPill: document.getElementById('tabContextPill'),
  tabPicker: document.getElementById('tabPicker'),
  tabPickerList: document.getElementById('tabPickerList'),
  tabPickerStatus: document.getElementById('tabPickerStatus'),
  btnResetTargetTab: document.getElementById('btnResetTargetTab'),
  contextIcon: document.getElementById('contextIcon'),
  contextHost: document.getElementById('contextHost'),
  composerModelSelect: document.getElementById('composerModelSelect'),
  composerEffortSelect: document.getElementById('composerEffortSelect'),
  modelCatalogHint: document.getElementById('modelCatalogHint'),
  composerScopeSelect: document.getElementById('composerScopeSelect'),
  composerScopeChip: document.getElementById('composerScopeChip'),
  btnPause: document.getElementById('btnPause'),
  btnResume: document.getElementById('btnResume'),
  btnSend: document.getElementById('btnSend'),
  btnSteer: document.getElementById('btnSteer'),
  submitQueuePanel: document.getElementById('submitQueuePanel'),
  submitQueueStatus: document.getElementById('submitQueueStatus'),
  submitQueueList: document.getElementById('submitQueueList'),
  btnStop: document.getElementById('btnStop'),
  settingsDrawer: document.getElementById('settingsDrawer'),
  drawerLocaleSelect: document.getElementById('drawerLocaleSelect'),
  drawerSendKey: document.getElementById('drawerSendKey'),
  drawerThemeSelect: document.getElementById('drawerThemeSelect'),
  btnCloseSettings: document.getElementById('btnCloseSettings'),
  bridgeDot: document.getElementById('bridgeDot'),
  bridgeAddrText: document.getElementById('bridgeAddrText'),
  agyDot: document.getElementById('agyDot'),
  agyDrawerBadge: document.getElementById('agyDrawerBadge'),
  drawerBackendSelect: document.getElementById('drawerBackendSelect'),
  grokBackendHint: document.getElementById('grokBackendHint'),
  drawerCliLabel: document.getElementById('drawerCliLabel'),
  drawerPortInput: document.getElementById('drawerPortInput'),
  drawerPortError: document.getElementById('drawerPortError'),
  btnSaveDrawerPort: document.getElementById('btnSaveDrawerPort'),
  drawerTokenInput: document.getElementById('drawerTokenInput'),
  btnSaveDrawerToken: document.getElementById('btnSaveDrawerToken'),
  btnChooseBridgeTokenFile: document.getElementById('btnChooseBridgeTokenFile'),
  bridgeTokenFileError: document.getElementById('bridgeTokenFileError'),
  btnRunDiagnostics: document.getElementById('btnRunDiagnostics'),
  btnRunDiagnosticsForce: document.getElementById('btnRunDiagnosticsForce'),
  diagResult: document.getElementById('diagResult'),
  diagTableBody: document.getElementById('diagTableBody'),
  advancedConnection: document.getElementById('advancedConnection'),
  drawerVisionToggle: document.getElementById('drawerVisionToggle'),
  drawerModelScreenToggle: document.getElementById('drawerModelScreenToggle'),
  drawerModelScreenHint: document.getElementById('drawerModelScreenHint'),
  drawerConfirmRiskyActionsToggle: document.getElementById('drawerConfirmRiskyActionsToggle'),
  drawerPreviewPlanToggle: document.getElementById('drawerPreviewPlanToggle'),
  drawerMaxStepsInput: document.getElementById('drawerMaxStepsInput'),
  drawerMaxMinutesInput: document.getElementById('drawerMaxMinutesInput'),
  drawerMaxTokensInput: document.getElementById('drawerMaxTokensInput'),
  drawerUserInstructions: document.getElementById('drawerUserInstructions'),
  drawerUserInstructionsCount: document.getElementById('drawerUserInstructionsCount'),
  drawerUserInstructionsNotice: document.getElementById('drawerUserInstructionsNotice'),
  drawerUserInstructionsScheduled: document.getElementById('drawerUserInstructionsScheduled'),
  drawerScheduledNotificationsToggle: document.getElementById('drawerScheduledNotificationsToggle'),
  drawerInteractiveNotificationsToggle: document.getElementById('drawerInteractiveNotificationsToggle'),
  drawerHistoryToggle: document.getElementById('drawerHistoryToggle'),
  drawerHistoryMaskToggle: document.getElementById('drawerHistoryMaskToggle'),
  drawerHistoryMaxEntriesInput: document.getElementById('drawerHistoryMaxEntriesInput'),
  drawerHistoryMaxDaysInput: document.getElementById('drawerHistoryMaxDaysInput'),
  btnClearHistorySettings: document.getElementById('btnClearHistorySettings'),
  historySummary: document.getElementById('historySummary'),
  historyDrawer: document.getElementById('historyDrawer'),
  btnCloseHistory: document.getElementById('btnCloseHistory'),
  historyTitle: document.getElementById('historyTitle'),
  btnClearHistory: document.getElementById('btnClearHistory'),
  historySearch: document.getElementById('historySearch'),
  historyOpenNotice: document.getElementById('historyOpenNotice'),
  historyListView: document.getElementById('historyListView'),
  historyList: document.getElementById('historyList'),
  historyDetailView: document.getElementById('historyDetailView'),
  historyOutcomeFilter: document.getElementById('historyOutcomeFilter'),
  historyPeriodFilter: document.getElementById('historyPeriodFilter'),
  historyDateRange: document.getElementById('historyDateRange'),
  historyDateFrom: document.getElementById('historyDateFrom'),
  historyDateTo: document.getElementById('historyDateTo'),
  historyDateError: document.getElementById('historyDateError'),
  savedShortcutsList: document.getElementById('savedShortcutsList'),
  secretList: document.getElementById('secretList'),
  secretName: document.getElementById('secretName'),
  secretValue: document.getElementById('secretValue'),
  secretDomains: document.getElementById('secretDomains'),
  secretFormError: document.getElementById('secretFormError'),
  btnSaveSecret: document.getElementById('btnSaveSecret'),
  btnCancelSecret: document.getElementById('btnCancelSecret'),
  siteNoteList: document.getElementById('siteNoteList'),
  siteNoteHost: document.getElementById('siteNoteHost'),
  siteNoteText: document.getElementById('siteNoteText'),
  siteNoteCount: document.getElementById('siteNoteCount'),
  siteNoteFormError: document.getElementById('siteNoteFormError'),
  btnSaveSiteNote: document.getElementById('btnSaveSiteNote'),
  btnCancelSiteNote: document.getElementById('btnCancelSiteNote'),
  riskyHostList: document.getElementById('riskyHostList'),
  riskyHostInput: document.getElementById('riskyHostInput'),
  riskyHostMode: document.getElementById('riskyHostMode'),
  riskyHostSubdomains: document.getElementById('riskyHostSubdomains'),
  riskyHostFormError: document.getElementById('riskyHostFormError'),
  btnSaveRiskyHost: document.getElementById('btnSaveRiskyHost'),
  btnClearRiskyHost: document.getElementById('btnClearRiskyHost'),
  schedFormTitle: document.getElementById('schedFormTitle'),
  schedCmd: document.getElementById('schedCmd'),
  schedTitle: document.getElementById('schedTitle'),
  schedPrompt: document.getElementById('schedPrompt'),
  schedResultSchema: document.getElementById('schedResultSchema'),
  schedType: document.getElementById('schedType'),
  schedTimeField: document.getElementById('schedTimeField'),
  schedTime: document.getElementById('schedTime'),
  schedMaxTokensField: document.getElementById('schedMaxTokensField'),
  schedMaxTokens: document.getElementById('schedMaxTokens'),
  schedCloseTabsField: document.getElementById('schedCloseTabsField'),
  schedCloseTabs: document.getElementById('schedCloseTabs'),
  schedNotifyChangesField: document.getElementById('schedNotifyChangesField'),
  schedNotifyChanges: document.getElementById('schedNotifyChanges'),
  schedSaveFileField: document.getElementById('schedSaveFileField'),
  schedSaveFile: document.getElementById('schedSaveFile'),
  schedSaveFileFirstUseHint: document.getElementById('schedSaveFileFirstUseHint'),
  schedAllowRiskyField: document.getElementById('schedAllowRiskyField'),
  schedAllowRisky: document.getElementById('schedAllowRisky'),
  schedDayOfWeekField: document.getElementById('schedDayOfWeekField'),
  schedDayOfMonthField: document.getElementById('schedDayOfMonthField'),
  schedDayOfMonth: document.getElementById('schedDayOfMonth'),
  schedDateField: document.getElementById('schedDateField'),
  schedDate: document.getElementById('schedDate'),
  schedIntervalField: document.getElementById('schedIntervalField'),
  schedIntervalHours: document.getElementById('schedIntervalHours'),
  schedWindowField: document.getElementById('schedWindowField'),
  schedWindowStart: document.getElementById('schedWindowStart'),
  schedWindowEnd: document.getElementById('schedWindowEnd'),
  schedWatchField: document.getElementById('schedWatchField'),
  schedWatchUrl: document.getElementById('schedWatchUrl'),
  schedWatchPhrase: document.getElementById('schedWatchPhrase'),
  schedWatchSelector: document.getElementById('schedWatchSelector'),
  schedWatchCondition: document.getElementById('schedWatchCondition'),
  schedWatchThresholdField: document.getElementById('schedWatchThresholdField'),
  schedWatchThreshold: document.getElementById('schedWatchThreshold'),
  schedWatchInterval: document.getElementById('schedWatchInterval'),
  schedTokenHint: document.getElementById('schedTokenHint'),
  schedFormError: document.getElementById('schedFormError'),
  btnCancelShortcut: document.getElementById('btnCancelShortcut'),
  btnCreateShortcut: document.getElementById('btnCreateShortcut'),
  btnExportSettings: document.getElementById('btnExportSettings'),
  btnImportSettings: document.getElementById('btnImportSettings'),
  settingsImportInput: document.getElementById('settingsImportInput'),
  settingsTransferError: document.getElementById('settingsTransferError'),
  settingsTransferStatus: document.getElementById('settingsTransferStatus'),
  settingsImportReview: document.getElementById('settingsImportReview'),
  importShortcutChoices: document.getElementById('importShortcutChoices'),
  importSiteNoteChoices: document.getElementById('importSiteNoteChoices'),
  importSiteNotesSummary: document.getElementById('importSiteNotesSummary'),
  importSettingChoices: document.getElementById('importSettingChoices'),
  importHistoryImpact: document.getElementById('importHistoryImpact'),
  importSettingsImpact: document.getElementById('importSettingsImpact'),
  importScheduleImpact: document.getElementById('importScheduleImpact'),
  importReviewStatus: document.getElementById('importReviewStatus'),
  importSiteNotesTargets: document.getElementById('importSiteNotesTargets'),
  importEnableSchedules: document.getElementById('importEnableSchedules'),
};

if (dom.messageStream && typeof MutationObserver === 'function') {
  new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.removedNodes) revokeGifUrlsUnder(node);
    }
  }).observe(dom.messageStream, { childList: true, subtree: true });
}

const queryTabId = typeof location !== 'undefined' && location.search ? Number(new URLSearchParams(location.search).get('tabId')) : null;
const boundTabId = Number.isInteger(queryTabId) && queryTabId > 0 ? queryTabId : null;
const isMac = /^Mac/i.test(navigator.userAgentData?.platform || navigator.platform);
const cdpController = new CdpController();
const scheduler = new SchedulerManager();
const bridgeClient = new BridgeClient({ statusTimeoutMs: 22000 });
const runHistoryStore = new RunHistoryStore();
const submitGate = createSubmitGate();
const lateRunUsage = createLateRunUsageRouter({ activeRun: () => state.currentAgentLoop });

const api = {};

const services = {
  historyEnabledTracker: createHistoryEnabledTracker(),
  reducedMotion: window.matchMedia('(prefers-reduced-motion: reduce)'),
  STEP_SHOT_LIMIT: 8,
  stepShots: new Map(),
  turnsByLogs: new WeakMap(),
  grokBackendOption: dom.drawerBackendSelect.querySelector('option[value="grok"]'),
  agentModelSettings: {},
  cdpController,
  scheduler,
  bridgeClient,
  lateRunUsage,
  boundTabId,
  submitGate,
  readContinuations: new Map(),
  submitQueue: [],
  runHistoryStore,
  isMac,
  modifiedEnterLabel: isMac ? 'Cmd+Enter' : 'Ctrl+Enter',
  themeQuery: globalThis.matchMedia?.('(prefers-color-scheme: light)') ?? null,
};

services.mcpRuns = createMcpRunController({
  onProgress: (id, status, socket) => bridgeClient.send({ type: 'mcp_progress', id, status }, socket),
  onStop: (loop) => api.stopAgentExecution(loop),
});
bridgeClient.onMcpDisconnect = () => services.mcpRuns.cancel();

services.scheduledRunTracker = createScheduledRunPortTracker({
  postMessage: (message) => state.bgPort?.postMessage(message),
});

function settleScheduledRun(item) {
  services.scheduledRunTracker.settle(item);
}

function announceScheduledRun(item) {
  return services.scheduledRunTracker.announce(item);
}

services.scheduledRunner = createScheduledRunner({
  submit: (prompt, { onStarted, ...opts }) => api.handleUserSubmit(prompt, {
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
  downloadBlob: (blob, filename) => api.downloadBlob(blob, filename),
  prepareExport: (value) => state.secretVault.redact(value),
  onStarted: (item) => scheduler.markScheduledOccurrenceStarted(item),
  onFinished: async (item, outcome) => {
    await scheduler.finishScheduledOccurrence(item, outcome);
    settleScheduledRun(item);
  },
});

services.secretSettings = createSecretSettings({
  elements: {
    list: dom.secretList,
    nameInput: dom.secretName,
    valueInput: dom.secretValue,
    domainsInput: dom.secretDomains,
    error: dom.secretFormError,
    saveButton: dom.btnSaveSecret,
    cancelButton: dom.btnCancelSecret,
  },
  onChange: (entries) => {
    state.secretVault = createSecretVault(entries);
    state.secretVaultLoaded = true;
  },
});

services.siteNoteSettings = createSiteNoteSettings({
  elements: {
    list: dom.siteNoteList,
    hostInput: dom.siteNoteHost,
    noteInput: dom.siteNoteText,
    count: dom.siteNoteCount,
    error: dom.siteNoteFormError,
    saveButton: dom.btnSaveSiteNote,
    cancelButton: dom.btnCancelSiteNote,
  },
});

services.riskyHostSettings = createRiskyHostSettings({
  elements: {
    list: dom.riskyHostList,
    hostInput: dom.riskyHostInput,
    modeInput: dom.riskyHostMode,
    subdomainsInput: dom.riskyHostSubdomains,
    error: dom.riskyHostFormError,
    saveButton: dom.btnSaveRiskyHost,
    cancelButton: dom.btnClearRiskyHost,
  },
});

async function refreshSecretVault() {
  state.secretVault = createSecretVault(await loadSecretEntries());
  state.secretVaultLoaded = true;
  return state.secretVault;
}

services.settingsTransferUi = createSettingsTransferUi({
  elements: {
    settingsDrawer: dom.settingsDrawer,
    btnImportSettings: dom.btnImportSettings,
    settingsImportInput: dom.settingsImportInput,
    settingsImportReview: dom.settingsImportReview,
    importShortcutChoices: dom.importShortcutChoices,
    importSiteNoteChoices: dom.importSiteNoteChoices,
    importSiteNotesSummary: dom.importSiteNotesSummary,
    importSettingChoices: dom.importSettingChoices,
    importHistoryImpact: dom.importHistoryImpact,
    importSettingsImpact: dom.importSettingsImpact,
    importScheduleImpact: dom.importScheduleImpact,
    importReviewStatus: dom.importReviewStatus,
    importSiteNotesTargets: dom.importSiteNotesTargets,
    importEnableSchedules: dom.importEnableSchedules,
  },
  scheduler,
  runHistoryStore,
  getExecScope: () => state.execScope,
  describeSchedule: (schedule) => api.describeSchedule(schedule),
  applyImportedSettings: (settings) => api.applyImportedSettings(settings),
  renderShortcutsList: (focusId) => api.renderShortcutsList(focusId),
  showSettingsTransferMessage: (message, isError) => api.showSettingsTransferMessage(message, isError),
});

async function getFocusedTabId() {
  if (document.visibilityState !== 'visible') return null;
  const tabId = await getFocusedMcpTabId(chrome.windows, boundTabId);
  return document.visibilityState === 'visible' ? tabId : null;
}

async function announcePanel() {
  const announcement = ++state.panelAnnouncement;
  bridgeClient.announcePanel({ focused: false });
  const tabId = await getFocusedTabId();
  if (tabId && announcement === state.panelAnnouncement) {
    bridgeClient.announcePanel({ tabId, focused: true });
  }
}

services.sidepanelMcp = createSidepanelMcp({
  elements: {
    welcomeHero: dom.welcomeHero,
    messageStream: dom.messageStream,
  },
  bridgeClient,
  cdpController,
  scheduler,
  runHistoryStore,
  submitGate,
  mcpRuns: services.mcpRuns,
  getSecretVault: () => state.secretVault,
  refreshSecretVault,
  isExecutionBusy: () => Boolean(state.activeSubmit || state.runActive || state.currentAgentLoop?.isRunning),
  getCurrentAgentLoop: () => state.currentAgentLoop,
  getFocusedTabId,
  effectiveAgentBackend: () => api.effectiveAgentBackend(),
  handleUserSubmit: (promptText, options) => api.handleUserSubmit(promptText, options),
  scrollChatToBottom: (force) => api.scrollChatToBottom(force),
});
bridgeClient.onMcpRequest = (msg, socket) => {
  services.sidepanelMcp.handleIncomingMcp(msg, socket).catch((err) => {
    bridgeClient.replyMcp({ id: msg?.id, ok: false, error: state.secretVault.redact(err?.message || t('panel.requestFailed')) }, socket);
  });
};

services.historyView = createHistoryView({
  store: runHistoryStore,
  elements: {
    drawer: dom.historyDrawer,
    title: dom.historyTitle,
    btnBack: dom.btnCloseHistory,
    btnClear: dom.btnClearHistory,
    search: dom.historySearch,
    outcomeFilter: dom.historyOutcomeFilter,
    periodFilter: dom.historyPeriodFilter,
    dateRange: dom.historyDateRange,
    dateFrom: dom.historyDateFrom,
    dateTo: dom.historyDateTo,
    dateError: dom.historyDateError,
    listView: dom.historyListView,
    openNotice: dom.historyOpenNotice,
    list: dom.historyList,
    detailView: dom.historyDetailView,
    detailScroll: dom.historyDetailView.parentElement,
    opener: dom.btnOpenHistory,
  },
  renderStep: (entry) => api.buildStepItem(entry),
  downloadBlob: (blob, filename) => api.downloadBlob(blob, filename),
  prepareExport: (threads) => state.secretVault.redact(threads),
  onHistoryDeleted: () => api.clearReadContinuation(),
  canRetryStep: () => !state.runActive && !state.currentAgentLoop?.isRunning,
  onRetryStep: (turn, entry) => {
    state.composerRetry = { step: entry.step - 1, retryStep: entry.step, resultSchema: turn.resultSchema || null };
    state.composerShortcut = null;
    state.selectedTargetTabId = null;
    api.refreshActiveTab();
    dom.promptInput.value = turn.goal;
    api.resizePromptInput();
    api.setAttachmentHint('');
    dom.promptInput.focus();
  },
  onSaveShortcut: ({ prompt, replayPath, resultSchema }) => api.openShortcutForm({ prompt, replayPath, resultSchema, trigger: dom.btnOpenHistory }),
  onReuseGoal: (goal) => {
    state.composerShortcut = null;
    api.clearComposerRetry();
    dom.promptInput.value = goal;
    api.resizePromptInput();
    dom.promptInput.focus();
  },
  onDrawerToggle: () => api.renderConfirmationPendingBanner(),
});

const connection = createConnectionController({
  state,
  dom,
  bridgeClient,
  runHistoryStore,
  callbacks: {
    selectedAgent: () => api.selectedAgent(),
    effectiveAgentBackend: () => api.effectiveAgentBackend(),
    renderSubmitControls: () => api.renderSubmitControls(),
    setDrawerPortError: (invalid) => api.setDrawerPortError(invalid),
    announcePanel,
    renderGrokAvailability: () => api.renderGrokAvailability(),
    renderAgentModels: () => api.renderAgentModels(),
    renderAgentSettingAvailability: (running) => api.renderAgentSettingAvailability(running),
    renderModelScreenAvailability: () => api.renderModelScreenAvailability(),
  },
});

const tabPickerController = createTabPickerController({
  state,
  dom,
  boundTabId,
  maybePrepareSession: () => connection.maybePrepareSession(),
});

const turnRenderer = createTurnRenderer({ state, dom, services, api });
const slashBatchController = createSlashBatchController({ state, dom, services, api });
const runController = createRunController({ state, dom, services, api });
const settingsController = createSettingsController({ state, dom, services, api });

Object.assign(
  api,
  connection,
  tabPickerController,
  turnRenderer,
  slashBatchController,
  runController,
  settingsController,
  {
    refreshSecretVault,
    getFocusedTabId,
    announcePanel,
    settleScheduledRun,
    announceScheduledRun,
    newConversationId,
  },
);

function handleStorageChanges(changes, area) {
  if (area !== 'local') return;
  const indexChange = changes[HISTORY_INDEX_KEY];
  const oldIndex = Array.isArray(indexChange?.oldValue) ? indexChange.oldValue : [];
  const newIndex = Array.isArray(indexChange?.newValue) ? indexChange.newValue : [];
  if (changes.execScope || changes.confirmRiskyActions || changes[RISKY_HOST_RULES_KEY]
    || changes.secretValues || changes.bridgePort || changes.bridgeToken
    || oldIndex.some(({ id }) => !newIndex.some((entry) => entry.id === id))) {
    api.clearReadContinuation();
  }
  if (changes.bridgePort || changes.bridgeToken) {
    const settings = {};
    if (changes.bridgePort) settings.bridgePort = changes.bridgePort.newValue;
    if (changes.bridgeToken) settings.bridgeToken = changes.bridgeToken.newValue;
    api.applyBridgeSettings(settings);
  }
  if (changes.execScope) {
    state.execScope = normalizeExecScope(changes.execScope.newValue);
    api.renderExecScope();
    state.preparedStandby = false;
  }
  if (changes.visionEnabled && dom.drawerVisionToggle) dom.drawerVisionToggle.checked = changes.visionEnabled.newValue !== false;
  if (changes.modelScreenEnabled) {
    if (dom.drawerModelScreenToggle) dom.drawerModelScreenToggle.checked = changes.modelScreenEnabled.newValue === true;
    state.preparedStandby = false;
  }
  if (changes.historyEnabled && dom.drawerHistoryToggle) {
    dom.drawerHistoryToggle.checked = services.historyEnabledTracker.observe(normalizeHistorySettings({ historyEnabled: changes.historyEnabled.newValue }).enabled);
  }
  if (changes.historyMaskInputs) dom.drawerHistoryMaskToggle.checked = changes.historyMaskInputs.newValue !== false;
  for (const [key, input] of Object.entries({
    interactiveMaxSteps: dom.drawerMaxStepsInput,
    interactiveMaxMinutes: dom.drawerMaxMinutesInput,
    interactiveMaxTokens: dom.drawerMaxTokensInput,
  })) {
    if (input && changes[key]) api.setInteractiveLimitInput(input, changes[key].newValue);
  }
  if (changes.historyMaxEntries) api.setHistoryLimitInput(dom.drawerHistoryMaxEntriesInput, 'historyMaxEntries', changes.historyMaxEntries.newValue);
  if (changes.historyMaxDays) api.setHistoryLimitInput(dom.drawerHistoryMaxDaysInput, 'historyMaxDays', changes.historyMaxDays.newValue);
  if ((changes.savedShortcuts || changes.scheduledRunRecords) && !dom.settingsDrawer.classList.contains('hidden')) {
    void api.renderShortcutsList();
  }
  if (changes.savedShortcuts && !state.slashFillOpen && state.slashCurrentQuery !== null) void api.refreshSlashSearch();
  const modelChanges = AGENT_MODEL_SETTING_KEYS.filter((key) => changes[key] && services.agentModelSettings[key] !== changes[key].newValue);
  for (const key of modelChanges) services.agentModelSettings[key] = changes[key].newValue;
  if (changes.agentBackend) api.applyAgentBackendPreference(changes.agentBackend.newValue);
  if (modelChanges.length) api.renderAgentModels();
  if (changes.userInstructions) api.applySavedUserInstructions(changes.userInstructions.newValue);
  if (changes.applyUserInstructionsToScheduled) {
    state.applyUserInstructionsToScheduled = changes.applyUserInstructionsToScheduled.newValue === true;
    if (dom.drawerUserInstructionsScheduled) dom.drawerUserInstructionsScheduled.checked = state.applyUserInstructionsToScheduled;
  }
  if (changes.uiLocale) api.setUiLocalePreference(changes.uiLocale.newValue);
  if (changes.sendKey) api.applySendKey(changes.sendKey.newValue);
  if (changes.uiTheme) api.applyUiTheme(changes.uiTheme.newValue);
  if (changes.scheduledNotificationsEnabled && dom.drawerScheduledNotificationsToggle) {
    dom.drawerScheduledNotificationsToggle.checked = changes.scheduledNotificationsEnabled.newValue !== false;
  }
  if (changes.interactiveNotificationsEnabled) {
    state.interactiveNotificationsEnabled = changes.interactiveNotificationsEnabled.newValue === true;
    if (dom.drawerInteractiveNotificationsToggle) dom.drawerInteractiveNotificationsToggle.checked = state.interactiveNotificationsEnabled;
  }
  if (changes.scheduledSaveFileNoticeShown) {
    state.scheduledSaveFileNoticeShown = changes.scheduledSaveFileNoticeShown.newValue === true;
    api.syncSaveFileFirstUseHint();
  }
  if (changes.confirmRiskyActions) {
    state.confirmRiskyActions = resolveConfirmRiskyActions(changes.confirmRiskyActions.newValue);
  }
  if (changes.riskyApprovalEpoch) {
    state.riskyApprovalEpoch = changes.riskyApprovalEpoch.newValue;
    if (dom.schedAllowRisky) dom.schedAllowRisky.checked = false;
  }
  if (changes.previewPlanBeforeRun) {
    state.previewPlanBeforeRun = changes.previewPlanBeforeRun.newValue === true;
  }
  if (changes.confirmRiskyActions || changes.previewPlanBeforeRun) {
    api.renderConfirmRiskyActionsUI();
  }
  if (!dom.settingsDrawer.classList.contains('hidden')
    && (HISTORY_INDEX_KEY in changes || HISTORY_SETTING_KEYS.some((key) => key in changes))) {
    api.refreshHistorySummary();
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
    'riskyApprovalEpoch',
    'previewPlanBeforeRun',
    'uiLocale',
    'sendKey',
    'uiTheme',
  ]);
  api.applyUiTheme(stored.uiTheme);
  const initialLocalePreference = normalizeLocalePreference(stored.uiLocale);
  if (dom.drawerLocaleSelect) dom.drawerLocaleSelect.value = initialLocalePreference;
  setLocale(api.localeFor(initialLocalePreference));
  applyTranslations();
  dom.drawerSendKey.querySelector('input[value="mod-enter"] + span').textContent = services.modifiedEnterLabel;
  api.applySendKey(stored.sendKey);
  onLocaleChange((locale) => {
    api.renderLocale(locale);
    bridgeClient.sendLocale(locale);
  });
  api.applyBridgeSettings({ bridgePort: stored.bridgePort, bridgeToken: stored.bridgeToken });
  dom.contextIcon.innerHTML = icon('globe', 14);

  state.agentBackendPreference = normalizeAgentBackend(stored.agentBackend);
  dom.drawerBackendSelect.value = state.agentBackendPreference;
  api.renderGrokAvailability();
  dom.drawerCliLabel.textContent = `${agentCliName(api.effectiveAgentBackend())} CLI`;
  for (const key of AGENT_MODEL_SETTING_KEYS) services.agentModelSettings[key] = stored[key];
  api.renderEffortOptions();
  api.renderAgentSettingAvailability();
  state.execScope = normalizeExecScope(stored.execScope);
  api.renderExecScope();
  if (dom.drawerVisionToggle) {
    dom.drawerVisionToggle.checked = stored.visionEnabled !== false;
  }
  if (dom.drawerModelScreenToggle) {
    dom.drawerModelScreenToggle.checked = stored.modelScreenEnabled === true;
  }
  state.confirmRiskyActions = resolveConfirmRiskyActions(stored.confirmRiskyActions);
  state.riskyApprovalEpoch = stored.riskyApprovalEpoch;
  state.previewPlanBeforeRun = stored.previewPlanBeforeRun === true;
  api.renderConfirmRiskyActionsUI();
  for (const [key, input] of Object.entries({
    interactiveMaxSteps: dom.drawerMaxStepsInput,
    interactiveMaxMinutes: dom.drawerMaxMinutesInput,
    interactiveMaxTokens: dom.drawerMaxTokensInput,
  })) {
    if (input) api.setInteractiveLimitInput(input, stored[key]);
  }
  api.applySavedUserInstructions(stored.userInstructions);
  state.applyUserInstructionsToScheduled = stored.applyUserInstructionsToScheduled === true;
  if (dom.drawerUserInstructionsScheduled) dom.drawerUserInstructionsScheduled.checked = state.applyUserInstructionsToScheduled;
  if (dom.drawerScheduledNotificationsToggle) dom.drawerScheduledNotificationsToggle.checked = stored.scheduledNotificationsEnabled !== false;
  state.interactiveNotificationsEnabled = stored.interactiveNotificationsEnabled === true;
  if (dom.drawerInteractiveNotificationsToggle) dom.drawerInteractiveNotificationsToggle.checked = state.interactiveNotificationsEnabled;
  state.scheduledSaveFileNoticeShown = stored.scheduledSaveFileNoticeShown === true;
  subscribeStorageChanges(handleStorageChanges);
  await services.secretSettings.load();
  await services.siteNoteSettings.load();
  await services.riskyHostSettings.load();
  await api.loadHistorySettings();
  api.toggleSchedFields();

  bridgeClient.onStatusChange = api.handleBridgeStatus;
  bridgeClient.onAgentAuthFailure = (backend) => connection.statusVerifier.markLoginRequired(backend, state.agentState);
  bridgeClient.onLateUsage = lateRunUsage.record;

  setupEventListeners();
  setupBackgroundCommunication();
  api.refreshActiveTab();
  await api.connectBridge();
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
  if (dom.promptImageInput) {
    dom.promptImageInput.addEventListener('change', api.handlePromptImageInputChange);
  }
  if (dom.btnAttachImage && dom.promptImageInput) {
    dom.btnAttachImage.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        dom.promptImageInput.click();
      }
    });
  }
  const composerEl = dom.promptInput.closest?.('.composer');
  if (composerEl) {
    composerEl.addEventListener('dragover', (e) => {
      if ([...(e.dataTransfer?.items || [])].some((item) => item.kind === 'file' && item.type.startsWith('image/'))) {
        e.preventDefault();
        composerEl.classList.add('is-dragover');
      }
    });
    composerEl.addEventListener('dragleave', (e) => {
      if (!composerEl.contains(e.relatedTarget)) composerEl.classList.remove('is-dragover');
    });
    composerEl.addEventListener('drop', (e) => {
      composerEl.classList.remove('is-dragover');
      api.handlePromptDrop(e);
    });
  }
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
  dom.btnBannerSettings.onclick = (event) => api.openSettingsDrawer({ trigger: event.currentTarget });

  if (dom.composerModelSelect) dom.composerModelSelect.onchange = api.handleModelChange;
  if (dom.composerEffortSelect) dom.composerEffortSelect.onchange = api.handleEffortChange;
  if (dom.composerScopeSelect) dom.composerScopeSelect.onchange = api.handleScopeChange;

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

function setupBackgroundCommunication() {
  chrome.permissions?.onAdded?.addListener(api.clearReadContinuation);
  chrome.permissions?.onRemoved?.addListener(api.clearReadContinuation);
  function connectBackgroundPort() {
    if (state.bgPort || !chrome.runtime?.connect) return;
    try {
      const portName = boundTabId ? `agy-sidepanel-${boundTabId}` : 'agy-sidepanel';
      const port = chrome.runtime.connect({ name: portName });
      state.bgPort = port;
      cdpController.onSessionChange = (tabId, attached) => {
        try {
          state.bgPort?.postMessage({
            type: attached ? 'PANEL_DEBUGGER_ATTACHED' : 'PANEL_DEBUGGER_DETACHED',
            tabId,
          });
        } catch {}
      };
      if (cdpController.session) cdpController.onSessionChange(cdpController.session.tabId, true);
      port.onMessage.addListener((message) => {
        if (message?.type === 'FOCUS_PROMPT') dom.promptInput.focus();
        if (message?.type === 'FILL_CONTEXT_GOAL') api.fillContextGoal(message);
        if (message?.type === 'TRIGGER_SCHEDULED_RUN' && message.shortcut) {
          const tracked = announceScheduledRun(message.shortcut);
          services.scheduledRunner.run(message.shortcut, (resp) => {
            services.scheduledRunTracker.respond(message.shortcut, resp, tracked);
          }, boundTabId || state.currentTab?.id);
        }
        if (message?.type === 'SCHEDULED_RUN_REFUSAL_ACK') {
          services.scheduledRunTracker.acknowledgeRefusal(message);
        }
        if (message?.type === 'SCHEDULED_RUN_REFUSAL_FAILED') {
          services.scheduledRunTracker.retryRefusal(message);
        }
        if (message?.type === 'OPEN_SCHEDULED_HISTORY') api.openScheduledHistory(message);
        if (message?.type === 'OPEN_SCHEDULED_WATCH') {
          if (services.historyView.isOpen()) services.historyView.close();
          api.openSettingsDrawer({ watchResult: message.watchResult });
        }
      });
      port.onDisconnect.addListener(() => {
        if (state.bgPort !== port) return;
        state.bgPort = null;
        setTimeout(connectBackgroundPort, 1000);
      });
      services.scheduledRunTracker.syncOnConnect(port);
      try {
        port.postMessage({ type: 'SCHEDULED_HISTORY_READY' });
      } catch {}
    } catch {
      state.bgPort = null;
      setTimeout(connectBackgroundPort, 1000);
    }
  }
  connectBackgroundPort();
  window.addEventListener('pagehide', () => {
    const session = cdpController.session;
    if (session) chrome.debugger.detach(session.target).catch(() => {});
  });
}

function setupTabListeners() {
  chrome.windows.onFocusChanged.addListener(announcePanel);
  chrome.tabs.onRemoved.addListener((tabId) => {
    if (tabId === state.selectedTargetTabId) void api.refreshActiveTab();
  });
  chrome.tabs.onActivated.addListener((activeInfo) => {
    announcePanel();
    if (!boundTabId || activeInfo.tabId === boundTabId) {
      api.refreshActiveTab();
    }
  });
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    const watched = headerTabId({
      running: Boolean(state.currentAgentLoop?.isRunning && state.currentAgentLoop.targetTabId),
      targetTabId: state.currentAgentLoop?.targetTabId,
      activeTabId: state.selectedTargetTabId || boundTabId || state.currentTab?.id,
    });
    if ((changeInfo.status === 'complete' || changeInfo.url || changeInfo.title || changeInfo.favIconUrl) && watched && tabId === watched) {
      api.refreshActiveTab();
    }
  });
}

function setupEventListeners() {
  setupPromptListeners();
  api.setupSettingsDrawerListeners();
  setupTabListeners();
  dom.chatViewport.addEventListener('scroll', () => {
    state.chatFollowingBottom = isNearChatBottom(dom.chatViewport);
    api.syncChatJumpButton();
  }, { passive: true });
  dom.messageStream.addEventListener('focusout', api.releaseChatFocusHold);
  dom.btnJumpToBottom?.addEventListener('focusout', api.releaseChatFocusHold);
  dom.chatViewport.addEventListener('keydown', (event) => {
    if (event.key !== 'End' || !api.focusInMessageStream()) return;
    event.preventDefault();
    api.scrollChatToBottom(true);
    dom.promptInput.focus();
  });
  dom.btnJumpToBottom?.addEventListener('click', api.jumpChatToLatest);
  dom.tabContextPill.addEventListener('click', () => api.openTabPicker());
  dom.btnResetTargetTab.addEventListener('click', () => {
    state.selectedTargetTabId = null;
    api.closeTabPicker();
    api.refreshActiveTab();
    dom.tabContextPill.focus();
  });
  document.addEventListener('click', (event) => {
    if (!dom.tabPicker.contains(event.target) && !dom.tabContextPill.contains(event.target)) api.closeTabPicker();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !dom.tabPicker.classList.contains('hidden')) {
      event.preventDefault();
      api.closeTabPicker();
      dom.tabContextPill.focus();
    }
  });
  document.addEventListener('visibilitychange', announcePanel);
}

init();
