import { AgentActionGuard, CHANGED_REVIEW_SKIP } from './agent-action-guard.js';
import { AgentDownload } from './agent-download.js';
import { AgentTabManager } from './agent-tab-manager.js';
import { formatConsoleRow, formatNetworkRow, isUploadPathAllowed } from '../cdp/cdp-controller.js';
import { ignoreErrorAsync } from '../../shared/ignore-error.js';
import { actionFailureCode } from '../../shared/action-execution.js';
import { hashText, pageSignature, stallSignature } from '../snapshot/page-fingerprint.js';
import { clipSnippet, clipText, publicPageUrl } from '../page-tools.js';
import { accumulateBridgeMetrics, createStepMetric, summarizeRunMetrics } from '../run-metrics.js';
import { LOCAL_ACTIONS, READ_ONLY_ACTIONS as READ_ONLY_SCOPE_ACTIONS, normalizeExecScope } from '../../shared/exec-scope.js';
import { modelScreenAllowed, modelScreenFrameFits, shouldSendModelFrame } from '../media/screen-capture.js';
import { captureReplayStep, normalizeReplayPath, REPLAY_PATH_VERSION, replayGuard, replayInputsComplete, replayPathContainsInput, resolveReplayAction, sameReplayGuard } from '../replay.js';
import { createSecretVault } from '../../settings/secret-values.js';
import { READ_RESULT_ARCHIVE_LIMITS } from '../../shared/read-result-limits.js';
import { agentCliName } from '../../shared/agent-backend.js';
import { t } from '../../shared/i18n.js';
import { originKeyOf } from '../risky-actions.js';
import { riskyHostnameOf } from '../../settings/risky-host-rules.js';
import { normalizeUserNote } from '../../settings/user-instructions.js';
import { SITE_NOTES_KEY, normalizeSiteNotes, siteNoteForUrl } from '../../settings/site-notes.js';
import { mcpGoalSourceAllowed, normalizeMcpAllowedHosts } from '../../mcp/mcp-policy.js';
import { isLimitOutcome, LIMIT_OUTCOME } from '../../shared/limit-outcomes.js';
import { normalizeResultSchema, parseResultJson, validateResultAgainstSchema, validateStructuredAnswer } from '../../shared/result-schema.js';
import { applyUnchangedStallStep, extractDoneAnswer, invalidUrlReason, MISSING_TAB, nextRepeatState, normalizeUrl, pageControlFailureReason, PAGE_UNCONTROLLABLE, PAGE_UNREADABLE, redactUrlsInText, RunStoppedError, RunTimeLimitError, urlsEqualIgnoreHash } from './agent-loop-utils.js';
export { pageSignature, stallSignature };
export { describeRunResult, isScheduledRiskAllowed, nextRepeatState, normalizeUrl, pageControlFailureReason, PAGE_UNCONTROLLABLE, PAGE_UNREADABLE } from './agent-loop-utils.js';

const MAX_STABLE_DISCARDED_OBSERVATIONS = 10;
const DOCUMENT_CHANGE_LIMIT_REASON = '관찰 중 문서가 계속 바뀌어 작업을 중지했습니다.';
const STABLE_DOCUMENT_POLLS = 10;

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

const READ_ONLY_SCOPE_ERROR = '읽기 전용 범위에서는 이 동작을 실행할 수 없습니다.';
const READ_CHUNK_ACTIONS = new Set(['read', 'extract_table']);
const READ_RESULT_ACTIONS = new Set([...READ_CHUNK_ACTIONS, 'get_read_result']);
const readContinuations = new WeakMap();
const PARTIAL_READ_NOTICE = '읽기 한도에 도달해 본문이나 표를 끝까지 읽지 못했습니다.';

function requestsMoreReadChunks(action) {
  const type = action?.action?.toLowerCase();
  return READ_CHUNK_ACTIONS.has(type) || (type === 'save_download' && action.all === true);
}

function redactStructuredValue(vault, value) {
  if (Array.isArray(value)) return value.map((item) => redactStructuredValue(vault, item));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [vault.redact(key), redactStructuredValue(vault, item)]));
  if (typeof value === 'string') return vault.redact(value);
  const text = JSON.stringify(value);
  const masked = vault.redact(text);
  return masked === text ? value : masked;
}

const READ_ONLY_ACTIONS = new Set([
  'find',
  'find_search',
  'list_tabs',
  'list_tools',
  'read',
  'extract_table',
  'read_console',
  'read_network',
  'snapshot',
  'read_file',
  'list_dir',
  'system_info',
  'get_read_result',
]);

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

const OBSERVE_RECOVERY_ACTIONS = new Set(['history', 'switch_tab', 'list_tabs', 'navigate', 'new_tab', 'close_tab']);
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
const RETRY_REASON_MESSAGES = Object.freeze({
  timeout: '기다리는 동안 조건이 맞지 않았습니다 (timeout). 다음 스텝에서 다시 봅니다.',
  no_site_tools: '이 페이지는 사이트 도구를 등록하지 않았습니다. 다음 스텝에서 ref로 진행합니다.',
  disabled: '요소가 비활성이라 클릭하지 않았습니다 (disabled). 활성화된 다른 컨트롤을 사용하세요.',
  not_visible: '요소가 화면에 표시되지 않습니다 (not_visible). 다음 스텝에서 다시 봅니다.',
  bad_point: '좌표가 유효하지 않아 실행하지 않았습니다 (bad_point). 유한한 숫자 좌표나 유효한 ref로 다시 선택하세요.',
  out_of_view: '좌표가 현재 화면 밖이라 클릭하지 않았습니다 (out_of_view). scroll로 해당 위치를 화면 안에 넣은 뒤 다시 관찰하세요.',
  viewport_unavailable: '현재 화면 크기를 읽지 못해 클릭하지 않았습니다 (viewport_unavailable). 페이지를 다시 관찰한 뒤 시도하세요.',
  needs_checked: '체크박스·라디오는 checked: true 또는 false가 필요합니다 (needs_checked). 텍스트나 option으로는 상태가 바뀌지 않습니다.',
  value_rejected: '입력값이 요청과 다르게 저장되었거나 거부되었습니다 (value_rejected). 결과의 실제 값을 확인하고 숫자·날짜 형식과 maxlength 제한에 맞는 값으로 다시 입력하세요.',
  [PAGE_UNCONTROLLABLE]: `${PAGE_UNCONTROLLABLE}. 뒤로 가거나 다른 탭으로 바꿀 수 있습니다.`,
  [PAGE_UNREADABLE]: '페이지를 읽지 못했습니다. 다음 스텝에서 다시 시도합니다.',
  tool_error: '사이트 도구 실행 중 예외가 발생했습니다 (tool_error). 다음 스텝에서 다시 시도합니다.',
  no_history: '이동할 브라우저 히스토리가 없습니다 (no_history). navigate나 다른 탭으로 이동하세요.',
  option_not_found: '요청한 선택 옵션을 찾지 못했습니다 (option_not_found). 관찰의 선택 목록과 옵션 값을 확인해 다시 선택하세요.',
  option_ambiguous: '요청과 일치하는 활성 옵션이 여러 개입니다 (option_ambiguous). 후보에서 하나만 일치하는 값이나 표시명을 확인하세요.',
  option_disabled: '선택하려는 옵션이 비활성 상태입니다 (option_disabled). 선택 가능한 다른 옵션을 사용하세요.',
  needs_text: '이 입력 동작에는 문자열 text가 필요합니다 (needs_text). text 값을 지정해 다시 시도하세요.',
  needs_multiple: '단일 선택 상자에는 하나의 옵션만 지정할 수 있습니다 (needs_multiple). option 값을 하나로 줄여 다시 선택하세요.',
  not_editable: '대상이 편집 가능한 입력 요소가 아닙니다 (not_editable). 활성화된 입력칸이나 적절한 ref를 선택하세요.',
  not_applied: '입력이나 선택이 요소에 반영되지 않았습니다 (not_applied). 요소 상태와 값을 다시 확인해 시도하세요.',
  input_focus_changed: '입력 직전에 포커스가 요청한 입력칸을 벗어나 입력하지 않았습니다. 화면을 다시 관찰한 뒤 입력칸을 선택하세요.',
  interaction_blocked: '모달이나 inert 영역 때문에 입력할 수 없습니다. 현재 화면을 다시 관찰하고 조작할 수 있는 대상을 선택하세요.',
  not_cleared: '입력칸의 기존 값이 비워지지 않았습니다 (not_cleared). 입력 방식이나 다른 ref를 확인하세요.',
  secret_values_registered: '등록된 비밀 값이 있어 JavaScript·콘솔·네트워크 읽기를 실행하지 않았습니다 (secret_values_registered). 브라우저 조작 액션이나 일반 읽기를 사용하세요.',
  unknown_key: '지원하지 않는 키 이름입니다 (unknown_key). 유효한 키 이름으로 다시 시도하세요.',
  unknown_modifier: '지원하지 않는 보조 키입니다 (unknown_modifier). 유효한 보조 키 이름으로 다시 시도하세요.',
  upload_not_applied: '파일 업로드가 입력 요소에 반영되지 않았습니다 (upload_not_applied). 파일 입력 요소를 다시 확인해 시도하세요.',
  drop_not_dispatched: '드롭 대상이 dragover를 수락하지 않아 drop 이벤트를 전달하지 않았습니다 (drop_not_dispatched). 페이지에 아무 파일도 전달되지 않았으므로 file input이나 다른 드롭 영역을 찾으세요.',
  drop_unverified: 'drop 이벤트를 전달했지만 페이지의 동기 파일 읽기나 기본 동작 취소를 확인하지 못했습니다 (drop_unverified). 페이지가 비동기로 파일을 이미 처리했을 수 있으므로 바로 다시 시도하지 말고 먼저 화면 상태를 확인하세요.',
  file_not_found: '업로드할 파일을 찾지 못했거나 일반 파일이 아닙니다 (file_not_found). 파일 경로를 확인해 다시 시도하세요.',
  file_type_not_accepted: '이 파일 입력 요소가 허용하지 않는 파일 형식입니다 (file_type_not_accepted). 허용되는 확장자나 파일 형식을 확인하세요.',
  path_not_allowed: '허용되지 않은 파일 경로라 업로드하지 않았습니다 (path_not_allowed). 허용된 작업 경로의 파일을 사용하세요.',
  size_limit_exceeded: '파일 또는 응답 크기가 허용 한도를 넘었습니다 (size_limit_exceeded). 범위를 줄이거나 다른 방법으로 시도하세요.',
  pdf_failed: '페이지 PDF 생성에 실패했습니다 (pdf_failed). 페이지 상태를 확인한 뒤 다시 시도하세요.',
  download_failed: '파일 다운로드 저장에 실패했습니다 (download_failed). 대상 페이지나 권한을 확인해 다시 시도하세요.',
  no_table: '추출할 표를 찾지 못했습니다 (no_table). 다른 영역이나 read 액션을 사용하세요.',
  no_source_result: '이번 실행에서 먼저 성공한 extract_table 또는 read 결과가 없어 저장하지 못했습니다 (no_source_result). 먼저 표 추출이나 읽기를 실행하세요.',
  bad_format: '지원하지 않는 출력 형식입니다 (bad_format). 유효한 format 값을 지정하세요.',
  invalid_cursor: '유효하지 않은 커서 값입니다 (invalid_cursor). 이전 결과의 커서나 처음 위치로 다시 읽으세요.',
  mcp_host_not_allowed: 'MCP 목표에서 허용되지 않은 호스트입니다 (mcp_host_not_allowed). 허용된 도메인에서 진행하세요.',
  mcp_tab_not_allowed: 'MCP 목표가 허용하지 않는 탭입니다 (mcp_tab_not_allowed). 허용된 탭으로 돌아가세요.',
  mcp_action_not_allowed: 'MCP 목표에서는 허용되지 않는 액션입니다 (mcp_action_not_allowed). 다른 브라우저 액션을 사용하세요.',
  tabs_unavailable: '브라우저 탭 제어 기능을 사용할 수 없습니다 (tabs_unavailable). 현재 페이지에서 진행하거나 다시 시도하세요.',
  tab_not_found: '대상 탭을 찾지 못했습니다 (tab_not_found). list_tabs로 열린 탭을 다시 확인하세요.',
  tab_closed: '저장할 탭이 닫혀 있어 저장하지 못했습니다 (tab_closed). list_tabs로 열린 탭을 다시 확인하세요.',
  bad_args: '액션 인자가 올바르지 않습니다 (bad_args). 필요한 파라미터 형식을 확인해 다시 시도하세요.',
});

