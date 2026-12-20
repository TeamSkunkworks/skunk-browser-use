import { mcpGoalActionError, mcpGoalHostAllowed, mcpGoalSourceAllowed } from '../../mcp/mcp-policy.js';
import { isScheduledRiskAllowed, normalizeUrl, redactUrlsInText } from './agent-loop-utils.js';
import { ignoreErrorAsync } from '../../shared/ignore-error.js';
import { publicPageUrl } from '../page-tools.js';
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
  recordInitialOrigin,
} from '../risky-actions.js';
import { matchRiskyHostRule, normalizeRiskyHostRules, riskyAllowCoversAction, riskyDestinationRestriction, riskyHostnameOf, riskyHostRuleForAction } from '../../settings/risky-host-rules.js';

const MCP_POINT_ACTIONS = new Set(['click', 'click_at', 'double_click', 'right_click', 'drag', 'hover']);
const MCP_CLICK_ACTIONS = new Set(['click', 'click_at', 'double_click', 'right_click']);

const CHANGED_POINT_SKIP = Object.freeze({
  skipReason: '실행 직전에 클릭 대상을 다시 확인하지 못했거나 대상이 바뀌어 이번 동작을 실행하지 않았습니다. 이 동작을 다시 시도하지 말고 새 스냅샷에서 대상을 다시 확인하세요.',
  stepReason: '실행 직전에 클릭 대상을 다시 확인하지 못했거나 대상이 바뀌어 실행하지 않았습니다.',
});
const CHANGED_FOCUS_SKIP = Object.freeze({
  skipReason: '실행 직전에 포커스된 요소의 목적지를 다시 확인하지 못했거나 목적지가 바뀌어 이번 키 입력을 실행하지 않았습니다. 이 키 입력을 다시 시도하지 말고 새 스냅샷에서 포커스된 요소를 다시 확인하세요.',
  stepReason: '실행 직전에 포커스된 요소의 목적지를 다시 확인하지 못했거나 목적지가 바뀌어 실행하지 않았습니다.',
});

