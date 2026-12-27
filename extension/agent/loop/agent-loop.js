import { PAGE_UNCONTROLLABLE, PAGE_UNREADABLE, RunStoppedError, RunTimeLimitError, extractDoneAnswer, isUncontrollableUrl, redactUrlsInText, urlsEqualIgnoreHash } from './agent-loop-utils.js';
import { PARTIAL_READ_NOTICE, READ_CHUNK_ACTIONS, READ_ONLY_ACTIONS, TURN_STOPPED, failureDetail, requestsMoreReadChunks } from './agent-turn-utils.js';
import { clipSnippet, clipText, publicPageUrl } from '../page-tools.js';
import { DESKTOP_ACTIONS, LOCAL_ACTIONS, READ_ONLY_ACTIONS as READ_ONLY_SCOPE_ACTIONS, normalizeExecScope } from '../../shared/exec-scope.js';
import { accumulateBridgeMetrics, createStepMetric, summarizeRunMetrics } from '../run-metrics.js';
import { createSecretVault } from '../../settings/secret-values.js';
import { AgentTabManager } from './agent-tab-manager.js';
import { AgentDownload } from './agent-download.js';
import { AgentActionGuard, CHANGED_REVIEW_SKIP } from './agent-action-guard.js';
import { normalizeUserNote } from '../../settings/user-instructions.js';
import { LIMIT_OUTCOME, isLimitOutcome } from '../../shared/limit-outcomes.js';
import { ignoreErrorAsync } from '../../shared/ignore-error.js';
import { modelScreenAllowed, modelScreenFrameFits, shouldSendModelFrame } from '../media/screen-capture.js';
import { SITE_NOTES_KEY, normalizeSiteNotes, siteNoteForUrl } from '../../settings/site-notes.js';
import { normalizeResultSchema, parseResultJson, validateResultAgainstSchema, validateStructuredAnswer } from '../../shared/result-schema.js';
import { mcpGoalSourceAllowed, normalizeMcpAllowedHosts } from '../../mcp/mcp-policy.js';
import { normalizeReplayPath, replayInputsComplete } from '../replay.js';
import { t } from '../../shared/i18n.js';
import { isSnapshotRedactedBy, observeTurn } from './agent-turn-observation.js';
import { prepareTurnQuery, queryTurnAction } from './agent-turn-query.js';
import { executeTurnAction } from './agent-turn-action.js';
import { actionFailureCode } from '../../shared/action-execution.js';
import { QUERY_ACTION_HISTORY_LIMIT } from '../../shared/query-action-limits.js';
import { hashText, pageSignature, stallSignature } from '../snapshot/page-fingerprint.js';
import { observationEntries } from '../snapshot/dom-snapshot.js';
import { READ_RESULT_ARCHIVE_LIMITS } from '../../shared/read-result-limits.js';
import { dispatchActionSwitch } from './agent-action-dispatch.js';
import { captchaSignature, manualCaptchasOf } from '../captcha/captcha-detection.js';

const MAX_STABLE_DISCARDED_OBSERVATIONS = 10;

const STABLE_DOCUMENT_POLLS = 10;

const RASTER_SCREENSHOT_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const DESKTOP_INPUT_ACTIONS = new Set(['desktop_click', 'desktop_drag', 'desktop_scroll', 'desktop_type', 'desktop_key']);

function hashRouteOf(url) {
  const index = url.indexOf('#');
  return index >= 0 && (url.startsWith('#/', index) || url.startsWith('#!', index)) ? url.slice(index) : '';
}

function samePageRoute(a, b) {
  return Boolean(a && b && (a === b || (urlsEqualIgnoreHash(a, b) && hashRouteOf(a) === hashRouteOf(b))));
}

function sameObservationDocument(current, previous) {
  return Boolean(current?.id && current.id === previous?.id && samePageRoute(current.url, previous.url));
}

function sameContinuationDocument(current, previous) {
  const id = current?.loaderId || current?.id;
  return Boolean(id && id === (previous.loaderId || previous.id) && samePageRoute(current.url, previous.url));
}

const READ_RESULT_ACTIONS = new Set([...READ_CHUNK_ACTIONS, 'get_read_result']);

const readContinuations = new WeakMap();

function redactStructuredValue(vault, value) {
  if (Array.isArray(value)) return value.map((item) => redactStructuredValue(vault, item));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [vault.redact(key), redactStructuredValue(vault, item)]));
  if (typeof value === 'string') return vault.redact(value);
  const text = JSON.stringify(value);
  const masked = vault.redact(text);
  return masked === text ? value : masked;
}

const RESULT_ACTIONS = new Set([
  'javascript',
  'call_tool',
  'shell',
]);

const DEFAULT_MAX_READ_CHUNKS = 24;

const BATCH_TYPING_QUIET_MS = 50;

export const FAILURE_REASON_CAP = 300;

const SAFE_RUN_STATUS = Object.freeze({ running: 'running', thinking: 'running', pausing: 'running', paused: 'paused', done: 'completed', incomplete: 'error', error: 'error' });

function capFailureText(text) {
  const value = text == null ? '' : String(text);
  if (value.length <= FAILURE_REASON_CAP) return value;
  return clipText(value, FAILURE_REASON_CAP);
}

const UNCONTROLLABLE_NOTE = 'This page cannot be controlled. Leave it with history { go: "back" }, switch_tab, list_tabs, navigate, new_tab, close_tab, or done. Do not click, type, or snapshot.';

const UNREADABLE_NOTE = 'The page could not be read. Leave it with history { go: "back" }, switch_tab, list_tabs, navigate, new_tab, close_tab, or done. Do not click, type, or snapshot.';

const GUIDED_FAILURES = new Set(['needs_checked', 'value_rejected']);

const ELEMENT_TARGET_FAILURES = new Set([
  'not_found',
  'missing_ref',
  'bad_ref',
  'covered',
  'covered_by_label_missing',
  'out_of_view',
  'source_scrolled_out_of_view',
]);

const RETRY_REASON_KEYS = Object.freeze({
  timeout: 'agent.retry.timeout',
  no_site_tools: 'agent.retry.no_site_tools',
  disabled: 'agent.retry.disabled',
  not_visible: 'agent.retry.not_visible',
  bad_point: 'agent.retry.bad_point',
  out_of_view: 'agent.retry.out_of_view',
  viewport_unavailable: 'agent.retry.viewport_unavailable',
  needs_checked: 'agent.retry.needs_checked',
  value_rejected: 'agent.retry.value_rejected',
  [PAGE_UNCONTROLLABLE]: 'agent.retry.page_uncontrollable',
  [PAGE_UNREADABLE]: 'agent.retry.page_unreadable',
  tool_error: 'agent.retry.tool_error',
  no_history: 'agent.retry.no_history',
  option_not_found: 'agent.retry.option_not_found',
  option_ambiguous: 'agent.retry.option_ambiguous',
  option_disabled: 'agent.retry.option_disabled',
  needs_text: 'agent.retry.needs_text',
  needs_multiple: 'agent.retry.needs_multiple',
  not_editable: 'agent.retry.not_editable',
  not_applied: 'agent.retry.not_applied',
  input_focus_changed: 'agent.retry.input_focus_changed',
  interaction_blocked: 'agent.retry.interaction_blocked',
  not_cleared: 'agent.retry.not_cleared',
  secret_values_registered: 'agent.retry.secret_values_registered',
  unknown_key: 'agent.retry.unknown_key',
  unknown_modifier: 'agent.retry.unknown_modifier',
  upload_not_applied: 'agent.retry.upload_not_applied',
  drop_not_dispatched: 'agent.retry.drop_not_dispatched',
  drop_unverified: 'agent.retry.drop_unverified',
  file_not_found: 'agent.retry.file_not_found',
  file_type_not_accepted: 'agent.retry.file_type_not_accepted',
  path_not_allowed: 'agent.retry.path_not_allowed',
  size_limit_exceeded: 'agent.retry.size_limit_exceeded',
  pdf_failed: 'agent.retry.pdf_failed',
  download_failed: 'agent.retry.download_failed',
  no_table: 'agent.retry.no_table',
  no_source_result: 'agent.retry.no_source_result',
  bad_format: 'agent.retry.bad_format',
  invalid_cursor: 'agent.retry.invalid_cursor',
  mcp_host_not_allowed: 'agent.retry.mcp_host_not_allowed',
  mcp_tab_not_allowed: 'agent.retry.mcp_tab_not_allowed',
  mcp_action_not_allowed: 'agent.retry.mcp_action_not_allowed',
  tabs_unavailable: 'agent.retry.tabs_unavailable',
  tab_not_found: 'agent.retry.tab_not_found',
  tab_closed: 'agent.retry.tab_closed',
  bad_args: 'agent.retry.bad_args',
});

function formatRetryFailureReason(actionType, reason) {
  if (LOCAL_ACTIONS.includes(actionType)) {
    return t('agent.retry.local', { action: actionType, reason });
  }
  if (reason === 'disabled' && actionType === 'upload') {
    return t('agent.retry.uploadDisabled');
  }
  if (Object.hasOwn(RETRY_REASON_KEYS, reason)) {
    return reason === PAGE_UNCONTROLLABLE
      ? t(RETRY_REASON_KEYS[reason], { code: PAGE_UNCONTROLLABLE })
      : t(RETRY_REASON_KEYS[reason]);
  }
  if (ELEMENT_TARGET_FAILURES.has(reason)) {
    return t('agent.retry.elementTarget', { reason });
  }
  return t('agent.retry.generic', { reason });
}

function observeControlNote(reason, mcpAllowedHosts, openedUncontrollable = false) {
  if (mcpAllowedHosts && (reason === PAGE_UNCONTROLLABLE || reason === PAGE_UNREADABLE)) {
    return mcpAllowedHosts.length
      ? 'The page could not be observed. Use list_tabs to find another tab owned by this run, navigate or open a tab on an allowed host, or report the problem with done and goalAchieved: false.'
      : 'The page could not be observed. Report the problem with done and goalAchieved: false.';
  }
  if (reason === PAGE_UNCONTROLLABLE && openedUncontrollable) {
    return 'This browser internal page cannot be controlled. If opening this page or explaining how to use it satisfies the user\'s goal, you may finish with done and goalAchieved: true. Otherwise, leave it with history { go: "back" }, switch_tab, list_tabs, navigate, new_tab, close_tab, or report that you cannot complete the task with done and goalAchieved: false.';
  }
  const note = reason === PAGE_UNCONTROLLABLE ? UNCONTROLLABLE_NOTE : reason === PAGE_UNREADABLE ? UNREADABLE_NOTE : '';
  return note ? `${note} If reporting this problem with done, set goalAchieved: false.` : '';
}

function resultCallKey(action) {
  const actionType = action?.action?.toLowerCase() || '';
  if (actionType === 'javascript') return JSON.stringify(action.code || action.script || action.text || '');
  if (actionType === 'call_tool') return JSON.stringify([action.tool || action.text || '', action.args ?? null]);
  return JSON.stringify([action.command ?? null, action.cwd ?? null]);
}

function continuationGoal(goal) {
  return `${goal}\n\n직전 실행이 한도에 도달해 중단됐습니다. Recent step results에서 진행 내역을 확인하세요. Retained read results에 필요한 근거가 있으면 페이지를 다시 읽기 전에 get_read_result로 가져오세요. 이전 실행에서 본 ref는 무효이니 현재 관찰의 ref만 사용하세요.`;
}

function historyRetryGoal(goal, step) {
  const prefix = step > 0 ? `${step}단계까지는 이미 수행했습니다. ` : '';
  return `${goal}\n\n${prefix}현재 탭의 상태가 당시와 다를 수 있습니다. 현재 관찰만 사용해 다음 단계부터 진행하고 이전 ref나 좌표는 사용하지 마세요.`;
}

function isTypingAction(action) {
  const actionType = action?.action?.toLowerCase();
  return actionType === 'form_input' || (actionType === 'type' && !action.press_enter);
}

function accountQueryTokens(response) {
  const usage = response?.usage;
  const exact = usage?.totalTokens ?? usage?.total_tokens ?? (usage == null ? response?.tokens : undefined);
  if (Number.isSafeInteger(exact) && exact >= 0 && !usage?.incomplete) {
    return { confirmed: exact, complete: true };
  }
  const minimum = usage?.minimumTotalTokens;
  if (Number.isSafeInteger(minimum) && minimum >= 0) {
    return { confirmed: minimum, complete: false };
  }
  return { confirmed: null, complete: false };
}

function settleQueryUsage(query) {
  if (query.settled) return;
  query.settled = true;
  if (query.pending) {
    query.pending = false;
    query.stepMetric.pendingTokenQueries = Math.max(0, (query.stepMetric.pendingTokenQueries || 0) - 1);
  }
}

function reconcileLateQueryUsage(query) {
  if (!accountQueryTokens({ usage: query.lateUsage }).complete) return;
  settleQueryUsage(query);
  if (!query.missingAbortedUsage) return;
  query.missingAbortedUsage = false;
  query.stepMetric.tokenTotalMissing = --query.stepMetric.missingTokenReports > 0;
}

function applyLateUsage(stepMetrics, activeMetric, currentStep, query, usage, step) {
  if (query) {
    query.lateUsage = usage;
    reconcileLateQueryUsage(query);
  }
  const { confirmed } = accountQueryTokens({ usage });
  let stepMetric = query?.stepMetric;
  if (!stepMetric && Number.isInteger(step) && step > 0) {
    stepMetric = activeMetric?.step === step
      ? activeMetric
      : stepMetrics.find((metric) => metric?.step === step) || createStepMetric(step);
  } else if (!stepMetric) {
    stepMetric = activeMetric || stepMetrics.at(-1) || createStepMetric(currentStep || 1);
  }
  accumulateBridgeMetrics(stepMetric, { usage });
  if (!stepMetric.usage && confirmed === null) return;
  if (!stepMetrics.includes(stepMetric)) {
    const insertAt = stepMetrics.findIndex((metric) => Number.isInteger(metric?.step) && metric.step > stepMetric.step);
    if (insertAt === -1) stepMetrics.push(stepMetric);
    else stepMetrics.splice(insertAt, 0, stepMetric);
  }
  return confirmed;
}

