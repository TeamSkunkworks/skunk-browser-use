import { PAGE_UNCONTROLLABLE, RunTimeLimitError, extractDoneAnswer, isUncontrollableUrl } from './agent-loop-utils.js';
import { DOCUMENT_CHANGE_LIMIT_REASON, PARTIAL_READ_NOTICE, TURN_STOPPED, discardStaleDocument, failureDetail, guardUnmeteredContinuation, handleQueryError, pauseAndRestoreTurn, requestsMoreReadChunks } from './agent-turn-utils.js';
import { REPLAY_PATH_VERSION, captureReplayStep, normalizeReplayPath, replayPathContainsInput } from '../replay.js';
import { CHANGED_REVIEW_SKIP } from './agent-action-guard.js';
import { DESKTOP_ACTIONS } from '../../shared/exec-scope.js';

const OBSERVE_RECOVERY_ACTIONS = new Set(['history', 'switch_tab', 'list_tabs', 'navigate', 'new_tab', 'close_tab']);

function recordTurnActionFailure(loop, snapshot, action, reason, { detail, statusText } = {}) {
  const failure = loop.recordFailure(snapshot, action, reason, detail);
  if (failure?.aborted) {
    loop.stop();
    return { result: { success: false, reason: failure.reason } };
  }
  if (statusText) {
    loop.onStatusChange({ status: 'running', text: statusText });
  }
  return null;
}