export const CHANGED_REVIEW_SKIP = Object.freeze({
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

const MAX_CONSECUTIVE_BLOCKED_ACTIONS = 3;

export class AgentActionGuard {
  constructor({ tabs, getCdpController, getSignal, assertRunTimeRemaining, withRunTimeLimit, getSecretVault, getStep,
    isStopped, getStopReason, pauseRequested, withTurnApproval, recordSkippedAction, onStepLog, onStatusChange, stop, elementByRef,
  }, settings) {
    this.tabs = tabs;
    this.getCdpController = getCdpController;
    this.getSignal = getSignal;
    this.assertRunTimeRemaining = assertRunTimeRemaining;
    this.withRunTimeLimit = withRunTimeLimit;
    this.getSecretVault = getSecretVault;
    this.getStep = getStep;
    this.isStopped = isStopped;
    this.getStopReason = getStopReason;
    this.pauseRequested = pauseRequested;
    this.withTurnApproval = withTurnApproval;
    this.recordSkippedAction = recordSkippedAction;
    this.onStepLog = onStepLog;
    this.onStatusChange = onStatusChange;
    this.stop = stop;
    this.elementByRef = elementByRef;
    this.reset(settings);
  }

  get cdpController() {
    return this.getCdpController();
  }

  reset({ confirmRiskyActions, allowRisky, allowedHosts, riskyHostRules, onConfirmRisky, mcpGoal, resume, confirmedOrigins }) {
    if (confirmRiskyActions !== undefined) this.confirmRiskyActions = confirmRiskyActions === true;
    if (allowRisky !== undefined) this.allowRisky = allowRisky === true;
    if (allowedHosts !== undefined) this.allowedHosts = mcpGoal ? [] : normalizeAllowedHosts(allowedHosts);
    if (riskyHostRules !== undefined) this.riskyHostRules = normalizeRiskyHostRules(riskyHostRules);
    if (onConfirmRisky !== undefined) this.onConfirmRisky = typeof onConfirmRisky === 'function' ? onConfirmRisky : null;
    this.riskyState = createRiskyState({
      allowedHosts: this.allowedHosts,
      confirmedOrigins: resume ? (confirmedOrigins ?? resume.confirmedOrigins ?? []) : confirmedOrigins,
    });
    this.initialOriginRecorded = Boolean(resume && !resume.historyRetry);
    this.blockedStreak = 0;
  }

  get protectsObservation() {
    return this.confirmRiskyActions || this.riskyHostRules.some((rule) => rule.mode !== 'allow');
  }

  recordInitialOrigin(url) {
    if (this.initialOriginRecorded) return;
    recordInitialOrigin(this.riskyState, url);
    this.initialOriginRecorded = true;
  }

  noteActionResult(actionType, isReadOnly) {
    if (!isReadOnly && actionType !== 'scroll' && actionType !== 'wait') this.blockedStreak = 0;
  }

  usesMcpActivationPolicy(actionType) {
    return Boolean(this.tabs.goalHosts()?.length) && (MCP_CLICK_ACTIONS.has(actionType)
      || actionType === 'press_key' || actionType === 'type' || actionType === 'form_input');
  }

  formatStepActionLabel(action) {
    const actionType = action?.action?.toLowerCase() || '';
    return `${actionType} ${action?.ref ? `[Ref ${action.ref}]` : ''} ${action?.text ? `"${action.text}"` : ''} ${action?.go || ''} ${action?.tool || ''} ${action?.url ? action.url : ''}`.replace(/\s+/g, ' ').trim();
  }

  async enforceRiskyAction(snapshot, action, targetElement) {
    this.assertRunTimeRemaining();
    const actionType = action?.action?.toLowerCase() || '';
    if (!this.protectsObservation) {
      return { status: 'allow' };
    }
    let closingTab = null;
    if (actionType === 'close_tab' && typeof chrome !== 'undefined' && chrome.tabs?.get) {
      const closingId = Number(action.tabId) || this.tabs.targetTabId;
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
      inspectedElement = await this.withRunTimeLimit(() => ignoreErrorAsync(() => this.cdpController.inspectPoint(this.tabs.targetTabId, { x: action.x, y: action.y }), null));
    }
    let actionElement = targetElement;
    if (this.tabs.goalHosts()?.length && action?.ref !== undefined && action?.ref !== null
      && action.ref !== '' && typeof this.cdpController?.inspectRefDestination === 'function') {
      const currentTarget = await this.withRunTimeLimit(() => ignoreErrorAsync(
        () => this.cdpController.inspectRefDestination(this.tabs.targetTabId, {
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
      focusedDocument = await this.withRunTimeLimit(() => ignoreErrorAsync(() => this.cdpController?.focusedDocumentSource?.(this.tabs.targetTabId), null)) ?? null;
    }
    let focusedKey = null;
    let focusedDestination = null;
    const submitsAfterTyping = actionType === 'type' && Boolean(action.press_enter);
    const enterDestination = submitsAfterTyping ? actionElement?.enterFormAction ?? null : undefined;
    const allowed = typeof enterDestination === 'string' ? { status: 'allow', enterDestination } : { status: 'allow' };
    if (isActivationKeyPress(action)) {
      focusedKey = isSpaceKeyPress(action) ? 'Space' : 'Enter';
      focusedDestination = await this.withRunTimeLimit(() => ignoreErrorAsync(() => this.cdpController?.focusedKeyDestination?.(this.tabs.targetTabId, { key: focusedKey }), null)) ?? null;
      if (focusedDestination === null) {
        this.onStepLog({
          step: this.getStep(),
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
      preExistingTabIds: this.tabs.preExistingTabIds,
      openedTabIds: this.tabs.openedTabIds,
      scheduledTabId: this.tabs.scheduledTabId,
      targetTabId: this.tabs.targetTabId,
      closingTab,
      secretCount: this.getSecretVault().entries.length,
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
    if (!this.tabs.isScheduled() && rule?.mode === 'allow' && riskyAllowCoversAction(risky, pageUrl, destinationUrls)) {
      if (await this.pointTargetChanged(action, needsPointInspect, inspectedElement)) {
        return this.skipRiskyAction(snapshot, action, CHANGED_POINT_SKIP);
      }
      if (await this.focusTargetChanged(focusedKey, focusedDestination)) {
        return this.skipRiskyAction(snapshot, action, CHANGED_FOCUS_SKIP);
      }
      return allowed;
    }
    if (rule?.mode !== 'confirm' && this.tabs.isScheduled() && this.allowRisky && isScheduledRiskAllowed(risky.kind)) {
      return allowed;
    }
    const formattedAction = this.formatStepActionLabel(action);
    if (this.tabs.isScheduled() || !this.onConfirmRisky) {
      const reason = `안전 모드가 켜져 있어 확인이 필요한 동작(${risky.actionLabel} · ${shownRisk.targetHost})에서 실행을 멈췄습니다.`;
      this.onStepLog({
        step: this.getStep(),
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
    if (this.pauseRequested()) return { status: 'paused' };
    const riskyApproval = risky.reviewDetails
      ? await createRiskyActionApproval(action, this.tabs.targetTabId, pageUrl, this.getSecretVault())
      : null;

    this.assertRunTimeRemaining();
    const decision = await this.withTurnApproval((signal) => new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      };
      const onAbort = () => finish(signal.reason === 'paused' ? 'paused' : 'stop');
      if (this.isStopped()) {
        finish('stop');
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      const confirmationRisk = redactRiskReviewValue(this.getSecretVault(), shownRisk);
      Promise.resolve(this.onConfirmRisky({ ...confirmationRisk, step: this.getStep(), signal }))
        .then(finish, () => finish('stop'));
    }));
    if (!this.isStopped() && (decision === 'paused' || this.pauseRequested())) return { status: 'paused' };
    if (this.isStopped() || decision === 'stop') {
      const stopReason = '사용자가 실행을 중지했습니다.';
      const confirmationStopped = !this.isStopped();
      if (confirmationStopped) {
        this.onStepLog({
          step: this.getStep(),
          url: snapshot?.url || '',
          action: formattedAction,
          reason: stopReason,
          badge: 'blocked',
          status: '중지됨',
        });
        this.onStatusChange({ status: 'stopped', text: stopReason });
        this.stop(stopReason);
      }
      return { status: 'stop', reason: this.getStopReason() || stopReason, confirmationStopped };
    }
    if (decision === 'skip') {
      return this.skipRiskyAction(snapshot, action, USER_SKIP);
    }
    if (decision === 'allow') {
      const pointChanged = await this.pointTargetChanged(action, needsPointInspect, inspectedElement);
      const focusChanged = !pointChanged && !this.pauseRequested() && !this.isStopped()
        && await this.focusTargetChanged(focusedKey, focusedDestination);
      if (this.isStopped()) return { status: 'stop', reason: this.getStopReason() || '사용자가 실행을 중지했습니다.' };
      if (this.pauseRequested()) return { status: 'paused' };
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

  async riskyActionApprovalIsCurrent(approval, action, tabId = this.tabs.targetTabId) {
    if (!approval || approval.tabId !== tabId || typeof approval.signature !== 'string' || !approval.signature) return false;
    const currentUrl = await this.tabs.currentTabUrl(tabId);
    const signature = await riskyActionApprovalSignature(action, tabId, currentUrl);
    return signature === approval.signature;
  }

  async pointTargetChanged(action, needsPointInspect, inspectedElement) {
    if (!needsPointInspect) return false;
    this.assertRunTimeRemaining();
    const current = await this.withRunTimeLimit(() => ignoreErrorAsync(() => this.cdpController?.inspectPoint?.(this.tabs.targetTabId, { x: action.x, y: action.y }), null));
    return !isSamePointTarget(inspectedElement, current);
  }

  async focusTargetChanged(key, before) {
    if (key === null) return false;
    this.assertRunTimeRemaining();
    const current = await this.withRunTimeLimit(() => ignoreErrorAsync(() => this.cdpController?.focusedKeyDestination?.(this.tabs.targetTabId, { key }), null));
    return before === null || current !== before;
  }

  skipRiskyAction(snapshot, action, { skipReason, stepReason }) {
    this.blockedStreak = 0;
    this.recordSkippedAction(snapshot, action, skipReason);
    this.onStepLog({
      step: this.getStep(),
      url: snapshot?.url || '',
      action: this.formatStepActionLabel(action),
      reason: stepReason,
      badge: 'auto',
      status: '건너뜀',
    });
    this.onStatusChange({ status: 'running', text: `Step ${this.getStep()} 건너뜀` });
    return { status: 'skip' };
  }

  blockRiskyAction(snapshot, pageUrl, action, risky, rule, destinationHost = '') {
    const subject = destinationHost ? `${risky.actionLabel}(목적지 ${destinationHost})` : risky.actionLabel;
    const reason = `호스트 차단 규칙(${rule.host})에 걸려 ${subject} 동작을 실행하지 않았습니다. 이 동작을 다시 시도하지 말고 다른 방법을 찾거나 사용자에게 안내하세요.`;
    if (action?.action?.toLowerCase() !== 'observe_origin') {
      this.blockedStreak += 1;
      this.recordSkippedAction(snapshot, action, reason);
    }
    const capped = this.blockedStreak >= MAX_CONSECUTIVE_BLOCKED_ACTIONS;
    const stepReason = capped ? `호스트 차단 규칙(${rule.host})에 걸린 동작이 ${MAX_CONSECUTIVE_BLOCKED_ACTIONS}회 연속 시도되어 작업을 종료합니다: ${subject}` : reason;
    this.onStepLog({
      step: this.getStep(),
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
    this.onStatusChange({ status: 'running', text: `Step ${this.getStep()} 차단됨` });
    return { status: 'blocked', reason };
  }

  goalActionError(action) {
    const allowedHosts = this.tabs.goalHosts();
    if (!allowedHosts) return '';
    const reason = mcpGoalActionError(action, { allowedHosts: allowedHosts });
    if (reason) return reason;
    const type = action?.action?.toLowerCase();
    if (type === 'batch') {
      for (const sub of Array.isArray(action.actions) ? action.actions : []) {
        const reason = this.goalActionError(sub);
        if (reason) return reason;
      }
    }
    if ((type === 'switch_tab' || type === 'close_tab') && !this.tabs.ownsGoalTab(Number(action.tabId) || this.tabs.targetTabId)) return 'mcp_tab_not_allowed';
    return '';
  }

  async goalDocumentError(source, fallbackUrl) {
    const allowedHosts = this.tabs.goalHosts();
    this.assertRunTimeRemaining();
    if (!allowedHosts.length) return '';
    let current = source;
    if (source?.frameId || source?.sessionId) {
      if (typeof this.cdpController?.frameDocumentSource !== 'function') return 'mcp_host_not_allowed';
      current = await this.withRunTimeLimit(() => ignoreErrorAsync(
        () => this.cdpController.frameDocumentSource(this.tabs.targetTabId, { frameId: source.frameId, sessionId: source.sessionId }),
        null,
      ));
      if (!current) return 'mcp_host_not_allowed';
      const expectedOrigin = source.sourceOrigin || source.origin;
      if (expectedOrigin && expectedOrigin !== current.origin) return 'mcp_host_not_allowed';
    }
    if (!current || !(current.sourceUrl || current.sourceOrigin || current.url || current.origin)) current = { url: fallbackUrl };
    return mcpGoalSourceAllowed(current, allowedHosts) ? '' : 'mcp_host_not_allowed';
  }

  async inspectGoalKeyTarget(action) {
    const key = isSpaceKeyPress(action) ? 'Space' : 'Enter';
    return await this.withRunTimeLimit(() => ignoreErrorAsync(
      () => this.cdpController?.focusedKeyTarget?.(this.tabs.targetTabId, { key }),
      null,
    )) ?? null;
  }

  goalKeyTargetError(action, focused) {
    const allowedHosts = this.tabs.goalHosts();
    if (!focused?.source) return 'mcp_host_not_allowed';
    if (!isActivationKeyPress(action)) return '';
    if (focused.opensNewTab) return 'mcp_host_not_allowed';
    const destination = focused.destination;
    return typeof destination === 'string'
      && (!destination || mcpGoalHostAllowed(destination, allowedHosts))
      ? ''
      : 'mcp_host_not_allowed';
  }

  async guardGoalAction(action, targetElement, execution) {
    const allowedHosts = this.tabs.goalHosts();
    const reason = this.goalActionError(action);
    if (reason || !allowedHosts) return reason;
    const signal = this.getSignal();
    this.assertRunTimeRemaining(signal);
    const tab = await chrome.tabs.get(this.tabs.targetTabId);
    this.assertRunTimeRemaining(signal);
    const tabReason = this.tabs.goalTabError(tab);
    if (tabReason) return tabReason;
    const type = action?.action?.toLowerCase();
    if (type === 'switch_tab' || type === 'close_tab') {
      const next = await chrome.tabs.get(Number(action.tabId) || this.tabs.targetTabId);
      return this.tabs.goalTabError(next);
    }
    if (!allowedHosts.length) return '';
    const fallbackUrl = tab.pendingUrl || tab.url;
    const hasRef = action?.ref !== undefined && action?.ref !== null && action.ref !== '';
    let target = null;
    if (type === 'click_at') {
      if (action?.x == null || action?.y == null) return 'mcp_host_not_allowed';
      target = await this.withRunTimeLimit(() => ignoreErrorAsync(
        () => this.cdpController?.inspectPoint?.(this.tabs.targetTabId, { x: action.x, y: action.y }),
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
        () => this.cdpController.inspectRefDestination(this.tabs.targetTabId, {
          ref: action.ref, frameId: targetElement.frameId, sessionId: targetElement.sessionId,
        }),
        null,
      ));
      if (!currentTarget) return 'mcp_host_not_allowed';
      if (!mcpGoalSourceAllowed(currentTarget.sourceOrigin, allowedHosts)) return 'mcp_host_not_allowed';
      const expectedOrigin = targetElement.sourceOrigin || targetElement.origin;
      if (expectedOrigin && expectedOrigin !== currentTarget.sourceOrigin) return 'mcp_host_not_allowed';
      target = { ...targetElement, ...currentTarget, frameId: targetElement.frameId, sessionId: targetElement.sessionId };
    } else if (MCP_POINT_ACTIONS.has(type)) {
      if (action?.x == null || action?.y == null) return 'mcp_host_not_allowed';
      target = await this.withRunTimeLimit(() => ignoreErrorAsync(
        () => this.cdpController?.inspectPoint?.(this.tabs.targetTabId, { x: action.x, y: action.y }),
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
    const destinationError = mcpActionDestinationError(action, target, allowedHosts);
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
          () => this.cdpController?.inspectPoint?.(this.tabs.targetTabId, { x: action.toX, y: action.toY }),
          null,
        ));
      }
      if (!destination || await this.goalDocumentError(destination, fallbackUrl)) return 'mcp_host_not_allowed';
    }
    return '';
  }

  goalDispatchOptions(action, targetElement, actionType, tabId, { activation, sourceOrigin }) {
    const allowedHosts = this.tabs.goalHosts();
    const goalInputGuard = {
      sourceAllowed: (url) => mcpGoalSourceAllowed(url, allowedHosts),
      expectedOrigin: sourceOrigin || targetElement?.sourceOrigin || targetElement?.origin || '',
    };
    const resolveGoalPoint = MCP_CLICK_ACTIONS.has(actionType)
      ? async (point) => {
        const fresh = {};
        const reason = await this.guardGoalAction(action, targetElement, fresh);
        return reason || !sameActivation(activation, fresh.activation)
          ? { ok: false, reason: reason || 'mcp_host_not_allowed' }
          : { ok: true, ...point };
      }
      : undefined;
    const validateGoalKey = async () => {
      const tab = await chrome.tabs.get(tabId);
      const tabReason = this.tabs.goalTabError(tab);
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
    };
    return { goalInputGuard, resolveGoalPoint, validateGoalKey };
  }

  async checkGoalEnter(activation) {
    const focused = await this.inspectGoalKeyTarget({ action: 'press_key', key: 'Enter' });
    if (focused?.opensNewTab) return { ok: false, reason: 'mcp_host_not_allowed' };
    return sameActivation(activation, [focused?.source?.origin, focused?.destination])
      ? { ok: true } : { ok: false, reason: 'submit_destination_changed' };
  }
}
