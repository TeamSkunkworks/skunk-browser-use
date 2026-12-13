import { formatConsoleRow, formatNetworkRow, isUploadPathAllowed } from './cdp-controller.js';
import { ignoreErrorAsync } from './ignore-error.js';
import { hashText, pageSignature, stallSignature } from './page-fingerprint.js';
import { clipSnippet, clipText, formatDownloadContent, MAX_DOWNLOAD_BYTES, parseExtractedTableBody, publicPageUrl, utf8ByteLength } from './page-tools.js';
import { accumulateBridgeMetrics, createStepMetric, summarizeRunMetrics } from './run-metrics.js';
import { LOCAL_ACTIONS, READ_ONLY_ACTIONS as READ_ONLY_SCOPE_ACTIONS, normalizeExecScope } from './exec-scope.js';
import { modelScreenAllowed, modelScreenFrameFits, shouldSendModelFrame } from './screen-capture.js';
import { captureReplayStep, normalizeReplayPath, replayGuard, replayInputsComplete, replayPathContainsInput, resolveReplayAction, sameReplayGuard } from './replay.js';
import { createSecretVault } from '../secret-values.js';
import { READ_RESULT_ARCHIVE_LIMITS } from './read-result-limits.js';
import { agentCliName } from '../agent-backend.js';
import { t } from '../i18n.js';
import {
  classifyRiskyAction,
  createRiskyState,
  crossOriginDestinationUrls,
  hostDisplayOf,
  isActivationKeyPress,
  isSamePointTarget,
  isSpaceKeyPress,
  markRiskyAllowed,
  normalizeAllowedHosts,
  originKeyOf,
  recordInitialOrigin,
} from './risky-actions.js';
import { matchRiskyHostRule, normalizeRiskyHostRules, riskyAllowCoversAction, riskyDestinationRestriction, riskyHostnameOf, riskyHostRuleForAction } from '../risky-host-rules.js';
import { normalizeUserNote } from '../user-instructions.js';
import { SITE_NOTES_KEY, normalizeSiteNotes, siteNoteForUrl } from '../site-notes.js';
import { mcpGoalActionError, mcpGoalHostAllowed, mcpGoalSourceAllowed, normalizeMcpAllowedHosts } from '../mcp-policy.js';
import { LIMIT_OUTCOME } from './limit-outcomes.js';
import { normalizeResultSchema, parseResultJson, validateResultAgainstSchema, validateStructuredAnswer } from './result-schema.js';
const MCP_POINT_ACTIONS = new Set(['click', 'click_at', 'double_click', 'right_click', 'drag', 'hover']);
const MCP_CLICK_ACTIONS = new Set(['click', 'click_at', 'double_click', 'right_click']);

export { pageSignature, stallSignature };

class RunTimeLimitError extends Error {
  constructor() {
    super('최대 실행 시간을 초과했습니다.');
  }
}

class RunStoppedError extends Error {
  constructor() {
    super('작업이 중지되었습니다.');
  }
}

const MAX_STABLE_DISCARDED_OBSERVATIONS = 10;
const STABLE_DOCUMENT_POLLS = 10;

const READ_ONLY_SCOPE_ERROR = '읽기 전용 범위에서는 이 동작을 실행할 수 없습니다.';
const READ_RESULT_ACTIONS = new Set(['read', 'extract_table', 'get_read_result']);

const SCHEDULED_ALLOWED_RISK_KINDS = new Set([
  'new_origin', 'history_navigation', 'javascript', 'site_tool', 'drag',
  'dialog', 'press_key', 'press_enter', 'upload', 'close_tab',
]);

export function isScheduledRiskAllowed(kind) {
  return SCHEDULED_ALLOWED_RISK_KINDS.has(kind);
}

const CHANGED_POINT_SKIP = Object.freeze({
  skipReason: '실행 직전에 클릭 대상을 다시 확인하지 못했거나 대상이 바뀌어 이번 동작을 실행하지 않았습니다. 이 동작을 다시 시도하지 말고 새 스냅샷에서 대상을 다시 확인하세요.',
  stepReason: '실행 직전에 클릭 대상을 다시 확인하지 못했거나 대상이 바뀌어 실행하지 않았습니다.',
});
const CHANGED_FOCUS_SKIP = Object.freeze({
  skipReason: '실행 직전에 포커스된 요소의 목적지를 다시 확인하지 못했거나 목적지가 바뀌어 이번 키 입력을 실행하지 않았습니다. 이 키 입력을 다시 시도하지 말고 새 스냅샷에서 포커스된 요소를 다시 확인하세요.',
  stepReason: '실행 직전에 포커스된 요소의 목적지를 다시 확인하지 못했거나 목적지가 바뀌어 실행하지 않았습니다.',
});

const CHANGED_REVIEW_SKIP = Object.freeze({
  skipReason: '승인 뒤 실행 대상이나 내용이 바뀌어 실행하지 않았습니다.',
  stepReason: '승인 뒤 실행 대상이나 내용이 바뀌어 실행을 취소했습니다. 현재 화면을 다시 확인한 뒤 필요하면 다시 승인해 주세요.',
});


const USER_SKIP = Object.freeze({
  skipReason: '사용자가 이번 동작을 건너뛰었습니다. 이 동작을 다시 시도하지 말고 다른 방법을 찾거나 사용자에게 안내하세요.',
  stepReason: '사용자 확인에서 이번 동작을 건너뛰었습니다.',
});
const DESTINATION_BLOCK_RISK = Object.freeze({ actionLabel: '차단 목적지로의 이동' });
const UNVERIFIED_DESTINATION_RULE = Object.freeze({ mode: 'confirm' });

function hostRuleConfirmRisk(actionType, url) {
  return {
    kind: 'host_rule_confirm',
    action: actionType,
    actionLabel: '항상 확인 목적지로의 이동',
    targetHost: hostDisplayOf(url),
    hostname: riskyHostnameOf(url),
    detail: publicPageUrl(url),
  };
}

function unverifiedDestinationRisk(actionType, detail) {
  return {
    kind: 'unverified_destination',
    action: actionType,
    actionLabel: '목적지를 확인하지 못한 동작',
    targetHost: '목적지 미확인',
    detail,
  };
}

const URL_OR_QUERY_HOST_IN_TEXT = /(?:\b(?:[a-z][a-z\d+.-]*:\/\/[^\s"'`<>()[\]{}]*|(?:localhost|(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z\d](?:[a-z\d-]*[a-z\d])?)(?::\d+)?(?:\/[^\s"'`<>()[\]{}?#]*)?[?#][^\s"'`<>()[\]{}]*)|(?<![^\s"'`<>()[\]{}])\/[^\s"'`<>()[\]{}?#]+[?#][^\s"'`<>()[\]{}]*)/gi;

function redactUrlsInText(value) {
  if (typeof value !== 'string') return value;
  return value.replace(URL_OR_QUERY_HOST_IN_TEXT, (match) => {
    const trimmed = match.replace(/[.,;:!?]+$/, '');
    const suffix = match.slice(trimmed.length);
    return `${publicPageUrl(trimmed)}${suffix}`;
  });
}

function redactStructuredValue(vault, value) {
  if (Array.isArray(value)) return value.map((item) => redactStructuredValue(vault, item));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [vault.redact(key), redactStructuredValue(vault, item)]));
  if (typeof value === 'string') return vault.redact(value);
  const text = JSON.stringify(value);
  const masked = vault.redact(text);
  return masked === text ? value : masked;
}

function redactRiskReviewValue(vault, value) {
  if (Array.isArray(value)) return value.map((item) => redactRiskReviewValue(vault, item));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      redactUrlsInText(vault.redact(key)),
      redactRiskReviewValue(vault, item),
    ]));
  }
  return typeof value === 'string' ? redactUrlsInText(vault.redact(value)) : value;
}