function formatRetryFailureReason(actionType, reason) {
  if (LOCAL_ACTIONS.includes(actionType)) {
    return `로컬 동작 ${actionType} 실행에 실패했습니다 (${reason}). 다음 스텝에서 다시 시도합니다.`;
  }
  if (reason === 'disabled' && actionType === 'upload') {
    return '대상이 비활성 상태라 업로드하지 않았습니다 (disabled). 활성화된 다른 파일 입력 요소나 드롭 영역을 사용하세요.';
  }
  if (Object.hasOwn(RETRY_REASON_MESSAGES, reason)) {
    return RETRY_REASON_MESSAGES[reason];
  }
  if (ELEMENT_TARGET_FAILURES.has(reason)) {
    return `대상을 찾지 못했거나 다른 요소가 가리고 있습니다 (${reason}). 다음 스텝에서 다시 봅니다.`;
  }
  return `실행하지 못했습니다 (${reason}). 다음 스텝에서 다시 봅니다.`;
}

function failureDetail(outcome) {
  if (outcome?.detail) return outcome.detail;
  if (outcome?.downloadState === 'failed') return 'download=failed';
  if (outcome?.reason === 'value_rejected' && typeof outcome.value === 'string') {
    return `value_rejected: the field holds ${JSON.stringify(outcome.value)}`;
  }
  return undefined;
}