export async function executeTurnAction(loop, state, { snapshot, document, stepBackup }, { guard, replayAction }, query, discardObservation) {
  const { action, actionType, modelReason, rawBridgeResponse, bridgeResponse, unavailable, currentLastResults, stepAttachments, currentUserNote, skip, reportResult } = query;
  const restoreOptions = { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote };
  const desktopAction = DESKTOP_ACTIONS.includes(actionType);
  const scopeError = loop.actionScopeError(action);
  if (scopeError) {
    skip('scope_blocked');
    return recordTurnActionFailure(loop, snapshot, action, scopeError);
  }

  if (actionType === 'done' && loop.pendingUserNote) {
    skip('user_note');
    loop.restoreStepState(stepBackup, { lastResults: currentLastResults });
    return null;
  }

  if (actionType === 'done') {
    const openedUncontrollable = Boolean(
      loop.observeFailureReason === PAGE_UNCONTROLLABLE
      && !loop.isScheduled
      && !loop.mcpGoal
      && loop.openedUncontrollableUrl
      && isUncontrollableUrl(snapshot?.url),
    );
    let goalAchieved = (!loop.observeFailureReason || openedUncontrollable) && action.goalAchieved !== false;
    let answer = extractDoneAnswer(bridgeResponse.action, loop.resultSchema)
      || (goalAchieved
        ? (typeof bridgeResponse.action.reason === 'string' && bridgeResponse.action.reason) || '목표를 성공적으로 완수했습니다.'
        : loop.observeFailureReason || '목표를 달성하지 못했습니다.');
    let followups = bridgeResponse.action.followups;
    let thought = modelReason;
    let structured;
    if (goalAchieved && loop.resultSchema) {
      const checked = loop.validateDoneAnswer(rawBridgeResponse.action, answer);
      if (checked.validation.ok) {
        structured = checked.validation;
        answer = JSON.stringify(structured.value, null, 2);
      } else {
        answer = checked.answer;
        loop.onStatusChange({ status: 'thinking', text: '응답 형식 재요청 중...' });
        let retried;
        if (unavailable && !loop.tokenBudgetReason()) {
          const unmeteredResult = await guardUnmeteredContinuation(loop, snapshot, unavailable, { skip, stepBackup, lastResults: currentLastResults });
          if (unmeteredResult !== undefined) return unmeteredResult;
        }
        try {
          retried = await loop.retryStructuredDone(snapshot, answer, checked.validation);
        } catch (e) {
          if (e instanceof RunTimeLimitError) throw e;
          if (loop.isStopped) return TURN_STOPPED;
          if (loop.pauseRequested || (e?.aborted && e?.reason === 'paused')) {
            loop.restoreStepState(stepBackup, restoreOptions);
            await loop.enterPause();
            return null;
          }
          return handleQueryError(loop, e);
        }
        if (loop.isStopped || retried.stopped) return TURN_STOPPED;
        if (retried.paused) {
          loop.restoreStepState(stepBackup, restoreOptions);
          const retryUnavailable = await loop.pauseAfterQuery(snapshot, retried.abortedQuery, retried.error);
          if (loop.isStopped) return TURN_STOPPED;
          if (retryUnavailable) return { result: loop.failStepQuery(snapshot, retryUnavailable) };
          return null;
        }
        if (retried.budgetExhausted) return { result: loop.failStepQuery(snapshot, retried.error, true) };
        const staleRetry = await discardStaleDocument(loop, document, snapshot, { skip, discardObservation, stepBackup, restoreOptions });
        if (staleRetry !== undefined) return staleRetry;
        goalAchieved = retried.goalAchieved !== false;
        answer = loop.secretVault.redact(retried.answer);
        structured = loop.secretVault.redact(retried.structured);
        if (retried.followups !== undefined) followups = retried.followups;
        if (retried.thought) thought = [thought, retried.thought].filter(Boolean).join('\n');
      }
    }
    if (loop.pauseRequested) {
      loop.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
      return null;
    }
    await loop.withRunTimeLimit(() => (state.debuggerRelease = loop.releaseDebugger()));
    if (goalAchieved) await loop.withRunTimeLimit(() => loop.tabs.closeUnactivatedOwnedTabs());
    const leftNotice = goalAchieved ? await loop.withRunTimeLimit(() => loop.tabs.openedTabsLeftNotice()) : '';
    if (loop.pauseRequested) {
      state.debuggerRelease = undefined;
      loop.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
      return null;
    }
    if (loop.isStopped) return TURN_STOPPED;
    if (loop.pendingUserNote) {
      state.debuggerRelease = undefined;
      skip('user_note');
      loop.restoreStepState(stepBackup, { lastResults: currentLastResults });
      return null;
    }
    const notice = [leftNotice, loop.readChunkLimitReached() && loop.lastReadChunkPartial ? PARTIAL_READ_NOTICE : ''].filter(Boolean).join('\n\n');
    const schemaNotice = loop.resultSchema ? notice : '';
    const finalAnswer = notice && !loop.resultSchema ? `${answer}\n\n${notice}` : answer;
    loop.onStepLog({
      step: loop.currentStep,
      url: snapshot.url,
      action: 'done',
      message: finalAnswer,
      ...(schemaNotice ? { notice: schemaNotice } : {}),
      followups,
      ...(structured !== undefined ? { structured } : {}),
      reason: finalAnswer,
      thought: loop.scope === 'computer' ? undefined : thought,
      badge: goalAchieved ? 'done' : 'blocked',
      status: goalAchieved ? '완료' : '미완료',
      screenshot: loop.panelShotOf(snapshot),
    });
    loop.onStatusChange(goalAchieved
      ? { status: 'done', text: '목표 달성 완료' }
      : { status: 'incomplete', text: '목표 미완료' });
    loop.stop();
    if (!goalAchieved) return { result: { success: false, outcome: 'incomplete', reason: finalAnswer } };
    let savedPath = !loop.replayRecordingInvalid && !loop.resultSchema ? normalizeReplayPath({ version: REPLAY_PATH_VERSION, steps: loop.replaySteps }) : null;
    if (savedPath && (replayPathContainsInput(savedPath, loop.replayInputValues)
      || (loop.secretVault.entries.length && JSON.stringify(savedPath) !== JSON.stringify(loop.secretVault.redact(savedPath))))) savedPath = null;
    return { result: {
      success: true,
      message: finalAnswer,
      ...(schemaNotice ? { notice: schemaNotice } : {}),
      ...(structured !== undefined ? { structured } : {}),
      replayPath: savedPath,
    } };
  }

  const budgetReason = loop.tokenBudgetReason();
  if (budgetReason) {
    skip('budget_limit');
    return { result: loop.stopForTokenBudget(snapshot, budgetReason) };
  }

  if (loop.readChunkLimitReached() && requestsMoreReadChunks(action)) {
    skip('blocked');
    const limit = loop.stopForReadChunkLimit(snapshot);
    return { result: { success: false, outcome: limit.outcome, reason: limit.reason } };
  }

  if (loop.observeFailureReason && !desktopAction && !OBSERVE_RECOVERY_ACTIONS.has(actionType)) {
    skip('observation_failed');
    return recordTurnActionFailure(loop, snapshot, action, loop.observeFailureReason, {
      statusText: `Step ${loop.currentStep} 페이지를 벗어나는 중`,
    });
  }

  let targetElement = null;
  if (!desktopAction && action.ref && snapshot.interactiveElements) {
    targetElement = snapshot.interactiveElements.find((el) => String(el.ref) === String(action.ref)) || null;
  }

  if (!desktopAction && snapshot.blockingDialog && actionType !== 'dialog') {
    skip('dialog_open');
    return recordTurnActionFailure(
      loop,
      snapshot,
      action,
      snapshot.blockingDialog.reason
        ? 'A dialog is open outside the MCP target scope. Ask the user to handle it.'
        : 'A dialog is open. Reply with a dialog action before any other action.',
      { statusText: `Step ${loop.currentStep} 대화상자를 기다리는 중` },
    );
  }

  if (loop.pauseRequested) return pauseAndRestoreTurn(loop, skip, stepBackup, restoreOptions);

  const { connectionGeneration } = rawBridgeResponse;
  if (actionType === 'batch') {
    loop.replayRecordingInvalid = true;
    const batchResult = await loop.runBatch(snapshot, action, modelReason, document, { skip, reportResult, connectionGeneration });
    if (batchResult?.aborted) {
      if (!loop.isStopped) loop.stop();
      return { result: batchResult.outcome
        ? { success: false, outcome: batchResult.outcome, reason: batchResult.reason }
        : { success: false, reason: batchResult.reason } };
    }
    if (loop.isStopped) return TURN_STOPPED;
    if (batchResult?.stale) {
      if (await discardObservation()) return { result: loop.failStepQuery(snapshot, DOCUMENT_CHANGE_LIMIT_REASON) };
      if (loop.isStopped) return TURN_STOPPED;
    }
    if (batchResult?.paused || batchResult?.stale) {
      loop.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
    }
    return null;
  }

  const riskyDecision = desktopAction ? { status: 'allow' } : await loop.actionGuard.enforceRiskyAction(snapshot, action, targetElement);
  if (riskyDecision.status === 'paused') return pauseAndRestoreTurn(loop, skip, stepBackup, restoreOptions);
  if (riskyDecision.status === 'needs_confirm') {
    skip('needs_confirm');
    return { result: { success: false, outcome: 'needs_confirm', reason: riskyDecision.reason } };
  }
  if (riskyDecision.status === 'stop') {
    skip(riskyDecision.confirmationStopped ? 'confirmation_stopped' : 'stopped');
    return { result: { success: false, outcome: loop.stopOutcome, reason: riskyDecision.reason } };
  }
  if (riskyDecision.status === 'skip' || riskyDecision.status === 'blocked') {
    skip(riskyDecision.status === 'skip' ? 'user_skipped' : 'blocked');
    return null;
  }
  const staleAction = await discardStaleDocument(loop, desktopAction ? null : document, snapshot, { skip, discardObservation, stepBackup, restoreOptions });
  if (staleAction !== undefined) return staleAction;
  if (loop.pauseRequested) return pauseAndRestoreTurn(loop, skip, stepBackup, restoreOptions);
  if (loop.isStopped) {
    skip('stopped');
    return TURN_STOPPED;
  }
  loop.assertRunTimeRemaining();

  try {
    const outcome = await loop.executeStepAction(action, targetElement, riskyDecision, desktopAction ? null : document, reportResult, connectionGeneration);
    if (outcome?.paused) return pauseAndRestoreTurn(loop, skip, stepBackup, restoreOptions);
    if (outcome?.approvalStale) {
      loop.actionGuard.skipRiskyAction(snapshot, action, CHANGED_REVIEW_SKIP);
      return null;
    }

    if (outcome && outcome.ok === false) {
      if (loop.isStopped) return TURN_STOPPED;
      return recordTurnActionFailure(loop, snapshot, action, outcome.reason, {
        detail: failureDetail(outcome),
        statusText: `Step ${loop.currentStep} 대상을 다시 찾는 중`,
      });
    }

    loop.recordSuccess(snapshot, action, modelReason, outcome);
    if (actionType === 'type' && action.text) loop.replayInputValues.push(action.text);
    if (!loop.replayRecordingInvalid) {
      const captured = captureReplayStep(snapshot, action, loop.replaySteps.length);
      if (!captured || !guard || loop.replaySteps.length >= 100) {
        loop.replayRecordingInvalid = true;
      } else {
        loop.replayPending = { ...captured, before: guard, after: null };
        loop.replaySteps.push(loop.replayPending);
      }
    }
    if (replayAction) loop.replayIndex++;
    loop.onStatusChange({ status: 'running', text: `Step ${loop.currentStep} 완료` });
    await loop.afterAction(snapshot, action);
  } catch (e) {
    if (e instanceof RunTimeLimitError) throw e;
    if (loop.isStopped) return TURN_STOPPED;
    return recordTurnActionFailure(loop, snapshot, action, e.message || 'action_failed', {
      statusText: `Step ${loop.currentStep} 실패, 다시 시도`,
    });
  }

  return null;
}
