import { formatConsoleRow, formatNetworkRow } from '../cdp/cdp-controller.js';
import { pageSignature, stallSignature } from '../snapshot/page-fingerprint.js';
import { DOCUMENT_CHANGE_LIMIT_REASON, READ_CHUNK_ACTIONS, READ_ONLY_ACTIONS, TURN_STOPPED } from './agent-turn-utils.js';
import { RunTimeLimitError, applyUnchangedStallStep, nextRepeatState } from './agent-loop-utils.js';
import { LIMIT_OUTCOME } from '../../shared/limit-outcomes.js';
import { replayGuard, resolveReplayAction, sameReplayGuard } from '../replay.js';
import { t } from '../../shared/i18n.js';
import { agentCliName } from '../../shared/agent-backend.js';
import { normalizeUserNote } from '../../settings/user-instructions.js';
import { accumulateBridgeMetrics } from '../run-metrics.js';

function pageLogs(snapshot) {
  const consoleText = Array.isArray(snapshot?.consoleLogs)
    ? snapshot.consoleLogs.map(formatConsoleRow).join('\n')
    : String(snapshot?.consoleText || '');
  const networkText = Array.isArray(snapshot?.networkLogs)
    ? snapshot.networkLogs.map(formatNetworkRow).join('\n')
    : String(snapshot?.networkText || '');
  return { consoleText, networkText };
}

