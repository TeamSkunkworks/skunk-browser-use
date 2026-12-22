import { RunTimeLimitError, extractDoneAnswer } from './agent-loop-utils.js';
import { DOCUMENT_CHANGE_LIMIT_REASON, PARTIAL_READ_NOTICE, TURN_STOPPED, failureDetail, requestsMoreReadChunks } from './agent-turn-utils.js';
import { t } from '../../shared/i18n.js';
import { agentCliName } from '../../shared/agent-backend.js';
import { REPLAY_PATH_VERSION, captureReplayStep, normalizeReplayPath, replayPathContainsInput } from '../replay.js';
import { CHANGED_REVIEW_SKIP } from './agent-action-guard.js';

const OBSERVE_RECOVERY_ACTIONS = new Set(['history', 'switch_tab', 'list_tabs', 'navigate', 'new_tab', 'close_tab']);

export async function executeTurnAction(loop, state, { snapshot, document, stepBackup }, { guard, replayAction }, query, discardObservation) {
  const { action, actionType, modelReason, rawBridgeResponse, bridgeResponse, unavailable, currentLastResults, stepAttachments, currentUserNote, skip, reportResult } = query;
  const scopeError = loop.actionScopeError(action);
  if (scopeError) {
    skip('scope_blocked');
    const failure = loop.recordFailure(snapshot, action, scopeError);
    if (failure?.aborted) {
      loop.stop();
      return { result: { success: false, reason: failure.reason } };
    }
    return null;
  }

  if (actionType === 'done' && loop.pendingUserNote) {
    skip('user_note');
    loop.restoreStepState(stepBackup, { lastResults: currentLastResults });
    return null;
  }

  if (actionType === 'done') {
    let goalAchieved = !loop.observeFailureReason && action.goalAchieved !== false;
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
          if (!await loop.confirmUnmeteredContinuation(unavailable)) {
            if (loop.isStopped) return TURN_STOPPED;
            return { result: loop.failStepQuery(snapshot, unavailable) };
          }
          if (loop.pendingUserNote) {
            skip('paused');
            loop.restoreStepState(stepBackup, { lastResults: currentLastResults });
            return null;
          }
        }
        try {
          retried = await loop.retryStructuredDone(snapshot, answer, checked.validation);
        } catch (e) {
          if (e instanceof RunTimeLimitError) throw e;
          if (loop.isStopped) return TURN_STOPPED;
          if (loop.pauseRequested || (e?.aborted && e?.reason === 'paused')) {
            loop.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
            await loop.enterPause();
            return null;
          }
          if (e?.outcome === 'stopped') {
            loop.stop(e.message);
            return TURN_STOPPED;
          }
          throw new Error(t('run.queryFailed', { cli: agentCliName(loop.backend), error: e.message }));
        }
        if (loop.isStopped || retried.stopped) return TURN_STOPPED;
        if (retried.paused) {
          loop.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
          const retryUnavailable = await loop.pauseAfterQuery(snapshot, retried.abortedQuery, retried.error);
          if (loop.isStopped) return TURN_STOPPED;
          if (retryUnavailable) return { result: loop.failStepQuery(snapshot, retryUnavailable) };
          return null;
        }
        if (retried.budgetExhausted) return { result: loop.failStepQuery(snapshot, retried.error, true) };
        if (document && !await loop.observationDocumentMatches(document)) {
          skip('stale_document');
          if (await discardObservation()) return { result: loop.failStepQuery(snapshot, DOCUMENT_CHANGE_LIMIT_REASON) };
          if (loop.isStopped) return TURN_STOPPED;
          loop.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
          return null;
        }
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
      thought,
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

  if (loop.observeFailureReason && !OBSERVE_RECOVERY_ACTIONS.has(actionType)) {
    skip('observation_failed');
    const failResult = loop.recordFailure(snapshot, action, loop.observeFailureReason);
    if (failResult?.aborted) {
      loop.stop();
      return { result: { success: false, reason: failResult.reason } };
    }
    loop.onStatusChange({ status: 'running', text: `Step ${loop.currentStep} 페이지를 벗어나는 중` });
    return null;
  }

  let targetElement = null;
  if (action.ref && snapshot.interactiveElements) {
    targetElement = snapshot.interactiveElements.find((el) => String(el.ref) === String(action.ref)) || null;
  }

  if (snapshot.blockingDialog && actionType !== 'dialog') {
    skip('dialog_open');
    const failResult = loop.recordFailure(
      snapshot,
      action,
      snapshot.blockingDialog.reason
        ? 'A dialog is open outside the MCP target scope. Ask the user to handle it.'
        : 'A dialog is open. Reply with a dialog action before any other action.',
    );
    if (failResult?.aborted) {
      loop.stop();
      return { result: { success: false, reason: failResult.reason } };
    }
    loop.onStatusChange({ status: 'running', text: `Step ${loop.currentStep} 대화상자를 기다리는 중` });
    return null;
  }

  if (loop.pauseRequested) {
    skip('paused');
    loop.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
    return null;
  }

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

  const riskyDecision = await loop.actionGuard.enforceRiskyAction(snapshot, action, targetElement);
  if (riskyDecision.status === 'paused') {
    skip('paused');
    loop.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
    return null;
  }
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
  if (document && !await loop.observationDocumentMatches(document)) {
    skip('stale_document');
    if (await discardObservation()) return { result: loop.failStepQuery(snapshot, DOCUMENT_CHANGE_LIMIT_REASON) };
    if (loop.isStopped) return TURN_STOPPED;
    loop.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
    return null;
  }
  if (loop.pauseRequested) {
    skip('paused');
    loop.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
    return null;
  }
  if (loop.isStopped) {
    skip('stopped');
    return TURN_STOPPED;
  }
  loop.assertRunTimeRemaining();

  try {
    const outcome = await loop.executeStepAction(action, targetElement, riskyDecision, document, reportResult, connectionGeneration);
    if (outcome?.paused) {
      skip('paused');
      loop.restoreStepState(stepBackup, { lastResults: currentLastResults, attachments: stepAttachments, userNote: currentUserNote });
      return null;
    }
    if (outcome?.approvalStale) {
      loop.actionGuard.skipRiskyAction(snapshot, action, CHANGED_REVIEW_SKIP);
      return null;
    }

    if (outcome && outcome.ok === false) {
      if (loop.isStopped) return TURN_STOPPED;
      const failResult = loop.recordFailure(snapshot, action, outcome.reason, failureDetail(outcome));
      if (failResult?.aborted) {
        loop.stop();
        return { result: { success: false, reason: failResult.reason } };
      }
      loop.onStatusChange({ status: 'running', text: `Step ${loop.currentStep} 대상을 다시 찾는 중` });
      return null;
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
    const failResult = loop.recordFailure(snapshot, action, e.message || 'action_failed');
    if (failResult?.aborted) {
      loop.stop();
      return { result: { success: false, reason: failResult.reason } };
    }
    loop.onStatusChange({ status: 'running', text: `Step ${loop.currentStep} 실패, 다시 시도` });
    return null;
  }

  return null;
}