function observeControlNote(reason, mcpAllowedHosts) {
  if (mcpAllowedHosts && (reason === PAGE_UNCONTROLLABLE || reason === PAGE_UNREADABLE)) {
    return mcpAllowedHosts.length
      ? 'The page could not be observed. Use list_tabs to find another tab owned by this run, navigate or open a tab on an allowed host, or report the problem with done and goalAchieved: false.'
      : 'The page could not be observed. Report the problem with done and goalAchieved: false.';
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

function pageLogs(snapshot) {
  const consoleText = Array.isArray(snapshot?.consoleLogs)
    ? snapshot.consoleLogs.map(formatConsoleRow).join('\n')
    : String(snapshot?.consoleText || '');
  const networkText = Array.isArray(snapshot?.networkLogs)
    ? snapshot.networkLogs.map(formatNetworkRow).join('\n')
    : String(snapshot?.networkText || '');
  return { consoleText, networkText };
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

export class AgentLoop {
  #readContinuation;
  #readContinuationIdentity;
  #readContinuationDocument;
  #pendingReadContinuation;
  #hasReadEvidence = false;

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
    this.repeatState = null;
    this.observeFailures = { key: '', count: 0 };
    this.observeFailureReason = '';
    this.consecutiveFailures = { key: '', count: 0 };
    this.consecutiveUnchangedSignatures = 0;
    this.consecutiveReadChunks = 0;
    this.lastReadChunkPartial = false;
    this.lastSignature = '';
    this.lastExactSignature = '';
    this.stallActionKeys = [];
    this.lastResults = [];
    this.lastResultByAction = {};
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
    this.onPauseStateChange('pausing');
    this.onStatusChange({ status: 'pausing', text: '일시정지하는 중' });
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

  async enterPause(reason = '일시정지됨') {
    if (!this.isRunning || this.isStopped || this.isScheduled) return;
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
    this.onStatusChange({ status: 'running', text: '작업 진행 중' });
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
    this.replayRecordingInvalid = true;
    this.onStepLog({
      step: this.currentStep,
      url: '',
      action: 'user_note',
      reason: normalizeUserNote(text),
      badge: 'ok',
      status: '안내 추가',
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
      const lastNote = lastSuccess?.reason ? ` (마지막 작업: ${clipSnippet(lastSuccess.reason, 60)})` : '';
      return ` ${successSteps.length}개 액션을 완료했습니다${lastNote}.`;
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
    if (skipCapture || this.mcpGoal || !shouldSendModelFrame({ enabled: this.screenToModel, framesSent: this.modelFrames })) return undefined;
    const data = await this.withRunTimeLimit(() => ignoreErrorAsync(() => this.cdpController.captureModelShot(this.targetTabId), ''));
    if (!modelScreenFrameFits(data)) return undefined;
    return { mimeType: 'image/jpeg', data };
  }

  startPanelShot(snapshot) {
    if (this.mcpGoal || !this.vision || this.panelShotPending || this.panelShotTimeouts >= 2 || typeof this.cdpController?.capturePanelShot !== 'function') {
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
      snapshot.screenshot = image;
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
    const detail = response?.usage == null ? 'CLI가 토큰 사용량을 보고하지 않았습니다.' : 'CLI가 토큰 사용량을 일부만 보고했습니다.';
    const reason = `토큰 예산 적용 불가: ${detail}`;
    this.onStepLog({
      step,
      url: snapshot.url,
      action: 'budget_unavailable',
      reason,
      badge: 'blocked',
      status: '예산 적용 불가',
    });
    return reason;
  }

  async confirmUnmeteredContinuation(reason) {
    if (this.isScheduled || this.mcpGoal) return false;
    await this.enterPause(`${reason} 예산 없이 계속하려면 재개하세요.`);
    return !this.isStopped;
  }

  tokenBudgetReason(exhausted = false) {
    if (!(this.maxTokens > 0 && (exhausted || this.totalTokens >= this.maxTokens))) return '';
    return this.isScheduled
      ? `예약 실행 토큰 예산(${this.maxTokens})에 도달하여 작업을 중단했습니다.`
      : `토큰 예산(${this.maxTokens})에 도달했습니다.${this.formatProgressSummary()}`;
  }

  stopForTokenBudget(snapshot, reason) {
    this.onStepLog({
      step: this.currentStep,
      url: snapshot.url,
      action: 'budget',
      reason,
      badge: 'blocked',
      status: '토큰 초과',
    });
    this.onStatusChange({ status: 'error', text: reason });
    this.stop(reason, LIMIT_OUTCOME.BUDGET);
    return { success: false, outcome: LIMIT_OUTCOME.BUDGET, reason };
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
    let rejectInterrupted;
    const interrupted = new Promise((_, reject) => { rejectInterrupted = reject; });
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
    }
    this.secretVault = nextSecretVault;
    this.cdpController.secretVault = this.secretVault;
    if (this.secretVault.entries.length) {
      this.vision = false;
      this.screenToModel = false;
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
        throw new RangeError('결과 스키마 필드 이름에 등록한 비밀 값이 들어 있습니다. 필드 이름을 바꿔 주세요.');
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
          if (this.isStopped) return { success: false, outcome: this.stopOutcome, reason: this.stopReason || '작업이 중지되었습니다.' };
          throw error;
        })
        : { success: false, outcome: this.stopOutcome, reason: this.stopReason || '작업이 중지되었습니다.' };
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
    this.lastElements = backup.lastElements;
    if (lastResults !== undefined) this.lastResults = lastResults;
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
    if (this.isStopped) return { success: false, outcome: this.stopOutcome, reason: this.stopReason || '작업이 중지되었습니다.' };
    if (siteNotes !== undefined) {
      this.siteNotes = normalizeSiteNotes(siteNotes);
    } else {
      const storedSiteNotes = await this.withRunTimeLimit(() => globalThis.chrome?.storage?.local?.get(SITE_NOTES_KEY));
      this.siteNotes = normalizeSiteNotes(storedSiteNotes?.[SITE_NOTES_KEY]);
    }
    if (this.isStopped) return { success: false, outcome: this.stopOutcome, reason: this.stopReason || '작업이 중지되었습니다.' };
    this.resultSchema = normalizeResultSchema(resultSchema);
    this.assertSafeResultSchema();
    goal = this.secretVault.redact(goal);
    threadContext = this.secretVault.redact(threadContext);
    userInstructions = this.secretVault.redact(userInstructions);
    resume = this.secretVault.redact(resume);
    if (this.secretVault.entries.length && attachments?.length) throw new Error('비밀 값이 등록된 동안에는 이미지 첨부를 사용할 수 없습니다.');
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
    this.vision = !this.mcpGoal && this.secretVault.entries.length === 0 && vision !== false;
    this.screenToModel = !this.mcp && this.secretVault.entries.length === 0 && modelScreenAllowed({ enabled: screenToModel, scope: this.scope, isScheduled: this.isScheduled });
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
    this.repeatState = null;
    this.observeFailures = { key: '', count: 0 };
    this.observeFailureReason = '';
    this.consecutiveFailures = { key: '', count: 0 };
    this.consecutiveUnchangedSignatures = 0;
    this.consecutiveReadChunks = 0;
    this.lastReadChunkPartial = false;
    this.lastSignature = '';
    this.lastExactSignature = '';
    this.stallActionKeys = [];
    this.lastResults = [];
    this.lastResultByAction = {};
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
    this.activeReplay = resume || this.resultSchema ? null : normalizeReplayPath(replayPath);
    this.replayIndex = 0;
    this.replayPending = null;
    this.replaySteps = [];
    this.replayInputValues = [];
    this.replayRecordingInvalid = Boolean(resume);
    let discardedObservations = 0;
    let stabilizedDiscardedObservations = 0;
    let discardedObservationStep;
    const discardObservation = async () => {
      this.cdpController.clearModelShot?.(this.targetTabId);
      const stableDocument = await this.waitForStableObservationDocument();
      if (this.isStopped || this.pauseRequested) return false;
      if (discardedObservationStep !== this.currentStep) {
        discardedObservationStep = this.currentStep;
        discardedObservations = 0;
        stabilizedDiscardedObservations = 0;
      }
      return stableDocument
        ? ++stabilizedDiscardedObservations >= MAX_STABLE_DISCARDED_OBSERVATIONS
        : ++discardedObservations >= 3;
    };
    let debuggerRelease;
    try {
      if (this.tabs.tracksScheduledActivation) await this.tabs.startWatchingActivation();
      await this.tabs.rememberOpenTabs();
      this.onStatusChange({ status: 'running', text: '작업 진행 중' });
      if (this.activeReplay?.steps.some(({ action }) => this.actionScopeError(action))) {
        this.activeReplay = null;
        this.replayRecordingInvalid = true;
        const reason = '읽기 전용 범위에서 허용하지 않는 동작이 있어 저장된 경로를 재생하지 않고 일반 에이전트로 전환했습니다.';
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
      let pendingReobservation;
      let recoveringActionFailure = false;
      while (this.isRunning && !this.isStopped) {
        if (this.pauseRequested) {
          await this.enterPause();
          if (!this.isRunning || this.isStopped) break;
        }
        await this.refreshSecretVault();
        if (this.isStopped) break;
        this.assertSafeResultSchema();
        if (this.maxSteps && this.currentStep - this.stepOffset >= this.maxSteps) {
          const reason = this.isScheduled
            ? `예약 실행 최대 스텝(${this.maxSteps})에 도달하여 작업을 중단했습니다.`
            : `최대 스텝(${this.maxSteps})에 도달했습니다.${this.formatProgressSummary()}`;
          this.onStepLog({
            step: this.currentStep,
            url: '',
            action: 'timeout',
            reason,
            badge: 'blocked',
            status: '스텝 초과',
          });
          this.onStatusChange({ status: 'error', text: reason });
          this.stop(reason, LIMIT_OUTCOME.STEPS);
          return { success: false, outcome: LIMIT_OUTCOME.STEPS, reason };
        }

        this.assertRunTimeRemaining();

        const stepBackup = {
          currentStep: this.currentStep,
          stepMetricsLen: this.stepMetrics.length,
          lastSignature: this.lastSignature,
          lastExactSignature: this.lastExactSignature,
          stallActionKeys: [...this.stallActionKeys],
          consecutiveUnchangedSignatures: this.consecutiveUnchangedSignatures,
          consecutiveReadChunks: this.consecutiveReadChunks,
          lastReadChunkPartial: this.lastReadChunkPartial,
          repeatState: this.repeatState,
          observeFailures: this.observeFailures,
          observeFailureReason: this.observeFailureReason,
          lastElements: this.lastElements,
          activeReplay: this.activeReplay,
          replayRecordingInvalid: this.replayRecordingInvalid,
          replayPending: this.replayPending,
          replayAfter: this.replayPending?.after,
        };
        this.currentStep++;
        const restoredStepMetric = this.restoredStepMetric?.step === this.currentStep ? this.restoredStepMetric : null;
        this.restoredStepMetric = null;
        this.stepMetric = restoredStepMetric || createStepMetric(this.currentStep);
        if (!this.stepMetrics.includes(this.stepMetric)) this.stepMetrics.push(this.stepMetric);
        this.setPreQueryFailure('tab_lookup');
        if (typeof chrome === 'undefined' || !chrome.tabs) {
          throw new Error('chrome.tabs API not available');
        }

        let tab;
        try {
          tab = await this.withRunTimeLimit(() => chrome.tabs.get(this.targetTabId));
        } catch (e) {
          if (e instanceof RunTimeLimitError) throw e;
          this.assertRunTimeRemaining(abortController.signal);
          const closedTabId = this.targetTabId;
          tab = await this.withRunTimeLimit(() => this.tabs.returnToLiveTab(closedTabId), { keepCompletedResult: true });
          if (!tab && MISSING_TAB.test(String(e?.message || e))) this.setPreQueryFailure('tab_lookup', 'tab_not_found');
          if (this.isStopped) break;
          if (!tab) throw new Error('대상 탭을 찾을 수 없습니다: ' + e.message);
        }
        this.setPreQueryFailure('setup');
        this.tabs.targetWindowId = tab.windowId;
        const tabScopeError = this.tabs.goalTabError(tab);
        if (tabScopeError) throw new Error(tabScopeError);

        if (this.isStopped) break;
        this.assertRunTimeRemaining();
        const protectObservation = this.actionGuard.protectsObservation;
        const tabUrl = tab.url;
        const candidate = await this.observationDocument();
        const document = candidate?.id ? candidate : null;
        if (this.isStopped) break;
        if (protectObservation && !document) throw new Error('관찰할 문서를 확인하지 못했습니다.');
        this.setPreQueryFailure('setup');
        const observationUrl = document?.url || tabUrl;
        const pendingContinuation = this.#pendingReadContinuation;
        if (pendingContinuation && (pendingContinuation.location.tabId !== this.targetTabId
          || !sameContinuationDocument(document, pendingContinuation.location.document))) {
          this.#pendingReadContinuation = undefined;
          this.actionGuard.riskyState.confirmedOrigins.clear();
        }
        const documentScopeError = this.tabs.goalTabError({ id: this.targetTabId, url: observationUrl });
        if (documentScopeError) throw new Error(documentScopeError);
        this.lastObservedOrigin ??= originKeyOf(tabUrl);
        const observedOrigin = originKeyOf(observationUrl);
        if (observedOrigin !== this.lastObservedOrigin) {
          const decision = await this.actionGuard.enforceRiskyAction({ url: '' }, { action: 'observe_origin', url: observationUrl });
          if (decision.status === 'paused') {
            this.restoreStepState(stepBackup);
            continue;
          }
          if (decision.status !== 'allow') {
            const reason = decision.reason || '미확인 출처에서 실행을 계속하지 않고 중지했습니다.';
            this.stop(reason);
            return { success: false, outcome: decision.status === 'needs_confirm' ? 'needs_confirm' : 'stopped', reason };
          }
        }
        this.lastObservedOrigin = observedOrigin;
        this.assertRunTimeRemaining();

        this.observeFailureReason = '';
        const snapshotStartedAt = Date.now();
        let snapshot;
        if (pendingReobservation) {
          const { report, code, batchIndex } = pendingReobservation;
          report('reobserve', code, batchIndex);
          recoveringActionFailure ||= code === 'action_failed';
          pendingReobservation = undefined;
        }
        try {
          try {
            snapshot = await this.observePage();
          } catch (first) {
            if (first instanceof RunTimeLimitError) throw first;
            this.assertRunTimeRemaining();
            if (this.isStopped || first?.isCommandTimeout || first?.isDeadlineExceeded || pageControlFailureReason(observationUrl, first) !== PAGE_UNREADABLE) throw first;
            console.debug('snapshot failed, retrying once:', first?.message || first);
            this.retries = (this.retries ?? 0) + 1;
            snapshot = await this.observePage();
          }
          this.observeFailures = { key: '', count: 0 };
        } catch (e) {
          if (e instanceof RunTimeLimitError) throw e;
          this.assertRunTimeRemaining();
          if (this.isStopped) break;
          const missing = MISSING_TAB.test(String(e?.message || e));
          if (missing) throw new Error('스냅샷 캡처 실패: ' + e.message);
          console.debug('snapshot failed:', e?.message || e);
          snapshot = {
            url: observationUrl || '',
            title: protectObservation ? '' : tab?.title || '',
            visibleText: '',
            interactiveElements: [],
          };
          const reason = pageControlFailureReason(observationUrl, e);
          const outcome = this.noteObserveFailure(snapshot, reason);
          if (outcome) {
            this.stop();
            return outcome;
          }
          this.observeFailureReason = reason;
        } finally {
          this.stepMetric.snapshotMs = Date.now() - snapshotStartedAt;
        }

        const snapshotMatches = !protectObservation || originKeyOf(snapshot.url) === observedOrigin;
        const documentMatches = document
          ? snapshotMatches && await this.observationDocumentMatches(document)
          : Boolean(this.observeFailureReason) || typeof this.cdpController.readMainDocument !== 'function';
        if (this.isStopped) break;
        this.assertRunTimeRemaining();
        if (!documentMatches) {
          if (await discardObservation()) throw new Error(DOCUMENT_CHANGE_LIMIT_REASON);
          if (this.isStopped) break;
          this.setPreQueryFailure('setup');
          this.restoreStepState(stepBackup);
          continue;
        }
        this.setPreQueryFailure('setup');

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

        const rawElements = Array.isArray(snapshot?.interactiveElements) ? snapshot.interactiveElements : null;
        snapshot = this.secretVault.redact(snapshot);
        if (rawElements && Array.isArray(snapshot?.interactiveElements)) {
          snapshot = {
            ...snapshot,
            interactiveElements: snapshot.interactiveElements.map((el, index) => {
              const raw = rawElements[index];
              if (!raw || !el || typeof el !== 'object') return el;
              return { ...el, ref: raw.ref, frameId: raw.frameId, sessionId: raw.sessionId };
            }),
          };
        }
        const observedScopeError = this.tabs.goalTabError({ id: this.targetTabId, url: snapshot.url });
        if (observedScopeError) throw new Error(observedScopeError);
        if (this.mcpGoal && this.mcpAllowedHosts.length) {
          snapshot = { ...snapshot };
          this.filterMcpSnapshotSources(snapshot);
          this.filterMcpSnapshotLogs(snapshot);
        }
        if (this.isStopped) break;
        if (!this.observeFailureReason) {
          const host = riskyHostnameOf(snapshot.url);
          if (host) this.observedHosts.add(host);
        }
        this.actionGuard.recordInitialOrigin(observationUrl || snapshot.url);

        const exactSignature = pageSignature(snapshot);
        const signature = stallSignature(snapshot);
        const lastActionType = this.repeatState?.lastActionType || '';
        const lastActionRef = this.repeatState?.lastActionRef || '';
        const lastActionYielded = Boolean(this.repeatState?.lastActionYielded);
        const actionKey = `${lastActionType} ${lastActionRef}`;
        const exactChanged = Boolean(this.lastExactSignature && exactSignature !== this.lastExactSignature);
        if (!this.lastSignature || signature !== this.lastSignature) {
          this.consecutiveUnchangedSignatures = 0;
          this.consecutiveReadChunks = 0;
          this.lastSignature = signature;
          this.lastExactSignature = exactSignature;
          this.stallActionKeys = [];
        } else if (READ_ONLY_ACTIONS.has(lastActionType) || lastActionYielded) {
          if (!READ_CHUNK_ACTIONS.has(lastActionType) && !this.readChunkLimitReached()) this.consecutiveReadChunks = 0;
          this.lastExactSignature = exactSignature;
        } else {
          const step = applyUnchangedStallStep({
            exactChanged,
            actionKey,
            unchangedStreak: this.consecutiveUnchangedSignatures,
            seenActionKeys: this.stallActionKeys,
          });
          this.consecutiveUnchangedSignatures = step.unchangedStreak;
          if (!this.readChunkLimitReached()) this.consecutiveReadChunks = 0;
          this.lastExactSignature = exactSignature;
          this.stallActionKeys = step.seenActionKeys;
        }

        if (this.maxUnchangedSteps && this.consecutiveUnchangedSignatures >= this.maxUnchangedSteps) {
          const reason = this.isScheduled
            ? `페이지 변화 없는 상태가 ${this.consecutiveUnchangedSignatures}스텝 연속 지속되어 작업을 중단했습니다.`
            : `페이지 변화 없는 상태가 ${this.consecutiveUnchangedSignatures}스텝 연속 지속되었습니다.${this.formatProgressSummary()}`;
          this.onStepLog({
            step: this.currentStep,
            url: snapshot.url,
            action: 'stall',
            reason,
            badge: 'blocked',
            status: '진전 없음',
          });
          this.onStatusChange({ status: 'error', text: reason });
          this.stop(reason, LIMIT_OUTCOME.STALL);
          return { success: false, outcome: LIMIT_OUTCOME.STALL, reason };
        }

        this.lastElements = snapshot.interactiveElements || [];
        const repeat = nextRepeatState(this.repeatState, signature, exactSignature);
        this.repeatState = {
          previousSignature: repeat.previousSignature,
          previousExactSignature: repeat.previousExactSignature,
          lastActionType: this.repeatState?.lastActionType || '',
          lastActionRef: this.repeatState?.lastActionRef || '',
          lastActionYielded: lastActionYielded,
          streakAction: repeat.streakAction,
          seenActionKeys: repeat.seenActionKeys,
          unchangedStreak: repeat.unchangedStreak,
        };
        if (snapshot.blockingDialog && !snapshot.blockingDialog.reason) {
          snapshot.dialogMessage = snapshot.dialogMessage || snapshot.blockingDialog.message || '';
          snapshot.dialogType = snapshot.dialogType || snapshot.blockingDialog.type || 'alert';
        }

        const logs = pageLogs(snapshot);
        this.onObservation({
          consoleText: logs.consoleText,
          networkText: logs.networkText,
        });
        const observationVerified = !this.observeFailureReason && !snapshot.observationIncomplete
          && typeof snapshot.visibleText === 'string' && Array.isArray(snapshot.interactiveElements);
        const guard = observationVerified && (this.activeReplay || !this.replayRecordingInvalid) ? await replayGuard(snapshot) : null;
        if (this.replayPending) {
          this.replayPending.after = guard;
          this.replayPending = null;
          if (!guard) this.replayRecordingInvalid = true;
        }
        let replayAction = null;
        if (this.activeReplay && this.pendingUserNote) {
          this.activeReplay = null;
          this.replayRecordingInvalid = true;
        }
        if (this.activeReplay) {
          const previous = this.activeReplay.steps[this.replayIndex - 1];
          const next = this.activeReplay.steps[this.replayIndex];
          const matchesResult = !previous || sameReplayGuard(previous.after, guard);
          const matchesStart = !next || sameReplayGuard(next.before, guard)
            || (this.replayIndex === 0 && next.action.action === 'navigate' && Boolean(guard));
          if (matchesResult && matchesStart) {
            replayAction = next ? resolveReplayAction(next, snapshot, replayInputs) : { action: 'done', goalAchieved: true, message: '저장된 재생 경로를 현재 페이지에서 확인하고 완료했습니다.' };
          }
          if (!replayAction) {
            this.activeReplay = null;
            this.replayRecordingInvalid = true;
            const reason = observationVerified
              ? '재생 대상 또는 실행 결과가 일치하지 않아 현재 상태에서 일반 에이전트로 전환했습니다.'
              : '페이지를 충분히 관찰하지 못해 재생을 검증할 수 없어 일반 에이전트로 전환했습니다.';
            stepBackup.replayInterruption = { step: this.currentStep, action: 'replay', status: 'interrupted', reason };
            this.history.push(stepBackup.replayInterruption);
          }
        }
        const needsPlanApproval = this.needsPlanApproval;
        const modelFrame = replayAction || needsPlanApproval || this.isStopped || this.pauseRequested ? undefined : await this.captureModelFrame({
          skipCapture: Boolean(this.observeFailureReason),
        });
        if (document && (!needsPlanApproval || stepBackup.activeReplay) && !(await this.observationDocumentMatches(document))) {
          if (await discardObservation()) throw new Error(DOCUMENT_CHANGE_LIMIT_REASON);
          if (this.isStopped) break;
          this.restoreStepState(stepBackup);
          continue;
        }
        if (this.isStopped) break;
        if (this.pauseRequested) {
          this.restoreStepState(stepBackup);
          await this.enterPause();
          continue;
        }
        if (stepBackup.replayInterruption) {
          this.onStatusChange({ status: 'running', text: observationVerified ? '재생 불일치 · 일반 에이전트로 전환' : '재생 검증 불가 · 일반 에이전트로 전환' });
        }
        if (needsPlanApproval) {
          const budgetReason = this.tokenBudgetReason();
          if (budgetReason) return this.stopForTokenBudget(snapshot, budgetReason);
          discardedObservations = 0;
          stabilizedDiscardedObservations = 0;
          const planFailure = await this.requestPlanApproval(snapshot, logs, repeat.repeatNote);
          if (this.isStopped) break;
          if (planFailure?.budgetReason) return this.stopForTokenBudget(snapshot, planFailure.budgetReason);
          if (planFailure && !planFailure.paused) {
            return this.failStepQuery(snapshot, planFailure.error || '행동 결정 실패');
          }
          if (!this.planApproved && !this.pauseRequested && !planFailure?.paused) {
            throw new Error('실행 전 계획 승인이 필요합니다.');
          }
          this.restoreStepState(stepBackup, { keepReplay: this.planApproved && !this.pauseRequested });
          if (planFailure?.paused) {
            const unavailable = await this.pauseAfterQuery(snapshot, planFailure.abortedQuery, planFailure.error);
            if (this.isStopped) break;
            if (unavailable) return this.failStepQuery(snapshot, unavailable);
          }
          continue;
        }
        this.assertRunTimeRemaining();
        const spentBudgetReason = this.tokenBudgetReason();
        if (spentBudgetReason) return this.stopForTokenBudget(snapshot, spentBudgetReason);

        this.onStatusChange({ status: 'thinking', text: t('run.thinking', { cli: agentCliName(this.backend) }) });

        const currentLastResults = this.lastResults;
        this.lastResults = [];
        const stepAttachments = replayAction ? undefined : this.takePendingAttachments();
        const currentUserNote = replayAction ? '' : normalizeUserNote(this.secretVault.redact(this.takePendingUserNote()));
        const stepQueryOptions = {
          attachments: stepAttachments,
          lastResults: currentLastResults,
          screenshot: modelFrame,
          userNote: currentUserNote,
        };
        const queryAbortController = new AbortController();
        this.turnAbortController = queryAbortController;

        const queryStartedAt = Date.now();
        const query = this.trackQueryAbort(queryAbortController.signal, modelFrame ? () => { this.modelFrames += 1; } : undefined);
        const queryPromise = replayAction ? Promise.resolve({ success: true, action: replayAction }) : this.queryBridgeAction(
          this.buildActionQuery(snapshot, logs, repeat.repeatNote, stepQueryOptions),
          query.options,
        );
        const shotPromise = this.startPanelShot(snapshot);
        let rawBridgeResponse;
        try {
          rawBridgeResponse = await this.raceTurnQuery(queryAbortController, queryPromise);
        } catch (e) {
          if (e instanceof RunTimeLimitError) {
            shotPromise.discard();
            throw e;
          }
          if (this.isStopped) {
            shotPromise.discard();
            break;
          }
          if (queryAbortController.signal.aborted && queryAbortController.signal.reason === 'paused') {
            shotPromise.discard();
            this.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
            const unavailable = await this.pauseAfterQuery(snapshot, query);
            if (this.isStopped) break;
            if (unavailable) return this.failStepQuery(snapshot, unavailable);
            continue;
          }
          await this.waitPanelShot(shotPromise);
          if (this.isStopped) break;
          if (e?.outcome === 'stopped') {
            this.stop(e.message);
            break;
          }
          throw new Error(t('run.queryFailed', { cli: agentCliName(this.backend), error: e.message }));
        }
        const bridgeResponse = this.secretVault.redact(rawBridgeResponse);
        this.stepMetric.queryMs += replayAction ? 0 : Date.now() - queryStartedAt;
        if (!replayAction) {
          accumulateBridgeMetrics(this.stepMetric, bridgeResponse);
          query.settle();
        }
        this.emitMetrics();
        await this.waitPanelShot(shotPromise);

        const unavailable = replayAction ? '' : this.recordQueryTokens(bridgeResponse, snapshot);
        const requestId = replayAction ? undefined : rawBridgeResponse.requestId;
        const report = requestId
          ? (status, code, batchIndex) => this.bridgeClient.reportActionExecution?.(this.runId, requestId, { status, code, batchIndex })
          : () => {};

        if (this.isStopped) {
          if (bridgeResponse.success) report('skipped', 'stopped');
          break;
        }
        if (!bridgeResponse.success) {
          if (bridgeResponse.paused) {
            this.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
            await this.enterPause(bridgeResponse.error);
            continue;
          }
          return this.failStepQuery(snapshot, bridgeResponse.error || '행동 결정 실패', bridgeResponse.budgetExhausted);
        }

        const skip = (code, batchIndex) => {
          report('skipped', code, batchIndex);
          if (requestId) pendingReobservation = { report, code: code === 'stale_document' ? code : 'skipped', batchIndex };
        };
        const reportResult = (code, batchIndex) => {
          if (code === 'approval_changed') {
            skip(code, batchIndex);
          } else if (code === 'success') {
            report('executed', recoveringActionFailure ? 'recovered' : code, batchIndex);
            if (requestId) recoveringActionFailure = false;
          } else {
            report('executed', code, batchIndex);
            if (requestId && code !== 'aborted' && code !== 'time_limit') {
              pendingReobservation = { report, code: 'action_failed', batchIndex };
            }
          }
        };

        if (this.pauseRequested) {
          skip('paused');
          this.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
          await this.enterPause();
          if (this.isStopped) break;
          if (unavailable && !await this.confirmUnmeteredContinuation(unavailable)) {
            if (this.isStopped) break;
            return this.failStepQuery(snapshot, unavailable);
          }
          continue;
        }

        if (unavailable && rawBridgeResponse.action?.action?.toLowerCase() !== 'done') {
          if (!await this.confirmUnmeteredContinuation(unavailable)) {
            skip('needs_confirm');
            if (this.isStopped) break;
            return this.failStepQuery(snapshot, unavailable);
          }
          if (this.pendingUserNote) {
            skip('paused');
            this.restoreStepState(stepBackup, { lastResults: currentLastResults });
            continue;
          }
        }

        if (document && !await this.observationDocumentMatches(document)) {
          skip('stale_document');
          if (unavailable && rawBridgeResponse.action?.action?.toLowerCase() === 'done' &&
              !await this.confirmUnmeteredContinuation(unavailable)) {
            if (this.isStopped) break;
            return this.failStepQuery(snapshot, unavailable);
          }
          if (await discardObservation()) return this.failStepQuery(snapshot, DOCUMENT_CHANGE_LIMIT_REASON);
          if (this.isStopped) break;
          this.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
          continue;
        }
        if (this.isStopped) break;
        this.assertRunTimeRemaining();
        const action = rawBridgeResponse.action;
        const actionType = action.action?.toLowerCase();
        const modelReason = [bridgeResponse.action.reason, bridgeResponse.reasoning].filter(Boolean).join('\n');

        const scopeError = this.actionScopeError(action);
        if (scopeError) {
          skip('scope_blocked');
          const failure = this.recordFailure(snapshot, action, scopeError);
          if (failure?.aborted) {
            this.stop();
            return { success: false, reason: failure.reason };
          }
          continue;
        }

        if (actionType === 'done' && this.pendingUserNote) {
          skip('user_note');
          this.restoreStepState(stepBackup, { lastResults: currentLastResults });
          continue;
        }

        if (actionType === 'done') {
          let goalAchieved = !this.observeFailureReason && action.goalAchieved !== false;
          let answer = extractDoneAnswer(bridgeResponse.action, this.resultSchema)
            || (goalAchieved
              ? (typeof bridgeResponse.action.reason === 'string' && bridgeResponse.action.reason) || '목표를 성공적으로 완수했습니다.'
              : this.observeFailureReason || '목표를 달성하지 못했습니다.');
          let followups = bridgeResponse.action.followups;
          let thought = modelReason;
          let structured;
          if (goalAchieved && this.resultSchema) {
            const checked = this.validateDoneAnswer(rawBridgeResponse.action, answer);
            if (checked.validation.ok) {
              structured = checked.validation;
              answer = JSON.stringify(structured.value, null, 2);
            } else {
              answer = checked.answer;
              this.onStatusChange({ status: 'thinking', text: '응답 형식 재요청 중...' });
              let retried;
              if (unavailable && !this.tokenBudgetReason()) {
                if (!await this.confirmUnmeteredContinuation(unavailable)) {
                  if (this.isStopped) break;
                  return this.failStepQuery(snapshot, unavailable);
                }
                if (this.pendingUserNote) {
                  skip('paused');
                  this.restoreStepState(stepBackup, { lastResults: currentLastResults });
                  continue;
                }
              }
              try {
                retried = await this.retryStructuredDone(snapshot, answer, checked.validation);
              } catch (e) {
                if (e instanceof RunTimeLimitError) throw e;
                if (this.isStopped) break;
                if (this.pauseRequested || (e?.aborted && e?.reason === 'paused')) {
                  this.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
                  await this.enterPause();
                  continue;
                }
                if (e?.outcome === 'stopped') {
                  this.stop(e.message);
                  break;
                }
                throw new Error(t('run.queryFailed', { cli: agentCliName(this.backend), error: e.message }));
              }
              if (this.isStopped || retried.stopped) break;
              if (retried.paused) {
                this.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
                const retryUnavailable = await this.pauseAfterQuery(snapshot, retried.abortedQuery, retried.error);
                if (this.isStopped) break;
                if (retryUnavailable) return this.failStepQuery(snapshot, retryUnavailable);
                continue;
              }
              if (retried.budgetExhausted) return this.failStepQuery(snapshot, retried.error, true);
              if (document && !await this.observationDocumentMatches(document)) {
                skip('stale_document');
                if (await discardObservation()) return this.failStepQuery(snapshot, DOCUMENT_CHANGE_LIMIT_REASON);
                if (this.isStopped) break;
                this.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
                continue;
              }
              goalAchieved = retried.goalAchieved !== false;
              answer = this.secretVault.redact(retried.answer);
              structured = this.secretVault.redact(retried.structured);
              if (retried.followups !== undefined) followups = retried.followups;
              if (retried.thought) thought = [thought, retried.thought].filter(Boolean).join('\n');
            }
          }
          if (this.pauseRequested) {
            this.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
            continue;
          }
          await this.withRunTimeLimit(() => (debuggerRelease = this.releaseDebugger()));
          if (goalAchieved) await this.withRunTimeLimit(() => this.tabs.closeUnactivatedOwnedTabs());
          const leftNotice = goalAchieved ? await this.withRunTimeLimit(() => this.tabs.openedTabsLeftNotice()) : '';
          if (this.pauseRequested) {
            debuggerRelease = undefined;
            this.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
            continue;
          }
          if (this.isStopped) break;
          if (this.pendingUserNote) {
            debuggerRelease = undefined;
            skip('user_note');
            this.restoreStepState(stepBackup, { lastResults: currentLastResults });
            continue;
          }
          const notice = [leftNotice, this.readChunkLimitReached() && this.lastReadChunkPartial ? PARTIAL_READ_NOTICE : ''].filter(Boolean).join('\n\n');
          const schemaNotice = this.resultSchema ? notice : '';
          const finalAnswer = notice && !this.resultSchema ? `${answer}\n\n${notice}` : answer;
          this.onStepLog({
            step: this.currentStep,
            url: snapshot.url,
            action: 'done',
            message: finalAnswer,
            ...(schemaNotice ? { notice: schemaNotice } : {}),
            followups,
            ...(structured !== undefined ? { structured } : {}),
            reason: finalAnswer,
            thought,
            badge: goalAchieved ? 'done' : 'blocked',
            status: goalAchieved ? '완료' : '미완료',
            screenshot: snapshot.screenshot,
          });
          this.onStatusChange(goalAchieved
            ? { status: 'done', text: '목표 달성 완료' }
            : { status: 'incomplete', text: '목표 미완료' });
          this.stop();
          if (!goalAchieved) return { success: false, outcome: 'incomplete', reason: finalAnswer };
          let savedPath = !this.replayRecordingInvalid && !this.resultSchema ? normalizeReplayPath({ version: REPLAY_PATH_VERSION, steps: this.replaySteps }) : null;
          if (savedPath && (replayPathContainsInput(savedPath, this.replayInputValues)
            || (this.secretVault.entries.length && JSON.stringify(savedPath) !== JSON.stringify(this.secretVault.redact(savedPath))))) savedPath = null;
          return {
            success: true,
            message: finalAnswer,
            ...(schemaNotice ? { notice: schemaNotice } : {}),
            ...(structured !== undefined ? { structured } : {}),
            replayPath: savedPath,
          };
        }

        const budgetReason = this.tokenBudgetReason();
        if (budgetReason) {
          skip('budget_limit');
          return this.stopForTokenBudget(snapshot, budgetReason);
        }

        if (this.readChunkLimitReached() && requestsMoreReadChunks(action)) {
          skip('blocked');
          const limit = this.stopForReadChunkLimit(snapshot);
          return { success: false, outcome: limit.outcome, reason: limit.reason };
        }

        if (this.observeFailureReason && !OBSERVE_RECOVERY_ACTIONS.has(actionType)) {
          skip('observation_failed');
          const failResult = this.recordFailure(snapshot, action, this.observeFailureReason);
          if (failResult?.aborted) {
            this.stop();
            return { success: false, reason: failResult.reason };
          }
          this.onStatusChange({ status: 'running', text: `Step ${this.currentStep} 페이지를 벗어나는 중` });
          continue;
        }

        let targetElement = null;
        if (action.ref && snapshot.interactiveElements) {
          targetElement = snapshot.interactiveElements.find((el) => String(el.ref) === String(action.ref)) || null;
        }

        if (snapshot.blockingDialog && actionType !== 'dialog') {
          skip('dialog_open');
          const failResult = this.recordFailure(
            snapshot,
            action,
            snapshot.blockingDialog.reason
              ? 'A dialog is open outside the MCP target scope. Ask the user to handle it.'
              : 'A dialog is open. Reply with a dialog action before any other action.',
          );
          if (failResult?.aborted) {
            this.stop();
            return { success: false, reason: failResult.reason };
          }
          this.onStatusChange({ status: 'running', text: `Step ${this.currentStep} 대화상자를 기다리는 중` });
          continue;
        }

        if (this.pauseRequested) {
          skip('paused');
          this.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
          continue;
        }

        const { connectionGeneration } = rawBridgeResponse;
        if (actionType === 'batch') {
          this.replayRecordingInvalid = true;
          const batchResult = await this.runBatch(snapshot, action, modelReason, document, { skip, reportResult, connectionGeneration });
          if (batchResult?.aborted) {
            if (!this.isStopped) this.stop();
            return batchResult.outcome
              ? { success: false, outcome: batchResult.outcome, reason: batchResult.reason }
              : { success: false, reason: batchResult.reason };
          }
          if (this.isStopped) break;
          if (batchResult?.stale) {
            if (await discardObservation()) return this.failStepQuery(snapshot, DOCUMENT_CHANGE_LIMIT_REASON);
            if (this.isStopped) break;
          }
          if (batchResult?.paused || batchResult?.stale) {
            this.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
          }
          continue;
        }

        const riskyDecision = await this.actionGuard.enforceRiskyAction(snapshot, action, targetElement);
        if (riskyDecision.status === 'paused') {
          skip('paused');
          this.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
          continue;
        }
        if (riskyDecision.status === 'needs_confirm') {
          skip('needs_confirm');
          return { success: false, outcome: 'needs_confirm', reason: riskyDecision.reason };
        }
        if (riskyDecision.status === 'stop') {
          skip(riskyDecision.confirmationStopped ? 'confirmation_stopped' : 'stopped');
          return { success: false, outcome: this.stopOutcome, reason: riskyDecision.reason };
        }
        if (riskyDecision.status === 'skip' || riskyDecision.status === 'blocked') {
          skip(riskyDecision.status === 'skip' ? 'user_skipped' : 'blocked');
          continue;
        }
        if (document && !await this.observationDocumentMatches(document)) {
          skip('stale_document');
          if (await discardObservation()) return this.failStepQuery(snapshot, DOCUMENT_CHANGE_LIMIT_REASON);
          if (this.isStopped) break;
          this.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
          continue;
        }
        if (this.pauseRequested) {
          skip('paused');
          this.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
          continue;
        }
        if (this.isStopped) {
          skip('stopped');
          break;
        }
        this.assertRunTimeRemaining();

        try {
          const outcome = await this.executeStepAction(action, targetElement, riskyDecision, document, reportResult, connectionGeneration);
          if (outcome?.paused) {
            skip('paused');
            this.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
            continue;
          }
          if (outcome?.approvalStale) {
            this.actionGuard.skipRiskyAction(snapshot, action, CHANGED_REVIEW_SKIP);
            continue;
          }

          if (outcome && outcome.ok === false) {
            if (this.isStopped) break;
            const failResult = this.recordFailure(snapshot, action, outcome.reason, failureDetail(outcome));
            if (failResult?.aborted) {
              this.stop();
              return { success: false, reason: failResult.reason };
            }
            this.onStatusChange({ status: 'running', text: `Step ${this.currentStep} 대상을 다시 찾는 중` });
            continue;
          }

          this.recordSuccess(snapshot, action, modelReason, outcome);
          if (actionType === 'type' && action.text) this.replayInputValues.push(action.text);
          if (!this.replayRecordingInvalid) {
            const captured = captureReplayStep(snapshot, action, this.replaySteps.length);
            if (!captured || !guard || this.replaySteps.length >= 100) {
              this.replayRecordingInvalid = true;
            } else {
              this.replayPending = { ...captured, before: guard, after: null };
              this.replaySteps.push(this.replayPending);
            }
          }
          if (replayAction) this.replayIndex++;
          this.onStatusChange({ status: 'running', text: `Step ${this.currentStep} 완료` });
          await this.afterAction(snapshot, action);
        } catch (e) {
          if (e instanceof RunTimeLimitError) throw e;
          if (this.isStopped) break;
          const failResult = this.recordFailure(snapshot, action, e.message || 'action_failed');
          if (failResult?.aborted) {
            this.stop();
            return { success: false, reason: failResult.reason };
          }
          this.onStatusChange({ status: 'running', text: `Step ${this.currentStep} 실패, 다시 시도` });
          continue;
        }
      }

      return { success: false, outcome: this.stopOutcome, reason: this.stopReason || '작업이 중지되었습니다.' };
    } catch (error) {
      if (this.isStopped && !(error instanceof RunTimeLimitError)) {
        return { success: false, outcome: this.stopOutcome, reason: this.stopReason || '작업이 중지되었습니다.' };
      }
      if (!(error instanceof RunTimeLimitError)) throw error;
      return this.stopForRunTimeLimit();
    } finally {
      this.tabs.stopWatchingActivation();
      this.pauseRequested = false;
      this.isPaused = false;
      this.queryAbortController = null;
      if (this.pauseWaiter) {
        const resolve = this.pauseWaiter;
        this.pauseWaiter = null;
        resolve('');
      }
      abortController.abort();
      await (debuggerRelease ?? this.releaseDebugger());
      this.isRunning = false;
    }
  }

  readChunkLimitReached() {
    return this.maxReadChunks > 0 && this.consecutiveReadChunks >= this.maxReadChunks;
  }

  stopForReadChunkLimit(snapshot) {
    const limitReason = this.isScheduled
      ? `읽기 청크가 ${this.consecutiveReadChunks}회 연속되어 한도에 도달하여 작업을 중단했습니다.`
      : `읽기 청크가 ${this.consecutiveReadChunks}회 연속되어 한도에 도달했습니다.${this.formatProgressSummary()}`;
    const reason = this.lastReadChunkPartial ? `${limitReason}\n\n${PARTIAL_READ_NOTICE}` : limitReason;
    this.onStepLog({
      step: this.currentStep,
      url: snapshot.url,
      action: 'read_limit',
      reason,
      badge: 'blocked',
      status: '읽기 한도',
    });
    this.onStatusChange({ status: 'error', text: reason });
    this.stop(reason, LIMIT_OUTCOME.READ_CHUNKS);
    return { aborted: true, outcome: LIMIT_OUTCOME.READ_CHUNKS, reason };
  }

  stopForRunTimeLimit() {
    const reason = this.isScheduled
      ? `예약 실행 최대 제한 시간(${Math.round(this.maxDurationMs / 1000)}초)에 도달하여 작업을 중단했습니다.`
      : `최대 실행 시간을 초과했습니다.${this.formatProgressSummary()}`;
    this.onStepLog({
      step: this.currentStep,
      url: '',
      action: 'timeout',
      reason,
      badge: 'blocked',
      status: '시간 초과',
    });
    this.onStatusChange({ status: 'error', text: reason });
    this.stop(reason, LIMIT_OUTCOME.TIME);
    return { success: false, outcome: LIMIT_OUTCOME.TIME, reason };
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
        this.onStatusChange({ status: 'running', text: `Step ${this.currentStep} 실패, 다시 시도` });
        return { ok: false };
      }

      this.recordSuccess(snapshot, sub, modelReason, outcome);
      if (!this.pauseRequested) this.onStatusChange({ status: 'running', text: `Step ${this.currentStep} 완료` });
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
      status: '배치 조기 중단',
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
    this.rememberAction(action, options);
    this.history.push(this.secretVault.redact({
      step: this.currentStep,
      action: actionType,
      ref: action?.ref,
      text: redactUrlsInText(this.secretVault.redact(action?.text)),
      url: publicPageUrl(snapshot?.url),
      reason: redactUrlsInText(this.secretVault.redact(reason)),
      status,
      result: result ? clipSnippet(redactUrlsInText(this.secretVault.redact(String(result))), 200) : undefined,
    }));
  }

  recordSkippedAction(snapshot, action, reason) {
    this.consecutiveFailures = { key: '', count: 0 };
    this.replayRecordingInvalid = true;
    this.activeReplay = null;
    this.recordHistory(snapshot, action, 'skipped', reason);
  }

  recordSuccess(snapshot, action, modelReason, outcome) {
    this.consecutiveFailures = { key: '', count: 0 };
    const actionType = action?.action?.toLowerCase() || '';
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
        ? '다운로드 요청 · 완료 미확인'
        : '자동 실행 성공',
      screenshot: snapshot.screenshot,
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
    this.actionGuard.noteActionResult(actionType, READ_ONLY_ACTIONS.has(actionType));
    if (detail) this.lastResults.push({ action: actionType, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
    const actionKey = LOCAL_ACTIONS.includes(actionType)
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
        ? `${PAGE_UNCONTROLLABLE}: ${publicPageUrl(snapshot?.url) || '알 수 없는 페이지'}`
        : `동일한 액션 실패가 ${count}회 반복되어 작업을 종료합니다: ${reason || actionType}`;
    const retryReason = formatRetryFailureReason(actionType, reason);
    const historyReason = abortReason || (GUIDED_FAILURES.has(reason) ? retryReason : `실행 실패: ${reason}`);
    const stepReason = abortReason || retryReason;
    if ([historyReason, stepReason, abortReason].some((text) => String(text ?? '').length > FAILURE_REASON_CAP)) {
      console.debug('Action failure reason truncated:', this.secretVault.redact(reason));
    }
    const shownHistory = capFailureText(this.secretVault.redact(historyReason));
    const shownStep = capFailureText(this.secretVault.redact(stepReason));
    const shownAbort = aborted ? capFailureText(this.secretVault.redact(abortReason)) : '';

    this.recordHistory(snapshot, action, 'failed', shownHistory);
    this.onStepLog({
      step: this.currentStep,
      url: snapshot?.url || '',
      action: actionType,
      reason: shownStep,
      ...(observationOnly ? { observationOnly } : {}),
      badge: 'blocked',
      status: aborted ? '실패로 종료' : '재시도',
    });

    if (aborted) {
      this.onStatusChange({ status: 'error', text: shownAbort });
      return { aborted: true, reason: shownAbort };
    }
    return { aborted: false };
  }

  async afterAction(snapshotBefore, action, { quietMs } = {}) {
    const actionType = action?.action?.toLowerCase() || '';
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
      const rejectAbort = () => reject(Object.assign(new Error('질의가 취소되었습니다.'), {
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
    if (exhausted) return this.stopForTokenBudget(snapshot, `실패 사유: ${error}\n${exhausted}`);
    this.onStepLog({
      step: this.currentStep,
      url: snapshot.url,
      action: 'error',
      reason: error,
      badge: 'blocked',
      status: '실패',
    });
    this.stop();
    return { success: false, reason: error };
  }

  withRetryFailure(fallback, error) {
    const message = this.secretVault.redact(typeof error === 'string' ? error : error?.message) || '알 수 없는 오류';
    return { ...fallback, structured: { ...fallback.structured, reason: `재요청 실패: ${message}` } };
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
      return { budgetExhausted: true, error: retryResponse?.error || '응답 형식 재요청 실패' };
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
        answer: extractDoneAnswer(retryAction, this.resultSchema) || '목표를 달성하지 못했습니다.',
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
      allowedHosts: this.mcpGoal ? this.mcpAllowedHosts : undefined,
      userInstructions: this.userInstructions,
      resultSchema: this.resultSchema || undefined,
    };
  }

  buildActionQuery(snapshot, logs, repeatNote, { attachments, lastResults, screenshot, userNote, planOnly }) {
    const readResultArchive = this.readResultArchiveSummary();
    return this.secretVault.redact({
      ...this.actionQueryContext(snapshot),
      attachments,
      title: snapshot.title,
      snapshotText: snapshot.visibleText,
      overflowNote: snapshot.blockingDialog?.reason
        ? [snapshot.overflowNote, `A dialog is open outside the MCP target scope (${snapshot.blockingDialog.reason}). Ask the user to handle it.`].filter(Boolean).join('\n')
        : snapshot.overflowNote,
      dialogMessage: snapshot.dialogMessage,
      interactiveElements: snapshot.interactiveElements,
      history: this.history,
      threadContext: this.threadContext,
      consoleText: logs.consoleText,
      networkText: logs.networkText,
      downloadText: snapshot.downloadText || '',
      repeatNote: this.readChunkLimitReached()
        ? [repeatNote, `The read chunk limit for this page has been reached. Do not request more reads, table extraction, or save_download with all=true. Use the results already collected to answer or save a complete cached result.${this.lastReadChunkPartial ? ' Tell the user that the read result is partial.' : ''}`].filter(Boolean).join('\n')
        : repeatNote || '',
      controlNote: observeControlNote(this.observeFailureReason, this.mcpGoal ? this.mcpAllowedHosts : undefined),
      dialogType: snapshot.dialogType || '',
      siteTools: this.mcpGoal ? undefined : snapshot.siteTools || [],
      lastResults,
      ...(readResultArchive ? { readResultArchive } : {}),
      screenshot,
      screenMeta: screenshot ? this.cdpController.getModelShotInfo(this.targetTabId) || undefined : undefined,
      siteNote: siteNoteForUrl(this.siteNotes, snapshot?.url),
      userNote,
      planOnly,
    });
  }

  get needsPlanApproval() {
    return this.previewPlanBeforeRun && !this.isScheduled && !this.activeReplay && !this.planApproved;
  }

  async requestPlanApproval(snapshot, logs, repeatNote) {
    if (!this.onConfirmPlan) return;
    this.assertRunTimeRemaining();
    this.onStatusChange({ status: 'thinking', text: '실행 계획 작성 중...' });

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
      this.onStatusChange({ status: 'running', text: '작업 진행 중' });
      return;
    }

    const reason = '계획 승인이 취소되어 실행을 중지했습니다.';
    this.stop(reason);
    this.onStatusChange({ status: 'stopped', text: reason });
  }

  async executeAction(action, targetElement, enterDestination, riskyApproval = null, document = null, connectionGeneration) {
    if (this.needsPlanApproval) {
      throw new Error('실행 전 계획 승인이 필요합니다.');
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
    return this.scope === 'read-only' && !READ_ONLY_SCOPE_ACTIONS.includes(action?.action?.toLowerCase())
      ? READ_ONLY_SCOPE_ERROR
      : '';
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
      const dispatch = () => this.pauseRequested
        ? { paused: true }
        : this.dispatchActionSwitch(action, targetElement, actionType, tabId, frame, execution, riskyApproval, document);
      result = this.actionGuard.usesMcpActivationPolicy(actionType)
        ? await this.cdpController.withMcpActivationPolicy(tabId, this.mcpAllowedHosts, dispatch)
        : await dispatch();
      return result;
    } finally {
      if (!result?.paused) this.downloads.invalidateAfterAction(actionType);
    }
  }

  async dispatchActionSwitch(action, targetElement, actionType, tabId, frame, { enterDestination, activation, sourceOrigin, connectionGeneration }, riskyApproval = null, document = null) {
    const signal = this.abortController?.signal;
    const goalGuards = this.mcpGoal && this.mcpAllowedHosts.length
      ? this.actionGuard.goalDispatchOptions(action, targetElement, actionType, tabId, { activation, sourceOrigin })
      : null;

    switch (actionType) {
      case 'snapshot':
        return { ok: true };

      case 'get_read_result': {
        await this.refreshSecretVault();
        const retained = this.retainedReadResults.find(({ id }) => id === action.id);
        if (!retained) return { ok: false, reason: 'read_result_not_available' };
        return { ok: true, detail: this.secretVault.redact(retained.detail) };
      }

      case 'click':
        return this.cdpController.click(tabId, { ref: action.ref, x: action.x, y: action.y, modifiers: action.modifiers, resolvePoint: goalGuards?.resolveGoalPoint, ...frame });

      case 'double_click':
        return this.cdpController.doubleClick(tabId, { ref: action.ref, x: action.x, y: action.y, modifiers: action.modifiers, resolvePoint: goalGuards?.resolveGoalPoint, ...frame });

      case 'right_click':
        return this.cdpController.rightClick(tabId, { ref: action.ref, x: action.x, y: action.y, modifiers: action.modifiers, resolvePoint: goalGuards?.resolveGoalPoint, ...frame });

      case 'drag': {
        const toElement = this.elementByRef(action.toRef);
        return this.cdpController.drag(tabId, {
          ref: action.ref,
          x: action.x,
          y: action.y,
          toRef: action.toRef,
          toX: action.toX,
          toY: action.toY,
          ...frame,
          toFrameId: toElement?.frameId,
          toSessionId: toElement?.sessionId,
        });
      }

      case 'click_at':
        return this.cdpController.clickAt(tabId, { x: action.x, y: action.y, resolvePoint: goalGuards?.resolveGoalPoint });

      case 'javascript':
        if (this.secretVault.entries.length) return { ok: false, reason: 'secret_values_registered' };
        return this.cdpController.runPageScript(tabId, {
          code: riskyApproval?.actionType === 'javascript' ? riskyApproval.code : action.code || action.script || action.text || '',
          maxLength: action.maxLength,
        });
      case 'read_console': {
        if (this.mcpGoal && this.mcpAllowedHosts.length) {
          const rows = (this.cdpController.consoleLogs || [])
            .filter((row) => mcpGoalSourceAllowed(row?.sourceOrigin, this.mcpAllowedHosts));
          return { ok: true, detail: rows.slice(-40).map(formatConsoleRow).join('\n') || '(empty)' };
        }
        return { ok: true, detail: this.cdpController.consoleDetail?.() || '(empty)' };
      }

      case 'read_network': {
        if (this.mcpGoal && this.mcpAllowedHosts.length) {
          const rows = (this.cdpController.networkLogs || [])
            .filter((row) => mcpGoalSourceAllowed(row?.sourceOrigin, this.mcpAllowedHosts));
          return { ok: true, detail: rows.slice(-40).map(formatNetworkRow).join('\n') || '(empty)' };
        }
        return { ok: true, detail: this.cdpController.networkDetail?.() || '(empty)' };
      }

      case 'read': {
        const sourceTabId = tabId;
        const sourceUrl = await this.tabs.currentTabUrl(sourceTabId);
        this.assertRunTimeRemaining(signal);
        const result = await this.cdpController.readText(sourceTabId, {
          ref: action.ref,
          cursor: action.cursor || '',
          maxLength: action.maxLength,
          ...frame,
          ...(this.mcpGoal && this.mcpAllowedHosts.length
            ? { sourceAllowed: (url) => mcpGoalSourceAllowed(url, this.mcpAllowedHosts) }
            : {}),
        });
        this.assertRunTimeRemaining(signal);
        this.downloads.storeDownloadSource('read', action, sourceTabId, result, sourceUrl, document);
        return result;
      }

      case 'extract_table': {
        const sourceTabId = tabId;
        const sourceUrl = await this.tabs.currentTabUrl(sourceTabId);
        this.assertRunTimeRemaining(signal);
        const result = await this.cdpController.extractTable(sourceTabId, {
          ref: action.ref,
          cursor: action.cursor || '',
          maxRows: action.maxRows,
          maxLength: action.maxLength,
          format: action.format,
          ...frame,
          ...(this.mcpGoal && this.mcpAllowedHosts.length
            ? { sourceAllowed: (url) => mcpGoalSourceAllowed(url, this.mcpAllowedHosts) }
            : {}),
        });
        this.assertRunTimeRemaining(signal);
        this.downloads.storeDownloadSource('extract_table', action, sourceTabId, result, sourceUrl, document);
        return result;
      }

      case 'wait':
        return this.cdpController.waitFor(tabId, {
          ref: action.ref,
          text: this.secretVault.redact(action.text || ''),
          url: action.url || '',
          state: action.state || 'visible',
          timeoutMs: action.timeoutMs,
          signal: this.abortController?.signal,
          ...frame,
          ...(this.mcpGoal && this.mcpAllowedHosts.length
            ? { sourceAllowed: (url) => mcpGoalSourceAllowed(url, this.mcpAllowedHosts) }
            : {}),
        });

      case 'find_search':
        return this.cdpController.findSearch(tabId, {
          ...(this.mcpGoal && this.mcpAllowedHosts.length
            ? { sourceAllowed: (url) => mcpGoalSourceAllowed(url, this.mcpAllowedHosts) }
            : {}),
        });

      case 'list_tools':
        return this.cdpController.listSiteTools(tabId);

      case 'call_tool':
        return this.cdpController.callSiteTool(tabId, {
          tool: riskyApproval?.actionType === 'call_tool' ? riskyApproval.tool : action.tool || action.text || '',
          args: riskyApproval?.actionType === 'call_tool' ? riskyApproval.args : this.secretVault.redact(action.args),
        });

      case 'save_pdf':
        if (this.secretVault.entries.length) return { ok: false, reason: 'secret_values_registered', downloadState: 'failed' };
        return this.cdpController.savePdf(tabId, {
          landscape: action.landscape,
          printBackground: action.printBackground,
          filename: action.filename,
          maxBytes: action.maxBytes,
          signal: this.abortController?.signal,
        });

      case 'save_download':
        return this.downloads.saveDownloadFromSource(tabId, {
          source: action.source,
          format: action.format,
          filename: action.filename,
          all: action.all === true,
          ref: action.ref,
          cursor: action.cursor,
          maxRows: action.maxRows,
          maxLength: action.maxLength,
          frameId: frame.frameId,
          sessionId: frame.sessionId,
          document,
        });

      case 'history': {
        const go = String(action.go || '').toLowerCase();
        if (!go) return { ok: false, reason: 'bad_args' };
        if (typeof chrome === 'undefined' || !chrome.tabs) return { ok: false, reason: 'tabs_unavailable' };
        if (go === 'back') {
          if (!chrome.tabs.goBack) return { ok: false, reason: 'tabs_unavailable' };
          try {
            await chrome.tabs.goBack(tabId);
          } catch (error) {
            if (!String(error?.message || error).includes('Cannot find a next page in history')) throw error;
            return { ok: false, reason: 'no_history' };
          }
          this.downloads.clearDownloadSources();
          return { ok: true, detail: 'back' };
        }
        if (go === 'forward') {
          if (!chrome.tabs.goForward) return { ok: false, reason: 'tabs_unavailable' };
          try {
            await chrome.tabs.goForward(tabId);
          } catch (error) {
            if (!String(error?.message || error).includes('Cannot find a next page in history')) throw error;
            return { ok: false, reason: 'no_history' };
          }
          this.downloads.clearDownloadSources();
          return { ok: true, detail: 'forward' };
        }
        if (go !== 'reload' || !chrome.tabs.reload) return { ok: false, reason: go === 'reload' ? 'tabs_unavailable' : 'bad_history' };
        await chrome.tabs.reload(tabId);
        this.downloads.clearDownloadSources();
        return { ok: true, detail: 'reload' };
      }

      case 'form_input':
        return this.cdpController.formInput(tabId, {
          ref: action.ref,
          text: this.secretVault.redact(action.text),
          option: this.secretVault.redact(action.option),
          checked: action.checked,
          ...goalGuards?.goalInputGuard,
          ...frame,
        });

      case 'upload': {
        const goalAndContext = [this.goal, ...(this.threadContext || []).map((t) => t.goal || '')].join('\n');
        const path = this.secretVault.redact(action.path || action.text || '');
        const files = this.secretVault.redact(action.files);
        const filesToCheck = [];
        if (Array.isArray(files)) filesToCheck.push(...files);
        if (path) filesToCheck.push(path);
        for (const file of filesToCheck) {
          if (!isUploadPathAllowed(file, { allowedContext: goalAndContext })) {
            return { ok: false, reason: 'path_not_allowed' };
          }
        }
        return this.cdpController.upload(tabId, {
          ref: action.ref,
          path,
          files,
          allowedContext: goalAndContext,
          ...frame,
        });
      }

      case 'dialog': {
        if (typeof action.accept !== 'boolean') return { ok: false, reason: 'bad_args' };
        const result = await this.cdpController.acknowledgeDialog(tabId, action.accept, this.secretVault.redact(action.text || ''));
        if (result && result.ok === false) {
          return result;
        }
        return { ok: true, detail: result?.detail || (action.accept ? 'accepted' : 'dismissed') };
      }

      case 'find':
        return this.cdpController.find(tabId, {
          query: this.secretVault.redact(action.query || action.text || ''),
          ...(this.mcpGoal && this.mcpAllowedHosts.length
            ? { sourceAllowed: (url) => mcpGoalSourceAllowed(url, this.mcpAllowedHosts) }
            : {}),
        });

      case 'type':
        if (typeof action.text !== 'string') return { ok: false, reason: 'bad_args' };
        return this.cdpController.type(tabId, {
          ref: action.ref,
          ...(activation && action.press_enter ? {
            beforeEnter: () => this.actionGuard.checkGoalEnter(activation),
          } : {}),
          text: this.secretVault.redact(action.text),
          press_enter: Boolean(action.press_enter),
          ...(enterDestination !== undefined ? { enterDestination } : {}),
          append: action.append === true,
          ...goalGuards?.goalInputGuard,
          ...frame,
        });

      case 'scroll':
        return this.cdpController.scroll(tabId, {
          direction: action.direction || 'down',
          amount: action.amount ?? undefined,
          ref: action.ref,
          ...frame,
        });

      case 'press_key':
        if (action.key !== ' ' && !String(action.key || '').trim()) return { ok: false, reason: 'bad_args' };
        return this.cdpController.pressKey(tabId, { key: action.key, modifiers: action.modifiers, beforeInput: goalGuards?.validateGoalKey });

      case 'list_tabs':
        return this.tabs.listTabs();

      case 'switch_tab':
        return this.tabs.switchTab(action.tabId);

      case 'navigate':
      case 'new_tab': {
        const dest = normalizeUrl(action.url);
        if (!dest) {
          return { ok: false, reason: invalidUrlReason(action.url) };
        }
        if (this.secretVault.entries.length) {
          const decoded = dest.replace(/(?:%[0-9a-f]{2})+/gi, (part) => new URLSearchParams(`v=${part}`).get('v'));
          if (this.secretVault.entries.some(({ value }) => action.url.includes(value) || dest.includes(value) || decoded.includes(value))) {
            return { ok: false, reason: 'secret_in_navigation_url' };
          }
          for (const [queryKey, queryValue] of new URL(dest).searchParams) {
            if (this.secretVault.entries.some(({ value }) => queryKey.includes(value) || queryValue.includes(value))) {
              return { ok: false, reason: 'secret_in_navigation_url' };
            }
          }
        }
        if (actionType === 'navigate') {
          if (typeof chrome === 'undefined' || !chrome.tabs?.update) {
            return { ok: false, reason: 'tabs_unavailable' };
          }
          await chrome.tabs.update(tabId, { url: dest });
          this.downloads.clearDownloadSources();
          return { ok: true };
        }
        return this.tabs.openTab(tabId, dest);
      }

      case 'close_tab':
        return this.tabs.closeTab(tabId, action.tabId);

      case 'hover':
        return this.cdpController.hover(tabId, { ref: action.ref, ...frame });

      case 'system_info':
      case 'list_dir':
      case 'read_file':
      case 'write_file':
      case 'shell':
        return this.runLocalAction(action, connectionGeneration);

      default:
        throw new Error('지원되지 않는 행동 타입: ' + actionType);
    }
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
        throw new Error('파일 읽기에서 비밀 값을 보호하려면 브리지를 업데이트하세요.');
      }
      return { ok: true, detail: this.secretVault.redactChunk(read.body, read.continued, read.truncated) + read.suffix };
    }
    return { ok: true, detail: reply.detail };
  }
}