function updateFinalMetrics(finalMetrics, totals) {
  if (!finalMetrics) return;
  if (!totals.tokenTotalIncomplete) delete finalMetrics.tokenTotalIncomplete;
  Object.assign(finalMetrics, totals);
}

function createCompletedUsageRecorder({ stepMetrics, activeMetric, currentStep, trackedQueries, onMetrics, finalMetrics, durationMs, retries }) {
  return (usage, step, queryId) => {
    if (!usage || typeof usage !== 'object') return;
    if (applyLateUsage(stepMetrics, activeMetric, currentStep, trackedQueries.get(queryId), usage, step) === undefined) return;
    const totals = summarizeRunMetrics(stepMetrics, durationMs);
    totals.retries += retries;
    onMetrics({ steps: stepMetrics, totals });
    updateFinalMetrics(finalMetrics, totals);
  };
}

export { pageSignature, stallSignature };
export { describeRunResult, isScheduledRiskAllowed, nextRepeatState, normalizeUrl, pageControlFailureReason, PAGE_UNCONTROLLABLE, PAGE_UNREADABLE } from './agent-loop-utils.js';
export class AgentLoop {
  #readContinuation;
  #readContinuationIdentity;
  #readContinuationDocument;
  #pendingReadContinuation;
  #hasReadEvidence = false;
  #panelShots = new WeakMap();
  #desktopFrame;
  #desktopFrameSent = false;

  constructor({
    cdpController,
    onStepLog,
    onStatusChange,
    onPauseStateChange,
    onObservation,
    onMetrics,
    isScheduled = false,
    maxSteps = null,
    maxDurationMs = null,
    maxConsecutiveFailures = 3,
    maxUnchangedSteps = 6,
    maxReadChunks = DEFAULT_MAX_READ_CHUNKS,
    maxTokens = null,
    confirmRiskyActions = false,
    allowRisky = false,
    allowedHosts = [],
    riskyHostRules = [],
    onConfirmRisky = null,
    previewPlanBeforeRun = false,
    onConfirmPlan = null,
    panelShotWaitMs = 1500,
  } = {}) {
    this.cdpController = cdpController;
    this.secretVault = createSecretVault([]);
    this.onStepLog = (entry) => onStepLog?.(this.secretVault.redact(entry));
    this.onStatusChange = (entry) => {
      this.safeStatus = SAFE_RUN_STATUS[entry?.status] || 'running';
      onStatusChange?.(this.secretVault.redact(entry));
    };
    this.onPauseStateChange = onPauseStateChange || (() => {});
    this.onObservation = (entry) => onObservation?.(this.secretVault.redact(entry));
    this.onMetrics = onMetrics || (() => {});
    this.isScheduled = Boolean(isScheduled);
    this.maxSteps = maxSteps != null ? maxSteps : (this.isScheduled ? 30 : 50);
    this.maxDurationMs = maxDurationMs != null ? maxDurationMs : (this.isScheduled ? 300000 : 900000);
    this.maxConsecutiveFailures = maxConsecutiveFailures != null ? maxConsecutiveFailures : 3;
    this.maxUnchangedSteps = maxUnchangedSteps != null ? maxUnchangedSteps : 6;
    this.maxReadChunks = maxReadChunks != null ? maxReadChunks : DEFAULT_MAX_READ_CHUNKS;
    this.maxTokens = maxTokens != null ? maxTokens : null;
    this.previewPlanBeforeRun = previewPlanBeforeRun === true;
    this.onConfirmPlan = typeof onConfirmPlan === 'function' ? onConfirmPlan : null;
    this.planApproved = false;
    this.panelShotWaitMs = panelShotWaitMs;
    this.stableDocumentWaitMs = 5000;
    this.stableDocumentPollMs = 50;
    this.runAttachments = [];
    this.attachmentConnectionGeneration = null;
    this.desktopMode = false;

    this.isRunning = false;
    this.observedHosts = new Set();
    this.isStopped = false;
    this.pauseRequested = false;
    this.isPaused = false;
    this.pendingUserNote = '';
    this.siteNotes = [];
    this.pauseWaiter = null;
    this.turnAbortController = null;
    this.stopReason = '';
    this.stopOutcome = 'stopped';
    this.currentStep = 0;
    this.stepOffset = 0;
    this.history = [];
    this.actionStartedAt = 0;
    this.threadContext = [];
    this.resetRunTrackingState();
    this.retainedReadResults = [];
    this.retainedReadResultChars = 0;
    this.unretainedReadResultCount = 0;
    this.retainedReadResultsCleared = false;
    this.nextReadResultId = 1;
    const runtime = {
      getSignal: () => this.abortController?.signal,
      assertRunTimeRemaining: (signal) => this.assertRunTimeRemaining(signal),
      withRunTimeLimit: (run, options) => this.withRunTimeLimit(run, options),
      stop: (reason, outcome) => this.stop(reason, outcome),
    };
    this.tabs = new AgentTabManager({
      ...runtime,
      isScheduled: () => this.isScheduled,
      goalHosts: () => this.mcpGoal ? this.mcpAllowedHosts : null,
      deferDebugger: (tabId) => this.deferDebugger(tabId),
      onTargetChanged: () => this.downloads.clearDownloadSources(),
      recordTabEvent: (event) => {
        const entry = { step: this.currentStep, ...event };
        this.history.push(entry);
        return entry;
      },
    });
    const browserAction = {
      ...runtime,
      tabs: this.tabs,
      getCdpController: () => this.cdpController,
      getSecretVault: () => this.secretVault,
    };
    this.downloads = new AgentDownload({
      ...browserAction,
      refreshSecretVault: () => this.refreshSecretVault(),
    });
    this.actionGuard = new AgentActionGuard({
      ...browserAction,
      getStep: () => this.currentStep,
      isStopped: () => this.isStopped,
      getStopReason: () => this.stopReason,
      pauseRequested: () => this.pauseRequested,
      withTurnApproval: (confirm) => this.withTurnApproval(confirm),
      recordSkippedAction: (snapshot, action, reason) => this.recordSkippedAction(snapshot, action, reason),
      onStepLog: (event) => this.onStepLog(event),
      onStatusChange: (event) => this.onStatusChange(event),
      elementByRef: (ref) => this.elementByRef(ref),
    }, { confirmRiskyActions, allowRisky, allowedHosts, riskyHostRules, onConfirmRisky });
    this.totalTokens = 0;
    this.panelShotTimeouts = 0;
    this.panelShotPending = false;
    this.stepMetrics = [];
    this.recordedAbortedQueryIds = new Set();
    this.trackedQueriesById = new Map();
    this.stepMetric = null;
    this.restoredStepMetric = null;
    this.runStartedAt = 0;
    this.safeStatus = 'idle';
  }

  get targetTabId() {
    return this.tabs.targetTabId;
  }

  set targetTabId(tabId) {
    this.tabs.targetTabId = tabId;
  }

  pause() {
    if (!this.isRunning || this.isStopped || this.isScheduled || this.isPaused || this.pauseRequested) {
      return false;
    }
    this.pauseRequested = true;
    this.clearDesktopObservation();
    this.onPauseStateChange('pausing');
    this.onStatusChange({ status: 'pausing', text: t('agent.status.pausing') });
    this.turnAbortController?.abort('paused');
    return true;
  }

  resume(userNote = '') {
    if (!this.isRunning || this.isStopped || !this.isPaused) {
      return false;
    }
    this.isPaused = false;
    this.pauseRequested = false;
    const rawNote = typeof userNote === 'string' ? userNote : String(userNote ?? '');
    if (this.pauseWaiter) {
      const resolve = this.pauseWaiter;
      this.pauseWaiter = null;
      resolve(rawNote);
    }
    return true;
  }

  async enterPause(reason = t('agent.status.paused')) {
    if (!this.isRunning || this.isStopped || this.isScheduled) return;
    this.clearDesktopObservation();
    this.pauseRequested = false;
    this.isPaused = true;
    this.bridgeClient?.pauseRun?.(this.runId);
    this.onPauseStateChange('paused');
    this.onStatusChange({ status: 'paused', text: reason });
    const pausedAt = Date.now();
    const rawNote = await new Promise((resolve) => {
      this.pauseWaiter = resolve;
    });
    this.isPaused = false;
    if (this.runStartedAt) this.runStartedAt += Date.now() - pausedAt;
    if (this.isStopped || !this.isRunning) return;
    await this.refreshSecretVault();
    if (this.isStopped || !this.isRunning) return;
    this.#appendUserNote(rawNote, false);
    this.onPauseStateChange('none');
    this.onStatusChange({ status: 'running', text: t('agent.status.running') });
  }

  async steer(note) {
    const canSteer = () => this.isRunning && !this.isStopped && !this.isScheduled && !this.isPaused && !this.pauseRequested;
    if (!canSteer() || !String(note ?? '').trim()) return 'unavailable';
    try {
      await this.refreshSecretVault();
    } catch {
      return 'unavailable';
    }
    if (!canSteer()) return 'unavailable';
    return this.#appendUserNote(note, true);
  }