async function riskyActionApprovalSignature(action, tabId, targetUrl) {
  const actionType = action?.action?.toLowerCase() || '';
  const url = String(targetUrl ?? '');
  try {
    let input;
    if (actionType === 'javascript') {
      input = [actionType, tabId, url, String(action.code || action.script || action.text || '')];
    } else if (actionType === 'call_tool') {
      input = [
        actionType,
        tabId,
        url,
        String(action.tool || action.text || ''),
        Object.hasOwn(action, 'args'),
        action.args,
      ];
    } else {
      return null;
    }
    const bytes = new TextEncoder().encode(JSON.stringify(input));
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

async function createRiskyActionApproval(action, tabId, targetUrl, vault) {
  const actionType = action?.action?.toLowerCase() || '';
  const signature = await riskyActionApprovalSignature(action, tabId, targetUrl);
  if (!signature) return null;
  if (actionType === 'javascript') {
    return { actionType, tabId, signature, code: String(action.code || action.script || action.text || '') };
  }
  if (actionType === 'call_tool') {
    return {
      actionType,
      tabId,
      signature,
      tool: String(action.tool || action.text || ''),
      args: vault.redact(action.args),
    };
  }
  return null;
}

const STALL_EXEMPT = new Set([
  'scroll',
  'hover',
  'list_tabs',
  'read_console',
  'read_network',
  'snapshot',
  'find',
  'read',
  'extract_table',
  'wait',
  'find_search',
  'list_tools',
  'get_read_result',
  'read_file',
  'list_dir',
  'system_info',
]);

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

const BLOCK_STREAK_KEEPING_ACTIONS = new Set([...READ_ONLY_ACTIONS, 'scroll', 'wait']);

const RESULT_ACTIONS = new Set([
  'javascript',
  'call_tool',
  'shell',
]);

const DOWNLOAD_INVALIDATING_ACTIONS = new Set([
  'click',
  'double_click',
  'right_click',
  'click_at',
  'drag',
  'type',
  'form_input',
  'press_key',
  'upload',
  'hover',
  'scroll',
  'javascript',
  'dialog',
  'call_tool',
]);

const DEFAULT_MAX_READ_CHUNKS = 24;
const AGENT_TAB_GROUP_TITLE = 'agy-browser-use';
const BATCH_TYPING_QUIET_MS = 50;
const MAX_CONSECUTIVE_BLOCKED_ACTIONS = 3;
const NO_OWNED_TAB_REASON = '예약 실행이 소유한 대체 탭이 없어 작업을 중단했습니다.';

export const PAGE_UNCONTROLLABLE = '이 페이지에서는 조작할 수 없습니다';
export const PAGE_UNREADABLE = '페이지를 읽지 못했습니다';
export const FAILURE_REASON_CAP = 300;

const SAFE_RUN_STATUS = Object.freeze({ running: 'running', thinking: 'running', pausing: 'running', paused: 'paused', done: 'completed', error: 'error' });

function capFailureText(text) {
  const value = text == null ? '' : String(text);
  if (value.length <= FAILURE_REASON_CAP) return value;
  return clipText(value, FAILURE_REASON_CAP);
}

const UNCONTROLLABLE_URL = /^(?:chrome(?:-untrusted|-extension|-error)?|edge|devtools|view-source|brave|opera|vivaldi):/i;
const DEBUGGER_DENIED = /cannot access (?:a |an )?[\w-]+:\/\/|cannot attach to this target|cannot access contents of (?:the )?(?:url|page)|extensions gallery cannot be scripted/i;
const MISSING_TAB = /찾을 수 없습니다|Tab not found|No tab/i;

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
  if (outcome?.reason === 'value_rejected' && typeof outcome.value === 'string') {
    return `value_rejected: the field holds ${JSON.stringify(outcome.value)}`;
  }
  return undefined;
}

export function pageControlFailureReason(url, error) {
  const message = String(error?.message || error || '');
  if (MISSING_TAB.test(message)) return message;
  if (UNCONTROLLABLE_URL.test(String(url || '').trim()) || DEBUGGER_DENIED.test(message)) {
    return PAGE_UNCONTROLLABLE;
  }
  return PAGE_UNREADABLE;
}

function observeControlNote(reason, mcpAllowedHosts) {
  if (mcpAllowedHosts && (reason === PAGE_UNCONTROLLABLE || reason === PAGE_UNREADABLE)) {
    return mcpAllowedHosts.length
      ? 'The page could not be observed. Use list_tabs to find another tab owned by this run, navigate or open a tab on an allowed host, or finish with done.'
      : 'The page could not be observed. Report the problem with done.';
  }
  if (reason === PAGE_UNCONTROLLABLE) return UNCONTROLLABLE_NOTE;
  if (reason === PAGE_UNREADABLE) return UNREADABLE_NOTE;
  return '';
}

function resultCallKey(action) {
  const actionType = action?.action?.toLowerCase() || '';
  if (actionType === 'javascript') return JSON.stringify(action.code || action.script || action.text || '');
  if (actionType === 'call_tool') return JSON.stringify([action.tool || action.text || '', action.args ?? null]);
  return JSON.stringify([action.command ?? null, action.cwd ?? null]);
}

function applyUnchangedStallStep({ exactChanged, actionKey, unchangedStreak, seenActionKeys }) {
  const seen = Array.isArray(seenActionKeys) ? seenActionKeys : [];
  const revisited = seen.includes(actionKey);
  if (exactChanged && seen.length > 0 && !revisited) {
    return {
      unchangedStreak: 1,
      seenActionKeys: [...seen, actionKey],
      resetStreak: true,
    };
  }
  return {
    unchangedStreak: unchangedStreak + 1,
    seenActionKeys: revisited ? seen : [...seen, actionKey],
    resetStreak: false,
  };
}

export function nextRepeatState(state, signature, exactSignature = signature) {
  const previousSignature = state?.previousSignature || '';
  const previousExactSignature = state?.previousExactSignature || previousSignature;
  const lastActionType = state?.lastActionType || '';
  const lastActionRef = state?.lastActionRef || '';
  const lastActionYielded = Boolean(state?.lastActionYielded);
  const actionKey = `${lastActionType} ${lastActionRef}`;
  const exactChanged = Boolean(previousExactSignature && exactSignature !== previousExactSignature);
  let streakAction = state?.streakAction || '';
  let unchangedStreak = state?.unchangedStreak || 0;
  let seenActionKeys = Array.isArray(state?.seenActionKeys) ? state.seenActionKeys : [];
  let repeatNote = '';
  if (previousSignature && signature === previousSignature && lastActionType && !STALL_EXEMPT.has(lastActionType) && !lastActionYielded) {
    const step = applyUnchangedStallStep({ exactChanged, actionKey, unchangedStreak, seenActionKeys });
    streakAction = step.resetStreak || unchangedStreak === 0 || streakAction === actionKey ? actionKey : '';
    unchangedStreak = step.unchangedStreak;
    seenActionKeys = step.seenActionKeys;
    if (unchangedStreak >= 2) {
      const ref = lastActionRef ? ` ref ${lastActionRef}` : '';
      repeatNote = streakAction
        ? `The last action (${lastActionType}${ref}) did not change the page. It was repeated ${unchangedStreak} times. Choose a different action such as scroll, find, click_at, another ref, or done.`
        : `The last ${unchangedStreak} actions did not change the page. Choose a different action such as scroll, find, click_at, another ref, or done.`;
    }
  } else if (!previousSignature || signature !== previousSignature) {
    unchangedStreak = 0;
    streakAction = '';
    seenActionKeys = [];
  }
  return {
    previousSignature: signature,
    previousExactSignature: exactSignature,
    lastActionType,
    lastActionRef,
    streakAction,
    seenActionKeys,
    unchangedStreak,
    repeatNote,
  };
}

function urlsEqualIgnoreHash(a, b) {
  if (!a || !b) return false;
  try {
    const urlA = new URL(a);
    const urlB = new URL(b);
    urlA.hash = '';
    urlB.hash = '';
    return urlA.href === urlB.href;
  } catch {
    return String(a).split('#')[0] === String(b).split('#')[0];
  }
}

function isSavableDownload(data) {
  return Boolean(data?.fromStart && data.exact && !data.nextCursor && !data.oversized);
}

function rowsBytes(rows) {
  let bytes = 0;
  for (const row of rows) {
    for (const cell of row) bytes += utf8ByteLength(cell) + 1;
  }
  return bytes;
}

function parseDownloadChunk(source, download) {
  if (!download) return null;
  const nextCursor = String(download.nextCursor || '');
  const exact = Boolean(download.exact);
  if (source === 'read') {
    const text = String(download.text ?? '');
    return { text, size: utf8ByteLength(text), exact, nextCursor };
  }
  const body = parseExtractedTableBody(download.body, {
    format: download.format,
    hasHeaders: download.hasHeaders !== false,
    rowCount: download.rowCount,
  });
  if (!body) return null;
  const size = rowsBytes(body.headers ? [body.headers, ...body.rows] : body.rows);
  return { ...body, size, exact, nextCursor };
}

function downloadCursorOffset(cursor) {
  const value = String(cursor ?? '').trim();
  if (!value) return 0;
  const match = /^(\d+)\.([0-9a-f]{8})$/.exec(value);
  if (!match) return null;
  const offset = Number(match[1]);
  return Number.isSafeInteger(offset) ? offset : null;
}

function dropOversizedContent(source, data) {
  if (!data.oversized && data.size <= MAX_DOWNLOAD_BYTES) return data;
  const emptied = source === 'read' ? { text: '' } : { headers: null, rows: [] };
  return { ...data, ...emptied, oversized: true };
}

function appendDownloadChunk(source, prev, chunk) {
  const merged = { ...prev, exact: prev.exact && chunk.exact, nextCursor: chunk.nextCursor };
  if (prev.oversized) return merged;
  if (source === 'read') {
    return dropOversizedContent(source, { ...merged, text: prev.text + chunk.text, size: prev.size + chunk.size });
  }
  for (const row of chunk.rows) prev.rows.push(row);
  return dropOversizedContent(source, { ...merged, size: prev.size + rowsBytes(chunk.rows) });
}

function incompleteSourceDetail(source, data) {
  if (!data.exact) {
    if (source === 'read') {
      return 'incomplete source: read could not cover all frames. Retry read from the start or use ref to read a specific element, then save.';
    }
    return 'incomplete source: extract_table was clipped or rendered_only, so it cannot be saved exactly. Narrow the target with ref (and/or raise maxRows up to 1000 / maxLength up to 20000) and extract again from the start, then save.';
  }
  if (!data.fromStart) {
    return `incomplete source: the stored ${source} pages do not start from the beginning. Run ${source} again without cursor, continue with cursor until the result ends, then save.`;
  }
  return `incomplete source: ${source} has more pages. Continue ${source} with its last cursor until the result ends (no cursor), then save.`;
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

function documentUrlOf(source, fallback = '') {
  return String(source?.sourceOrigin || source?.origin || source?.sourceUrl || source?.url || fallback || '');
}

function mcpActionDestinationError(action, element, allowedHosts) {
  const type = action?.action?.toLowerCase();
  if (MCP_CLICK_ACTIONS.has(type)) {
    if (element?.opensNewTab) return 'mcp_host_not_allowed';
    const hasHref = element?.hasHref === true || Boolean(element?.href);
    const resolvedHref = element?.resolvedHref;
    if ((hasHref && (typeof resolvedHref !== 'string' || !resolvedHref))
      || (resolvedHref && !mcpGoalHostAllowed(resolvedHref, allowedHosts))) return 'mcp_host_not_allowed';
    const formAction = element?.resolvedFormAction;
    if (formAction === null || (formAction && !mcpGoalHostAllowed(formAction, allowedHosts))) return 'mcp_host_not_allowed';
  }
  if (type === 'type' && action?.press_enter) {
    if (element?.enterOpensNewTab || element?.opensNewTab) return 'mcp_host_not_allowed';
    const destination = element?.enterFormAction;
    if (typeof destination !== 'string' || (destination && !mcpGoalHostAllowed(destination, allowedHosts))) return 'mcp_host_not_allowed';
  }
  return '';
}

function sameActivation(expected, current) {
  return Boolean(expected && current && expected.length === current.length
    && expected.every((value, index) => value === current[index]));
}

function doneObjectText(value) {
  try {
    return JSON.stringify(value) || '';
  } catch {
    return '';
  }
}

function extractDoneAnswer(action, resultSchema) {
  const candidates = [action?.message, action?.answer, action?.text, action?.result];
  if (!resultSchema) {
    const text = candidates.find((raw) => typeof raw === 'string' && raw.trim());
    if (text) return text.trim();
    const object = candidates.find((raw) => raw !== null && typeof raw === 'object');
    return object ? doneObjectText(object) : '';
  }
  for (const raw of candidates) {
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
    if (raw !== null && typeof raw === 'object') {
      const text = doneObjectText(raw);
      if (text) return text;
    }
  }
  return '';
}

function runResultText(value, fallback) {
  if (typeof value === 'string' && value) return value;
  if (value !== null && typeof value === 'object') return doneObjectText(value) || fallback;
  return fallback;
}

export function describeRunResult(result) {
  const metrics = result?.metrics || null;
  if (result?.success) {
    return {
      ok: true,
      outcome: 'done',
      text: runResultText(result.message, '목표를 성공적으로 완수했습니다.'),
      ...(result.notice ? { notice: result.notice } : {}),
      ...(result.structured !== undefined ? { structured: result.structured } : {}),
      metrics,
    };
  }
  return {
    ok: false,
    outcome: result?.outcome || 'error',
    text: runResultText(result?.reason, '작업이 중단되었습니다.'),
    metrics,
  };
}

function continuationGoal(goal) {
  return `${goal}\n\n직전 실행이 한도에 도달해 중단됐습니다. 진행 내역이 있으면 Recent step results를 참고해 이어서 목표를 끝까지 완료하세요. 이전 실행에서 본 ref는 무효이니 현재 관찰의 ref만 사용하세요.`;
}

function historyRetryGoal(goal, step) {
  const prefix = step > 0 ? `${step}단계까지는 이미 수행했습니다. ` : '';
  return `${goal}\n\n${prefix}현재 탭의 상태가 당시와 다를 수 있습니다. 현재 관찰만 사용해 다음 단계부터 진행하고 이전 ref나 좌표는 사용하지 마세요.`;
}

function isTypingAction(action) {
  const actionType = action?.action?.toLowerCase();
  return actionType === 'form_input' || (actionType === 'type' && !action.press_enter);
}

const ALLOWED_SCHEMES = new Set(['http:', 'https:', 'chrome:', 'about:', 'file:']);

function invalidUrlReason(rawUrl) {
  const match = typeof rawUrl === 'string' && rawUrl.trim().match(/^([a-zA-Z][a-zA-Z0-9+.-]*):(.*)$/);
  const scheme = match && match[1].toLowerCase() + ':';
  return scheme && !/^\d+(?:[\/?#]|$)/.test(match[2]) && !ALLOWED_SCHEMES.has(scheme)
    ? `url scheme ${scheme} is not allowed`
    : 'bad_url';
}

function isLoopback(host) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

function hasValidHost(hostname, { allowSingleLabel = false } = {}) {
  if (!hostname) return false;
  if (isLoopback(hostname)) return true;
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(hostname)) {
    const parts = hostname.split('.').map(Number);
    return parts.every((p) => p >= 0 && p <= 255);
  }
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return true;
  }
  if (hostname.includes('.')) {
    return !hostname.startsWith('.') && !hostname.endsWith('.') && !hostname.includes('..');
  }
  return Boolean(allowSingleLabel && /^[a-zA-Z0-9](?:[a-zA-Z0-9_-]*[a-zA-Z0-9])?$/.test(hostname));
}

export function normalizeUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  let target = trimmed;
  let hasExplicitHttp = false;
  if (target.startsWith('//')) {
    if (target.startsWith('///')) return null;
    let realHost;
    try {
      realHost = new URL(`https:${target}`).hostname;
    } catch {
      return null;
    }
    if (!realHost) return null;
    target = (isLoopback(realHost) ? 'http:' : 'https:') + target;
  } else {
    const schemeMatch = target.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):(.*)$/);
    if (schemeMatch && !/^\d+(?:[\/?#]|$)/.test(schemeMatch[2])) {
      const scheme = schemeMatch[1].toLowerCase() + ':';
      if (!ALLOWED_SCHEMES.has(scheme)) return null;
      if (scheme === 'http:' || scheme === 'https:') {
        hasExplicitHttp = true;
      }
    } else {
      if (/^[\\\/#?]/.test(target)) return null;

      const hostPart = target.startsWith('[')
        ? (target.slice(0, target.indexOf(']') + 1) || '')
        : target.split(/[:\/?#\\]/)[0];
      if (!hostPart) return null;

      target = (isLoopback(hostPart) ? 'http://' : 'https://') + target;
    }
  }

  try {
    const parsed = new URL(target);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      if (parsed.username || parsed.password) return null;
      if (!hasValidHost(parsed.hostname, { allowSingleLabel: hasExplicitHttp })) return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

export class AgentLoop {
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
    this.confirmRiskyActions = confirmRiskyActions === true;
    this.allowRisky = allowRisky === true;
    this.allowedHosts = normalizeAllowedHosts(allowedHosts);
    this.riskyHostRules = normalizeRiskyHostRules(riskyHostRules);
    this.onConfirmRisky = typeof onConfirmRisky === 'function' ? onConfirmRisky : null;
    this.previewPlanBeforeRun = previewPlanBeforeRun === true;
    this.onConfirmPlan = typeof onConfirmPlan === 'function' ? onConfirmPlan : null;
    this.planApproved = false;
    this.riskyState = createRiskyState({ allowedHosts: this.allowedHosts });
    this.initialOriginRecorded = false;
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
    this.agentGroupId = null;
    this.openedTabIds = new Set();
    this.closeTabsOnSuccess = false;
    this.userActivatedTabIds = new Set();
    this.detachScheduledActivation = () => {};
    this.targetTabId = null;
    this.targetWindowId = null;
    this.returnTabIds = [];
    this.actionStartedAt = 0;
    this.knownTabIds = new Set();
    this.preExistingTabIds = new Set();
    this.threadContext = [];
    this.repeatState = null;
    this.observeFailures = { key: '', count: 0 };
    this.observeFailureReason = '';
    this.consecutiveFailures = { key: '', count: 0 };
    this.blockedStreak = 0;
    this.consecutiveUnchangedSignatures = 0;
    this.consecutiveReadChunks = 0;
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
    this.clearDownloadSources();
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

  async ensureAgentTabGroup(tabId) {
    if (typeof chrome === 'undefined' || !chrome.tabGroups || !chrome.tabs) {
      return null;
    }

    const signal = this.abortController?.signal;
    try {
      this.assertRunTimeRemaining(signal);
      const tab = await chrome.tabs.get(tabId);
      if (chrome.windows?.get && Number.isInteger(tab.windowId)) {
        this.assertRunTimeRemaining(signal);
        const window = await chrome.windows.get(tab.windowId);
        if (window.type === 'popup') return null;
      }
      if (this.agentGroupId !== null) {
        this.assertRunTimeRemaining(signal);
        try {
          const group = await chrome.tabGroups.get(this.agentGroupId);
          this.assertRunTimeRemaining(signal);
          if (!Number.isInteger(tab.windowId) || !Number.isInteger(group.windowId) || tab.windowId === group.windowId) {
            await chrome.tabs.group({ tabIds: [tabId], groupId: this.agentGroupId });
            this.assertRunTimeRemaining(signal);
            return this.agentGroupId;
          }
        } catch {
          this.assertRunTimeRemaining(signal);
          this.agentGroupId = null;
        }
      }

      this.assertRunTimeRemaining(signal);
      let groupId = await this.findAgentTabGroupId(tab.windowId);
      this.assertRunTimeRemaining(signal);
      if (groupId !== null) {
        await chrome.tabs.group({ tabIds: [tabId], groupId });
      } else {
        groupId = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId: tab.windowId } });
        this.assertRunTimeRemaining(signal);
        await chrome.tabGroups.update(groupId, {
          title: AGENT_TAB_GROUP_TITLE,
          color: 'purple',
        });
      }
      this.assertRunTimeRemaining(signal);
      this.agentGroupId = groupId;
      return groupId;
    } catch (e) {
      this.assertRunTimeRemaining(signal);
      console.warn('Tab group creation note:', e.message);
      return null;
    }
  }

  async findAgentTabGroupId(windowId) {
    if (!Number.isInteger(windowId)) return null;
    const groups = await chrome.tabGroups.query({ windowId, title: AGENT_TAB_GROUP_TITLE });
    return groups[0]?.id ?? null;
  }

  async createTabNearTab(tabId, url) {
    const signal = this.abortController?.signal;
    this.assertRunTimeRemaining(signal);
    const target = await ignoreErrorAsync(() => chrome.tabs.get(tabId), null);
    this.assertRunTimeRemaining(signal);
    if (target && !(await this.isPopupWindow(target.windowId))) {
      this.assertRunTimeRemaining(signal);
      return chrome.tabs.create({ url, active: !this.isScheduled, openerTabId: tabId, windowId: target.windowId });
    }
    this.assertRunTimeRemaining(signal);
    const opener = target ? await ignoreErrorAsync(() => chrome.tabs.get(target.openerTabId), null) : null;
    this.assertRunTimeRemaining(signal);
    if (opener && !(await this.isPopupWindow(opener.windowId))) {
      this.assertRunTimeRemaining(signal);
      return chrome.tabs.create({ url, active: !this.isScheduled, openerTabId: opener.id, windowId: opener.windowId });
    }
    this.assertRunTimeRemaining(signal);
    const lastFocused = await ignoreErrorAsync(() => chrome.windows.getLastFocused({ windowTypes: ['normal'] }), null);
    this.assertRunTimeRemaining(signal);
    return chrome.tabs.create({ url, active: !this.isScheduled, windowId: lastFocused?.id });
  }

  async isPopupWindow(windowId) {
    if (!Number.isInteger(windowId)) return false;
    const window = await ignoreErrorAsync(() => chrome.windows.get(windowId), null);
    return window?.type === 'popup';
  }

  async activeTabInWindow(windowId) {
    const signal = this.abortController?.signal;
    this.assertRunTimeRemaining(signal);
    const inWindow = Number.isInteger(windowId) ? await ignoreErrorAsync(() => chrome.tabs.query({ windowId }), []) : [];
    this.assertRunTimeRemaining(signal);
    const tabs = inWindow.length ? inWindow : await ignoreErrorAsync(() => chrome.tabs.query({ currentWindow: true }), []);
    return tabs.find((item) => item.active) || tabs[0] || null;
  }

  async openedTabsLeftNotice() {
    if (typeof chrome === 'undefined' || !chrome.tabs?.get) return '';
    const signal = this.abortController?.signal;
    let count = 0;
    for (const tabId of this.openedTabIds) {
      this.assertRunTimeRemaining(signal);
      if (await ignoreErrorAsync(() => chrome.tabs.get(tabId), null)) count += 1;
    }
    return count > 0 ? `이번 실행이 연 탭 ${count}개가 남아 있어요.` : '';
  }

  watchScheduledTabActivation() {
    const listener = (info) => {
      const tabId = info?.tabId;
      if (Number.isInteger(tabId)) this.userActivatedTabIds.add(tabId);
    };
    const target = globalThis.chrome?.tabs?.onActivated;
    if (typeof target?.addListener === 'function') target.addListener(listener);
    return () => {
      if (typeof target?.removeListener === 'function') target.removeListener(listener);
    };
  }

  async noteActiveOwnedTabs() {
    const ids = [];
    if (Number.isInteger(this.scheduledTabId)) ids.push(this.scheduledTabId);
    for (const id of this.openedTabIds) ids.push(id);
    for (const id of ids) {
      const tab = await this.withRunTimeLimit(() => ignoreErrorAsync(() => chrome.tabs.get(id), null));
      if (tab?.active) this.userActivatedTabIds.add(id);
    }
  }

  async closeUnactivatedOwnedTabs() {
    if (!this.closeTabsOnSuccess || !this.isScheduled) return;
    const signal = this.abortController?.signal;
    const ids = new Set();
    if (Number.isInteger(this.scheduledTabId)) ids.add(this.scheduledTabId);
    for (const id of this.openedTabIds) ids.add(id);
    const closing = [];
    for (const id of ids) {
      if (this.userActivatedTabIds.has(id)) continue;
      this.assertRunTimeRemaining(signal);
      const tab = await ignoreErrorAsync(() => chrome.tabs.get(id), null);
      if (!tab || tab.active) continue;
      closing.push(id);
    }
    if (closing.length === 0 || typeof chrome === 'undefined' || !chrome.tabs?.remove) return;
    this.assertRunTimeRemaining(signal);
    await ignoreErrorAsync(() => chrome.tabs.remove(closing));
  }

  async discardUnstartedScheduledTab(tabId) {
    if (!this.isScheduled || !Number.isInteger(tabId)) return;
    if (typeof chrome === 'undefined' || !chrome.tabs?.remove) return;
    await ignoreErrorAsync(() => chrome.tabs.remove(tabId));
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
    const nextNote = normalizeUserNote(this.secretVault.redact(rawNote));
    const previousNote = this.pendingUserNote ? normalizeUserNote(this.secretVault.redact(this.pendingUserNote)) : '';
    if (nextNote) {
      this.pendingUserNote = previousNote ? normalizeUserNote(`${previousNote}\n${nextNote}`) : nextNote;
      this.onStepLog({
        step: this.currentStep,
        url: '',
        action: 'user_note',
        reason: nextNote,
        badge: 'ok',
        status: '안내 추가',
      });
    } else {
      this.pendingUserNote = previousNote;
    }
    this.onPauseStateChange('none');
    this.onStatusChange({ status: 'running', text: '작업 진행 중' });
  }

  stop(reason = '', outcome = 'stopped') {
    if (!this.isStopped) {
      this.stopReason = reason;
      this.stopOutcome = outcome;
    }
    this.isStopped = true;
    this.isRunning = false;
    this.clearRetainedReadResults();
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
        dialogScopeError: this.mcpGoal ? (source) => this.goalTabError(source) : undefined,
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

  async observePage() {
    const signal = this.abortController?.signal;
    const tabId = this.targetTabId;
    return this.withRunTimeLimit(async () => {
      await this.ensureDebugger(tabId);
      this.assertRunTimeRemaining(signal);
      return this.cdpController.takeSnapshot(tabId, { discoverSiteTools: !this.mcpGoal });
    });
  }

  async observationDocument() {
    const signal = this.abortController?.signal;
    const tabId = this.targetTabId;
    return this.withRunTimeLimit(async () => {
      try {
        await this.ensureDebugger(tabId);
      } catch (error) {
        if (error instanceof RunTimeLimitError) throw error;
        this.assertRunTimeRemaining(signal);
        return null;
      }
      this.assertRunTimeRemaining(signal);
      return ignoreErrorAsync(() => this.cdpController.readMainDocument(tabId), null);
    });
  }

  async observationDocumentMatches(document) {
    const current = await this.observationDocument();
    return current?.id === document.id && originKeyOf(current.url) === originKeyOf(document.url);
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
      if (current?.id && current.id === previous?.id && originKeyOf(current.url) === originKeyOf(previous.url)) {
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
    this.stop();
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
      if (!executionStarted) await this.discardUnstartedScheduledTab(options.targetTabId);
      return reply;
    } catch (error) {
      finalOutcome = this.isStopped ? (this.stopOutcome || 'stopped') : (typeof error?.outcome === 'string' && error.outcome ? error.outcome : 'error');
      this.safeStatus = this.isStopped ? 'stopped' : 'error';
      if (!executionStarted) await this.discardUnstartedScheduledTab(options.targetTabId);
      throw error;
    } finally {
      try {
        options.bridgeClient?.endRun?.(this.runId, {
          outcome: finalOutcome,
          step: this.currentStep,
          steps: Math.max(0, (this.currentStep || 0) - (this.stepOffset || 0)),
        });
      } catch {}
      controller.abort();
      if (this.cdpController.runAssertActive === assertActive) this.cdpController.runAssertActive = undefined;
      this.isRunning = false;
      this.runAttachments = [];
      this.clearRetainedReadResults();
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

  restoreStepState(backup, { lastResults, attachments, userNote } = {}) {
    this.currentStep = backup.currentStep;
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
    this.repeatState = backup.repeatState;
    this.observeFailures = backup.observeFailures;
    this.observeFailureReason = backup.observeFailureReason;
    this.lastElements = backup.lastElements;
    if (lastResults !== undefined) this.lastResults = lastResults;
    if (attachments?.length) this.pendingAttachments = attachments;
    if (userNote) this.pendingUserNote = userNote;
    this.emitMetrics();
    this.syncFinalMetrics();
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
    return summarizeRunMetrics(this.stepMetrics, durationMs);
  }

  syncFinalMetrics() {
    if (!this.finalMetricsRef) return;
    const next = this.runMetrics();
    if (!next.tokenTotalIncomplete) delete this.finalMetricsRef.tokenTotalIncomplete;
    Object.assign(this.finalMetricsRef, next);
  }

  emitMetrics() {
    this.onMetrics({ steps: this.stepMetrics, totals: this.runMetrics() });
  }

  trackQueryAbort(signal, onSent) {
    const stepMetric = this.stepMetric;
    let pending = false;
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      if (pending && stepMetric) {
        pending = false;
        stepMetric.pendingTokenQueries = Math.max(0, (stepMetric.pendingTokenQueries || 0) - 1);
      }
    };
    const query = {
      id: '',
      sent: false,
      response: undefined,
      step: this.currentStep,
      settle,
      options: {
        signal,
        onSent: (queryId = '') => {
          query.sent = true;
          if (typeof queryId === 'string' && queryId) {
            query.id = queryId;
            this.trackedQueriesById.set(queryId, query);
          }
          if (!settled && !pending && stepMetric) {
            pending = true;
            stepMetric.pendingTokenQueries = (stepMetric.pendingTokenQueries || 0) + 1;
          }
          onSent?.(queryId);
        },
        onAbortedResult: (msg) => {
          query.response = msg;
          if (msg && typeof msg === 'object') settle();
          this.recordAbortedQueryMetrics(stepMetric, msg);
        },
      },
    };
    return query;
  }

  async queryBridgeAction(params, options = {}, { forceAttachments = false } = {}) {
    const bridgeClient = this.bridgeClient;
    const tracksConnection = this.runAttachments.length > 0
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
        if (tracksConnection && attachmentsToSend?.length) {
          this.attachmentConnectionGeneration = connectionGeneration;
        }
        options.onSent?.(queryId);
      },
    });
    if (!response?.attachmentsMissing || forceAttachments || !this.runAttachments.length) {
      return response;
    }
    return this.queryBridgeAction(params, options, { forceAttachments: true });
  }

  async pauseAfterQuery(snapshot, query, reason) {
    await this.enterPause(reason);
    if (this.isStopped || !query?.sent || this.queryTokenTotal(query.response) !== null) return '';
    const unavailable = this.reportUnavailableQueryTokens(query.response, snapshot, query.step);
    return unavailable && !await this.confirmUnmeteredContinuation(unavailable) ? unavailable : '';
  }

  recordAbortedQueryMetrics(stepMetric, msg) {
    if (!stepMetric || !msg || typeof msg !== 'object') return;
    const { confirmed } = this.queryTokenAccounting(msg);
    const hasUsage = Boolean(msg.usage && typeof msg.usage === 'object') || confirmed !== null;
    const queryId = typeof msg.id === 'string' && msg.id ? msg.id : '';
    if (queryId && this.recordedAbortedQueryIds.has(queryId)) return;
    if (!queryId && (hasUsage ? stepMetric.usage : stepMetric.tokenTotalMissing)) return;
    accumulateBridgeMetrics(stepMetric, msg);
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
    if (typeof queryId === 'string' && queryId) {
      const trackedQuery = this.trackedQueriesById.get(queryId);
      if (trackedQuery) {
        const previousResponse = trackedQuery.response && typeof trackedQuery.response === 'object'
          ? trackedQuery.response
          : {};
        trackedQuery.response = { ...previousResponse, usage };
      }
    }
    const { confirmed } = this.queryTokenAccounting({ usage });
    let stepMetric = null;
    if (Number.isInteger(step) && step > 0) {
      if (this.stepMetric?.step === step) {
        stepMetric = this.stepMetric;
      } else {
        stepMetric = this.stepMetrics.find((metric) => metric?.step === step) || createStepMetric(step);
      }
    } else {
      stepMetric = this.stepMetric
        || this.stepMetrics[this.stepMetrics.length - 1]
        || createStepMetric(this.currentStep || 1);
    }
    accumulateBridgeMetrics(stepMetric, { usage });
    if (!stepMetric.usage && confirmed === null) return;
    if (!this.stepMetrics.includes(stepMetric)) {
      const insertAt = this.stepMetrics.findIndex((metric) => Number.isInteger(metric?.step) && metric.step > stepMetric.step);
      if (insertAt === -1) this.stepMetrics.push(stepMetric);
      else this.stepMetrics.splice(insertAt, 0, stepMetric);
    }
    if (confirmed !== null) {
      this.totalTokens += confirmed;
    }
    this.emitMetrics();
    if (this.finalMetricsRef) {
      Object.assign(this.finalMetricsRef, this.runMetrics());
    }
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
    if (closeTabsOnSuccess !== undefined) this.closeTabsOnSuccess = closeTabsOnSuccess === true;
    if (confirmRiskyActions !== undefined) this.confirmRiskyActions = confirmRiskyActions === true;
    if (allowRisky !== undefined) this.allowRisky = allowRisky === true;
    if (allowedHosts !== undefined) this.allowedHosts = mcpGoal ? [] : normalizeAllowedHosts(allowedHosts);
    if (riskyHostRules !== undefined) this.riskyHostRules = normalizeRiskyHostRules(riskyHostRules);
    if (onConfirmRisky !== undefined) this.onConfirmRisky = typeof onConfirmRisky === 'function' ? onConfirmRisky : null;
    if (previewPlanBeforeRun !== undefined) this.previewPlanBeforeRun = previewPlanBeforeRun === true;
    if (onConfirmPlan !== undefined) this.onConfirmPlan = typeof onConfirmPlan === 'function' ? onConfirmPlan : null;
    this.planApproved = Boolean(resume && !resume.historyRetry);
    this.riskyState = createRiskyState({
      allowedHosts: this.allowedHosts,
      confirmedOrigins: resume ? (confirmedOrigins ?? resume?.confirmedOrigins ?? []) : confirmedOrigins,
    });
    this.initialOriginRecorded = Boolean(resume && !resume.historyRetry);
    this.lastObservedOrigin = resume && !resume.historyRetry ? '' : null;
    this.goal = resume?.historyRetry
      ? historyRetryGoal(goal, resume.step)
      : resume ? continuationGoal(goal) : goal;
    this.runAttachments = mcpGoal ? [] : Array.isArray(attachments) ? attachments : [];
    this.pendingAttachments = this.runAttachments;
    this.attachmentConnectionGeneration = null;
    this.targetTabId = targetTabId;
    this.initialTabId = targetTabId;
    this.scheduledTabId = this.isScheduled ? targetTabId : null;
    this.openedTabIds.clear();
    this.returnTabIds = [];
    this.userActivatedTabIds = new Set();
    this.detachScheduledActivation();
    this.detachScheduledActivation = () => {};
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
    this.history = Array.isArray(resume?.history) ? [...resume.history] : [];
    this.panelShotTimeouts = 0;
    this.panelShotPending = false;
    this.modelFrames = 0;
    this.stepMetrics = [];
    this.stepMetric = null;
    this.restoredStepMetric = null;
    this.knownTabIds = new Set();
    this.repeatState = null;
    this.observeFailures = { key: '', count: 0 };
    this.observeFailureReason = '';
    this.consecutiveFailures = { key: '', count: 0 };
    this.blockedStreak = 0;
    this.consecutiveUnchangedSignatures = 0;
    this.consecutiveReadChunks = 0;
    this.lastSignature = '';
    this.lastExactSignature = '';
    this.stallActionKeys = [];
    this.lastResults = [];
    this.lastResultByAction = {};
    this.clearRetainedReadResults();
    this.nextReadResultId = 1;
    this.clearDownloadSources();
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
    let debuggerRelease;
    try {
      if (this.isScheduled && this.closeTabsOnSuccess) {
        this.detachScheduledActivation = this.watchScheduledTabActivation();
        await this.noteActiveOwnedTabs();
      }
      await this.rememberOpenTabs();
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
          this.stop();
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
          repeatState: this.repeatState,
          observeFailures: this.observeFailures,
          observeFailureReason: this.observeFailureReason,
          lastElements: this.lastElements,
        };
        this.currentStep++;
        const restoredStepMetric = this.restoredStepMetric?.step === this.currentStep ? this.restoredStepMetric : null;
        this.restoredStepMetric = null;
        this.stepMetric = restoredStepMetric || createStepMetric(this.currentStep);
        if (!this.stepMetrics.includes(this.stepMetric)) this.stepMetrics.push(this.stepMetric);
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
          tab = await this.withRunTimeLimit(() => this.returnToLiveTab(closedTabId), { keepCompletedResult: true });
          if (this.isStopped) break;
          if (!tab) throw new Error('대상 탭을 찾을 수 없습니다: ' + e.message);
        }
        this.targetWindowId = tab.windowId;
        const tabScopeError = this.goalTabError(tab);
        if (tabScopeError) throw new Error(tabScopeError);

        if (this.isStopped) break;
        this.assertRunTimeRemaining();
        const protectObservation = this.confirmRiskyActions || this.riskyHostRules.some((rule) => rule.mode !== 'allow');
        const tabUrl = tab.url;
        const candidate = await this.observationDocument();
        const document = candidate?.id ? candidate : null;
        if (this.isStopped) break;
        if (protectObservation && !document) throw new Error('관찰할 문서를 확인하지 못했습니다.');
        const observationUrl = document?.url || tabUrl;
        const documentScopeError = this.goalTabError({ id: this.targetTabId, url: observationUrl });
        if (documentScopeError) throw new Error(documentScopeError);
        this.lastObservedOrigin ??= originKeyOf(tabUrl);
        const observedOrigin = originKeyOf(observationUrl);
        if (observedOrigin !== this.lastObservedOrigin) {
          const decision = await this.enforceRiskyAction({ url: '' }, { action: 'observe_origin', url: observationUrl });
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
        try {
          try {
            snapshot = await this.observePage();
          } catch (first) {
            if (first instanceof RunTimeLimitError) throw first;
            this.assertRunTimeRemaining();
            if (this.isStopped || pageControlFailureReason(observationUrl, first) !== PAGE_UNREADABLE) throw first;
            console.debug('snapshot failed, retrying once:', first?.message || first);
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
          this.cdpController.clearModelShot?.(this.targetTabId);
          const stableDocument = await this.waitForStableObservationDocument();
          if (this.isStopped) break;
          if (!this.pauseRequested) {
            if (stableDocument) {
              if (++stabilizedDiscardedObservations >= MAX_STABLE_DISCARDED_OBSERVATIONS) throw new Error('관찰 중 문서가 계속 바뀌어 작업을 중지했습니다.');
            } else if (++discardedObservations >= 3) throw new Error('관찰 중 문서가 계속 바뀌어 작업을 중지했습니다.');
          }
          this.restoreStepState(stepBackup);
          continue;
        }
        const previousDiscardedObservations = discardedObservations;
        discardedObservations = 0;
        const previousStabilizedDiscardedObservations = stabilizedDiscardedObservations;
        stabilizedDiscardedObservations = 0;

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
        const observedScopeError = this.goalTabError({ id: this.targetTabId, url: snapshot.url });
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
        if (!this.initialOriginRecorded) {
          recordInitialOrigin(this.riskyState, observationUrl || snapshot.url);
          this.initialOriginRecorded = true;
        }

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
        } else if (lastActionType === 'read' || lastActionType === 'extract_table') {
          this.consecutiveReadChunks += 1;
          this.lastExactSignature = exactSignature;
        } else if (READ_ONLY_ACTIONS.has(lastActionType) || lastActionYielded) {
          this.consecutiveReadChunks = 0;
          this.lastExactSignature = exactSignature;
        } else {
          const step = applyUnchangedStallStep({
            exactChanged,
            actionKey,
            unchangedStreak: this.consecutiveUnchangedSignatures,
            seenActionKeys: this.stallActionKeys,
          });
          this.consecutiveUnchangedSignatures = step.unchangedStreak;
          this.consecutiveReadChunks = 0;
          this.lastExactSignature = exactSignature;
          this.stallActionKeys = step.seenActionKeys;
        }

        if (this.maxReadChunks && this.consecutiveReadChunks >= this.maxReadChunks) {
          const reason = this.isScheduled
            ? `읽기 청크가 ${this.consecutiveReadChunks}회 연속되어 한도에 도달하여 작업을 중단했습니다.`
            : `읽기 청크가 ${this.consecutiveReadChunks}회 연속되어 한도에 도달했습니다.${this.formatProgressSummary()}`;
          this.onStepLog({
            step: this.currentStep,
            url: snapshot.url,
            action: 'read_limit',
            reason,
            badge: 'blocked',
            status: '읽기 한도',
          });
          this.onStatusChange({ status: 'error', text: reason });
          this.stop();
          return { success: false, outcome: LIMIT_OUTCOME.READ_CHUNKS, reason };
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
          this.stop();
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
            replayAction = next ? resolveReplayAction(next, snapshot, replayInputs) : { action: 'done', message: '저장된 재생 경로를 현재 페이지에서 확인하고 완료했습니다.' };
          }
          if (!replayAction) {
            this.activeReplay = null;
            this.replayRecordingInvalid = true;
            const reason = observationVerified
              ? '재생 대상 또는 실행 결과가 일치하지 않아 현재 상태에서 일반 에이전트로 전환했습니다.'
              : '페이지를 충분히 관찰하지 못해 재생을 검증할 수 없어 일반 에이전트로 전환했습니다.';
            this.history.push({ step: this.currentStep, action: 'replay', status: 'interrupted', reason });
            this.onStatusChange({ status: 'running', text: observationVerified ? '재생 불일치 · 일반 에이전트로 전환' : '재생 검증 불가 · 일반 에이전트로 전환' });
          }
        }
        if (this.needsPlanApproval) {
          const budgetReason = this.tokenBudgetReason();
          if (budgetReason) return this.stopForTokenBudget(snapshot, budgetReason);
          const planFailure = await this.requestPlanApproval(snapshot, logs, repeat.repeatNote);
          if (this.isStopped) break;
          if (planFailure?.budgetReason) return this.stopForTokenBudget(snapshot, planFailure.budgetReason);
          if (planFailure && !planFailure.paused) {
            return this.failStepQuery(snapshot, planFailure.error || '행동 결정 실패');
          }
          if (!this.planApproved && !this.pauseRequested && !planFailure?.paused) {
            throw new Error('실행 전 계획 승인이 필요합니다.');
          }
          this.restoreStepState(stepBackup);
          if (planFailure?.paused) {
            const unavailable = await this.pauseAfterQuery(snapshot, planFailure.abortedQuery, planFailure.error);
            if (this.isStopped) break;
            if (unavailable) return this.failStepQuery(snapshot, unavailable);
          }
          continue;
        }
        const modelFrame = replayAction || this.isStopped || this.pauseRequested ? undefined : await this.captureModelFrame({
          skipCapture: Boolean(this.observeFailureReason),
        });
        if (document && !(await this.observationDocumentMatches(document))) {
          this.cdpController.clearModelShot?.(this.targetTabId);
          const stableDocument = await this.waitForStableObservationDocument();
          if (this.isStopped) break;
          discardedObservations = previousDiscardedObservations;
          stabilizedDiscardedObservations = previousStabilizedDiscardedObservations;
          if (!this.pauseRequested) {
            if (stableDocument) {
              if (++stabilizedDiscardedObservations >= MAX_STABLE_DISCARDED_OBSERVATIONS) throw new Error('관찰 중 문서가 계속 바뀌어 작업을 중지했습니다.');
            } else if (++discardedObservations >= 3) throw new Error('관찰 중 문서가 계속 바뀌어 작업을 중지했습니다.');
          }
          this.restoreStepState(stepBackup);
          continue;
        }
        stabilizedDiscardedObservations = 0;
        if (this.isStopped) break;
        if (this.pauseRequested) {
          this.restoreStepState(stepBackup);
          await this.enterPause();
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

        if (this.isStopped) break;
        if (!bridgeResponse.success) {
          if (bridgeResponse.paused) {
            this.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
            await this.enterPause(bridgeResponse.error);
            continue;
          }
          return this.failStepQuery(snapshot, bridgeResponse.error || '행동 결정 실패', bridgeResponse.budgetExhausted);
        }

        if (this.pauseRequested) {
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
            if (this.isStopped) break;
            return this.failStepQuery(snapshot, unavailable);
          }
        }

        if (document && !await this.observationDocumentMatches(document)) {
          if (unavailable && rawBridgeResponse.action?.action?.toLowerCase() === 'done' &&
              !await this.confirmUnmeteredContinuation(unavailable)) {
            if (this.isStopped) break;
            return this.failStepQuery(snapshot, unavailable);
          }
          this.cdpController.clearModelShot?.(this.targetTabId);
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
          const failure = this.recordFailure(snapshot, action, scopeError);
          if (failure?.aborted) {
            this.stop();
            return { success: false, reason: failure.reason };
          }
          continue;
        }

        if (actionType === 'done') {
          let answer = extractDoneAnswer(bridgeResponse.action, this.resultSchema)
            || (typeof bridgeResponse.action.reason === 'string' ? bridgeResponse.action.reason : '')
            || '목표를 성공적으로 완수했습니다.';
          let followups = bridgeResponse.action.followups;
          let thought = modelReason;
          let structured;
          if (this.resultSchema) {
            const checked = this.validateDoneAnswer(rawBridgeResponse.action, answer);
            if (checked.validation.ok) {
              structured = checked.validation;
              answer = JSON.stringify(structured.value, null, 2);
            } else {
              answer = checked.answer;
              this.onStatusChange({ status: 'thinking', text: '응답 형식 재요청 중...' });
              let retried;
              if (unavailable && !this.tokenBudgetReason() && !await this.confirmUnmeteredContinuation(unavailable)) {
                if (this.isStopped) break;
                return this.failStepQuery(snapshot, unavailable);
              }
              try {
                retried = await this.retryStructuredDone(snapshot, logs, repeat.repeatNote, answer, checked.validation, stepQueryOptions);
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
                this.cdpController.clearModelShot?.(this.targetTabId);
                this.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
                continue;
              }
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
          await this.withRunTimeLimit(() => this.closeUnactivatedOwnedTabs());
          const leftNotice = await this.withRunTimeLimit(() => this.openedTabsLeftNotice());
          if (this.pauseRequested) {
            this.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
            continue;
          }
          const schemaNotice = leftNotice && this.resultSchema ? leftNotice : '';
          const finalAnswer = leftNotice && !this.resultSchema ? `${answer}\n\n${leftNotice}` : answer;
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
            badge: 'done',
            status: '완료',
            screenshot: snapshot.screenshot,
          });
          this.onStatusChange({ status: 'done', text: '목표 달성 완료' });
          this.stop();
          let savedPath = !this.replayRecordingInvalid && !this.resultSchema ? normalizeReplayPath({ version: 1, steps: this.replaySteps }) : null;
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
        if (budgetReason) return this.stopForTokenBudget(snapshot, budgetReason);

        if (this.observeFailureReason && !OBSERVE_RECOVERY_ACTIONS.has(actionType)) {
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
          this.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
          continue;
        }

        if (actionType === 'batch') {
          this.replayRecordingInvalid = true;
          const batchResult = await this.runBatch(snapshot, action, modelReason, document);
          if (batchResult?.aborted) {
            this.stop();
            return batchResult.outcome
              ? { success: false, outcome: batchResult.outcome, reason: batchResult.reason }
              : { success: false, reason: batchResult.reason };
          }
          if (this.isStopped) break;
          if (batchResult?.paused || batchResult?.stale) {
            this.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
          }
          continue;
        }

        const riskyDecision = await this.enforceRiskyAction(snapshot, action, targetElement);
        if (riskyDecision.status === 'paused') {
          this.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
          continue;
        }
        if (riskyDecision.status === 'needs_confirm') {
          return { success: false, outcome: 'needs_confirm', reason: riskyDecision.reason };
        }
        if (riskyDecision.status === 'stop') {
          return { success: false, outcome: this.stopOutcome, reason: riskyDecision.reason };
        }
        if (riskyDecision.status === 'skip' || riskyDecision.status === 'blocked') {
          continue;
        }
        if (document && !await this.observationDocumentMatches(document)) {
          this.cdpController.clearModelShot?.(this.targetTabId);
          this.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
          continue;
        }
        if (this.pauseRequested) {
          this.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
          continue;
        }
        if (this.isStopped) break;
        this.assertRunTimeRemaining();

        try {
          const outcome = await this.timeAction('actionMs', () => this.executeAction(action, targetElement, riskyDecision.enterDestination, riskyDecision.riskyApproval, document));
          if (outcome?.approvalStale) {
            this.skipRiskyAction(snapshot, action, CHANGED_REVIEW_SKIP);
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
      this.detachScheduledActivation();
      this.detachScheduledActivation = () => {};
      this.pauseRequested = false;
      this.isPaused = false;
      this.queryAbortController = null;
      if (this.pauseWaiter) {
        const resolve = this.pauseWaiter;
        this.pauseWaiter = null;
        resolve('');
      }
      abortController.abort();
      void (debuggerRelease ?? this.releaseDebugger());
      this.isRunning = false;
    }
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
    this.stop();
    return { success: false, outcome: LIMIT_OUTCOME.TIME, reason };
  }

  async runBatch(snapshot, action, modelReason, document) {
    const subActions = Array.isArray(action?.actions) ? action.actions : [];
    const scopeError = this.actionScopeError(action) || this.goalActionError(action);
    if (scopeError) {
      const failure = this.recordFailure(snapshot, action, scopeError);
      return failure?.aborted ? failure : { ok: false };
    }
    const total = subActions.length;
    const initialTabId = this.targetTabId;
    let batchCurrentUrl = snapshot?.url || '';

    for (let i = 0; i < total; i++) {
      if (this.isStopped) break;
      this.assertRunTimeRemaining();

      const sub = subActions[i];
      let targetElement = null;
      if (sub?.ref && snapshot?.interactiveElements) {
        targetElement = snapshot.interactiveElements.find((el) => String(el.ref) === String(sub.ref)) || null;
      }
      const subSnapshot = batchCurrentUrl === (snapshot?.url || '') ? snapshot : { ...snapshot, url: batchCurrentUrl };
      const riskyDecision = await this.enforceRiskyAction(subSnapshot, sub, targetElement);
      if (riskyDecision.status === 'paused') {
        if (i === 0) return { paused: true };
        this.recordBatchInterruption(snapshot, `Paused after ${i}/${total} actions. Remaining actions were not run.`);
        return { ok: false };
      }
      if (riskyDecision.status === 'needs_confirm') {
        return { aborted: true, outcome: 'needs_confirm', reason: riskyDecision.reason };
      }
      if (riskyDecision.status === 'stop') {
        return { aborted: true, outcome: this.stopOutcome, reason: riskyDecision.reason };
      }
      if (riskyDecision.status === 'skip' || riskyDecision.status === 'blocked') {
        if (i < total - 1) {
          const cause = riskyDecision.status === 'blocked' ? 'host rule blocked risky action' : 'user skipped risky action';
          this.recordBatchInterruption(snapshot, `Stopped after ${i + 1}/${total} actions: ${cause}. Remaining actions were not run.`);
        }
        return { ok: false };
      }
      if (document && !await this.observationDocumentMatches(document)) {
        this.cdpController.clearModelShot?.(initialTabId);
        if (i === 0) return { stale: true };
        this.recordBatchInterruption(snapshot, `Stopped after ${i}/${total} actions: document changed. Remaining actions were not run.`);
        return { ok: false, interrupted: true };
      }
      if (this.isStopped) return { ok: false };
      this.assertRunTimeRemaining();

      let outcome;
      let failed = false;
      let failReason = '';
      try {
        outcome = await this.timeAction('actionMs', () => this.executeAction(sub, targetElement, riskyDecision.enterDestination, riskyDecision.riskyApproval, document));
        if (outcome?.approvalStale) {
          this.skipRiskyAction(snapshot, sub, CHANGED_REVIEW_SKIP);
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
      this.onStatusChange({ status: 'running', text: `Step ${this.currentStep} 완료` });
      const quietMs = i < total - 1 && isTypingAction(sub) ? BATCH_TYPING_QUIET_MS : undefined;
      await this.afterAction(snapshot, sub, { quietMs });

      if (this.isStopped) return { ok: false };

      if (i < total - 1) {
        let interruption = null;
        if (this.targetTabId !== initialTabId) {
          interruption = 'new tab opened';
        } else if (typeof this.cdpController?.hasBlockingDialog === 'function' ? this.cdpController.hasBlockingDialog() : Boolean(this.cdpController?.pendingDialog)) {
          interruption = 'dialog opened';
        } else {
          let currentUrl = null;
          if (typeof chrome !== 'undefined' && chrome.tabs?.get && this.targetTabId) {
            currentUrl = await this.currentTabUrl(this.targetTabId);
          }
          if (currentUrl) batchCurrentUrl = currentUrl;
          if (currentUrl && !urlsEqualIgnoreHash(snapshot?.url, currentUrl)) {
            interruption = 'page navigated';
          } else if (document && !await this.observationDocumentMatches(document)) {
            interruption = 'document changed';
          }
        }

        if (interruption) {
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

  recordSuccess(snapshot, action, modelReason, outcome) {
    this.consecutiveFailures = { key: '', count: 0 };
    const actionType = action?.action?.toLowerCase() || '';
    if (!BLOCK_STREAK_KEEPING_ACTIONS.has(actionType)) this.blockedStreak = 0;
    const yielded = this.yieldsNewResult(action, outcome?.detail);
    if (outcome?.detail) {
      this.lastResults.push({
        action: actionType,
        target: LOCAL_ACTIONS.includes(actionType) ? action.path : undefined,
        detail: outcome.detail,
      });
      this.retainReadResult(snapshot, action, outcome.detail);
    }
    this.recordHistory(snapshot, action, 'success', action?.reason || '', outcome?.detail, { yielded });
    this.onStepLog({
      step: this.currentStep,
      url: snapshot.url,
      action: `${actionType} ${action.ref ? `[Ref ${action.ref}]` : ''} ${action.text ? `"${action.text}"` : ''} ${action.go || ''} ${action.tool || ''} ${action.url ? action.url : ''}`.replace(/\s+/g, ' ').trim(),
      reason: modelReason || action.reason,
      badge: 'auto',
      status: '자동 실행 성공',
      screenshot: snapshot.screenshot,
    });
  }

  retainReadResult(snapshot, action, detail) {
    const actionType = action?.action?.toLowerCase() || '';
    if (this.isStopped || !['read', 'extract_table'].includes(actionType) || typeof detail !== 'string' || !detail) return;
    const safeDetail = this.secretVault.redact(detail);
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
    if (!BLOCK_STREAK_KEEPING_ACTIONS.has(actionType)) this.blockedStreak = 0;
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
    const failResult = this.reportFailure(snapshot, { action: 'snapshot' }, reason, this.observeFailures.count);
    return failResult.aborted ? { success: false, reason: failResult.reason } : null;
  }

  reportFailure(snapshot, action, reason, count) {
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
      if (actionType !== 'list_tabs') await this.withRunTimeLimit(() => this.maybeFollowOpenedTab(snapshotBefore));
      if (this.mcpGoal && !this.isStopped) {
        const tab = await this.withRunTimeLimit(() => chrome.tabs.get(this.targetTabId));
        const reason = this.goalTabError(tab);
        if (reason) throw new Error(reason);
      }
    });
  }

  async rememberOpenTabs() {
    this.knownTabIds = new Set();
    this.preExistingTabIds = new Set();
    if (typeof chrome !== 'undefined' && chrome.tabs?.query) {
      const tabs = await this.withRunTimeLimit(() => ignoreErrorAsync(() => chrome.tabs.query({}), []));
      for (const tab of tabs) {
        this.knownTabIds.add(tab.id);
        if (!this.isScheduled || tab.id !== this.scheduledTabId) {
          this.preExistingTabIds.add(tab.id);
        }
      }
    }
    if (!this.isScheduled && Number.isInteger(this.targetTabId)) {
      this.preExistingTabIds.add(this.targetTabId);
    }
  }

  formatStepActionLabel(action) {
    const actionType = action?.action?.toLowerCase() || '';
    return `${actionType} ${action?.ref ? `[Ref ${action.ref}]` : ''} ${action?.text ? `"${action.text}"` : ''} ${action?.go || ''} ${action?.tool || ''} ${action?.url ? action.url : ''}`.replace(/\s+/g, ' ').trim();
  }

  async enforceRiskyAction(snapshot, action, targetElement) {
    this.assertRunTimeRemaining();
    const actionType = action?.action?.toLowerCase() || '';
    if (!this.confirmRiskyActions && !this.riskyHostRules.some((rule) => rule.mode !== 'allow')) {
      return { status: 'allow' };
    }
    let closingTab = null;
    if (actionType === 'close_tab' && typeof chrome !== 'undefined' && chrome.tabs?.get) {
      const closingId = Number(action.tabId) || this.targetTabId;
      if (closingId) {
        closingTab = await this.withRunTimeLimit(() => ignoreErrorAsync(() => chrome.tabs.get(closingId), null));
      }
    }
    let inspectedElement = null;
    const needsPointInspect = (actionType === 'click_at' || actionType === 'click' || actionType === 'double_click' || actionType === 'right_click' || actionType === 'drag')
      && (action?.ref === undefined || action?.ref === null || action?.ref === '')
      && action?.x != null
      && action?.y != null;
    if (needsPointInspect && typeof this.cdpController?.inspectPoint === 'function') {
      inspectedElement = await this.withRunTimeLimit(() => ignoreErrorAsync(() => this.cdpController.inspectPoint(this.targetTabId, { x: action.x, y: action.y }), null));
    }
    let actionElement = targetElement;
    if (this.mcpGoal && this.mcpAllowedHosts.length && action?.ref !== undefined && action?.ref !== null
      && action.ref !== '' && typeof this.cdpController?.inspectRefDestination === 'function') {
      const currentTarget = await this.withRunTimeLimit(() => ignoreErrorAsync(
        () => this.cdpController.inspectRefDestination(this.targetTabId, {
          ref: action.ref, frameId: targetElement?.frameId, sessionId: targetElement?.sessionId,
        }),
        null,
      ));
      actionElement = currentTarget?.sourceOrigin || currentTarget?.origin
        ? { ...targetElement, ...currentTarget, frameId: targetElement?.frameId, sessionId: targetElement?.sessionId }
        : null;
    }
    let focusedDocument = null;
    if (actionType === 'press_key') {
      focusedDocument = await this.withRunTimeLimit(() => ignoreErrorAsync(() => this.cdpController?.focusedDocumentSource?.(this.targetTabId), null)) ?? null;
    }
    let focusedKey = null;
    let focusedDestination = null;
    const submitsAfterTyping = actionType === 'type' && Boolean(action.press_enter);
    const enterDestination = submitsAfterTyping ? actionElement?.enterFormAction ?? null : undefined;
    const allowed = typeof enterDestination === 'string' ? { status: 'allow', enterDestination } : { status: 'allow' };
    if (isActivationKeyPress(action)) {
      focusedKey = isSpaceKeyPress(action) ? 'Space' : 'Enter';
      focusedDestination = await this.withRunTimeLimit(() => ignoreErrorAsync(() => this.cdpController?.focusedKeyDestination?.(this.targetTabId, { key: focusedKey }), null)) ?? null;
      if (focusedDestination === null) {
        this.onStepLog({
          step: this.currentStep,
          url: snapshot?.url || '',
          action: this.formatStepActionLabel(action),
          reason: '포커스된 요소를 읽지 못해 이 키 입력의 목적지를 확인하지 못했습니다.',
          badge: 'auto',
          status: '목적지 미확인',
        });
      }
    }
    const pageUrl = actionType === 'observe_origin' ? action.url : documentUrlOf(inspectedElement || actionElement || focusedDocument, snapshot?.url || '');
    const currentUrl = actionType === 'observe_origin' ? snapshot?.url || '' : pageUrl;
    this.assertRunTimeRemaining();
    const classified = classifyRiskyAction({
      action,
      targetElement: actionElement,
      inspectedElement,
      currentUrl,
      state: this.riskyState,
      preExistingTabIds: this.preExistingTabIds,
      openedTabIds: this.openedTabIds,
      scheduledTabId: this.scheduledTabId,
      targetTabId: this.targetTabId,
      closingTab,
      secretCount: this.secretVault.entries.length,
      normalizeUrl,
    });
    const destinationUrls = crossOriginDestinationUrls(action, {
      targetElement: actionElement,
      inspectedElement,
      currentUrl,
      normalizeUrl,
      focusedDestination,
    });
    const destinationRestriction = riskyDestinationRestriction(this.riskyHostRules, destinationUrls);
    const destinationHost = destinationRestriction
      ? hostDisplayOf(destinationUrls.find((url) => matchRiskyHostRule(this.riskyHostRules, riskyHostnameOf(url)) === destinationRestriction))
      : '';
    if (!classified && destinationRestriction?.mode === 'block') {
      return this.blockRiskyAction(snapshot, pageUrl, action, DESTINATION_BLOCK_RISK, destinationRestriction, destinationHost);
    }
    const confirmDestination = destinationRestriction?.mode === 'confirm'
      ? destinationUrls.find((url) => matchRiskyHostRule(this.riskyHostRules, riskyHostnameOf(url))?.mode === 'confirm')
      : null;
    const knownRisk = classified ?? (confirmDestination ? hostRuleConfirmRisk(actionType, confirmDestination) : null);
    const knownRule = knownRisk ? riskyHostRuleForAction(this.riskyHostRules, knownRisk, pageUrl, destinationRestriction) : null;
    const unverifiedDestination = knownRule?.mode !== 'block' && (
      (focusedKey !== null && focusedDestination === null)
      || enterDestination === null
      || (needsPointInspect && actionType !== 'drag' && !inspectedElement)
    );
    const risky = unverifiedDestination ? unverifiedDestinationRisk(actionType, focusedKey || '') : knownRisk;
    if (!risky) return { status: 'allow' };
    const rule = unverifiedDestination ? UNVERIFIED_DESTINATION_RULE : knownRule;
    const destinationDecides = Boolean(destinationRestriction) && rule === destinationRestriction;
    const submitDestination = enterDestination || focusedDestination;
    const shownRisk = destinationDecides ? { ...risky, targetHost: destinationHost }
      : (!unverifiedDestination && submitDestination ? { ...risky, targetHost: hostDisplayOf(submitDestination) } : risky);
    if (rule?.mode === 'block') return this.blockRiskyAction(snapshot, pageUrl, action, risky, rule, destinationDecides ? destinationHost : '');

    if (rule?.mode !== 'confirm' && !this.confirmRiskyActions) return allowed;
    if (!this.isScheduled && rule?.mode === 'allow' && riskyAllowCoversAction(risky, pageUrl, destinationUrls)) {
      if (await this.pointTargetChanged(action, needsPointInspect, inspectedElement)) {
        return this.skipRiskyAction(snapshot, action, CHANGED_POINT_SKIP);
      }
      if (await this.focusTargetChanged(focusedKey, focusedDestination)) {
        return this.skipRiskyAction(snapshot, action, CHANGED_FOCUS_SKIP);
      }
      return allowed;
    }
    if (rule?.mode !== 'confirm' && this.isScheduled && this.allowRisky && isScheduledRiskAllowed(risky.kind)) {
      return allowed;
    }
    const formattedAction = this.formatStepActionLabel(action);
    if (this.isScheduled || !this.onConfirmRisky) {
      const reason = `안전 모드가 켜져 있어 확인이 필요한 동작(${risky.actionLabel} · ${shownRisk.targetHost})에서 실행을 멈췄습니다.`;
      this.onStepLog({
        step: this.currentStep,
        url: snapshot?.url || '',
        action: formattedAction,
        reason,
        badge: 'blocked',
        status: '확인 필요',
      });
      this.onStatusChange({ status: 'error', text: reason });
      this.stop(reason);
      return { status: 'needs_confirm', reason };
    }
    if (this.pauseRequested) return { status: 'paused' };
    const riskyApproval = risky.reviewDetails
      ? await createRiskyActionApproval(action, this.targetTabId, pageUrl, this.secretVault)
      : null;

    this.assertRunTimeRemaining();
    const confirmController = new AbortController();
    const { signal } = confirmController;
    this.turnAbortController = confirmController;
    const waitStartedAt = Date.now();
    let decision;
    try {
      decision = await new Promise((resolve) => {
        let settled = false;
        const finish = (value) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        };
        const onAbort = () => finish(signal.reason === 'paused' ? 'paused' : 'stop');
        if (this.isStopped) {
          finish('stop');
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
        const confirmationRisk = redactRiskReviewValue(this.secretVault, shownRisk);
        Promise.resolve(this.onConfirmRisky({ ...confirmationRisk, step: this.currentStep, signal }))
          .then(finish, () => finish('stop'));
      });
    } finally {
      this.turnAbortController = null;
      if (this.runStartedAt) this.runStartedAt += Math.max(0, Date.now() - waitStartedAt);
    }
    if (!this.isStopped && (decision === 'paused' || this.pauseRequested)) return { status: 'paused' };
    if (this.isStopped || decision === 'stop') {
      const stopReason = '사용자가 실행을 중지했습니다.';
      if (!this.isStopped) {
        this.onStepLog({
          step: this.currentStep,
          url: snapshot?.url || '',
          action: formattedAction,
          reason: stopReason,
          badge: 'blocked',
          status: '중지됨',
        });
        this.onStatusChange({ status: 'stopped', text: stopReason });
        this.stop(stopReason);
      }
      return { status: 'stop', reason: this.stopReason || stopReason };
    }
    if (decision === 'skip') {
      return this.skipRiskyAction(snapshot, action, USER_SKIP);
    }
    if (decision === 'allow') {
      const pointChanged = await this.pointTargetChanged(action, needsPointInspect, inspectedElement);
      const focusChanged = !pointChanged && !this.pauseRequested && !this.isStopped
        && await this.focusTargetChanged(focusedKey, focusedDestination);
      if (this.isStopped) return { status: 'stop', reason: this.stopReason || '사용자가 실행을 중지했습니다.' };
      if (this.pauseRequested) return { status: 'paused' };
      if (risky.reviewDetails && (!riskyApproval || !await this.riskyActionApprovalIsCurrent(riskyApproval, action))) {
        return this.skipRiskyAction(snapshot, action, CHANGED_REVIEW_SKIP);
      }

      if (pointChanged) return this.skipRiskyAction(snapshot, action, CHANGED_POINT_SKIP);
      if (focusChanged || enterDestination === null) return this.skipRiskyAction(snapshot, action, CHANGED_FOCUS_SKIP);
      markRiskyAllowed(this.riskyState, risky);
      this.onStatusChange({ status: 'running', text: '작업 진행 중' });
      return riskyApproval ? { ...allowed, riskyApproval } : allowed;
    }
    const stopReason = '사용자가 실행을 중지했습니다.';
    this.stop(stopReason);
    return { status: 'stop', reason: stopReason };
  }

  async riskyActionApprovalIsCurrent(approval, action, tabId = this.targetTabId) {
    if (!approval || approval.tabId !== tabId || typeof approval.signature !== 'string' || !approval.signature) return false;
    const currentUrl = await this.currentTabUrl(tabId);
    const signature = await riskyActionApprovalSignature(action, tabId, currentUrl);
    return signature === approval.signature;
  }

  async pointTargetChanged(action, needsPointInspect, inspectedElement) {
    if (!needsPointInspect) return false;
    this.assertRunTimeRemaining();
    const current = await this.withRunTimeLimit(() => ignoreErrorAsync(() => this.cdpController?.inspectPoint?.(this.targetTabId, { x: action.x, y: action.y }), null));
    return !isSamePointTarget(inspectedElement, current);
  }

  async focusTargetChanged(key, before) {
    if (key === null) return false;
    this.assertRunTimeRemaining();
    const current = await this.withRunTimeLimit(() => ignoreErrorAsync(() => this.cdpController?.focusedKeyDestination?.(this.targetTabId, { key }), null));
    return before === null || current !== before;
  }

  skipRiskyAction(snapshot, action, { skipReason, stepReason }) {
    this.consecutiveFailures = { key: '', count: 0 };
    this.blockedStreak = 0;
    this.replayRecordingInvalid = true;
    this.activeReplay = null;
    this.recordHistory(snapshot, action, 'skipped', skipReason);
    this.onStepLog({
      step: this.currentStep,
      url: snapshot?.url || '',
      action: this.formatStepActionLabel(action),
      reason: stepReason,
      badge: 'auto',
      status: '건너뜀',
    });
    this.onStatusChange({ status: 'running', text: `Step ${this.currentStep} 건너뜀` });
    return { status: 'skip' };
  }

  blockRiskyAction(snapshot, pageUrl, action, risky, rule, destinationHost = '') {
    const subject = destinationHost ? `${risky.actionLabel}(목적지 ${destinationHost})` : risky.actionLabel;
    const reason = `호스트 차단 규칙(${rule.host})에 걸려 ${subject} 동작을 실행하지 않았습니다. 이 동작을 다시 시도하지 말고 다른 방법을 찾거나 사용자에게 안내하세요.`;
    if (action?.action?.toLowerCase() !== 'observe_origin') {
      this.consecutiveFailures = { key: '', count: 0 };
      this.replayRecordingInvalid = true;
      this.activeReplay = null;
      this.blockedStreak += 1;
      this.recordHistory(snapshot, action, 'skipped', reason);
    }
    const capped = this.blockedStreak >= MAX_CONSECUTIVE_BLOCKED_ACTIONS;
    const stepReason = capped ? `호스트 차단 규칙(${rule.host})에 걸린 동작이 ${MAX_CONSECUTIVE_BLOCKED_ACTIONS}회 연속 시도되어 작업을 종료합니다: ${subject}` : reason;
    this.onStepLog({
      step: this.currentStep,
      url: pageUrl,
      action: this.formatStepActionLabel(action),
      reason: stepReason,
      badge: 'blocked',
      status: capped ? '실패로 종료' : '차단됨',
    });
    if (capped) {
      this.onStatusChange({ status: 'error', text: stepReason });
      this.stop(stepReason, 'error');
      return { status: 'stop', reason: stepReason };
    }
    this.onStatusChange({ status: 'running', text: `Step ${this.currentStep} 차단됨` });
    return { status: 'blocked', reason };
  }

  async maybeFollowOpenedTab(snapshotBefore) {
    if (this.mcpGoal && !this.mcpAllowedHosts.length) return;
    if (typeof chrome === 'undefined' || !chrome.tabs?.query) return;
    const signal = this.abortController?.signal;
    this.assertRunTimeRemaining(signal);
    let tabs = [];
    try {
      tabs = await chrome.tabs.query({});
    } catch {
      return;
    }
    this.assertRunTimeRemaining(signal);
    const spawned = tabs.filter((tab) => tab.openerTabId === this.targetTabId && !this.knownTabIds.has(tab.id));
    let tab = spawned[spawned.length - 1];
    if (tab && (!tab.url || tab.url === 'about:blank')) {
      await new Promise((resolve) => setTimeout(resolve, 400));
      this.assertRunTimeRemaining(signal);
      try {
        tab = await chrome.tabs.get(tab.id);
      } catch {
        tab = null;
      }
    }
    this.assertRunTimeRemaining(signal);
    for (const item of tabs) this.knownTabIds.add(item.id);
    if (spawned.length === 0) return;
    for (const opened of spawned) {
      this.openedTabIds.add(opened.id);
      this.history.push({
        step: this.currentStep,
        action: 'new_tab',
        url: publicPageUrl(opened.url),
        status: 'success',
        reason: `페이지가 새 탭을 열었습니다 (${publicPageUrl(opened.url)}). 이전 페이지: ${publicPageUrl(snapshotBefore?.url)}`,
      });
    }
    if (!tab) return;
    const scopeError = this.goalTabError(tab, true);
    if (scopeError) throw new Error(scopeError);
    const followedEntry = this.history[this.history.length - 1];
    this.moveTargetTab(tab);
    if (!this.isScheduled) await ignoreErrorAsync(() => chrome.tabs.update(tab.id, { active: true }));
    this.assertRunTimeRemaining(signal);
    await this.deferDebugger(tab.id);
    this.assertRunTimeRemaining(signal);
    await this.ensureAgentTabGroup(tab.id);
    this.assertRunTimeRemaining(signal);
    followedEntry.url = publicPageUrl(tab.url);
    followedEntry.status = 'followed';
    followedEntry.reason = `페이지가 연 새 탭을 따라갔습니다 (${publicPageUrl(tab.url)}). 이전 페이지: ${publicPageUrl(snapshotBefore?.url)}`;
  }

  clearDownloadSources({ pageMayHaveChanged = false } = {}) {
    const prev = this.lastDownloadSources || {};
    const prevInvalidated = this.downloadSourceInvalidated || {};
    this.downloadSourceInvalidated = {
      extract_table: pageMayHaveChanged ? Boolean(prev.extract_table || prevInvalidated.extract_table) : false,
      read: pageMayHaveChanged ? Boolean(prev.read || prevInvalidated.read) : false,
    };
    this.lastDownloadSources = { extract_table: null, read: null };
    this.lastDownloadSourceKind = '';
  }

  async currentTabUrl(tabId) {
    if (typeof chrome === 'undefined' || !chrome.tabs?.get || !tabId) return null;
    const tab = await this.withRunTimeLimit(() => ignoreErrorAsync(() => chrome.tabs.get(tabId), null));
    return tab?.url || null;
  }
  async downloadSourcePageMatches(tabId, url, document) {
    if (this.targetTabId !== tabId) return false;
    if (typeof this.cdpController.readMainDocument === 'function') {
      if (!document?.id) return false;
      try {
        const current = await this.cdpController.readMainDocument(tabId);
        return Boolean(current?.id === document.id && urlsEqualIgnoreHash(url, current.url));
      } catch {
        return false;
      }
    }
    const currentUrl = await this.currentTabUrl(tabId);
    return Boolean(currentUrl && urlsEqualIgnoreHash(url, currentUrl));
  }

  storeDownloadSource(source, action, tabId, result, url = null, documentId = null) {
    const chunk = result?.ok && !(this.secretVault?.entries?.length > 0)
      ? parseDownloadChunk(source, result.download)
      : null;
    if (!chunk) {
      this.lastDownloadSources[source] = null;
      this.downloadSourceInvalidated[source] = false;
      return;
    }
    const ref = String(action?.ref || '');
    const cursor = String(action?.cursor || '').trim();
    const prev = this.lastDownloadSources[source];
    const continues = Boolean(cursor)
      && prev?.nextCursor === cursor
      && prev.tabId === (tabId ?? null)
      && prev.ref === ref
      && prev.documentId === (documentId ?? null)
      && urlsEqualIgnoreHash(prev.url, url);
    const data = continues
      ? appendDownloadChunk(source, prev, chunk)
      : dropOversizedContent(source, { ...chunk, fromStart: !cursor });
    this.lastDownloadSources[source] = {
      ...data,
      ref,
      tabId: tabId ?? null,
      url: url ?? null,
      documentId: documentId ?? null,
      storedAt: continues ? prev.storedAt : Date.now(),
    };
    this.downloadSourceInvalidated[source] = false;
    if (isSavableDownload(data)) this.lastDownloadSourceKind = source;
  }

  availableDownloadSource() {
    const last = this.lastDownloadSourceKind;
    if (last && isSavableDownload(this.lastDownloadSources?.[last])) return last;
    return ['extract_table', 'read'].find((source) => isSavableDownload(this.lastDownloadSources?.[source])) ?? '';
  }

  availableDownloadSourceStoredAt() {
    const source = this.availableDownloadSource();
    return source ? this.lastDownloadSources[source].storedAt : null;
  }

  async extractAndSaveDownload(tabId, { source, format, filename, ref, maxRows, maxLength, frameId, sessionId, document } = {}) {
    const signal = this.abortController?.signal;
    let pageCount = 0;
    let rowCount = 0;
    let characterCount = 0;
    let extractionComplete = false;
    const clearSource = () => {
      this.lastDownloadSources[source] = null;
      if (this.lastDownloadSourceKind === source) this.lastDownloadSourceKind = '';
      this.downloadSourceInvalidated[source] = false;
    };
    const countLabel = () => source === 'extract_table' ? `rows=${rowCount}` : `characters=${characterCount}`;
    const countFields = () => source === 'extract_table' ? { rowCount } : { characterCount };
    const failure = (reason, partial = pageCount > 0) => {
      const code = typeof reason === 'string' && /^[a-z][a-z0-9_]*$/i.test(reason) ? reason : 'extraction_failed';
      return {
        ok: false,
        reason: code,
        ...countFields(),
        pageCount,
        complete: false,
        partial,
        detail: `${countLabel()} pages=${pageCount} complete=false partial=${partial} error=${code}`,
      };
    };

    clearSource();
    try {
      this.assertRunTimeRemaining(signal);
      const sourceUrl = await this.currentTabUrl(tabId);
      this.assertRunTimeRemaining(signal);
      if (!sourceUrl) return failure('tab_closed', false);

      let sourceDocument = document || null;
      if (typeof this.cdpController.readMainDocument === 'function') {
        let currentDocument;
        try {
          currentDocument = await this.cdpController.readMainDocument(tabId);
        } catch {
          currentDocument = null;
        }
        if (!currentDocument?.id
          || (sourceDocument && sourceDocument.id !== currentDocument.id)
          || !urlsEqualIgnoreHash(sourceUrl, currentDocument.url)
          || (sourceDocument && !urlsEqualIgnoreHash(sourceDocument.url, currentDocument.url))) {
          return failure('no_source_result', false);
        }
        sourceDocument = currentDocument;
      } else if (sourceDocument && !urlsEqualIgnoreHash(sourceUrl, sourceDocument.url)) {
        return failure('no_source_result', false);
      }

      let cursor = '';
      while (true) {
        this.assertRunTimeRemaining(signal);
        await this.refreshSecretVault();
        if (this.secretVault.entries.length) return failure('secret_values_registered');
        if (!await this.downloadSourcePageMatches(tabId, sourceUrl, sourceDocument)) return failure('no_source_result');

        let result;
        try {
          result = source === 'read'
            ? await this.cdpController.readText(tabId, {
              ref,
              cursor,
              maxLength: maxLength === undefined || maxLength === null ? 20000 : maxLength,
              frameId,
              sessionId,
            })
            : await this.cdpController.extractTable(tabId, {
              ref,
              cursor,
              maxRows: maxRows === undefined || maxRows === null ? 1000 : maxRows,
              maxLength: maxLength === undefined || maxLength === null ? 20000 : maxLength,
              format: 'tsv',
              frameId,
              sessionId,
            });
        } catch (error) {
          if (error instanceof RunTimeLimitError || error instanceof RunStoppedError) throw error;
          return failure('extraction_failed');
        }

        this.assertRunTimeRemaining(signal);
        await this.refreshSecretVault();
        if (this.secretVault.entries.length) return failure('secret_values_registered');
        if (!await this.downloadSourcePageMatches(tabId, sourceUrl, sourceDocument)) return failure('no_source_result');
        if (!result?.ok) return failure(result?.reason || 'extraction_failed');

        const chunk = parseDownloadChunk(source, result.download);
        if (!chunk) return failure('incomplete_source');
        pageCount += 1;
        if (source === 'extract_table') {
          const reportedRows = result.download?.rowCount;
          if (!Number.isSafeInteger(reportedRows) || reportedRows !== chunk.rows.length) return failure('incomplete_source', true);
          rowCount += chunk.rows.length;
        } else {
          characterCount += chunk.text.length;
        }

        const currentOffset = downloadCursorOffset(cursor);
        const nextOffset = downloadCursorOffset(chunk.nextCursor);
        const advance = source === 'extract_table' ? chunk.rows.length : chunk.text.length;
        if (currentOffset === null || (chunk.nextCursor && (nextOffset === null || nextOffset <= currentOffset || nextOffset !== currentOffset + advance))) {
          return failure('invalid_cursor', true);
        }
        if (!chunk.exact) return failure('incomplete_source', true);

        this.storeDownloadSource(source, { ref, cursor }, tabId, result, sourceUrl, sourceDocument?.id ?? null);
        const data = this.lastDownloadSources[source];
        if (!data) return failure('incomplete_source', true);
        if (data.oversized) return failure('size_limit_exceeded', true);
        if (!data.exact || !data.fromStart) return failure('incomplete_source', true);

        if (chunk.nextCursor) {
          if (data.nextCursor !== chunk.nextCursor) return failure('invalid_cursor', true);
          cursor = chunk.nextCursor;
          continue;
        }
        if (data.nextCursor || !isSavableDownload(data)) return failure('incomplete_source', true);
        break;
      }

      await this.refreshSecretVault();
      if (this.secretVault.entries.length) return failure('secret_values_registered');
      if (!await this.downloadSourcePageMatches(tabId, sourceUrl, sourceDocument)) return failure('no_source_result');
      if (!isSavableDownload(this.lastDownloadSources[source])) return failure('incomplete_source', true);

      extractionComplete = true;
      const saved = await this.saveDownloadFromSource(tabId, {
        source,
        format,
        filename,
        document: sourceDocument,
      });
      const metadata = `${countLabel()} pages=${pageCount} complete=true partial=false`;
      if (!saved?.ok) {
        const code = typeof saved?.reason === 'string' && /^[a-z][a-z0-9_]*$/i.test(saved.reason) ? saved.reason : 'download_failed';
        return {
          ...saved,
          ok: false,
          reason: code,
          ...countFields(),
          pageCount,
          complete: true,
          partial: false,
          detail: `${metadata} saved=false error=${code}`,
        };
      }
      return {
        ...saved,
        ...countFields(),
        pageCount,
        complete: true,
        partial: false,
        detail: `${metadata} saved=true`,
      };
    } finally {
      if (!extractionComplete) clearSource();
    }
  }

  async saveDownloadFromSource(tabId, {
    source: rawSource,
    format: rawFormat,
    filename,
    all = false,
    ref,
    cursor,
    maxRows,
    maxLength,
    frameId,
    sessionId,
    document,
  } = {}) {
    const signal = this.abortController?.signal;
    if (this.secretVault.entries.length) return { ok: false, reason: 'secret_values_registered' };
    const source = String(rawSource || '').trim().toLowerCase();
    if (source !== 'extract_table' && source !== 'read') return { ok: false, reason: 'bad_args' };
    const format = String(rawFormat || '').trim().toLowerCase();
    if (!['csv', 'tsv', 'json', 'md'].includes(format)) return { ok: false, reason: 'bad_format' };
    if (all) {
      if (String(cursor || '').trim()) return { ok: false, reason: 'bad_args' };
      return this.extractAndSaveDownload(tabId, {
        source,
        format,
        filename,
        ref,
        maxRows,
        maxLength,
        frameId,
        sessionId,
        document,
      });
    }
    const data = this.lastDownloadSources?.[source];
    if (!data) {
      if (this.downloadSourceInvalidated?.[source]) {
        return { ok: false, reason: 'no_source_result', detail: 'page may have changed since extraction, extract again' };
      }
      return { ok: false, reason: 'no_source_result' };
    }
    const currentUrl = await this.currentTabUrl(tabId);
    this.assertRunTimeRemaining(signal);
    if (!currentUrl) return { ok: false, reason: 'tab_closed' };
    if (data.tabId !== (tabId ?? null) || !urlsEqualIgnoreHash(data.url, currentUrl)) {
      this.lastDownloadSources[source] = null;
      return { ok: false, reason: 'no_source_result', detail: 'page changed since extraction, extract again' };
    }
    if (document && (!await this.downloadSourcePageMatches(tabId, data.url, document) || (data.documentId != null && data.documentId !== document.id))) {
      this.lastDownloadSources[source] = null;
      return { ok: false, reason: 'no_source_result', detail: 'page changed since extraction, extract again' };
    }
    if (data.oversized) return { ok: false, reason: 'size_limit_exceeded' };
    if (!isSavableDownload(data)) {
      return { ok: false, reason: 'incomplete_source', detail: incompleteSourceDetail(source, data) };
    }
    const content = formatDownloadContent(source, data, format);
    if (content == null) return { ok: false, reason: 'bad_format' };
    if (utf8ByteLength(content) > MAX_DOWNLOAD_BYTES) return { ok: false, reason: 'size_limit_exceeded' };
    return this.cdpController.saveDownload(tabId, {
      content,
      format,
      filename,
      signal,
    });
  }

  moveTargetTab(tab) {
    if (this.targetTabId && this.targetTabId !== tab.id) {
      this.returnTabIds = this.returnTabIds.filter((id) => id !== tab.id);
      this.returnTabIds.push(this.targetTabId);
    }
    this.targetTabId = tab.id;
    this.targetWindowId = tab.windowId;
    this.clearDownloadSources();
  }

  ownsScheduledTab(tabId) {
    return tabId === this.scheduledTabId || this.openedTabIds.has(tabId);
  }

  async returnToLiveTab(closedTabId) {
    const signal = this.abortController?.signal;
    const tab = await this.findReturnTab();
    this.assertRunTimeRemaining(signal);
    if (!tab?.id) {
      if (this.isScheduled) this.stop(NO_OWNED_TAB_REASON, 'error');
      return null;
    }
    this.targetTabId = tab.id;
    this.targetWindowId = tab.windowId;
    this.clearDownloadSources();
    await this.deferDebugger(tab.id);
    this.assertRunTimeRemaining(signal);
    await this.ensureAgentTabGroup(tab.id);
    this.assertRunTimeRemaining(signal);
    this.history.push({
      step: this.currentStep,
      action: 'return_tab',
      url: publicPageUrl(tab.url),
      status: 'returned',
      reason: `target tab #${closedTabId} closed; returned to #${tab.id}`,
    });
    return tab;
  }

  async findReturnTab() {
    if (this.mcpGoal && !this.mcpAllowedHosts.length) return null;
    const signal = this.abortController?.signal;
    while (this.returnTabIds.length) {
      const id = this.returnTabIds.pop();
      if (this.isScheduled && !this.ownsScheduledTab(id)) continue;
      this.assertRunTimeRemaining(signal);
      const tab = await ignoreErrorAsync(() => chrome.tabs.get(id), null);
      this.assertRunTimeRemaining(signal);
      if (this.mcpGoal && (!this.ownsGoalTab(id) || !tab || this.goalTabError(tab))) continue;
      if (tab) return tab;
    }
    if (this.mcpGoal) return null;
    if (this.isScheduled) {
      for (const id of [this.scheduledTabId, ...this.openedTabIds]) {
        this.assertRunTimeRemaining(signal);
        const tab = await ignoreErrorAsync(() => chrome.tabs.get(id), null);
        this.assertRunTimeRemaining(signal);
        if (tab) return tab;
      }
      return null;
    }
    return this.activeTabInWindow(this.targetWindowId);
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

  async retryStructuredDone(snapshot, logs, repeatNote, initialAnswer, initialValidation, stepQueryOptions = {}) {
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
    const query = this.trackQueryAbort(queryAbortController.signal);
    const queryPromise = this.queryBridgeAction(
      this.buildActionQuery(snapshot, logs, repeatNote, {
        ...stepQueryOptions,
        screenshot: undefined,
        resultSchemaError: initialValidation.reason,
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
    const retryChecked = this.validateDoneAnswer(rawRetryResponse.action, initialAnswer);
    return {
      answer: retryChecked.validation.ok ? JSON.stringify(retryChecked.validation.value, null, 2) : retryChecked.answer,
      structured: retryChecked.validation,
      followups: retryAction.followups,
      thought: [retryAction.reason, retryResponse.reasoning].filter(Boolean).join('\n'),
    };
  }

  buildActionQuery(snapshot, logs, repeatNote, { attachments, lastResults, screenshot, userNote, planOnly, resultSchemaError }) {
    const readResultArchive = this.readResultArchiveSummary();
    return this.secretVault.redact({
      goal: this.goal,
      attachments,
      url: snapshot.url,
      title: snapshot.title,
      snapshotText: snapshot.visibleText,
      overflowNote: snapshot.blockingDialog?.reason
        ? [snapshot.overflowNote, `A dialog is open outside the MCP target scope (${snapshot.blockingDialog.reason}). Ask the user to handle it.`].filter(Boolean).join('\n')
        : snapshot.overflowNote,
      dialogMessage: snapshot.dialogMessage,
      interactiveElements: snapshot.interactiveElements,
      step: this.currentStep,
      history: this.history,
      threadContext: this.threadContext,
      backend: this.backend,
      model: this.model,
      effort: this.effort,
      remainingTokenBudget: this.maxTokens > 0 ? Math.max(0, this.maxTokens - this.totalTokens) : undefined,
      scope: this.scope,
      runId: this.runId,
      conversationId: this.conversationId,
      consoleText: logs.consoleText,
      networkText: logs.networkText,
      downloadText: snapshot.downloadText || '',
      repeatNote: repeatNote || '',
      controlNote: observeControlNote(this.observeFailureReason, this.mcpGoal ? this.mcpAllowedHosts : undefined),
      dialogType: snapshot.dialogType || '',
      siteTools: this.mcpGoal ? undefined : snapshot.siteTools || [],
      lastResults,
      ...(readResultArchive ? { readResultArchive } : {}),
      screenToModel: this.screenToModel,
      screenshot,
      screenMeta: screenshot ? this.cdpController.getModelShotInfo(this.targetTabId) || undefined : undefined,
      mcp: this.mcp ? true : undefined,
      mcpGoal: this.mcpGoal ? true : undefined,
      allowedHosts: this.mcpGoal ? this.mcpAllowedHosts : undefined,
      userInstructions: this.userInstructions,
      siteNote: siteNoteForUrl(this.siteNotes, snapshot?.url),
      userNote,
      planOnly,
      resultSchema: this.resultSchema || undefined,
      resultSchemaError: resultSchemaError || undefined,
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
          screenshot: undefined, // Reserve the model's per-run screen frames for action turns.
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

  async executeAction(action, targetElement, enterDestination, riskyApproval = null, document = null) {
    if (this.needsPlanApproval) {
      throw new Error('실행 전 계획 승인이 필요합니다.');
    }
    try {
      const result = await this.withRunTimeLimit(
        () => this.dispatchAction(action, targetElement, enterDestination, riskyApproval, document),
        { keepCompletedResult: true },
      );
      return this.secretVault.redact(result);
    } catch (error) {
      if (error instanceof RunStoppedError) return { ok: false, reason: 'aborted' };
      error.message = this.secretVault.redact(error.message);
      throw error;
    }
  }

  ownsGoalTab(tabId) {
    return tabId === this.initialTabId || this.openedTabIds.has(tabId);
  }

  goalTabError(tab, opened = false) {
    if (!this.mcpGoal) return '';
    if ((!opened && !this.ownsGoalTab(tab?.id)) || (!this.mcpAllowedHosts.length && tab?.id !== this.initialTabId)) return 'mcp_tab_not_allowed';
    if (!this.mcpAllowedHosts.length) return '';
    return mcpGoalHostAllowed(tab?.pendingUrl || tab?.url, this.mcpAllowedHosts) ? '' : 'mcp_host_not_allowed';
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

  goalActionError(action) {
    if (!this.mcpGoal) return '';
    const reason = mcpGoalActionError(action, { allowedHosts: this.mcpAllowedHosts });
    if (reason) return reason;
    const type = action?.action?.toLowerCase();
    if (type === 'batch') {
      for (const sub of Array.isArray(action.actions) ? action.actions : []) {
        const reason = this.goalActionError(sub);
        if (reason) return reason;
      }
    }
    if ((type === 'switch_tab' || type === 'close_tab') && !this.ownsGoalTab(Number(action.tabId) || this.targetTabId)) return 'mcp_tab_not_allowed';
    return '';
  }
  async goalDocumentError(source, fallbackUrl) {
    this.assertRunTimeRemaining();
    if (!this.mcpAllowedHosts.length) return '';
    let current = source;
    if (source?.frameId || source?.sessionId) {
      if (typeof this.cdpController?.frameDocumentSource !== 'function') return 'mcp_host_not_allowed';
      current = await this.withRunTimeLimit(() => ignoreErrorAsync(
        () => this.cdpController.frameDocumentSource(this.targetTabId, { frameId: source.frameId, sessionId: source.sessionId }),
        null,
      ));
      if (!current) return 'mcp_host_not_allowed';
      const expectedOrigin = source.sourceOrigin || source.origin;
      if (expectedOrigin && expectedOrigin !== current.origin) return 'mcp_host_not_allowed';
    }
    if (!current || !(current.sourceUrl || current.sourceOrigin || current.url || current.origin)) current = { url: fallbackUrl };
    return mcpGoalSourceAllowed(current, this.mcpAllowedHosts) ? '' : 'mcp_host_not_allowed';
  }
  async inspectGoalKeyTarget(action) {
    const key = isSpaceKeyPress(action) ? 'Space' : 'Enter';
    return await this.withRunTimeLimit(() => ignoreErrorAsync(
      () => this.cdpController?.focusedKeyTarget?.(this.targetTabId, { key }),
      null,
    )) ?? null;
  }

  goalKeyTargetError(action, focused) {
    if (!focused?.source) return 'mcp_host_not_allowed';
    if (!isActivationKeyPress(action)) return '';
    if (focused.opensNewTab) return 'mcp_host_not_allowed';
    const destination = focused.destination;
    return typeof destination === 'string'
      && (!destination || mcpGoalHostAllowed(destination, this.mcpAllowedHosts))
      ? ''
      : 'mcp_host_not_allowed';
  }

  async guardGoalAction(action, targetElement, execution) {
    const reason = this.goalActionError(action);
    if (reason || !this.mcpGoal) return reason;
    const signal = this.abortController?.signal;
    this.assertRunTimeRemaining(signal);
    const tab = await chrome.tabs.get(this.targetTabId);
    this.assertRunTimeRemaining(signal);
    const tabReason = this.goalTabError(tab);
    if (tabReason) return tabReason;
    const type = action?.action?.toLowerCase();
    if (type === 'switch_tab' || type === 'close_tab') {
      const next = await chrome.tabs.get(Number(action.tabId) || this.targetTabId);
      return this.goalTabError(next);
    }
    if (!this.mcpAllowedHosts.length) return '';
    const fallbackUrl = tab.pendingUrl || tab.url;
    const hasRef = action?.ref !== undefined && action?.ref !== null && action.ref !== '';
    let target = null;
    if (type === 'click_at') {
      if (action?.x == null || action?.y == null) return 'mcp_host_not_allowed';
      target = await this.withRunTimeLimit(() => ignoreErrorAsync(
        () => this.cdpController?.inspectPoint?.(this.targetTabId, { x: action.x, y: action.y }),
        null,
      ));
      if (!target) return 'mcp_host_not_allowed';
    } else if (type === 'press_key') {
      const focused = await this.inspectGoalKeyTarget(action);
      const focusError = this.goalKeyTargetError(action, focused);
      if (focusError) return focusError;
      target = focused.source;
      if (execution && isActivationKeyPress(action)) {
        execution.activation = [target.origin, target.url, target.frameId, target.sessionId, focused.destination];
      }
    } else if (hasRef) {
      if (!targetElement) return 'mcp_host_not_allowed';
      if (typeof this.cdpController?.inspectRefDestination !== 'function') return 'mcp_host_not_allowed';
      const currentTarget = await this.withRunTimeLimit(() => ignoreErrorAsync(
        () => this.cdpController.inspectRefDestination(this.targetTabId, {
          ref: action.ref, frameId: targetElement.frameId, sessionId: targetElement.sessionId,
        }),
        null,
      ));
      if (!currentTarget) return 'mcp_host_not_allowed';
      if (!mcpGoalSourceAllowed(currentTarget.sourceOrigin, this.mcpAllowedHosts)) return 'mcp_host_not_allowed';
      const expectedOrigin = targetElement.sourceOrigin || targetElement.origin;
      if (expectedOrigin && expectedOrigin !== currentTarget.sourceOrigin) return 'mcp_host_not_allowed';
      target = { ...targetElement, ...currentTarget, frameId: targetElement.frameId, sessionId: targetElement.sessionId };
    } else if (MCP_POINT_ACTIONS.has(type)) {
      if (action?.x == null || action?.y == null) return 'mcp_host_not_allowed';
      target = await this.withRunTimeLimit(() => ignoreErrorAsync(
        () => this.cdpController?.inspectPoint?.(this.targetTabId, { x: action.x, y: action.y }),
        null,
      ));
      if (!target) return 'mcp_host_not_allowed';
    } else if (type === 'dialog') {
      const dialogUrl = this.cdpController?.pendingDialog?.url;
      if (!dialogUrl) return 'mcp_host_not_allowed';
      target = { url: dialogUrl, sessionId: this.cdpController?.pendingDialog?.sessionId };
    } else {
      target = { url: fallbackUrl };
    }
    const sourceError = await this.goalDocumentError(target, fallbackUrl);
    if (sourceError) return sourceError;
    const destinationError = mcpActionDestinationError(action, target, this.mcpAllowedHosts);
    if (destinationError) return destinationError;
    if (execution && hasRef) {
      execution.sourceOrigin = target.sourceOrigin || '';
    }
    if (execution && MCP_CLICK_ACTIONS.has(type)) {
      execution.activation = [
        target.sourceOrigin, target.frameId, target.sessionId, target.resolvedHref, target.resolvedFormAction, Boolean(target.opensNewTab),
      ];
    }
    if (execution && type === 'type' && action.press_enter) {
      if (execution.enterDestination !== undefined && execution.enterDestination !== target.enterFormAction) {
        return 'submit_destination_changed';
      }
      execution.enterDestination = target.enterFormAction;
      execution.activation = [target.sourceOrigin, target.enterFormAction];
    }
    if (type === 'drag') {
      let destination = null;
      if (action?.toRef !== undefined && action?.toRef !== null && action.toRef !== '') {
        destination = this.elementByRef(action.toRef);
      } else if (action?.toX != null && action?.toY != null) {
        destination = await this.withRunTimeLimit(() => ignoreErrorAsync(
          () => this.cdpController?.inspectPoint?.(this.targetTabId, { x: action.toX, y: action.toY }),
          null,
        ));
      }
      if (!destination || await this.goalDocumentError(destination, fallbackUrl)) return 'mcp_host_not_allowed';
    }
    return '';
  }

  async dispatchAction(action, targetElement, enterDestination, riskyApproval = null, document = null) {
    const signal = this.abortController?.signal;
    const actionScopeError = this.actionScopeError(action);
    if (actionScopeError) return { ok: false, reason: actionScopeError };
    const execution = { enterDestination };
    if (this.mcpGoal) {
      const scopeError = await this.guardGoalAction(action, targetElement, execution);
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

    if (riskyApproval && !await this.riskyActionApprovalIsCurrent(riskyApproval, action, tabId)) {
      return { ok: false, approvalStale: true };
    }

    try {
      const dispatch = () => this.dispatchActionSwitch(action, targetElement, actionType, tabId, frame, execution, riskyApproval, document);
      if (this.mcpGoal && this.mcpAllowedHosts.length && (MCP_CLICK_ACTIONS.has(actionType)
        || actionType === 'press_key' || actionType === 'type' || actionType === 'form_input')) {
        return await this.cdpController.withMcpActivationPolicy(tabId, this.mcpAllowedHosts, dispatch);
      }
      return await dispatch();
    } finally {
      if (DOWNLOAD_INVALIDATING_ACTIONS.has(actionType)) {
        this.clearDownloadSources({ pageMayHaveChanged: true });
      }
    }
  }

  async dispatchActionSwitch(action, targetElement, actionType, tabId, frame, { enterDestination, activation, sourceOrigin }, riskyApproval = null, document = null) {
    const signal = this.abortController?.signal;
    const goalInputGuard = this.mcpGoal && this.mcpAllowedHosts.length
      ? {
        sourceAllowed: (url) => mcpGoalSourceAllowed(url, this.mcpAllowedHosts),
        expectedOrigin: sourceOrigin || targetElement?.sourceOrigin || targetElement?.origin || '',
      }
      : {};
    const resolveGoalPoint = this.mcpGoal && this.mcpAllowedHosts.length && MCP_CLICK_ACTIONS.has(actionType)
      ? async (point) => {
        const fresh = {};
        const reason = await this.guardGoalAction(action, targetElement, fresh);
        return reason || !sameActivation(activation, fresh.activation)
          ? { ok: false, reason: reason || 'mcp_host_not_allowed' }
          : { ok: true, ...point };
      }
      : undefined;
    const validateGoalKey = this.mcpGoal && this.mcpAllowedHosts.length
      ? async () => {
        const tab = await chrome.tabs.get(tabId);
        const tabReason = this.goalTabError(tab);
        if (tabReason) return { ok: false, reason: tabReason };
        const focused = await this.inspectGoalKeyTarget(action);
        const focusError = this.goalKeyTargetError(action, focused);
        if (focusError) return { ok: false, reason: focusError };
        const sourceError = await this.goalDocumentError(focused.source, tab.pendingUrl || tab.url);
        if (sourceError) return { ok: false, reason: sourceError };
        const { origin, url, frameId, sessionId } = focused.source;
        if (isActivationKeyPress(action)
          && !sameActivation(activation, [origin, url, frameId, sessionId, focused.destination])) {
          return { ok: false, reason: 'mcp_host_not_allowed' };
        }
        return { ok: true, sessionId: focused.source.sessionId || '' };
      }
      : undefined;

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
        return this.cdpController.click(tabId, { ref: action.ref, x: action.x, y: action.y, modifiers: action.modifiers, resolvePoint: resolveGoalPoint, ...frame });

      case 'double_click':
        return this.cdpController.doubleClick(tabId, { ref: action.ref, x: action.x, y: action.y, modifiers: action.modifiers, resolvePoint: resolveGoalPoint, ...frame });

      case 'right_click':
        return this.cdpController.rightClick(tabId, { ref: action.ref, x: action.x, y: action.y, modifiers: action.modifiers, resolvePoint: resolveGoalPoint, ...frame });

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
        return this.cdpController.clickAt(tabId, { x: action.x, y: action.y, resolvePoint: resolveGoalPoint });

      case 'javascript':
        if (this.secretVault.entries.length) return { ok: false, reason: 'secret_values_registered' };
        return this.cdpController.runPageScript(tabId, { code: riskyApproval?.actionType === 'javascript' ? riskyApproval.code : action.code || action.script || action.text || '' });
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
        const sourceUrl = await this.currentTabUrl(sourceTabId);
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
        this.storeDownloadSource('read', action, sourceTabId, result, sourceUrl, document?.id ?? null);
        return result;
      }

      case 'extract_table': {
        const sourceTabId = tabId;
        const sourceUrl = await this.currentTabUrl(sourceTabId);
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
        this.storeDownloadSource('extract_table', action, sourceTabId, result, sourceUrl, document?.id ?? null);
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
        if (this.secretVault.entries.length) return { ok: false, reason: 'secret_values_registered' };
        return this.cdpController.savePdf(tabId, {
          landscape: action.landscape,
          printBackground: action.printBackground,
          filename: action.filename,
          maxBytes: action.maxBytes,
          signal: this.abortController?.signal,
        });

      case 'save_download':
        return this.saveDownloadFromSource(tabId, {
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
          this.clearDownloadSources();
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
          this.clearDownloadSources();
          return { ok: true, detail: 'forward' };
        }
        if (go !== 'reload' || !chrome.tabs.reload) return { ok: false, reason: go === 'reload' ? 'tabs_unavailable' : 'bad_history' };
        await chrome.tabs.reload(tabId);
        this.clearDownloadSources();
        return { ok: true, detail: 'reload' };
      }

      case 'form_input':
        return this.cdpController.formInput(tabId, {
          ref: action.ref,
          text: this.secretVault.redact(action.text),
          option: this.secretVault.redact(action.option),
          checked: action.checked,
          ...goalInputGuard,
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
            beforeEnter: async () => {
              const focused = await this.inspectGoalKeyTarget({ action: 'press_key', key: 'Enter' });
              if (focused?.opensNewTab) return { ok: false, reason: 'mcp_host_not_allowed' };
              return sameActivation(activation, [focused?.source?.origin, focused?.destination])
                ? { ok: true } : { ok: false, reason: 'submit_destination_changed' };
            },
          } : {}),
          text: this.secretVault.redact(action.text),
          press_enter: Boolean(action.press_enter),
          ...(enterDestination !== undefined ? { enterDestination } : {}),
          append: action.append === true,
          ...goalInputGuard,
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
        if (!String(action.key || '').trim()) return { ok: false, reason: 'bad_args' };
        return this.cdpController.pressKey(tabId, { key: action.key, modifiers: action.modifiers, beforeInput: validateGoalKey });

      case 'list_tabs': {
        if (typeof chrome === 'undefined' || !chrome.tabs?.query) return { ok: false, reason: 'tabs_unavailable' };
        const tabs = await chrome.tabs.query({});
        this.assertRunTimeRemaining(signal);
        const windows = chrome.windows?.getAll ? await chrome.windows.getAll() : [];
        const popupWindowIds = new Set(windows.filter((window) => window.type === 'popup').map((window) => window.id));
        const visibleTabs = this.mcpGoal
          ? tabs.filter((tab) => this.ownsGoalTab(tab.id) && !this.goalTabError(tab))
          : this.isScheduled ? tabs.filter((tab) => this.ownsScheduledTab(tab.id)) : tabs;
        const detail = visibleTabs.map((tab) => {
          const popup = popupWindowIds.has(tab.windowId)
            ? ` (popup${Number.isInteger(tab.openerTabId) ? `, opener #${tab.openerTabId}` : ''})`
            : '';
          return `#${tab.id}${popup} ${tab.title || ''} ${publicPageUrl(tab.url || '')}`;
        }).join('\n');
        return { ok: true, detail: detail || 'no tabs' };
      }

      case 'switch_tab': {
        const nextId = Number(action.tabId);
        if (!nextId || typeof chrome === 'undefined' || !chrome.tabs?.update) return { ok: false, reason: 'tab_not_found' };
        if (this.isScheduled && !this.ownsScheduledTab(nextId)) {
          return { ok: false, reason: '예약 실행이 소유하지 않은 탭으로 전환할 수 없습니다.' };
        }
        const tab = this.isScheduled ? await chrome.tabs.get(nextId) : await chrome.tabs.update(nextId, { active: true });
        this.assertRunTimeRemaining(signal);
        if (!this.isScheduled && chrome.windows?.update && Number.isInteger(tab.windowId)) {
          await chrome.windows.update(tab.windowId, { focused: true });
        }
        this.assertRunTimeRemaining(signal);
        this.moveTargetTab(tab);
        await this.deferDebugger(nextId);
        this.assertRunTimeRemaining(signal);
        await this.ensureAgentTabGroup(nextId);
        return { ok: true, detail: `switched to tab ${nextId}` };
      }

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
          this.clearDownloadSources();
          return { ok: true };
        }
        if (typeof chrome === 'undefined' || !chrome.tabs?.create) {
          return { ok: false, reason: 'tabs_unavailable' };
        }
        const created = await this.createTabNearTab(tabId, dest);
        this.assertRunTimeRemaining(signal);
        const createdScopeError = this.goalTabError(created, true);
        if (createdScopeError) return { ok: false, reason: createdScopeError };
        this.moveTargetTab(created);
        this.openedTabIds.add(created.id);
        await this.deferDebugger(created.id);
        this.assertRunTimeRemaining(signal);
        await this.ensureAgentTabGroup(created.id);
        return { ok: true, detail: `opened ${dest}` };
      }

      case 'close_tab': {
        const requestedTabId = action.tabId == null || String(action.tabId).trim() === '' ? null : Number(action.tabId);
        if (requestedTabId !== null && !(Number.isSafeInteger(requestedTabId) && requestedTabId > 0)) {
          return { ok: false, reason: 'bad_tab_id' };
        }
        const id = requestedTabId ?? tabId;
        if (typeof chrome === 'undefined' || !chrome.tabs?.remove) return { ok: false, reason: 'tabs_unavailable' };
        if (this.isScheduled && !this.ownsScheduledTab(id)) {
          return { ok: false, reason: '예약 실행이 소유하지 않은 탭을 닫을 수 없습니다.' };
        }
        const closing = await ignoreErrorAsync(() => chrome.tabs.get(id), null);
        this.assertRunTimeRemaining(signal);
        await chrome.tabs.remove(id);
        if (id === this.targetTabId) {
          this.assertRunTimeRemaining(signal);
          const next = this.isScheduled || this.mcpGoal
            ? await this.findReturnTab()
            : await this.activeTabInWindow(closing?.windowId);
          this.assertRunTimeRemaining(signal);
          if (!next?.id) {
            if (this.isScheduled) this.stop(NO_OWNED_TAB_REASON, 'error');
            return { ok: false, reason: this.isScheduled ? NO_OWNED_TAB_REASON : 'no_tab' };
          }
          if (!this.isScheduled) await ignoreErrorAsync(() => chrome.tabs.update(next.id, { active: true }));
          this.assertRunTimeRemaining(signal);
          this.targetTabId = next.id;
          this.targetWindowId = next.windowId;
          this.clearDownloadSources();
          await this.deferDebugger(next.id);
          this.assertRunTimeRemaining(signal);
          if (!this.isScheduled) await this.ensureAgentTabGroup(next.id);
          return { ok: true, detail: `closed ${id}; switched to ${next.id}` };
        }
        return { ok: true, detail: `closed ${id}` };
      }

      case 'hover':
        return this.cdpController.hover(tabId, { ref: action.ref, ...frame });

      case 'system_info':
      case 'list_dir':
      case 'read_file':
      case 'write_file':
      case 'shell':
        return this.runLocalAction(action);

      default:
        throw new Error('지원되지 않는 행동 타입: ' + actionType);
    }
  }

  async runLocalAction(action) {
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
        signal: this.abortController?.signal,
        runDeadlineAt: Number.isFinite(remaining) ? Date.now() + remaining : undefined,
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