export async function prepareTurnQuery(loop, state, { snapshot, document, stepBackup }, { replayInputs, discardObservation }) {
  const exactSignature = pageSignature(snapshot);
  const signature = stallSignature(snapshot);
  const lastActionType = loop.repeatState?.lastActionType || '';
  const lastActionRef = loop.repeatState?.lastActionRef || '';
  const lastActionYielded = Boolean(loop.repeatState?.lastActionYielded);
  const actionKey = `${lastActionType} ${lastActionRef}`;
  const exactChanged = Boolean(loop.lastExactSignature && exactSignature !== loop.lastExactSignature);
  if (!loop.lastSignature || signature !== loop.lastSignature) {
    loop.consecutiveUnchangedSignatures = 0;
    loop.consecutiveReadChunks = 0;
    loop.lastSignature = signature;
    loop.lastExactSignature = exactSignature;
    loop.stallActionKeys = [];
  } else if (READ_ONLY_ACTIONS.has(lastActionType) || lastActionYielded) {
    if (!READ_CHUNK_ACTIONS.has(lastActionType) && !loop.readChunkLimitReached()) loop.consecutiveReadChunks = 0;
    loop.lastExactSignature = exactSignature;
  } else {
    const step = applyUnchangedStallStep({
      exactChanged,
      actionKey,
      unchangedStreak: loop.consecutiveUnchangedSignatures,
      seenActionKeys: loop.stallActionKeys,
    });
    loop.consecutiveUnchangedSignatures = step.unchangedStreak;
    if (!loop.readChunkLimitReached()) loop.consecutiveReadChunks = 0;
    loop.lastExactSignature = exactSignature;
    loop.stallActionKeys = step.seenActionKeys;
  }

  if (loop.maxUnchangedSteps && loop.consecutiveUnchangedSignatures >= loop.maxUnchangedSteps) {
    const reason = loop.isScheduled
      ? `페이지 변화 없는 상태가 ${loop.consecutiveUnchangedSignatures}스텝 연속 지속되어 작업을 중단했습니다.`
      : `페이지 변화 없는 상태가 ${loop.consecutiveUnchangedSignatures}스텝 연속 지속되었습니다.${loop.formatProgressSummary()}`;
    loop.onStepLog({
      step: loop.currentStep,
      url: snapshot.url,
      action: 'stall',
      reason,
      badge: 'blocked',
      status: '진전 없음',
    });
    loop.onStatusChange({ status: 'error', text: reason });
    loop.stop(reason, LIMIT_OUTCOME.STALL);
    return { result: { success: false, outcome: LIMIT_OUTCOME.STALL, reason } };
  }

  loop.lastElements = snapshot.interactiveElements || [];
  const repeat = nextRepeatState(loop.repeatState, signature, exactSignature);
  loop.repeatState = {
    previousSignature: repeat.previousSignature,
    previousExactSignature: repeat.previousExactSignature,
    lastActionType: loop.repeatState?.lastActionType || '',
    lastActionRef: loop.repeatState?.lastActionRef || '',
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
  loop.onObservation({
    consoleText: logs.consoleText,
    networkText: logs.networkText,
  });
  const observationVerified = !loop.observeFailureReason && !snapshot.observationIncomplete
    && typeof snapshot.visibleText === 'string' && Array.isArray(snapshot.interactiveElements);
  const guard = observationVerified && (loop.activeReplay || !loop.replayRecordingInvalid) ? await replayGuard(snapshot) : null;
  if (loop.replayPending) {
    loop.replayPending.after = guard;
    loop.replayPending = null;
    if (!guard) loop.replayRecordingInvalid = true;
  }
  let replayAction = null;
  if (loop.activeReplay && loop.pendingUserNote) {
    loop.activeReplay = null;
    loop.replayRecordingInvalid = true;
  }
  if (loop.activeReplay) {
    const previous = loop.activeReplay.steps[loop.replayIndex - 1];
    const next = loop.activeReplay.steps[loop.replayIndex];
    const matchesResult = !previous || sameReplayGuard(previous.after, guard);
    const matchesStart = !next || sameReplayGuard(next.before, guard)
      || (loop.replayIndex === 0 && next.action.action === 'navigate' && Boolean(guard));
    if (matchesResult && matchesStart) {
      replayAction = next ? resolveReplayAction(next, snapshot, replayInputs) : { action: 'done', goalAchieved: true, message: '저장된 재생 경로를 현재 페이지에서 확인하고 완료했습니다.' };
    }
    if (!replayAction) {
      loop.activeReplay = null;
      loop.replayRecordingInvalid = true;
      const reason = observationVerified
        ? '재생 대상 또는 실행 결과가 일치하지 않아 현재 상태에서 일반 에이전트로 전환했습니다.'
        : '페이지를 충분히 관찰하지 못해 재생을 검증할 수 없어 일반 에이전트로 전환했습니다.';
      stepBackup.replayInterruption = { step: loop.currentStep, action: 'replay', status: 'interrupted', reason };
      loop.history.push(stepBackup.replayInterruption);
    }
  }
  const needsPlanApproval = loop.needsPlanApproval;
  const modelFrame = replayAction || needsPlanApproval || loop.isStopped || loop.pauseRequested ? undefined : await loop.captureModelFrame({
    skipCapture: Boolean(loop.observeFailureReason),
  });
  if (document && (!needsPlanApproval || stepBackup.activeReplay) && !(await loop.observationDocumentMatches(document))) {
    if (await discardObservation()) throw new Error(DOCUMENT_CHANGE_LIMIT_REASON);
    if (loop.isStopped) return TURN_STOPPED;
    loop.restoreStepState(stepBackup);
    return null;
  }
  if (loop.isStopped) return TURN_STOPPED;
  if (loop.pauseRequested) {
    loop.restoreStepState(stepBackup);
    await loop.enterPause();
    return null;
  }
  if (stepBackup.replayInterruption) {
    loop.onStatusChange({ status: 'running', text: observationVerified ? '재생 불일치 · 일반 에이전트로 전환' : '재생 검증 불가 · 일반 에이전트로 전환' });
  }
  if (needsPlanApproval) {
    const budgetReason = loop.tokenBudgetReason();
    if (budgetReason) return { result: loop.stopForTokenBudget(snapshot, budgetReason) };
    state.discardedObservations = 0;
    state.stabilizedDiscardedObservations = 0;
    const planFailure = await loop.requestPlanApproval(snapshot, logs, repeat.repeatNote);
    if (loop.isStopped) return TURN_STOPPED;
    if (planFailure?.budgetReason) return { result: loop.stopForTokenBudget(snapshot, planFailure.budgetReason) };
    if (planFailure && !planFailure.paused) {
      return { result: loop.failStepQuery(snapshot, planFailure.error || '행동 결정 실패') };
    }
    if (!loop.planApproved && !loop.pauseRequested && !planFailure?.paused) {
      throw new Error('실행 전 계획 승인이 필요합니다.');
    }
    loop.restoreStepState(stepBackup, { keepReplay: loop.planApproved && !loop.pauseRequested });
    if (planFailure?.paused) {
      const unavailable = await loop.pauseAfterQuery(snapshot, planFailure.abortedQuery, planFailure.error);
      if (loop.isStopped) return TURN_STOPPED;
      if (unavailable) return { result: loop.failStepQuery(snapshot, unavailable) };
    }
    return null;
  }
  loop.assertRunTimeRemaining();

  return { logs, repeat, guard, replayAction, modelFrame };
}

export async function queryTurnAction(loop, state, { snapshot, document, stepBackup }, { logs, repeat, replayAction, modelFrame }, discardObservation) {
  const spentBudgetReason = loop.tokenBudgetReason();
  if (spentBudgetReason) return { result: loop.stopForTokenBudget(snapshot, spentBudgetReason) };

  loop.onStatusChange({ status: 'thinking', text: t('run.thinking', { cli: agentCliName(loop.backend) }) });

  const currentLastResults = loop.lastResults;
  loop.lastResults = [];
  const stepAttachments = replayAction ? undefined : loop.takePendingAttachments();
  const currentUserNote = replayAction ? '' : normalizeUserNote(loop.secretVault.redact(loop.takePendingUserNote()));
  const stepQueryOptions = {
    attachments: stepAttachments,
    lastResults: currentLastResults,
    screenshot: modelFrame,
    userNote: currentUserNote,
  };
  const queryAbortController = new AbortController();
  loop.turnAbortController = queryAbortController;

  const queryStartedAt = Date.now();
  const query = loop.trackQueryAbort(queryAbortController.signal, modelFrame ? () => { loop.modelFrames += 1; } : undefined);
  const queryPromise = replayAction ? Promise.resolve({ success: true, action: replayAction }) : loop.queryBridgeAction(
    loop.buildActionQuery(snapshot, logs, repeat.repeatNote, stepQueryOptions),
    query.options,
  );
  const shotPromise = loop.startPanelShot(snapshot);
  let rawBridgeResponse;
  try {
    rawBridgeResponse = await loop.raceTurnQuery(queryAbortController, queryPromise);
  } catch (e) {
    if (e instanceof RunTimeLimitError) {
      shotPromise.discard();
      throw e;
    }
    if (loop.isStopped) {
      shotPromise.discard();
      return TURN_STOPPED;
    }
    if (queryAbortController.signal.aborted && queryAbortController.signal.reason === 'paused') {
      shotPromise.discard();
      loop.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
      const unavailable = await loop.pauseAfterQuery(snapshot, query);
      if (loop.isStopped) return TURN_STOPPED;
      if (unavailable) return { result: loop.failStepQuery(snapshot, unavailable) };
      return null;
    }
    await loop.waitPanelShot(shotPromise);
    if (loop.isStopped) return TURN_STOPPED;
    if (e?.outcome === 'stopped') {
      loop.stop(e.message);
      return TURN_STOPPED;
    }
    throw new Error(t('run.queryFailed', { cli: agentCliName(loop.backend), error: e.message }));
  }
  const bridgeResponse = loop.secretVault.redact(rawBridgeResponse);
  loop.stepMetric.queryMs += replayAction ? 0 : Date.now() - queryStartedAt;
  if (!replayAction) {
    accumulateBridgeMetrics(loop.stepMetric, bridgeResponse);
    query.settle();
  }
  loop.emitMetrics();
  await loop.waitPanelShot(shotPromise);

  const unavailable = replayAction ? '' : loop.recordQueryTokens(bridgeResponse, snapshot);
  const requestId = replayAction ? undefined : rawBridgeResponse.requestId;
  const report = requestId
    ? (status, code, batchIndex) => loop.bridgeClient.reportActionExecution?.(loop.runId, requestId, { status, code, batchIndex })
    : () => {};

  if (loop.isStopped) {
    if (bridgeResponse.success) report('skipped', 'stopped');
    return TURN_STOPPED;
  }
  if (!bridgeResponse.success) {
    if (bridgeResponse.paused) {
      loop.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
      await loop.enterPause(bridgeResponse.error);
      return null;
    }
    return { result: loop.failStepQuery(snapshot, bridgeResponse.error || '행동 결정 실패', bridgeResponse.budgetExhausted) };
  }

  const skip = (code, batchIndex) => {
    report('skipped', code, batchIndex);
    if (requestId) state.pendingReobservation = { report, code: code === 'stale_document' ? code : 'skipped', batchIndex };
  };
  const reportResult = (code, batchIndex) => {
    if (code === 'approval_changed') {
      skip(code, batchIndex);
    } else if (code === 'success') {
      report('executed', state.recoveringActionFailure ? 'recovered' : code, batchIndex);
      if (requestId) state.recoveringActionFailure = false;
    } else {
      report('executed', code, batchIndex);
      if (requestId && code !== 'aborted' && code !== 'time_limit') {
        state.pendingReobservation = { report, code: 'action_failed', batchIndex };
      }
    }
  };

  if (loop.pauseRequested) {
    skip('paused');
    loop.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
    await loop.enterPause();
    if (loop.isStopped) return TURN_STOPPED;
    if (unavailable && !await loop.confirmUnmeteredContinuation(unavailable)) {
      if (loop.isStopped) return TURN_STOPPED;
      return { result: loop.failStepQuery(snapshot, unavailable) };
    }
    return null;
  }

  if (unavailable && rawBridgeResponse.action?.action?.toLowerCase() !== 'done') {
    if (!await loop.confirmUnmeteredContinuation(unavailable)) {
      skip('needs_confirm');
      if (loop.isStopped) return TURN_STOPPED;
      return { result: loop.failStepQuery(snapshot, unavailable) };
    }
    if (loop.pendingUserNote) {
      skip('paused');
      loop.restoreStepState(stepBackup, { lastResults: currentLastResults });
      return null;
    }
  }

  if (document && !await loop.observationDocumentMatches(document)) {
    skip('stale_document');
    if (unavailable && rawBridgeResponse.action?.action?.toLowerCase() === 'done' &&
        !await loop.confirmUnmeteredContinuation(unavailable)) {
      if (loop.isStopped) return TURN_STOPPED;
      return { result: loop.failStepQuery(snapshot, unavailable) };
    }
    if (await discardObservation()) return { result: loop.failStepQuery(snapshot, DOCUMENT_CHANGE_LIMIT_REASON) };
    if (loop.isStopped) return TURN_STOPPED;
    loop.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
    return null;
  }
  if (loop.isStopped) return TURN_STOPPED;
  loop.assertRunTimeRemaining();
  const action = rawBridgeResponse.action;
  const actionType = action.action?.toLowerCase();
  const modelReason = [bridgeResponse.action.reason, bridgeResponse.reasoning].filter(Boolean).join('\n');

  return { skip, reportResult, action, actionType, modelReason, rawBridgeResponse, bridgeResponse, unavailable, currentLastResults, stepAttachments, currentUserNote };
}
