import { DOCUMENT_CHANGE_LIMIT_REASON, TURN_STOPPED } from './agent-turn-utils.js';
import { LIMIT_OUTCOME } from '../../shared/limit-outcomes.js';
import { createStepMetric } from '../run-metrics.js';
import { MISSING_TAB, PAGE_UNREADABLE, RunTimeLimitError, pageControlFailureReason } from './agent-loop-utils.js';
import { originKeyOf } from '../risky-actions.js';
import { freezeSnapshotTree } from '../snapshot/dom-snapshot.js';
import { riskyHostnameOf } from '../../settings/risky-host-rules.js';
import { t } from '../../shared/i18n.js';

const redactedSnapshotVaults = new WeakMap();

export function isSnapshotRedactedBy(snapshot, secretVault) {
  return Boolean(snapshot && typeof snapshot === 'object' && secretVault && redactedSnapshotVaults.get(snapshot) === secretVault);
}

function reportPendingReobservation(state) {
  if (!state.pendingReobservation) return;
  const { report, code, batchIndex } = state.pendingReobservation;
  report('reobserve', code, batchIndex);
  state.recoveringActionFailure ||= code === 'action_failed';
  state.pendingReobservation = undefined;
}

export async function observeTurn(loop, state, { abortController, discardObservation, checkReadContinuation, restoreReadContinuation }) {
  if (loop.pauseRequested) {
    await loop.enterPause();
    if (!loop.isRunning || loop.isStopped) return TURN_STOPPED;
  }
  await loop.refreshSecretVault();
  if (loop.isStopped) return TURN_STOPPED;
  if (loop.scope === 'computer' && loop.secretVault.entries.length) throw new Error(t('agent.computerSecretError'));
  loop.assertSafeResultSchema();
  if (loop.maxSteps && loop.currentStep - loop.stepOffset >= loop.maxSteps) {
    const reason = loop.isScheduled
      ? `예약 실행 최대 스텝(${loop.maxSteps})에 도달하여 작업을 중단했습니다.`
      : `최대 스텝(${loop.maxSteps})에 도달했습니다.${loop.formatProgressSummary()}`;
    return {
      result: loop.stopForLimit({
        action: 'timeout',
        status: '스텝 초과',
        reason,
        outcome: LIMIT_OUTCOME.STEPS,
      }),
    };
  }

  loop.assertRunTimeRemaining();

  const stepBackup = {
    currentStep: loop.currentStep,
    stepMetricsLen: loop.stepMetrics.length,
    lastSignature: loop.lastSignature,
    lastExactSignature: loop.lastExactSignature,
    stallActionKeys: [...loop.stallActionKeys],
    consecutiveUnchangedSignatures: loop.consecutiveUnchangedSignatures,
    consecutiveReadChunks: loop.consecutiveReadChunks,
    lastReadChunkPartial: loop.lastReadChunkPartial,
    repeatState: loop.repeatState,
    observeFailures: loop.observeFailures,
    observeFailureReason: loop.observeFailureReason,
    openedUncontrollableUrl: loop.openedUncontrollableUrl,
    lastElements: loop.lastElements,
    activeReplay: loop.activeReplay,
    replayRecordingInvalid: loop.replayRecordingInvalid,
    replayPending: loop.replayPending,
    replayAfter: loop.replayPending?.after,
  };
  loop.currentStep++;
  const restoredStepMetric = loop.restoredStepMetric?.step === loop.currentStep ? loop.restoredStepMetric : null;
  loop.restoredStepMetric = null;
  loop.stepMetric = restoredStepMetric || createStepMetric(loop.currentStep);
  if (!loop.stepMetrics.includes(loop.stepMetric)) loop.stepMetrics.push(loop.stepMetric);
  if (loop.desktopMode) {
    reportPendingReobservation(state);
    loop.observeFailureReason = '';
    loop.observeFailures = { key: '', count: 0 };
    loop.openedUncontrollableUrl = '';
    const snapshot = { url: '', title: 'Desktop workspace', visibleText: '', interactiveElements: [] };
    return { stepBackup, snapshot, document: null };
  }
  loop.setPreQueryFailure('tab_lookup');
  if (typeof chrome === 'undefined' || !chrome.tabs) {
    throw new Error('chrome.tabs API not available');
  }

  let tab;
  try {
    tab = await loop.withRunTimeLimit(() => chrome.tabs.get(loop.targetTabId));
  } catch (e) {
    if (e instanceof RunTimeLimitError) throw e;
    loop.assertRunTimeRemaining(abortController.signal);
    const closedTabId = loop.targetTabId;
    tab = await loop.withRunTimeLimit(() => loop.tabs.returnToLiveTab(closedTabId), { keepCompletedResult: true });
    if (!tab && MISSING_TAB.test(String(e?.message || e))) loop.setPreQueryFailure('tab_lookup', 'tab_not_found');
    if (loop.isStopped) return TURN_STOPPED;
    if (!tab) throw new Error('대상 탭을 찾을 수 없습니다: ' + e.message);
  }
  loop.setPreQueryFailure('setup');
  loop.tabs.targetWindowId = tab.windowId;
  const tabScopeError = loop.tabs.goalTabError(tab);
  if (tabScopeError) throw new Error(tabScopeError);

  if (loop.isStopped) return TURN_STOPPED;
  loop.assertRunTimeRemaining();
  const protectObservation = loop.actionGuard.protectsObservation;
  const tabUrl = tab.url;
  const candidate = await loop.observationDocument();
  const document = candidate?.id ? candidate : null;
  if (loop.isStopped) return TURN_STOPPED;
  if (protectObservation && !document) throw new Error('관찰할 문서를 확인하지 못했습니다.');
  loop.setPreQueryFailure('setup');
  const observationUrl = document?.url || tabUrl;
  checkReadContinuation(document);
  const documentScopeError = loop.tabs.goalTabError({ id: loop.targetTabId, url: observationUrl });
  if (documentScopeError) throw new Error(documentScopeError);
  loop.lastObservedOrigin ??= originKeyOf(tabUrl);
  const observedOrigin = originKeyOf(observationUrl);
  if (observedOrigin !== loop.lastObservedOrigin) {
    const decision = await loop.actionGuard.enforceRiskyAction({ url: '' }, { action: 'observe_origin', url: observationUrl });
    if (decision.status === 'paused') {
      loop.restoreStepState(stepBackup);
      return null;
    }
    if (decision.status !== 'allow') {
      const reason = decision.reason || '미확인 출처에서 실행을 계속하지 않고 중지했습니다.';
      const outcome = decision.status === 'stop' ? 'error' : decision.status === 'needs_confirm' ? 'needs_confirm' : 'stopped';
      loop.stop(reason, outcome);
      return { result: { success: false, outcome, reason } };
    }
  }
  loop.lastObservedOrigin = observedOrigin;
  loop.assertRunTimeRemaining();

  loop.observeFailureReason = '';
  const snapshotStartedAt = Date.now();
  let snapshot;
  reportPendingReobservation(state);
  try {
    try {
      snapshot = await loop.observePage();
    } catch (first) {
      if (first instanceof RunTimeLimitError) throw first;
      loop.assertRunTimeRemaining();
      if (loop.isStopped || first?.isCommandTimeout || first?.isDeadlineExceeded || pageControlFailureReason(observationUrl, first) !== PAGE_UNREADABLE) throw first;
      console.debug('snapshot failed, retrying once:', first?.message || first);
      loop.retries = (loop.retries ?? 0) + 1;
      snapshot = await loop.observePage();
    }
    loop.observeFailures = { key: '', count: 0 };
    loop.openedUncontrollableUrl = '';
  } catch (e) {
    if (e instanceof RunTimeLimitError) throw e;
    loop.assertRunTimeRemaining();
    if (loop.isStopped) return TURN_STOPPED;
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
    const outcome = loop.noteObserveFailure(snapshot, reason);
    if (outcome) {
      loop.stop();
      return { result: outcome };
    }
    loop.observeFailureReason = reason;
  } finally {
    loop.stepMetric.snapshotMs = Date.now() - snapshotStartedAt;
  }

  const snapshotMatches = !protectObservation || originKeyOf(snapshot.url) === observedOrigin;
  const documentMatches = document
    ? snapshotMatches && await loop.observationDocumentMatches(document)
    : Boolean(loop.observeFailureReason) || typeof loop.cdpController.readMainDocument !== 'function';
  if (loop.isStopped) return TURN_STOPPED;
  loop.assertRunTimeRemaining();
  if (!documentMatches) {
    if (await discardObservation()) throw new Error(DOCUMENT_CHANGE_LIMIT_REASON);
    if (loop.isStopped) return TURN_STOPPED;
    loop.setPreQueryFailure('setup');
    loop.restoreStepState(stepBackup);
    return null;
  }
  loop.setPreQueryFailure('setup');

  restoreReadContinuation(document, snapshot);

  const rawElements = Array.isArray(snapshot?.interactiveElements) ? snapshot.interactiveElements : null;
  snapshot = loop.secretVault.redact(snapshot);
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
  const observedScopeError = loop.tabs.goalTabError({ id: loop.targetTabId, url: snapshot.url });
  if (observedScopeError) throw new Error(observedScopeError);
  if (loop.mcpGoal && loop.mcpAllowedHosts.length) {
    snapshot = { ...snapshot };
    loop.filterMcpSnapshotSources(snapshot);
    loop.filterMcpSnapshotLogs(snapshot);
  }
  if (snapshot?.blockingDialog && !snapshot.blockingDialog.reason) {
    snapshot = {
      ...snapshot,
      dialogMessage: snapshot.dialogMessage || snapshot.blockingDialog.message || '',
      dialogType: snapshot.dialogType || snapshot.blockingDialog.type || 'alert',
    };
  }
  if (snapshot && typeof snapshot === 'object' && loop.secretVault) {
    freezeSnapshotTree(snapshot);
    redactedSnapshotVaults.set(snapshot, loop.secretVault);
  }
  if (loop.isStopped) return TURN_STOPPED;
  if (!loop.observeFailureReason) {
    const host = riskyHostnameOf(snapshot.url);
    if (host) loop.observedHosts.add(host);
  }
  loop.actionGuard.recordInitialOrigin(observationUrl || snapshot.url);

  return { stepBackup, snapshot, document };
}