  #appendUserNote(note, requireWholeNote) {
    const text = this.secretVault.redact(String(note ?? '')).replace(/\r\n/g, '\n').trim();
    if (!text) return 'unavailable';
    const combined = this.pendingUserNote ? `${this.pendingUserNote}\n${text}` : text;
    const bounded = normalizeUserNote(combined);
    if (requireWholeNote && bounded !== combined) return 'limitExceeded';
    this.pendingUserNote = bounded;
    this.clearDesktopObservation();
    this.replayRecordingInvalid = true;
    this.onStepLog({
      step: this.currentStep,
      url: '',
      action: 'user_note',
      reason: normalizeUserNote(text),
      badge: 'ok',
      status: t('action.user_note'),
    });
    return 'accepted';
  }

  stop(reason = '', outcome = 'stopped') {
    if (!this.isStopped) {
      this.stopReason = reason;
      this.stopOutcome = outcome;
    }
    this.isStopped = true;
    this.isRunning = false;
    this.clearDesktopObservation();
    if (!isLimitOutcome(outcome) || !isLimitOutcome(this.stopOutcome)) this.invalidateReadContinuation();
    this.pauseRequested = false;
    this.isPaused = false;
    if (this.safeStatus !== 'completed' && this.safeStatus !== 'error') this.safeStatus = 'stopped';
    this.abortController?.abort();
    this.turnAbortController?.abort('stopped');
    if (this.pauseWaiter) {
      const resolve = this.pauseWaiter;
      this.pauseWaiter = null;
      resolve('');
    }
  }
  formatProgressSummary() {
    const successSteps = this.history.filter((h) => h.status === 'success');
    const lastSuccess = successSteps[successSteps.length - 1];
    if (successSteps.length > 0) {
      const lastNote = lastSuccess?.reason ? t('agent.progressLastNote', { note: clipSnippet(lastSuccess.reason, 60) }) : '';
      return t('agent.progressSummary', { count: successSteps.length, lastNote });
    }
    return '';
  }


  async ensureDebugger(tabId) {
    const signal = this.abortController?.signal;
    const assertActive = () => this.assertRunTimeRemaining(signal);
    assertActive();
    if (typeof this.cdpController.beginSession === 'function') {
      const token = await this.cdpController.beginSession(tabId, {
        assertActive,
        dialogScopeError: this.mcpGoal ? (source) => this.tabs.goalTabError(source) : undefined,
      });
      try {
        assertActive();
      } catch (error) {
        if (token != null) await ignoreErrorAsync(() => this.cdpController.endSession?.(token));
        throw error;
      }
      this.debuggerToken = token;
    }
  }

  setPreQueryFailure(stage, code = 'unknown') {
    if (this.preQueryFailure) this.preQueryFailure = { stage, code };
  }

  async observePage() {
    const signal = this.abortController?.signal;
    const tabId = this.targetTabId;
    return this.withRunTimeLimit(async () => {
      this.setPreQueryFailure('debugger_attach', 'debugger_attach_failed');
      await this.ensureDebugger(tabId);
      this.setPreQueryFailure('initial_observation', 'observation_failed');
      this.assertRunTimeRemaining(signal);
      return this.cdpController.takeSnapshot(tabId, { discoverSiteTools: !this.mcpGoal });
    });
  }

  async observationDocument() {
    const signal = this.abortController?.signal;
    const tabId = this.targetTabId;
    return this.withRunTimeLimit(async () => {
      this.setPreQueryFailure('debugger_attach', 'debugger_attach_failed');
      try {
        await this.ensureDebugger(tabId);
      } catch (error) {
        if (error instanceof RunTimeLimitError) throw error;
        this.assertRunTimeRemaining(signal);
        return null;
      }
      this.setPreQueryFailure('initial_observation', 'observation_failed');
      this.assertRunTimeRemaining(signal);
      return ignoreErrorAsync(() => this.cdpController.readMainDocument(tabId), null);
    });
  }

  async observationDocumentMatches(document) {
    const current = await this.observationDocument();
    return sameObservationDocument(current, document);
  }

  async waitForStableObservationDocument() {
    if (typeof this.cdpController.readMainDocument !== 'function') return null;
    const signal = this.abortController?.signal;
    const deadline = Date.now() + this.stableDocumentWaitMs;
    let previous = await this.observationDocument();
    let consecutive = previous?.id ? 1 : 0;
    while (Date.now() < deadline) {
      if (this.isStopped || this.pauseRequested) return null;
      this.assertRunTimeRemaining(signal);
      await new Promise((resolve) => setTimeout(resolve, this.stableDocumentPollMs));
      if (this.isStopped || this.pauseRequested) return null;
      this.assertRunTimeRemaining(signal);
      const current = await this.observationDocument();
      if (sameObservationDocument(current, previous)) {
        consecutive += 1;
        if (consecutive >= STABLE_DOCUMENT_POLLS) return current;
      } else {
        previous = current;
        consecutive = current?.id ? 1 : 0;
      }
    }
    return null;
  }

  async deferDebugger(tabId) {
    try {
      await this.withRunTimeLimit(() => this.ensureDebugger(tabId));
    } catch (error) {
      if (error instanceof RunTimeLimitError) throw error;
      this.assertRunTimeRemaining();
      console.debug('debugger attach deferred to the next observation:', error?.message || error);
    }
  }

  async releaseDebugger() {
    const token = this.debuggerToken;
    this.debuggerToken = null;
    if (typeof this.cdpController.endSession === 'function') {
      await ignoreErrorAsync(() => this.cdpController.endSession(token));
    }
  }

  async captureModelFrame({ skipCapture = false } = {}) {
    if (typeof this.cdpController?.clearModelShot === 'function') {
      this.cdpController.clearModelShot(this.targetTabId);
    }
    if (skipCapture || this.mcpGoal || !shouldSendModelFrame({ enabled: this.browserScreenToModel ?? this.screenToModel, framesSent: this.modelFrames })) return undefined;
    const data = await this.withRunTimeLimit(() => ignoreErrorAsync(() => this.cdpController.captureModelShot(this.targetTabId), ''));
    if (!modelScreenFrameFits(data)) return undefined;
    return { mimeType: 'image/jpeg', data };
  }

  clearDesktopObservation() {
    this.#desktopFrame = undefined;
    this.#desktopFrameSent = false;
    if (Array.isArray(this.lastResults)) this.lastResults = this.lastResults.filter((entry) => !DESKTOP_ACTIONS.includes(entry?.action));
  }

  takeDesktopFrame() {
    this.#desktopFrameSent = false;
    const frame = this.#desktopFrame;
    this.#desktopFrame = undefined;
    if (!this.desktopMode || this.secretVault.entries.length || this.pendingUserNote || this.pauseRequested || this.isStopped) return undefined;
    return frame;
  }

  markDesktopFrameSent(frame) {
    this.#desktopFrameSent = Boolean(frame && this.desktopMode && !this.pendingUserNote && !this.pauseRequested && !this.isStopped);
  }

  panelShotOf(snapshot) {
    return (snapshot && typeof snapshot === 'object' ? this.#panelShots.get(snapshot) : undefined) ?? snapshot?.screenshot;
  }

  startPanelShot(snapshot) {
    if (this.desktopMode || this.mcpGoal || !this.vision || this.panelShotPending || this.panelShotTimeouts >= 2 || typeof this.cdpController?.capturePanelShot !== 'function') {
      return { promise: Promise.resolve(''), discard() {} };
    }
    this.assertRunTimeRemaining();
    let active = true;
    const runId = this.runId;
    const signal = this.abortController?.signal;
    this.panelShotPending = true;
    const promise = this.cdpController.capturePanelShot(this.targetTabId).then((shot) => {
      const image = shot || '';
      if (!active || this.runId !== runId || !image) return '';
      this.assertRunTimeRemaining(signal);
      if (snapshot && typeof snapshot === 'object') {
        this.#panelShots.set(snapshot, image);
        if (!Object.isFrozen(snapshot)) snapshot.screenshot = image;
      }
      this.onObservation({ screenshot: image });
      return image;
    }).catch(() => '').finally(() => {
      if (this.runId === runId) this.panelShotPending = false;
    });
    return { promise, discard() { active = false; } };
  }

  async waitPanelShot(shot) {
    const startedAt = Date.now();
    let timer;
    try {
      await this.withRunTimeLimit(() => Promise.race([
        shot.promise,
        new Promise((resolve) => {
          timer = setTimeout(() => {
            shot.discard();
            this.panelShotTimeouts += 1;
            resolve('');
          }, this.panelShotWaitMs);
        }),
      ]));
    } finally {
      shot.discard();
      clearTimeout(timer);
      this.stepMetric.captureWaitMs += Date.now() - startedAt;
      this.emitMetrics();
    }
  }

  queryTokenAccounting(response) {
    return accountQueryTokens(response);
  }

  queryTokenTotal(response) {
    const { confirmed, complete } = this.queryTokenAccounting(response);
    return complete ? confirmed : null;
  }

  recordQueryTokens(response, snapshot) {
    const { confirmed, complete } = this.queryTokenAccounting(response);
    if (confirmed !== null) {
      this.totalTokens += confirmed;
    }
    if (complete) return '';
    return response?.success ? this.reportUnavailableQueryTokens(response, snapshot) : '';
  }

  reportUnavailableQueryTokens(response, snapshot, step = this.currentStep) {
    if (!(this.maxTokens > 0)) return '';
    const detail = response?.usage == null ? t('agent.budgetUnavailableNoUsage') : t('agent.budgetUnavailableIncomplete');
    const reason = t('agent.budgetUnavailableReason', { detail });
    this.onStepLog({
      step,
      url: snapshot.url,
      action: 'budget_unavailable',
      reason,
      badge: 'blocked',
      status: t('step.status.budgetUnavailable'),
    });
    return reason;
  }

  async confirmUnmeteredContinuation(reason) {
    if (this.isScheduled || this.mcpGoal) return false;
    await this.enterPause(t('agent.budgetUnavailablePause', { reason }));
    return !this.isStopped;
  }

  tokenBudgetReason(exhausted = false) {
    if (!(this.maxTokens > 0 && (exhausted || this.totalTokens >= this.maxTokens))) return '';
    return this.isScheduled
      ? t('agent.budgetReachedScheduled', { max: this.maxTokens })
      : t('agent.budgetReached', { max: this.maxTokens, summary: this.formatProgressSummary() });
  }

  stopForLimit({ url = '', action, status, reason, outcome }) {
    this.onStepLog({
      step: this.currentStep,
      url,
      action,
      reason,
      badge: 'blocked',
      status,
    });
    this.onStatusChange({ status: 'error', text: reason });
    this.stop(reason, outcome);
    return { success: false, outcome, reason };
  }

  stopForTokenBudget(snapshot, reason) {
    return this.stopForLimit({
      url: snapshot.url,
      action: 'budget',
      status: t('step.status.tokens'),
      reason,
      outcome: LIMIT_OUTCOME.BUDGET,
    });
  }

  runTimeRemaining() {
    return this.isRunning && this.maxDurationMs
      ? this.maxDurationMs - (Date.now() - this.runStartedAt)
      : Infinity;
  }

  assertRunTimeRemaining(signal = this.abortController?.signal) {
    if (this.isStopped || signal?.aborted) throw new RunStoppedError();
    if (this.runTimeRemaining() <= 0) throw new RunTimeLimitError();
  }

  async withRunTimeLimit(start, { keepCompletedResult = false } = {}) {
    const signal = this.abortController?.signal;
    this.assertRunTimeRemaining(signal);
    const remaining = this.runTimeRemaining();
    if (!signal && !Number.isFinite(remaining)) return start();
    const { promise: interrupted, reject: rejectInterrupted } = Promise.withResolvers();
    const onAbort = () => rejectInterrupted(new RunStoppedError());
    signal?.addEventListener('abort', onAbort, { once: true });
    let timer;
    try {
      const work = (async () => start())();
      if (Number.isFinite(remaining)) {
        timer = setTimeout(() => rejectInterrupted(new RunTimeLimitError()), Math.max(0, Math.min(remaining, this.runTimeRemaining())));
      }
      const result = await Promise.race([work, interrupted]);
      if (!keepCompletedResult) this.assertRunTimeRemaining(signal);
      return result;
    } catch (error) {
      if (!(error instanceof RunTimeLimitError)) this.assertRunTimeRemaining(signal);
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async refreshSecretVault() {
    const storedSecrets = await this.withRunTimeLimit(() => globalThis.chrome?.storage?.local?.get('secretValues'));
    const nextSecretVault = createSecretVault(storedSecrets?.secretValues);
    if (JSON.stringify(this.secretVault.entries) !== JSON.stringify(nextSecretVault.entries)) {
      this.#pendingReadContinuation = undefined;
      this.clearRetainedReadResults(true);
      this.secretVault = nextSecretVault;
    }
    this.cdpController.secretVault = this.secretVault;
    if (this.secretVault.entries.length) {
      this.vision = false;
      this.screenToModel = false;
      this.browserScreenToModel = false;
      this.clearDesktopObservation();
    }
  }

  assertSafeResultSchema() {
    if (!this.resultSchema || !this.secretVault.entries.length) return;
    for (const name of Object.keys(this.resultSchema.fields)) {
      const serializedName = JSON.stringify(name).slice(1, -1);
      if (this.secretVault.entries.some(({ value }) => {
        const serializedValue = JSON.stringify(value).slice(1, -1);
        return name.includes(value) || serializedName.includes(value)
          || name.includes(serializedValue) || serializedName.includes(serializedValue);
      })) {
        throw new RangeError(t('agent.secretSchemaFieldName'));
      }
    }
  }

  async start(options) {
    this.runId = options.runId || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.runStartedAt = Date.now();
    this.isRunning = true;
    this.isStopped = false;
    this.stopReason = '';
    this.stopOutcome = 'stopped';
    this.pauseRequested = false;
    this.isPaused = false;
    this.pendingUserNote = '';
    this.observedHosts.clear();
    this.siteNotes = [];
    this.pauseWaiter = null;
    this.turnAbortController = null;
    this.abortController = new AbortController();
    this.safeStatus = 'starting';
    this.finalMetricsRef = null;
    this.invalidateReadContinuation();
    this.#readContinuationIdentity = undefined;
    this.#readContinuationDocument = undefined;
    this.#hasReadEvidence = false;
    const { isScheduled, maxSteps, maxDurationMs, onStarted } = options;
    const controller = this.abortController;
    const assertActive = () => this.assertRunTimeRemaining(controller.signal);
    this.cdpController.runAssertActive = assertActive;
    this.currentStep = 0;
    this.history = [];
    if (isScheduled !== undefined) {
      this.isScheduled = Boolean(isScheduled);
      if (maxSteps === undefined && (this.maxSteps === null || this.maxSteps === 30 || this.maxSteps === 50)) {
        this.maxSteps = this.isScheduled ? 30 : 50;
      }
      if (maxDurationMs === undefined && (this.maxDurationMs === null || this.maxDurationMs === 300000 || this.maxDurationMs === 900000)) {
        this.maxDurationMs = this.isScheduled ? 300000 : 900000;
      }
    }
    if (maxSteps !== undefined) this.maxSteps = maxSteps != null ? maxSteps : (this.isScheduled ? 30 : 50);
    if (maxDurationMs !== undefined) this.maxDurationMs = maxDurationMs != null ? maxDurationMs : (this.isScheduled ? 300000 : 900000);
    let executionStarted = false;
    let finalOutcome = 'error';
    this.preQueryFailure = { stage: 'setup', code: 'unknown' };
    try {
      await onStarted?.();
      if (!this.isStopped) await options.onExecutionStarted?.();
      executionStarted = !this.isStopped;
      const result = executionStarted
        ? await this.runLoop(options).catch((error) => {
          if (error instanceof RunTimeLimitError) return this.stopForRunTimeLimit();
          if (this.isStopped) return { success: false, outcome: this.stopOutcome, reason: this.stopReason || t('agent.stopped') };
          throw error;
        })
        : { success: false, outcome: this.stopOutcome, reason: this.stopReason || t('agent.stopped') };
      const reply = this.secretVault.redact({ ...result, executionStarted, metrics: this.runMetrics() });
      this.finalMetricsRef = reply.metrics;
      if (!result.success) reply.outcome = result.outcome || 'error';
      finalOutcome = result.success ? 'done' : reply.outcome;
      const location = this.#readContinuationDocument;
      if (!this.isScheduled && !this.mcp && isLimitOutcome(finalOutcome) && this.stopOutcome === finalOutcome
        && location?.tabId === this.targetTabId && location.document?.id && this.retainedReadResults.length) {
        this.#readContinuation = {};
        readContinuations.set(this.#readContinuation, {
          identity: this.#readContinuationIdentity,
          secrets: this.secretVault.entries,
          location,
          history: this.history.slice(-20).map(({ step, action, status, reason, url }) => ({
            step, action, status, reason: clipSnippet(reason || '', 200), url,
          })),
          results: this.retainedReadResults,
          chars: this.retainedReadResultChars,
          omittedCount: this.unretainedReadResultCount,
          nextId: this.nextReadResultId,
        });
      }
      if (!executionStarted) await this.tabs.discardUnstartedScheduledTab(options.targetTabId);
      return reply;
    } catch (error) {
      finalOutcome = this.isStopped ? (this.stopOutcome || 'stopped') : (typeof error?.outcome === 'string' && error.outcome ? error.outcome : 'error');
      this.safeStatus = this.isStopped ? 'stopped' : 'error';
      if (!executionStarted) await this.tabs.discardUnstartedScheduledTab(options.targetTabId);
      throw error;
    } finally {
      try {
        options.bridgeClient?.endRun?.(this.runId, {
          outcome: finalOutcome,
          step: this.currentStep,
          steps: Math.max(0, (this.currentStep || 0) - (this.stepOffset || 0)),
          ...(finalOutcome === 'error' && this.preQueryFailure ? { preQueryFailure: this.preQueryFailure } : {}),
        });
      } catch {}
      if (this.#hasReadEvidence && options.conversationId) {
        options.bridgeClient?.endConversation?.(options.conversationId);
      }
      controller.abort();
      if (this.cdpController.runAssertActive === assertActive) this.cdpController.runAssertActive = undefined;
      this.isRunning = false;
      this.runAttachments = [];
      this.clearDesktopObservation();
      this.desktopMode = false;
      this.clearRetainedReadResults();
      this.#pendingReadContinuation = undefined;
      this.#readContinuationIdentity = undefined;
      this.#readContinuationDocument = undefined;
      this.pendingAttachments = [];
      this.attachmentConnectionGeneration = null;
    }
  }

  takePendingAttachments() {
    const attachments = this.pendingAttachments;
    this.pendingAttachments = [];
    return attachments.length > 0 ? attachments : undefined;
  }

  takePendingUserNote() {
    const note = this.pendingUserNote;
    this.pendingUserNote = '';
    return note;
  }

  restoreStepState(backup, { lastResults, attachments, userNote, keepReplay = false } = {}) {
    this.currentStep = backup.currentStep;
    if (!keepReplay) {
      this.activeReplay = backup.activeReplay;
      this.replayRecordingInvalid = backup.replayRecordingInvalid || Boolean(this.pendingUserNote);
      this.replayPending = backup.replayPending;
      if (this.replayPending) this.replayPending.after = backup.replayAfter;
      if (backup.replayInterruption) {
        const index = this.history.indexOf(backup.replayInterruption);
        if (index !== -1) this.history.splice(index, 1);
      }
    }
    const restoredStepMetric = this.stepMetric;
    const preservedMetrics = this.stepMetrics.slice(backup.stepMetricsLen).filter((metric) => (metric?.usage || metric?.tokenTotalMissing || metric?.pendingTokenQueries > 0) && metric !== restoredStepMetric);
    this.stepMetrics.length = backup.stepMetricsLen;
    if (restoredStepMetric?.step === backup.currentStep + 1) {
      if ((restoredStepMetric.usage || restoredStepMetric.tokenTotalMissing || restoredStepMetric.pendingTokenQueries > 0) && !this.stepMetrics.includes(restoredStepMetric)) this.stepMetrics.push(restoredStepMetric);
      this.restoredStepMetric = restoredStepMetric;
    } else {
      this.stepMetrics.push(...preservedMetrics);
      this.restoredStepMetric = null;
    }
    this.stepMetric = null;
    this.lastSignature = backup.lastSignature;
    this.lastExactSignature = backup.lastExactSignature;
    this.stallActionKeys = backup.stallActionKeys;
    this.consecutiveUnchangedSignatures = backup.consecutiveUnchangedSignatures;
    this.consecutiveReadChunks = backup.consecutiveReadChunks;
    this.lastReadChunkPartial = backup.lastReadChunkPartial;
    this.repeatState = backup.repeatState;
    this.observeFailures = backup.observeFailures;
    this.observeFailureReason = backup.observeFailureReason;
    this.openedUncontrollableUrl = backup.openedUncontrollableUrl ?? '';
    this.lastElements = backup.lastElements;
    if (lastResults !== undefined) this.lastResults = lastResults;
    if (this.scope === 'computer') this.clearDesktopObservation();
    if (attachments?.length) this.pendingAttachments = attachments;
    if (userNote) this.pendingUserNote = normalizeUserNote([userNote, this.pendingUserNote].filter(Boolean).join('\n'));
    this.emitMetrics();
    this.syncFinalMetrics();
  }

  takeReadContinuation() {
    const continuation = this.#readContinuation;
    this.#readContinuation = undefined;
    return continuation;
  }

  invalidateReadContinuation() {
    readContinuations.delete(this.#readContinuation);
    this.#readContinuation = undefined;
    this.#pendingReadContinuation = undefined;
    this.clearRetainedReadResults();
  }

  resetRunTrackingState() {
    this.captchaManualKey = '';
    this.repeatState = null;
    this.observeFailures = { key: '', count: 0 };
    this.observeFailureReason = '';
    this.openedUncontrollableUrl = '';
    this.consecutiveFailures = { key: '', count: 0 };
    this.consecutiveUnchangedSignatures = 0;
    this.consecutiveReadChunks = 0;
    this.lastReadChunkPartial = false;
    this.lastSignature = '';
    this.lastExactSignature = '';
    this.stallActionKeys = [];
    this.lastResults = [];
    this.lastResultByAction = {};
  }

  clearRetainedReadResults(notice = false) {
    this.retainedReadResults = [];
    this.retainedReadResultChars = 0;
    this.unretainedReadResultCount = 0;
    this.retainedReadResultsCleared = notice;
    this.lastResults = this.lastResults.filter((entry) => !READ_RESULT_ACTIONS.has(entry?.action));
    this.history = this.history.filter((entry) => !READ_RESULT_ACTIONS.has(entry?.action));
    for (const action of READ_RESULT_ACTIONS) delete this.lastResultByAction[action];
  }

  readResultArchiveSummary() {
    if (!this.retainedReadResults.length && !this.unretainedReadResultCount && !this.retainedReadResultsCleared) return undefined;
    return {
      results: this.retainedReadResults.map(({ id, action, source, detail }) => ({
        id,
        action,
        source,
        length: detail.length,
      })),
      omittedCount: this.unretainedReadResultCount,
      cleared: this.retainedReadResultsCleared,
    };
  }

  runMetrics() {
    const durationMs = this.finalMetricsRef?.durationMs ?? (this.runStartedAt ? Date.now() - this.runStartedAt : 0);
    const totals = summarizeRunMetrics(this.stepMetrics, durationMs);
    totals.retries += this.retries ?? 0;
    return totals;
  }

  syncFinalMetrics() {
    if (this.finalMetricsRef) updateFinalMetrics(this.finalMetricsRef, this.runMetrics());
  }

  emitMetrics() {
    this.onMetrics({ steps: this.stepMetrics, totals: this.runMetrics() });
  }

  trackQueryAbort(signal, onSent) {
    const stepMetric = this.stepMetric;
    const usageState = { stepMetric, pending: false, settled: false, missingAbortedUsage: false, lateUsage: null };
    const settle = () => settleQueryUsage(usageState);
    const query = {
      id: '',
      sent: false,
      response: undefined,
      step: this.currentStep,
      usageState,
      settle,
      options: {
        signal,
        onSent: (queryId = '') => {
          query.sent = true;
          if (typeof queryId === 'string' && queryId) {
            query.id = queryId;
            this.trackedQueriesById.set(queryId, query);
          }
          if (!usageState.settled && !usageState.pending && stepMetric) {
            usageState.pending = true;
            stepMetric.pendingTokenQueries = (stepMetric.pendingTokenQueries || 0) + 1;
          }
          onSent?.(queryId);
        },
        onAbortedResult: (msg) => {
          query.response = usageState.lateUsage ? { ...msg, usage: usageState.lateUsage } : msg;
          if (msg && typeof msg === 'object') settle();
          this.recordAbortedQueryMetrics(stepMetric, msg, usageState);
        },
      },
    };
    return query;
  }

  async queryBridgeAction(params, options = {}, { forceAttachments = false } = {}) {
    const bridgeClient = this.bridgeClient;
    const usesAttachments = typeof params.resultSchemaPreviousAnswer !== 'string' && this.runAttachments.length > 0;
    const tracksConnection = usesAttachments
      && typeof bridgeClient?.connect === 'function'
      && Number.isInteger(bridgeClient.connectionGeneration);
    let queryParams = params;
    let attachmentsToSend = params.attachments;
    let connectionGeneration = null;
    if (tracksConnection) {
      await bridgeClient.connect();
      connectionGeneration = bridgeClient.connectionGeneration;
      attachmentsToSend = forceAttachments || connectionGeneration !== this.attachmentConnectionGeneration
        ? this.runAttachments
        : params.attachments;
      queryParams = { ...params, attachmentsExpected: true };
      if (attachmentsToSend?.length) queryParams.attachments = attachmentsToSend;
      else delete queryParams.attachments;
    }
    const response = await bridgeClient.queryAction(queryParams, {
      ...options,
      onSent: (queryId) => {
        this.preQueryFailure = null;
        if (tracksConnection && attachmentsToSend?.length) {
          this.attachmentConnectionGeneration = connectionGeneration;
        }
        options.onSent?.(queryId);
      },
    });
    this.preQueryFailure = null;
    if (!response?.attachmentsMissing || forceAttachments || !usesAttachments) {
      return response;
    }
    this.retries = (this.retries ?? 0) + 1;
    return this.queryBridgeAction(params, options, { forceAttachments: true });
  }

  async pauseAfterQuery(snapshot, query, reason) {
    await this.enterPause(reason);
    if (this.isStopped || !query?.sent || this.queryTokenTotal(query.response) !== null) return '';
    const unavailable = this.reportUnavailableQueryTokens(query.response, snapshot, query.step);
    return unavailable && !await this.confirmUnmeteredContinuation(unavailable) ? unavailable : '';
  }

  recordAbortedQueryMetrics(stepMetric, msg, usageState) {
    if (!stepMetric || !msg || typeof msg !== 'object') return;
    const { confirmed } = this.queryTokenAccounting(msg);
    const hasUsage = Boolean(msg.usage && typeof msg.usage === 'object') || confirmed !== null;
    const queryId = typeof msg.id === 'string' && msg.id ? msg.id : '';
    if (queryId && this.recordedAbortedQueryIds.has(queryId)) return;
    if (!queryId && (hasUsage ? stepMetric.usage : stepMetric.tokenTotalMissing)) return;
    const missingReports = stepMetric.missingTokenReports ?? 0;
    accumulateBridgeMetrics(stepMetric, msg);
    if (usageState && stepMetric.missingTokenReports > missingReports) {
      usageState.missingAbortedUsage = true;
      reconcileLateQueryUsage(usageState);
    }
    if (!stepMetric.usage && confirmed === null && !stepMetric.tokenTotalMissing) return;
    if (queryId) this.recordedAbortedQueryIds.add(queryId);
    if (!this.stepMetrics.includes(stepMetric)) {
      this.stepMetrics.push(stepMetric);
    }
    this.totalTokens += confirmed ?? 0;
    this.emitMetrics();
    this.syncFinalMetrics();
  }

  recordLateUsage(usage, step = null, queryId = null) {
    if (!usage || typeof usage !== 'object') return;
    const query = this.trackedQueriesById.get(queryId);
    if (query) query.response = { ...query.response, usage };
    const confirmed = applyLateUsage(this.stepMetrics, this.stepMetric, this.currentStep, query?.usageState, usage, step);
    if (confirmed === undefined) return;
    this.totalTokens += confirmed ?? 0;
    this.emitMetrics();
    this.syncFinalMetrics();
  }

  createLateUsageHandler() {
    const trackedQueries = new Map();
    for (const [id, query] of this.trackedQueriesById) trackedQueries.set(id, query.usageState);
    return createCompletedUsageRecorder({
      stepMetrics: this.stepMetrics,
      activeMetric: this.stepMetric,
      currentStep: this.currentStep,
      onMetrics: this.onMetrics,
      trackedQueries,
      finalMetrics: this.finalMetricsRef,
      durationMs: this.finalMetricsRef?.durationMs ?? (this.runStartedAt ? Date.now() - this.runStartedAt : 0),
      retries: this.retries ?? 0,
    });
  }

  async timeAction(field, run) {
    const startedAt = Date.now();
    try {
      return await run();
    } finally {
      if (this.stepMetric) {
        this.stepMetric[field] += Date.now() - startedAt;
        this.emitMetrics();
      }
    }
  }

  async runLoop({
    goal,
    targetTabId,
    bridgeClient,
    backend,
    model,
    effort,
    threadContext,
    conversationId,
    resume,
    readContinuation,
    vision,
    screenToModel,
    scope,
    mcp,
    mcpGoal,
    maxConsecutiveFailures,
    maxUnchangedSteps,
    maxReadChunks,
    maxTokens,
    closeTabsOnSuccess,
    attachments,
    userInstructions,
    siteNotes,
    replayPath,
    replayInputs,
    confirmRiskyActions,
    allowRisky,
    allowedHosts,
    riskyHostRules,
    confirmedOrigins,
    onConfirmRisky,
    previewPlanBeforeRun,
    onConfirmPlan,
    resultSchema,
  }) {
    await this.refreshSecretVault();
    if (this.isStopped) return { success: false, outcome: this.stopOutcome, reason: this.stopReason || t('agent.stopped') };
    if (siteNotes !== undefined) {
      this.siteNotes = normalizeSiteNotes(siteNotes);
    } else {
      const storedSiteNotes = await this.withRunTimeLimit(() => globalThis.chrome?.storage?.local?.get(SITE_NOTES_KEY));
      this.siteNotes = normalizeSiteNotes(storedSiteNotes?.[SITE_NOTES_KEY]);
    }
    if (this.isStopped) return { success: false, outcome: this.stopOutcome, reason: this.stopReason || t('agent.stopped') };
    this.resultSchema = normalizeResultSchema(resultSchema);
    this.assertSafeResultSchema();
    goal = this.secretVault.redact(goal);
    threadContext = this.secretVault.redact(threadContext);
    userInstructions = this.secretVault.redact(userInstructions);
    resume = this.secretVault.redact(resume);
    if (this.secretVault.entries.length && attachments?.length) throw new Error(t('agent.secretAttachmentsDisallowed'));
    if (maxConsecutiveFailures !== undefined) this.maxConsecutiveFailures = maxConsecutiveFailures;
    if (maxUnchangedSteps !== undefined) this.maxUnchangedSteps = maxUnchangedSteps != null ? maxUnchangedSteps : 6;
    if (maxReadChunks !== undefined) this.maxReadChunks = maxReadChunks != null ? maxReadChunks : DEFAULT_MAX_READ_CHUNKS;
    if (maxTokens !== undefined) this.maxTokens = maxTokens;
    this.actionGuard.reset({ confirmRiskyActions, allowRisky, allowedHosts, riskyHostRules, onConfirmRisky, mcpGoal, resume, confirmedOrigins });
    if (previewPlanBeforeRun !== undefined) this.previewPlanBeforeRun = previewPlanBeforeRun === true;
    if (onConfirmPlan !== undefined) this.onConfirmPlan = typeof onConfirmPlan === 'function' ? onConfirmPlan : null;
    this.planApproved = Boolean(resume && !resume.historyRetry);
    this.lastObservedOrigin = resume && !resume.historyRetry ? '' : null;
    this.goal = resume?.historyRetry
      ? historyRetryGoal(goal, resume.step)
      : resume ? continuationGoal(goal) : goal;
    this.runAttachments = mcpGoal ? [] : Array.isArray(attachments) ? attachments : [];
    this.pendingAttachments = this.runAttachments;
    this.attachmentConnectionGeneration = null;
    this.tabs.reset(targetTabId, closeTabsOnSuccess);
    this.bridgeClient = bridgeClient;
    this.backend = backend;
    this.model = model;
    this.effort = effort || (!backend || backend === 'agy' ? 'low' : undefined);
    this.mcpGoal = mcpGoal === true;
    this.mcpAllowedHosts = this.mcpGoal ? normalizeMcpAllowedHosts(allowedHosts) : [];
    this.mcp = mcp === true || this.mcpGoal;
    this.scope = this.mcp ? 'browser' : normalizeExecScope(scope);
    if (this.scope === 'computer' && this.isScheduled) throw new Error(t('agent.computerScheduledError'));
    if (this.scope === 'computer' && this.secretVault.entries.length) throw new Error(t('agent.computerSecretError'));
    this.desktopMode = this.scope === 'computer';
    this.clearDesktopObservation();
    this.vision = !this.mcpGoal && this.secretVault.entries.length === 0 && vision !== false;
    this.browserScreenToModel = !this.mcp && this.secretVault.entries.length === 0 && modelScreenAllowed({ enabled: screenToModel, scope: this.scope, isScheduled: this.isScheduled });
    this.screenToModel = this.scope === 'computer' || this.browserScreenToModel;
    this.threadContext = Array.isArray(threadContext) ? threadContext : [];
    this.conversationId = conversationId || '';
    this.userInstructions = userInstructions || '';
    const abortController = this.abortController;
    this.stepOffset = Number.isInteger(resume?.step) ? resume.step : 0;
    this.currentStep = this.stepOffset;
    this.history = Array.isArray(resume?.history) ? resume.history.map(({ step, action, status, reason, url, result }) => ({
      step, action, status, reason, url, result,
    })) : [];
    this.panelShotTimeouts = 0;
    this.panelShotPending = false;
    this.modelFrames = 0;
    this.retries = 0;
    this.stepMetrics = [];
    this.stepMetric = null;
    this.restoredStepMetric = null;
    this.resetRunTrackingState();
    this.clearRetainedReadResults();
    this.nextReadResultId = 1;
    this.#readContinuationIdentity = JSON.stringify([
      goal, this.conversationId, backend, this.scope, Boolean(allowRisky),
      this.actionGuard.confirmRiskyActions, this.actionGuard.allowedHosts, this.actionGuard.riskyHostRules,
    ]);
    const continuation = readContinuations.get(readContinuation);
    readContinuations.delete(readContinuation);
    if (resume && !resume.historyRetry && !this.isScheduled && !this.mcp
      && continuation?.identity === this.#readContinuationIdentity
      && JSON.stringify(continuation.secrets) === JSON.stringify(this.secretVault.entries)) {
      this.#pendingReadContinuation = continuation;
    }
    this.downloads.clearDownloadSources();
    this.totalTokens = 0;
    this.lastElements = [];
    this.activeReplay = resume || this.resultSchema || this.scope === 'computer' ? null : normalizeReplayPath(replayPath);
    this.replayIndex = 0;
    this.replayPending = null;
    this.replaySteps = [];
    this.replayInputValues = [];
    this.replayRecordingInvalid = Boolean(resume) || this.scope === 'computer';
    const turnState = { discardedObservations: 0, stabilizedDiscardedObservations: 0, recoveringActionFailure: false };
    let discardedObservationStep;
    const discardObservation = async () => {
      this.cdpController.clearModelShot?.(this.targetTabId);
      const stableDocument = await this.waitForStableObservationDocument();
      if (this.isStopped || this.pauseRequested) return false;
      if (discardedObservationStep !== this.currentStep) {
        discardedObservationStep = this.currentStep;
        turnState.discardedObservations = 0;
        turnState.stabilizedDiscardedObservations = 0;
      }
      return stableDocument
        ? ++turnState.stabilizedDiscardedObservations >= MAX_STABLE_DISCARDED_OBSERVATIONS
        : ++turnState.discardedObservations >= 3;
    };

    try {
      if (this.tabs.tracksScheduledActivation) await this.tabs.startWatchingActivation();
      await this.tabs.rememberOpenTabs();
      if (Number.isInteger(targetTabId)) {
        await this.tabs.ensureAgentTabGroup(targetTabId, { preserveExistingGroup: true });
      }
      this.onStatusChange({ status: 'running', text: t('agent.status.running') });
      if (this.activeReplay?.steps.some(({ action }) => this.actionScopeError(action))) {
        this.activeReplay = null;
        this.replayRecordingInvalid = true;
        const reason = t('agent.replaySkippedReadOnly');
        this.history.push({ step: this.currentStep, action: 'replay', status: 'interrupted', reason });
        this.onStatusChange({ status: 'running', text: reason });
      }
      if (this.activeReplay && !replayInputsComplete(this.activeReplay, replayInputs)) {
        this.activeReplay = null;
        this.replayRecordingInvalid = true;
        const reason = t('replay.inputsMissing');
        this.history.push({ step: this.currentStep, action: 'replay', status: 'interrupted', reason });
        this.onStatusChange({ status: 'running', text: reason });
      }
      const checkReadContinuation = (document) => {
        const pendingContinuation = this.#pendingReadContinuation;
        if (pendingContinuation && (pendingContinuation.location.tabId !== this.targetTabId
          || !sameContinuationDocument(document, pendingContinuation.location.document))) {
          this.#pendingReadContinuation = undefined;
          this.actionGuard.riskyState.confirmedOrigins.clear();
        }
      };
      const restoreReadContinuation = (document, snapshot) => {
        this.#readContinuationDocument = { tabId: this.targetTabId, document };
        const continuation = this.#pendingReadContinuation;
        this.#pendingReadContinuation = undefined;
        if (continuation && document && !this.observeFailureReason && !snapshot.observationIncomplete) {
          this.#hasReadEvidence = true;
          this.history = continuation.history;
          this.retainedReadResults = continuation.results;
          this.retainedReadResultChars = continuation.chars;
          this.unretainedReadResultCount = continuation.omittedCount;
          this.nextReadResultId = continuation.nextId;
        }
      };
      while (this.isRunning && !this.isStopped) {
        const observation = await observeTurn(this, turnState, { abortController, discardObservation, checkReadContinuation, restoreReadContinuation });
        if (observation === TURN_STOPPED) break;
        if (!observation) continue;
        if (observation.result) return observation.result;

        const manualCaptchas = manualCaptchasOf(observation.snapshot?.captchas);
        const manualCaptcha = manualCaptchas[0] || null;
        if (!manualCaptcha) {
          this.captchaManualKey = '';
        } else if (this.scope !== 'read-only' && !this.isScheduled && !this.mcpGoal) {
          const captchaKey = captchaSignature(manualCaptchas);
          if (this.captchaManualKey !== captchaKey) {
            this.captchaManualKey = captchaKey;
            this.restoreStepState(observation.stepBackup);
            this.onStepLog({
              step: this.currentStep,
              url: observation.snapshot?.url || '',
              action: 'captcha',
              reason: t('agent.captchaDetected', { kind: manualCaptcha.kind }),
              badge: 'auto',
              status: t('agent.captchaDetectedStep'),
            });
            await this.enterPause(t('agent.captchaManualPause', { kind: manualCaptcha.kind }));
            if (this.isStopped || !this.isRunning) break;
            continue;
          }
        }

        const prepared = await prepareTurnQuery(this, turnState, observation, { replayInputs, discardObservation });
        if (prepared === TURN_STOPPED) break;
        if (!prepared) continue;
        if (prepared.result) return prepared.result;
        const query = await queryTurnAction(this, turnState, observation, prepared, discardObservation);
        if (query === TURN_STOPPED) break;
        if (!query) continue;
        if (query.result) return query.result;

        const execution = await executeTurnAction(this, turnState, observation, prepared, query, discardObservation);
        if (execution === TURN_STOPPED) break;
        if (execution?.result) return execution.result;
      }

      return { success: false, outcome: this.stopOutcome, reason: this.stopReason || t('agent.stopped') };
    } catch (error) {
      if (this.isStopped && !(error instanceof RunTimeLimitError)) {
        return { success: false, outcome: this.stopOutcome, reason: this.stopReason || t('agent.stopped') };
      }
      if (!(error instanceof RunTimeLimitError)) throw error;
      return this.stopForRunTimeLimit();
    } finally {
      this.tabs.stopWatchingActivation();
      this.pauseRequested = false;
      this.isPaused = false;
      this.turnAbortController = null;
      if (this.pauseWaiter) {
        const resolve = this.pauseWaiter;
        this.pauseWaiter = null;
        resolve('');
      }
      abortController.abort();
      this.clearDesktopObservation();
      await (turnState.debuggerRelease ?? this.releaseDebugger());
      this.isRunning = false;
    }
  }

  readChunkLimitReached() {
    return this.maxReadChunks > 0 && this.consecutiveReadChunks >= this.maxReadChunks;
  }

  stopForReadChunkLimit(snapshot) {
    const limitReason = this.isScheduled
      ? t('agent.readChunksReachedScheduled', { count: this.consecutiveReadChunks })
      : t('agent.readChunksReached', { count: this.consecutiveReadChunks, summary: this.formatProgressSummary() });
    const reason = this.lastReadChunkPartial ? `${limitReason}\n\n${PARTIAL_READ_NOTICE}` : limitReason;
    this.stopForLimit({
      url: snapshot.url,
      action: 'read_limit',
      status: t('step.status.read'),
      reason,
      outcome: LIMIT_OUTCOME.READ_CHUNKS,
    });
    return { aborted: true, outcome: LIMIT_OUTCOME.READ_CHUNKS, reason };
  }

  stopForRunTimeLimit() {
    const reason = this.isScheduled
      ? t('agent.timeReachedScheduled', { seconds: Math.round(this.maxDurationMs / 1000) })
      : t('agent.timeReached', { summary: this.formatProgressSummary() });
    return this.stopForLimit({
      action: 'timeout',
      status: t('step.status.time'),
      reason,
      outcome: LIMIT_OUTCOME.TIME,
    });
  }

  async executeStepAction(action, target, decision, document, reportResult, connectionGeneration, batchIndex) {
    let outcome;
    try {
      outcome = await this.timeAction('actionMs', () => this.executeAction(action, target, decision.enterDestination, decision.riskyApproval, document, connectionGeneration));
    } catch (error) {
      reportResult?.(error instanceof RunTimeLimitError ? 'time_limit' : this.isStopped ? 'aborted' : 'action_failed', batchIndex);
      throw error;
    }
    if (outcome?.paused) return outcome;
    const code = outcome?.approvalStale ? 'approval_changed'
      : this.isStopped ? 'aborted'
        : outcome?.ok === false ? actionFailureCode(outcome.reason) : 'success';
    reportResult?.(code, batchIndex);
    return outcome;
  }

  async runBatch(snapshot, action, modelReason, document, { skip, reportResult, connectionGeneration } = {}) {
    const subActions = Array.isArray(action?.actions) ? action.actions : [];
    const scopeError = this.actionScopeError(action) || this.actionGuard.goalActionError(action);
    if (scopeError) {
      skip?.('scope_blocked');
      const failure = this.recordFailure(snapshot, action, scopeError);
      return failure?.aborted ? failure : { ok: false };
    }
    const total = subActions.length;
    const initialTabId = this.targetTabId;
    let batchCurrentUrl = snapshot?.url || '';
    const pauseBatch = (completed) => {
      skip?.('paused', completed);
      if (completed === 0) return { paused: true };
      this.recordBatchInterruption(snapshot, `Paused after ${completed}/${total} actions. Remaining actions were not run.`);
      return { ok: false };
    };

    for (let i = 0; i < total; i++) {
      if (this.isStopped) break;
      if (this.pauseRequested) return pauseBatch(i);
      this.assertRunTimeRemaining();

      const sub = subActions[i];
      if (this.readChunkLimitReached() && requestsMoreReadChunks(sub)) {
        skip?.('blocked', i);
        return this.stopForReadChunkLimit(snapshot);
      }
      let targetElement = null;
      if (sub?.ref && snapshot?.interactiveElements) {
        targetElement = snapshot.interactiveElements.find((el) => String(el.ref) === String(sub.ref)) || null;
      }
      const subSnapshot = batchCurrentUrl === (snapshot?.url || '') ? snapshot : { ...snapshot, url: batchCurrentUrl };
      const riskyDecision = await this.actionGuard.enforceRiskyAction(subSnapshot, sub, targetElement);
      if (riskyDecision.status === 'paused' || this.pauseRequested) return pauseBatch(i);
      if (riskyDecision.status === 'needs_confirm') {
        skip?.('needs_confirm', i);
        return { aborted: true, outcome: 'needs_confirm', reason: riskyDecision.reason };
      }
      if (riskyDecision.status === 'stop') {
        skip?.(riskyDecision.confirmationStopped ? 'confirmation_stopped' : 'stopped', i);
        return { aborted: true, outcome: this.stopOutcome, reason: riskyDecision.reason };
      }
      if (riskyDecision.status === 'skip' || riskyDecision.status === 'blocked') {
        skip?.(riskyDecision.status === 'skip' ? 'user_skipped' : 'blocked', i);
        if (i < total - 1) {
          const cause = riskyDecision.status === 'blocked' ? 'host rule blocked risky action' : 'user skipped risky action';
          this.recordBatchInterruption(snapshot, `Stopped after ${i + 1}/${total} actions: ${cause}. Remaining actions were not run.`);
        }
        return { ok: false };
      }
      const documentMatches = !document || await this.observationDocumentMatches(document);
      if (this.isStopped) return { ok: false };
      if (this.pauseRequested) return pauseBatch(i);
      if (!documentMatches) {
        skip?.('stale_document', i);
        if (i === 0) return { stale: true };
        this.cdpController.clearModelShot?.(initialTabId);
        this.recordBatchInterruption(snapshot, `Stopped after ${i}/${total} actions: document changed. Remaining actions were not run.`);
        return { ok: false, interrupted: true };
      }
      this.assertRunTimeRemaining();

      let outcome;
      let failed = false;
      let failReason = '';
      try {
        outcome = await this.executeStepAction(sub, targetElement, riskyDecision, document, reportResult, connectionGeneration, i);
        if (outcome?.paused) return pauseBatch(i);
        if (outcome?.approvalStale) {
          this.actionGuard.skipRiskyAction(snapshot, sub, CHANGED_REVIEW_SKIP);
          if (i < total - 1) this.recordBatchInterruption(snapshot, `Stopped after ${i + 1}/${total} actions: approved action changed. Remaining actions were not run.`);
          return { ok: false };
        }

        if (outcome && outcome.ok === false) {
          failed = true;
          failReason = outcome.reason;
        }
      } catch (e) {
        if (e instanceof RunTimeLimitError) throw e;
        failed = true;
        failReason = e.message || 'action_failed';
      }

      if (this.isStopped) return { ok: false };

      if (failed) {
        const failResult = this.recordFailure(snapshot, sub, failReason, failureDetail(outcome));
        if (i < total - 1) {
          this.recordBatchInterruption(snapshot, `Stopped after ${i + 1}/${total} actions: action failed. Remaining actions were not run.`);
        }
        if (failResult?.aborted) {
          return { aborted: true, reason: failResult.reason };
        }
        this.onStatusChange({ status: 'running', text: t('agent.status.stepRetry', { step: this.currentStep }) });
        return { ok: false };
      }

      this.recordSuccess(snapshot, sub, modelReason, outcome);
      if (!this.pauseRequested) this.onStatusChange({ status: 'running', text: t('agent.status.stepDone', { step: this.currentStep }) });
      const quietMs = i < total - 1 && isTypingAction(sub) ? BATCH_TYPING_QUIET_MS : undefined;
      await this.afterAction(snapshot, sub, { quietMs });

      if (this.isStopped) return { ok: false };

      if (i < total - 1) {
        if (this.pauseRequested) return pauseBatch(i + 1);
        let interruption = null;
        if (this.targetTabId !== initialTabId) {
          interruption = 'new tab opened';
        } else if (typeof this.cdpController?.hasBlockingDialog === 'function' ? this.cdpController.hasBlockingDialog() : Boolean(this.cdpController?.pendingDialog)) {
          interruption = 'dialog opened';
        } else {
          let currentUrl = null;
          if (typeof chrome !== 'undefined' && chrome.tabs?.get && this.targetTabId) {
            currentUrl = await this.tabs.currentTabUrl(this.targetTabId);
            if (this.pauseRequested) return pauseBatch(i + 1);
          }
          if (currentUrl) batchCurrentUrl = currentUrl;
          if (currentUrl && !samePageRoute(snapshot?.url, currentUrl)) {
            interruption = 'page navigated';
          } else if (document && !await this.observationDocumentMatches(document)) {
            interruption = 'document changed';
          }
        }

        if (this.pauseRequested) return pauseBatch(i + 1);
        if (interruption) {
          skip?.(interruption === 'new tab opened' ? 'tab_changed' : interruption === 'dialog opened' ? 'dialog_open' : 'stale_document', i + 1);
          this.cdpController.clearModelShot?.(initialTabId);
          this.recordBatchInterruption(snapshot, `Stopped after ${i + 1}/${total} actions: ${interruption}. Remaining actions were not run.`);
          return { ok: false, interrupted: true };
        }
      }
    }

    return { ok: true };
  }

  recordBatchInterruption(snapshot, reason) {
    this.history.push({
      step: this.currentStep,
      action: 'batch',
      status: 'interrupted',
      reason: redactUrlsInText(reason),
      url: publicPageUrl(snapshot?.url),
    });
    this.onStepLog({
      step: this.currentStep,
      url: snapshot?.url,
      action: 'batch',
      reason,
      badge: 'auto',
      status: t('history.markdown.stepBatchStopped'),
    });
  }

  rememberAction(action, { yielded = false } = {}) {
    const actionType = action?.action?.toLowerCase() || '';
    this.repeatState = {
      ...(this.repeatState || {}),
      lastActionType: actionType,
      lastActionRef: action?.ref || '',
      lastActionYielded: yielded,
    };
  }

  yieldsNewResult(action, detail) {
    const actionType = action?.action?.toLowerCase() || '';
    if (!RESULT_ACTIONS.has(actionType) || !detail) return false;
    const current = { hash: hashText(detail), call: resultCallKey(action) };
    const previous = this.lastResultByAction[actionType];
    this.lastResultByAction[actionType] = current;
    return previous !== undefined && previous.hash !== current.hash && previous.call !== current.call;
  }

  recordHistory(snapshot, action, status, reason, result, options) {
    const actionType = action?.action?.toLowerCase() || '';
    const desktopAction = DESKTOP_ACTIONS.includes(actionType);
    this.rememberAction(action, options);
    this.history.push(this.secretVault.redact({
      step: this.currentStep,
      action: actionType,
      ref: action?.ref,
      text: desktopAction ? undefined : redactUrlsInText(this.secretVault.redact(action?.text)),
      url: desktopAction ? '' : publicPageUrl(snapshot?.url),
      reason: desktopAction
        ? t(status === 'success' ? 'history.markdown.stepAutoSucceeded' : status === 'skipped' ? 'history.markdown.stepBlocked' : 'step.status.failed')
        : redactUrlsInText(this.secretVault.redact(reason)),
      status,
      result: result && !desktopAction ? clipSnippet(redactUrlsInText(this.secretVault.redact(String(result))), 200) : undefined,
    }));
  }

  recordSkippedAction(snapshot, action, reason) {
    this.consecutiveFailures = { key: '', count: 0 };
    this.replayRecordingInvalid = true;
    this.activeReplay = null;
    this.recordHistory(snapshot, action, 'skipped', reason);
  }

  updateOpenedUncontrollableUrl(action) {
    const actionType = action?.action?.toLowerCase() || '';
    if ((actionType === 'new_tab' || actionType === 'navigate') && isUncontrollableUrl(action?.url)) {
      this.openedUncontrollableUrl = String(action.url).trim();
    } else if (['new_tab', 'navigate', 'switch_tab', 'history', 'close_tab'].includes(actionType)) {
      this.openedUncontrollableUrl = '';
    }
  }

  canCompleteOpenedUncontrollable(snapshot) {
    return Boolean(
      this.observeFailureReason === PAGE_UNCONTROLLABLE
      && !this.isScheduled
      && !this.mcpGoal
      && this.openedUncontrollableUrl
      && isUncontrollableUrl(snapshot?.url)
      && urlsEqualIgnoreHash(this.openedUncontrollableUrl, snapshot?.url),
    );
  }

  recordSuccess(snapshot, action, modelReason, outcome) {
    this.consecutiveFailures = { key: '', count: 0 };
    const actionType = action?.action?.toLowerCase() || '';
    this.updateOpenedUncontrollableUrl(action);
    this.actionGuard.noteActionResult(actionType, READ_ONLY_ACTIONS.has(actionType));
    const yielded = this.yieldsNewResult(action, outcome?.detail);
    if (READ_CHUNK_ACTIONS.has(actionType) && outcome?.ok) {
      this.consecutiveReadChunks += 1;
      this.lastReadChunkPartial = !outcome.download?.exact || Boolean(outcome.download.nextCursor);
    }
    if (outcome?.detail) {
      this.lastResults.push({
        action: actionType,
        target: LOCAL_ACTIONS.includes(actionType) ? action.path : undefined,
        detail: outcome.detail,
        ...(actionType === 'javascript' && action.maxLength != null ? { maxLength: action.maxLength } : {}),
      });
      this.retainReadResult(snapshot, action, outcome.detail);
    }
    this.recordHistory(snapshot, action, 'success', action?.reason || '', outcome?.detail, { yielded });
    if (DESKTOP_ACTIONS.includes(actionType)) {
      this.onStepLog({
        step: this.currentStep,
        url: '',
        action: actionType,
        reason: t('history.markdown.stepAutoSucceeded'),
        badge: 'auto',
        status: t('history.markdown.stepAutoSucceeded'),
      });
      return;
    }
    const inputValue = typeof action.text === 'string' && ['type', 'form_input', 'dialog'].includes(actionType)
      ? this.secretVault.redact(action.text)
      : undefined;
    const displayText = inputValue ?? action.text;
    this.onStepLog({
      step: this.currentStep,
      url: snapshot.url,
      action: `${actionType} ${action.ref ? `[Ref ${action.ref}]` : ''} ${displayText ? `"${displayText}"` : ''} ${action.go || ''} ${action.tool || ''} ${action.url ? action.url : ''}`.replace(/\s+/g, ' ').trim(),
      ...(inputValue ? { inputValue } : {}),
      reason: modelReason || action.reason,
      badge: 'auto',
      status: (actionType === 'save_pdf' || actionType === 'save_download') && outcome?.downloadState !== 'completed'
        ? t('step.status.downloadUnconfirmed')
        : t('history.markdown.stepAutoSucceeded'),
      screenshot: this.panelShotOf(snapshot),
    });
  }

  retainReadResult(snapshot, action, detail) {
    const actionType = action?.action?.toLowerCase() || '';
    if (this.isStopped || !['read', 'extract_table'].includes(actionType) || typeof detail !== 'string' || !detail) return;
    this.#hasReadEvidence = true;
    const safeDetail = redactUrlsInText(this.secretVault.redact(detail));
    const length = safeDetail.length;
    if (this.retainedReadResults.length >= READ_RESULT_ARCHIVE_LIMITS.maxResults
      || length > READ_RESULT_ARCHIVE_LIMITS.maxResultChars
      || this.retainedReadResultChars + length > READ_RESULT_ARCHIVE_LIMITS.maxTotalChars) {
      this.unretainedReadResultCount += 1;
      return;
    }
    const id = `r${this.nextReadResultId}`;
    this.nextReadResultId += 1;
    this.retainedReadResults.push({
      id,
      action: actionType,
      source: publicPageUrl(snapshot?.url || ''),
      detail: safeDetail,
    });
    this.retainedReadResultChars += length;
  }

  recordFailure(snapshot, action, reason, detail) {
    this.activeReplay = null;
    this.replayRecordingInvalid = true;
    const actionType = action?.action?.toLowerCase() || '';
    this.updateOpenedUncontrollableUrl(action);
    this.actionGuard.noteActionResult(actionType, READ_ONLY_ACTIONS.has(actionType));
    if (detail) this.lastResults.push({ action: actionType, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
    const actionKey = DESKTOP_ACTIONS.includes(actionType)
      ? JSON.stringify([actionType, action.id, actionType === 'desktop_launch' ? action.text?.trim() : undefined, String(reason || '').split('\n')[0]])
      : LOCAL_ACTIONS.includes(actionType)
        ? JSON.stringify([actionType, action.path, action.command, action.cwd, String(reason || '').split('\n')[0]])
        : `${actionType}:${action?.ref || ''}:${action?.text || ''}:${action?.tool || ''}:${action?.url || ''}:${action?.go || ''}:${reason || ''}`;
    if (this.consecutiveFailures?.key === actionKey) {
      this.consecutiveFailures.count += 1;
    } else {
      this.consecutiveFailures = { key: actionKey, count: 1 };
    }
    return this.reportFailure(snapshot, action, reason, this.consecutiveFailures.count);
  }

  noteObserveFailure(snapshot, reason) {
    const key = `${this.targetTabId}:${reason}`;
    this.observeFailures = this.observeFailures.key === key
      ? { key, count: this.observeFailures.count + 1 }
      : { key, count: 1 };
    const failResult = this.reportFailure(snapshot, { action: 'snapshot' }, reason, this.observeFailures.count, { observationOnly: true });
    return failResult.aborted ? { success: false, reason: failResult.reason } : null;
  }

  reportFailure(snapshot, action, reason, count, { observationOnly = false } = {}) {
    const actionType = action?.action?.toLowerCase() || '';
    const aborted = Boolean(this.maxConsecutiveFailures && count >= this.maxConsecutiveFailures);
    const abortReason = !aborted
      ? null
      : reason === PAGE_UNCONTROLLABLE
        ? `${PAGE_UNCONTROLLABLE}: ${publicPageUrl(snapshot?.url) || t('agent.unknownPage')}`
        : t('agent.repeatedFailureAbort', { count, detail: reason || actionType });
    const retryReason = formatRetryFailureReason(actionType, reason);
    const historyReason = abortReason || (GUIDED_FAILURES.has(reason) ? retryReason : t('agent.failureReason', { reason }));
    const stepReason = abortReason || retryReason;
    if ([historyReason, stepReason, abortReason].some((text) => String(text ?? '').length > FAILURE_REASON_CAP)) {
      console.debug('Action failure reason truncated:', this.secretVault.redact(reason));
    }
    const shownHistory = capFailureText(this.secretVault.redact(historyReason));
    const shownStep = capFailureText(this.secretVault.redact(stepReason));
    const shownAbort = aborted ? capFailureText(this.secretVault.redact(abortReason)) : '';

    const desktopAction = DESKTOP_ACTIONS.includes(actionType);
    this.recordHistory(snapshot, action, 'failed', shownHistory);
    this.onStepLog({
      step: this.currentStep,
      url: desktopAction ? '' : snapshot?.url || '',
      action: actionType,
      reason: desktopAction ? t(aborted ? 'step.status.aborted' : 'step.status.failed') : shownStep,
      ...(observationOnly ? { observationOnly } : {}),
      badge: 'blocked',
      status: t(aborted ? 'step.status.aborted' : 'step.retry'),
    });

    if (aborted) {
      this.onStatusChange({ status: 'error', text: shownAbort });
      return { aborted: true, reason: shownAbort };
    }
    return { aborted: false };
  }

  async afterAction(snapshotBefore, action, { quietMs } = {}) {
    const actionType = action?.action?.toLowerCase() || '';
    if (DESKTOP_ACTIONS.includes(actionType)) return;
    const key = String(action?.key || '').toLowerCase();
    const skipSettle = actionType === 'hover' || actionType === 'scroll' || actionType === 'list_tabs' || actionType === 'snapshot' || actionType === 'read_console' || actionType === 'read_network' || actionType === 'read' || actionType === 'extract_table' || actionType === 'wait' || actionType === 'find_search' || actionType === 'list_tools' || actionType === 'close_tab' || LOCAL_ACTIONS.includes(actionType) || (actionType === 'press_key' && (key === 'escape' || key === 'esc'));
    await this.timeAction('settleMs', async () => {
      if (!skipSettle && typeof this.cdpController.waitForSettle === 'function') {
        await this.withRunTimeLimit(() => ignoreErrorAsync(() => this.cdpController.waitForSettle(this.targetTabId, { since: this.actionStartedAt, quietMs })));
      }
      if (actionType !== 'list_tabs') await this.withRunTimeLimit(() => this.tabs.maybeFollowOpenedTab(snapshotBefore));
      if (this.mcpGoal && !this.isStopped) {
        const tab = await this.withRunTimeLimit(() => chrome.tabs.get(this.targetTabId));
        const reason = this.tabs.goalTabError(tab);
        if (reason) throw new Error(reason);
      }
    });
  }

  elementByRef(ref) {
    if (!ref || !this.lastElements) return null;
    return this.lastElements.find((el) => String(el.ref) === String(ref)) || null;
  }

  async raceTurnQuery(queryAbortController, queryPromise) {
    let removeAbortListener = () => {};
    const queryAbortPromise = new Promise((_, reject) => {
      const rejectAbort = () => reject(Object.assign(new Error(t('agent.queryCancelled')), {
        name: 'AbortError',
        aborted: true,
        reason: queryAbortController.signal.reason,
      }));
      if (queryAbortController.signal.aborted) {
        rejectAbort();
        return;
      }
      queryAbortController.signal.addEventListener('abort', rejectAbort, { once: true });
      removeAbortListener = () => queryAbortController.signal.removeEventListener('abort', rejectAbort);
    });
    try {
      const response = Promise.race([queryPromise, queryAbortPromise]);
      response.catch(() => {});
      return await this.withRunTimeLimit(() => response);
    } catch (error) {
      if (error instanceof RunTimeLimitError) queryAbortController.abort(LIMIT_OUTCOME.TIME);
      throw error;
    } finally {
      removeAbortListener();
      if (this.turnAbortController === queryAbortController) {
        this.turnAbortController = null;
      }
    }
  }

  failStepQuery(snapshot, error, budgetExhausted) {
    const exhausted = this.tokenBudgetReason(budgetExhausted === true);
    if (exhausted) return this.stopForTokenBudget(snapshot, t('agent.retryFailureReason', { error, exhausted }));
    this.onStepLog({
      step: this.currentStep,
      url: snapshot.url,
      action: 'error',
      reason: error,
      badge: 'blocked',
      status: t('step.status.failed'),
    });
    this.stop();
    return { success: false, reason: error };
  }

  withRetryFailure(fallback, error) {
    const message = this.secretVault.redact(typeof error === 'string' ? error : error?.message) || t('agent.unknownError');
    return { ...fallback, structured: { ...fallback.structured, reason: t('agent.schemaRetryFailed', { message }) } };
  }

  validateDoneAnswer(rawAction, fallbackAnswer) {
    const reason = typeof rawAction?.reason === 'string' ? rawAction.reason : '';
    const rawText = extractDoneAnswer(rawAction, this.resultSchema)
      || reason
      || (typeof fallbackAnswer === 'string' ? fallbackAnswer : '');
    const answer = this.secretVault.redact(rawText);
    const checked = this.validateDoneText(rawText, answer);
    return {
      answer,
      validation: checked.ok
        ? { ...checked, value: redactStructuredValue(this.secretVault, checked.value) }
        : { ok: false, reason: this.secretVault.redact(checked.reason), errors: checked.errors.map((error) => this.secretVault.redact(error)) },
    };
  }

  validateDoneText(rawText, redactedText) {
    const parsed = parseResultJson(rawText);
    if (!parsed.ok) return validateStructuredAnswer(redactedText, this.resultSchema);
    const rawValidation = validateResultAgainstSchema(parsed.value, this.resultSchema);
    if (rawValidation.ok) return rawValidation;
    const keysRedacted = Object.fromEntries(Object.entries(parsed.value).map(([key, item]) => [this.secretVault.redact(key), item]));
    return validateResultAgainstSchema(keysRedacted, this.resultSchema);
  }

  async retryStructuredDone(snapshot, initialAnswer, initialValidation) {
    const fallback = {
      answer: initialAnswer,
      structured: { ok: false, reason: initialValidation.reason, errors: initialValidation.errors },
      followups: undefined,
      thought: '',
    };
    if (this.tokenBudgetReason()) return fallback;
    this.assertRunTimeRemaining();
    const queryAbortController = new AbortController();
    this.turnAbortController = queryAbortController;
    const queryStartedAt = Date.now();
    const query = this.trackQueryAbort(queryAbortController.signal, () => {
      this.retries = (this.retries ?? 0) + 1;
    });
    const queryPromise = this.queryBridgeAction(
      this.secretVault.redact({
        ...this.actionQueryContext(snapshot),
        resultSchemaError: initialValidation.reason,
        resultSchemaPreviousAnswer: initialAnswer,
      }),
      query.options,
    );
    let rawRetryResponse;
    try {
      rawRetryResponse = await this.raceTurnQuery(queryAbortController, queryPromise);
    } catch (e) {
      if (e instanceof RunTimeLimitError) throw e;
      if (!this.isStopped && queryAbortController.signal.reason === 'paused') {
        return { paused: true, abortedQuery: query };
      }
      if (this.isStopped || this.pauseRequested || e?.aborted || e?.outcome === 'stopped') {
        throw e;
      }
      return this.withRetryFailure(fallback, e);
    }
    const retryResponse = this.secretVault.redact(rawRetryResponse);
    if (this.stepMetric) {
      this.stepMetric.queryMs += Date.now() - queryStartedAt;
      accumulateBridgeMetrics(this.stepMetric, retryResponse);
      query.settle();
      this.emitMetrics();
    } else {
      query.settle();
    }
    this.recordQueryTokens(retryResponse, snapshot);
    if (this.isStopped) return { stopped: true };
    if (retryResponse?.budgetExhausted === true || (!retryResponse?.success && !retryResponse?.paused && this.tokenBudgetReason())) {
      return { budgetExhausted: true, error: retryResponse?.error || t('agent.schemaRetryError') };
    }
    if (!retryResponse?.success) {
      if (retryResponse?.paused) return { paused: true, error: retryResponse.error };
      return this.withRetryFailure(fallback, retryResponse?.error);
    }
    const retryAction = retryResponse.action;
    if (rawRetryResponse.action?.action?.toLowerCase() !== 'done') return fallback;
    if (rawRetryResponse.action.goalAchieved === false) {
      return {
        goalAchieved: false,
        answer: extractDoneAnswer(retryAction, this.resultSchema) || t('agent.goalNotAchieved'),
        thought: [retryAction.reason, retryResponse.reasoning].filter(Boolean).join('\n'),
      };
    }
    const retryChecked = this.validateDoneAnswer(rawRetryResponse.action, initialAnswer);
    return {
      answer: retryChecked.validation.ok ? JSON.stringify(retryChecked.validation.value, null, 2) : retryChecked.answer,
      structured: retryChecked.validation,
      followups: retryAction.followups,
      thought: [retryAction.reason, retryResponse.reasoning].filter(Boolean).join('\n'),
    };
  }

  actionQueryContext(snapshot) {
    return {
      goal: this.goal,
      url: snapshot.url,
      step: this.currentStep,
      backend: this.backend,
      model: this.model,
      effort: this.effort,
      remainingTokenBudget: this.maxTokens > 0 ? Math.max(0, this.maxTokens - this.totalTokens) : undefined,
      scope: this.scope,
      runId: this.runId,
      conversationId: this.conversationId,
      screenToModel: this.screenToModel,
      mcp: this.mcp ? true : undefined,
      mcpGoal: this.mcpGoal ? true : undefined,
      isScheduled: this.isScheduled ? true : undefined,
      allowedHosts: this.mcpGoal ? this.mcpAllowedHosts : undefined,
      userInstructions: this.userInstructions,
      resultSchema: this.resultSchema || undefined,
    };
  }

  buildActionQuery(snapshot, logs, repeatNote, { attachments, lastResults, screenshot, screenMeta, userNote, planOnly }) {
    const readResultArchive = this.readResultArchiveSummary();
    const snapshotRedacted = isSnapshotRedactedBy(snapshot, this.secretVault);
    const { url, ...queryContext } = this.actionQueryContext(snapshot);
    const snapshotFields = {
      url,
      title: snapshot.title,
      snapshotText: snapshot.visibleText,
      overflowNote: snapshot.blockingDialog?.reason
        ? [snapshot.overflowNote, `A dialog is open outside the MCP target scope (${snapshot.blockingDialog.reason}). Ask the user to handle it.`].filter(Boolean).join('\n')
        : snapshot.overflowNote,
      dialogMessage: snapshot.dialogMessage,
      downloadText: snapshot.downloadText || '',
      dialogType: snapshot.dialogType || '',
      siteTools: this.mcpGoal ? undefined : snapshot.siteTools || [],
    };
    if (Array.isArray(snapshot.captchas) && snapshot.captchas.length) snapshotFields.captchas = snapshot.captchas;
    const interactiveElements = Array.isArray(snapshot.interactiveElements)
      ? observationEntries(snapshotRedacted ? snapshot.interactiveElements : this.secretVault.redact(snapshot.interactiveElements))
      : snapshot.interactiveElements;
    const screenshotData = screenshot
      && typeof screenshot === 'object'
      && typeof screenshot.data === 'string'
      && typeof screenshot.mimeType === 'string'
      && RASTER_SCREENSHOT_MIME_TYPES.has(screenshot.mimeType.trim().toLowerCase())
      ? screenshot.data
      : undefined;
    const screenshotMeta = screenshotData !== undefined
      ? Object.fromEntries(Object.entries(screenshot).filter(([key]) => key !== 'data'))
      : screenshot;
    const redactedQuery = this.secretVault.redact({
      ...queryContext,
      ...(snapshotRedacted ? {} : snapshotFields),
      attachments,
      history: Array.isArray(this.history) ? this.history.slice(-QUERY_ACTION_HISTORY_LIMIT) : this.history,
      threadContext: this.threadContext,
      consoleText: logs.consoleText,
      networkText: logs.networkText,
      repeatNote: this.readChunkLimitReached()
        ? [repeatNote, `The read chunk limit for this page has been reached. Do not request more reads, table extraction, or save_download with all=true. Use the results already collected to answer or save a complete cached result.${this.lastReadChunkPartial ? ' Tell the user that the read result is partial.' : ''}`].filter(Boolean).join('\n')
        : repeatNote || '',
      controlNote: this.desktopMode
        ? [
          'Desktop mode. There is no current browser observation. Use snapshot to switch to browser mode before using browser actions.',
          screenMeta?.source === 'desktop'
            ? 'The attached desktop screenshot is the current input target. Obtain a new desktop_snapshot before each subsequent desktop input.'
            : 'There is no current desktop screenshot. Use desktop_snapshot before desktop input.',
        ].join(' ')
        : [observeControlNote(
            this.observeFailureReason,
            this.mcpGoal ? this.mcpAllowedHosts : undefined,
            this.canCompleteOpenedUncontrollable(snapshot),
          ),
          this.scope === 'computer' ? 'Browser mode. Any desktop action switches to desktop mode; use desktop_snapshot to get a fresh desktop input target.' : ''].filter(Boolean).join(' '),
      lastResults,
      ...(readResultArchive ? { readResultArchive } : {}),
      screenshot: screenshotMeta,
      screenMeta: screenshot ? screenMeta ?? this.cdpController.getModelShotInfo(this.targetTabId) ?? undefined : undefined,
      siteNote: siteNoteForUrl(this.siteNotes, snapshot?.url),
      userNote,
      planOnly,
    });
    return {
      ...redactedQuery,
      ...(snapshotRedacted ? snapshotFields : {}),
      interactiveElements,
      screenshot: screenshotData !== undefined
        ? { ...redactedQuery.screenshot, data: screenshotData }
        : redactedQuery.screenshot,
    };
  }

  get needsPlanApproval() {
    return this.previewPlanBeforeRun && !this.isScheduled && !this.activeReplay && !this.planApproved;
  }

  async requestPlanApproval(snapshot, logs, repeatNote) {
    if (!this.onConfirmPlan) return;
    this.assertRunTimeRemaining();
    this.onStatusChange({ status: 'thinking', text: t('agent.status.planning') });

    const queryAbortController = new AbortController();
    this.turnAbortController = queryAbortController;
    const activeStepMetric = this.stepMetric;
    const query = this.trackQueryAbort(queryAbortController.signal);
    let bridgeResponse;
    try {
      const queryPromise = this.queryBridgeAction(
        this.buildActionQuery(snapshot, logs, repeatNote, {
          attachments: this.pendingAttachments.length > 0 ? this.pendingAttachments : undefined,
          lastResults: this.lastResults,
          screenshot: undefined,
          userNote: normalizeUserNote(this.secretVault.redact(this.pendingUserNote)),
          planOnly: true,
        }),
        query.options,
      );
      bridgeResponse = this.secretVault.redact(await this.raceTurnQuery(queryAbortController, queryPromise));
    } catch (err) {
      if (err instanceof RunTimeLimitError) throw err;
      if (this.isStopped) return;
      if (queryAbortController.signal.reason === 'paused') return { paused: true, abortedQuery: query };
      throw err;
    } finally {
      if (this.turnAbortController === queryAbortController) {
        this.turnAbortController = null;
      }
    }

    accumulateBridgeMetrics(activeStepMetric, bridgeResponse);
    query.settle();
    this.emitMetrics();
    this.assertRunTimeRemaining();
    if (this.isStopped) return;
    const unavailable = this.recordQueryTokens(bridgeResponse, snapshot);
    const budgetReason = this.tokenBudgetReason(bridgeResponse?.budgetExhausted === true);
    if (budgetReason) return { budgetReason };
    if (bridgeResponse?.success === false) return bridgeResponse;
    if (this.pauseRequested) return;
    if (unavailable && !await this.confirmUnmeteredContinuation(unavailable)) return { error: unavailable };

    const action = bridgeResponse?.action || {};
    const expectedHosts = Array.isArray(action.expectedHosts)
      ? action.expectedHosts.map((h) => String(h).trim()).filter(Boolean)
      : (action.expectedHost ? [String(action.expectedHost).trim()].filter(Boolean) : []);
    const estimatedSteps = Number.isFinite(Number(action.estimatedSteps)) && Number(action.estimatedSteps) > 0
      ? Number(action.estimatedSteps)
      : null;

    const plan = {
      goalSummary: String(action.goalSummary || action.goal || this.goal || '').trim(),
      expectedHosts,
      estimatedSteps,
      reason: String(action.reason || bridgeResponse?.reasoning || '').trim(),
    };

    const confirmController = new AbortController();
    this.turnAbortController = confirmController;
    const { signal } = confirmController;
    let onInterrupt;
    const interrupted = new Promise((resolve) => {
      onInterrupt = () => resolve(signal.reason);
      signal.addEventListener('abort', onInterrupt, { once: true });
    });
    let decision;
    const waitStartedAt = Date.now();
    try {
      decision = await Promise.race([interrupted, this.onConfirmPlan({ ...plan, signal })]);
    } finally {
      signal.removeEventListener('abort', onInterrupt);
      this.turnAbortController = null;
      if (this.runStartedAt) this.runStartedAt += Math.max(0, Date.now() - waitStartedAt);
    }

    if (decision === 'paused' || this.pauseRequested) return;

    if (decision === 'approve' && !this.isStopped) {
      this.planApproved = true;
      this.onStatusChange({ status: 'running', text: t('agent.status.running') });
      return;
    }

    const reason = t('agent.planCancelled');
    this.stop(reason);
    this.onStatusChange({ status: 'stopped', text: reason });
  }

  async executeAction(action, targetElement, enterDestination, riskyApproval = null, document = null, connectionGeneration) {
    if (this.needsPlanApproval) {
      throw new Error(t('agent.planRequired'));
    }
    try {
      const result = await this.withRunTimeLimit(
        () => this.dispatchAction(action, targetElement, enterDestination, riskyApproval, document, connectionGeneration),
        { keepCompletedResult: true },
      );
      return this.secretVault.redact(result);
    } catch (error) {
      if (error instanceof RunStoppedError) return { ok: false, reason: 'aborted' };
      error.message = this.secretVault.redact(error.message);
      throw error;
    }
  }

  filterMcpSnapshotSources(snapshot) {
    const textParts = Array.isArray(snapshot?.visibleTextParts)
      ? snapshot.visibleTextParts
      : [{
        url: snapshot?.url,
        text: snapshot?.visibleText,
        documentSources: snapshot?.documentSources,
      }];
    snapshot.visibleText = textParts
      .filter((part) => mcpGoalSourceAllowed(part?.url, this.mcpAllowedHosts)
        && (!Array.isArray(part?.documentSources)
          || part.documentSources.every((source) => mcpGoalSourceAllowed(source, this.mcpAllowedHosts))))
      .map((part) => typeof part?.text === 'string' ? part.text : '')
      .filter(Boolean)
      .join('\n');
    delete snapshot.visibleTextParts;
    snapshot.documentSources = (Array.isArray(snapshot.documentSources) ? snapshot.documentSources : [])
      .filter((source) => mcpGoalSourceAllowed(source, this.mcpAllowedHosts));
    snapshot.interactiveElements = (Array.isArray(snapshot.interactiveElements) ? snapshot.interactiveElements : [])
      .filter((element) => mcpGoalSourceAllowed(element, this.mcpAllowedHosts));
    if (Array.isArray(snapshot.captchas)) {
      const refs = new Set(snapshot.interactiveElements.map((element) => element.ref));
      snapshot.captchas = snapshot.captchas.map((entry) => {
        const keptRefs = (Array.isArray(entry?.refs) ? entry.refs : []).filter((ref) => refs.has(ref));
        if (entry?.state === 'checkbox' && !keptRefs.length) {
          return { ...entry, state: 'unknown', ref: null, refs: [] };
        }
        return { ...entry, refs: keptRefs, ref: keptRefs[0] ?? null };
      });
    }
  }

  filterMcpSnapshotLogs(snapshot) {
    snapshot.consoleLogs = (Array.isArray(snapshot.consoleLogs) ? snapshot.consoleLogs : [])
      .filter((row) => mcpGoalSourceAllowed(row?.sourceOrigin, this.mcpAllowedHosts));
    snapshot.networkLogs = (Array.isArray(snapshot.networkLogs) ? snapshot.networkLogs : [])
      .filter((row) => mcpGoalSourceAllowed(row?.sourceOrigin, this.mcpAllowedHosts));
    snapshot.consoleText = '';
    snapshot.networkText = '';
    snapshot.downloadText = '';
  }
  actionScopeError(action) {
    const actionType = action?.action?.toLowerCase();
    if (DESKTOP_ACTIONS.includes(actionType)) {
      if (this.scope !== 'computer' || this.mcp || this.mcpGoal) return t('agent.computerScopeError');
      if (this.isScheduled) return t('agent.computerScheduledError');
      if (this.secretVault.entries.length) return t('agent.computerSecretError');
      if (DESKTOP_INPUT_ACTIONS.has(actionType) && (!this.desktopMode || !this.#desktopFrameSent)) return t('agent.computerCaptureRequired');
    }
    if (actionType === 'batch' && Array.isArray(action.actions) && action.actions.some((sub) => DESKTOP_ACTIONS.includes(sub?.action?.toLowerCase()))) return t('agent.computerBatchError');
    if (this.scope === 'computer') {
      if (LOCAL_ACTIONS.includes(actionType) && !DESKTOP_ACTIONS.includes(actionType)) return t('agent.computerLocalError');
      if (this.desktopMode && !DESKTOP_ACTIONS.includes(actionType) && actionType !== 'snapshot' && actionType !== 'done') return t('agent.computerBrowserSnapshotRequired');
    }
    return this.scope === 'read-only' && !READ_ONLY_SCOPE_ACTIONS.includes(actionType) ? t('agent.readOnlyScopeError') : '';
  }

  async withTurnApproval(confirm) {
    const controller = new AbortController();
    this.turnAbortController = controller;
    const waitStartedAt = Date.now();
    try {
      return await confirm(controller.signal);
    } finally {
      this.turnAbortController = null;
      if (this.runStartedAt) this.runStartedAt += Math.max(0, Date.now() - waitStartedAt);
    }
  }

  async dispatchAction(action, targetElement, enterDestination, riskyApproval = null, document = null, connectionGeneration) {
    const signal = this.abortController?.signal;
    const actionScopeError = this.actionScopeError(action);
    if (actionScopeError) return { ok: false, reason: actionScopeError };
    const execution = { enterDestination, connectionGeneration };
    if (this.mcpGoal) {
      const scopeError = await this.actionGuard.guardGoalAction(action, targetElement, execution);
      if (scopeError) return { ok: false, reason: scopeError };
      if (this.isStopped) return { ok: false, reason: 'stopped' };
    }
    this.assertRunTimeRemaining(signal);
    this.actionStartedAt = Date.now();
    const actionType = action.action?.toLowerCase();
    const tabId = this.targetTabId;
    const frame = {
      frameId: targetElement?.frameId,
      sessionId: targetElement?.sessionId,
    };

    if (riskyApproval && !await this.actionGuard.riskyActionApprovalIsCurrent(riskyApproval, action, tabId)) {
      return { ok: false, approvalStale: true };
    }

    let result;
    try {
      const dispatch = () => {
        if (this.pauseRequested) return { paused: true };
        if (DESKTOP_ACTIONS.includes(actionType)) return this.runDesktopAction(action, connectionGeneration);
        if (this.scope === 'computer') {
          this.clearDesktopObservation();
          if (actionType === 'snapshot') this.desktopMode = false;
        }
        return this.dispatchActionSwitch(action, targetElement, actionType, tabId, frame, execution, riskyApproval, document);
      };
      result = this.actionGuard.usesMcpActivationPolicy(actionType)
        ? await this.cdpController.withMcpActivationPolicy(tabId, this.mcpAllowedHosts, dispatch)
        : await dispatch();
      return result;
    } finally {
      if (!result?.paused) this.downloads.invalidateAfterAction(actionType);
    }
  }

  async dispatchActionSwitch(action, targetElement, actionType, tabId, frame, execution, riskyApproval = undefined, document = undefined) {
    return dispatchActionSwitch(this, action, targetElement, actionType, tabId, frame, execution, riskyApproval, document);
  }

  async runLocalAction(action, connectionGeneration) {
    if (this.mcpGoal) return { ok: false, reason: 'mcp_action_not_allowed' };
    const { action: name, path, content, command, cwd, maxLength, timeoutMs, cursor } = action;
    const payload = this.secretVault.redact({ path, content, command, cwd, maxLength, timeoutMs, cursor });
    const structuredRead = name === 'read_file' && this.secretVault.entries.length > 0;
    if (structuredRead) payload.structuredRead = true;
    const remaining = this.runTimeRemaining();
    const reply = await this.bridgeClient.runLocalAction(
      { action: name, ...payload },
      this.scope,
      this.runId,
      {
        conversationId: this.conversationId,
        signal: this.abortController?.signal,
        runDeadlineAt: Number.isFinite(remaining) ? Date.now() + remaining : undefined,
        connectionGeneration,
      },
    );
    if (!reply.success) throw new Error(reply.error || 'local_action_failed');
    if (structuredRead) {
      const read = reply.detail;
      if (typeof read?.body !== 'string' || typeof read.suffix !== 'string'
        || typeof read.continued !== 'boolean' || typeof read.truncated !== 'boolean') {
        throw new Error(t('agent.secretFileReadNeedsBridge'));
      }
      return { ok: true, detail: this.secretVault.redactChunk(read.body, read.continued, read.truncated) + read.suffix };
    }
    return { ok: true, detail: reply.detail };
  }

  async runDesktopAction(action, connectionGeneration) {
    if (!DESKTOP_ACTIONS.includes(action?.action)) return { ok: false, reason: t('agent.computerScopeError') };
    await this.refreshSecretVault();
    const scopeError = this.actionScopeError(action);
    if (scopeError) return { ok: false, reason: scopeError };
    if (this.pauseRequested) return { paused: true };
    this.assertRunTimeRemaining(this.abortController?.signal);
    if (!this.desktopMode) {
      this.desktopMode = true;
      this.downloads.clearDownloadSources({ pageMayHaveChanged: true });
      this.#readContinuationDocument = undefined;
      await this.withRunTimeLimit(() => this.releaseDebugger());
      if (this.pauseRequested) return { paused: true };
    }
    this.clearDesktopObservation();
    const { action: name, id, text, x, y, toX, toY, button, count, direction, amount, key, modifiers } = action;
    if (name === 'desktop_snapshot' && !shouldSendModelFrame({ enabled: this.screenToModel, framesSent: this.modelFrames })) {
      return { ok: false, reason: t('agent.computerFrameUnavailable') };
    }
    const remaining = this.runTimeRemaining();
    const reply = await this.bridgeClient.runLocalAction(
      { action: name, id, text, x, y, toX, toY, button, count, direction, amount, key, modifiers },
      this.scope,
      this.runId,
      {
        conversationId: this.conversationId,
        signal: this.abortController?.signal,
        runDeadlineAt: Number.isFinite(remaining) ? Date.now() + remaining : undefined,
        connectionGeneration,
      },
    );
    if (!reply.success) throw new Error(reply.error || 'desktop_action_failed');
    if (name === 'desktop_snapshot' && !this.isStopped && !this.pauseRequested && !this.pendingUserNote) {
      const { screenshot, screenMeta } = reply;
      const imageWidth = screenMeta?.imageWidth ?? screenMeta?.width;
      const imageHeight = screenMeta?.imageHeight ?? screenMeta?.height;
      if (!RASTER_SCREENSHOT_MIME_TYPES.has(screenshot?.mimeType) || !modelScreenFrameFits(screenshot?.data)
        || !Number.isSafeInteger(imageWidth) || imageWidth <= 0 || !Number.isSafeInteger(imageHeight) || imageHeight <= 0) {
        return { ok: false, reason: t('agent.computerFrameUnavailable') };
      }
      this.#desktopFrame = {
        screenshot: { mimeType: screenshot.mimeType, data: screenshot.data },
        screenMeta: { ...screenMeta, imageWidth, imageHeight, source: 'desktop' },
      };
    }
    return { ok: true, detail: typeof reply.detail === 'string' && !this.pauseRequested && !this.pendingUserNote ? reply.detail : undefined };
  }
}
