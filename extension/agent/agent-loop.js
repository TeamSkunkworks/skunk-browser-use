/**
 * Agent Execution Loop
 * A run stays on the tab the user is already viewing and continues until the model
 * says done or the user presses Stop. There is no step cap and no question card.
 */

const STALL_EXEMPT = new Set([
  'scroll',
  'hover',
  'list_tabs',
  'read_console',
  'read_network',
  'snapshot',
  'find',
  'read',
  'wait',
  'find_search',
  'list_tools',
  'ask_user',
]);

/**
 * Same page and same action several times in a row becomes a note on the next
 * observation. The action still runs.
 */
export function nextRepeatState(state, signature) {
  const previousSignature = state?.previousSignature || '';
  const lastActionType = state?.lastActionType || '';
  let unchangedStreak = state?.unchangedStreak || 0;
  let repeatNote = '';
  if (previousSignature && signature === previousSignature && lastActionType && !STALL_EXEMPT.has(lastActionType)) {
    unchangedStreak += 1;
    if (unchangedStreak >= 2) {
      const ref = state?.lastActionRef ? ` ref ${state.lastActionRef}` : '';
      repeatNote = `The last action (${lastActionType}${ref}) did not change the page. It was repeated ${unchangedStreak} times. Choose a different action such as scroll, find, click_at, another ref, or done.`;
    }
  } else if (!previousSignature || signature !== previousSignature) {
    unchangedStreak = 0;
  }
  return {
    previousSignature: signature,
    lastActionType,
    lastActionRef: state?.lastActionRef || '',
    unchangedStreak,
    repeatNote,
  };
}

function publicTabUrl(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch (_) {
    return '';
  }
}

/** Login walls do not pause the run. */
export function shouldPauseForLogin() {
  return false;
}

function pageLogs(snapshot) {
  const consoleText = Array.isArray(snapshot?.consoleLogs)
    ? snapshot.consoleLogs.map((row) => `${row.level || 'log'}: ${row.text || ''}`).join('\n')
    : String(snapshot?.consoleText || '');
  const networkText = Array.isArray(snapshot?.networkLogs)
    ? snapshot.networkLogs.map((row) => [row.method, row.status, row.url].filter((part) => part !== '' && part != null).join(' ')).join('\n')
    : String(snapshot?.networkText || '');
  return { consoleText, networkText };
}

export function pageSignature(snapshot) {
  const els = (snapshot?.interactiveElements || []).slice(0, 40)
    .map((el) => `${el.ref}:${el.tag}:${String(el.text || '').slice(0, 24)}`)
    .join('|');
  return `${snapshot?.url || ''}::${String(snapshot?.visibleText || '').slice(0, 180)}::${els}`;
}

export function describeRunResult(result) {
  if (result?.success) {
    return { ok: true, text: result.message || '목표를 성공적으로 완수했습니다.' };
  }
  return { ok: false, text: result?.reason || '작업이 중단되었습니다.' };
}

export class AgentLoop {
  constructor({
    domainManager,
    boundaryGuard,
    cdpController,
    onStepLog,
    onHostPrompt,
    onLoginWall,
    onBoundaryHalt,
    onStatusChange,
    onObservation,
  }) {
    this.domainManager = domainManager;
    this.boundaryGuard = boundaryGuard;
    this.cdpController = cdpController;
    this.onStepLog = onStepLog || (() => {});
    this.onHostPrompt = onHostPrompt || (async () => 'deny');
    this.onLoginWall = onLoginWall || (() => {});
    this.onBoundaryHalt = onBoundaryHalt || (() => {});
    this.onStatusChange = onStatusChange || (() => {});
    this.onObservation = onObservation || (() => {});

    this.isRunning = false;
    this.isPaused = false;
    this.isStopped = false;
    this.currentStep = 0;
    this.history = [];
    this.agentGroupId = null;
    this.targetTabId = null;
    this.resumeResolver = null;
    this.resumeDetail = null;
    this.followedTabIds = new Set();
    this.threadContext = [];
    this.repeatState = null;
    this.snapshotFailures = 0;
  }

  async ensureAgentTabGroup(tabId) {
    if (typeof chrome === 'undefined' || !chrome.tabGroups || !chrome.tabs) {
      return null;
    }

    try {
      if (this.agentGroupId !== null) {
        try {
          await chrome.tabGroups.get(this.agentGroupId);
          await chrome.tabs.group({ tabIds: [tabId], groupId: this.agentGroupId });
          return this.agentGroupId;
        } catch (_) {
          this.agentGroupId = null;
        }
      }

      const groupId = await chrome.tabs.group({ tabIds: [tabId] });
      await chrome.tabGroups.update(groupId, {
        title: 'agy-browser-use',
        color: 'purple',
      });
      this.agentGroupId = groupId;
      return groupId;
    } catch (e) {
      console.warn('Tab group creation note:', e.message);
      return null;
    }
  }

  resume(detail) {
    this.resumeDetail = detail || {};
    this.isPaused = false;
    if (this.resumeResolver) {
      const resolve = this.resumeResolver;
      this.resumeResolver = null;
      resolve();
    }
  }

  stop() {
    this.isStopped = true;
    this.isRunning = false;
    this.isPaused = false;
    this.resumeDetail = null;
    this.abortController?.abort();
    if (this.resumeResolver) {
      const resolve = this.resumeResolver;
      this.resumeResolver = null;
      resolve();
    }
  }

  async waitForUser() {
    this.resumeDetail = null;
    const pending = new Promise((resolve) => {
      this.resumeResolver = resolve;
    });
    if (this.isStopped) return null;
    await pending;
    if (this.isStopped) return null;
    return this.resumeDetail || {};
  }

  async ensureDebugger(tabId) {
    if (typeof this.cdpController.beginSession === 'function') {
      this.debuggerToken = await this.cdpController.beginSession(tabId);
    }
  }

  async releaseDebugger() {
    const token = this.debuggerToken;
    this.debuggerToken = null;
    if (typeof this.cdpController.endSession === 'function') {
      try {
        await this.cdpController.endSession(token);
      } catch (_) {}
    }
  }

  async start({ goal, targetTabId, bridgeClient, model, effort, threadContext, vision }) {
    this.goal = goal;
    this.targetTabId = targetTabId;
    this.bridgeClient = bridgeClient;
    this.model = model;
    this.effort = effort || 'low';
    this.vision = vision !== false;
    this.threadContext = Array.isArray(threadContext) ? threadContext : [];
    this.runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.isRunning = true;
    this.isPaused = false;
    this.isStopped = false;
    const abortController = new AbortController();
    this.abortController = abortController;
    this.currentStep = 0;
    this.history = [];
    this.followedTabIds = new Set();
    this.repeatState = null;
    this.snapshotFailures = 0;
    this.lastElements = [];
    await this.rememberOpenTabs();

    this.onStatusChange({ status: 'running', text: '작업 진행 중' });

    try {
      while (this.isRunning && !this.isStopped) {
        this.currentStep++;

        if (typeof chrome === 'undefined' || !chrome.tabs) {
          throw new Error('chrome.tabs API not available');
        }

        let tab;
        try {
          tab = await chrome.tabs.get(this.targetTabId);
        } catch (e) {
          throw new Error('대상 탭을 찾을 수 없습니다: ' + e.message);
        }

        if (this.isStopped) break;

        await this.ensureDebugger(this.targetTabId);

        let snapshot;
        try {
          snapshot = await this.cdpController.takeSnapshot(this.targetTabId, { vision: this.vision });
          this.snapshotFailures = 0;
        } catch (e) {
          if (this.isStopped) break;
          const missing = /찾을 수 없습니다|Tab not found|No tab/i.test(String(e?.message || e));
          if (missing) throw new Error('스냅샷 캡처 실패: ' + e.message);
          this.snapshotFailures += 1;
          this.recordFailure(
            { url: tab?.url || '' },
            { action: 'snapshot' },
            e.message || 'snapshot_failed',
            '',
          );
          if (this.snapshotFailures >= 3) {
            throw new Error('스냅샷 캡처 실패: ' + e.message);
          }
          continue;
        }

        const signature = pageSignature(snapshot);
        this.lastElements = snapshot.interactiveElements || [];
        const repeat = nextRepeatState(this.repeatState, signature);
        this.repeatState = {
          previousSignature: repeat.previousSignature,
          lastActionType: this.repeatState?.lastActionType || '',
          lastActionRef: this.repeatState?.lastActionRef || '',
          unchangedStreak: repeat.unchangedStreak,
        };
        if (snapshot.blockingDialog) {
          snapshot.dialogMessage = snapshot.dialogMessage || snapshot.blockingDialog.message || '';
          snapshot.dialogType = snapshot.dialogType || snapshot.blockingDialog.type || 'alert';
        }

        const logs = pageLogs(snapshot);
        this.onObservation({
          consoleText: logs.consoleText,
          networkText: logs.networkText,
          screenshot: snapshot.screenshot || '',
        });

        this.onStatusChange({ status: 'thinking', text: 'agy CLI 생각 중...' });

        let bridgeResponse;
        try {
          bridgeResponse = await this.bridgeClient.queryAction({
            goal: this.goal,
            url: snapshot.url,
            title: snapshot.title,
            snapshotText: snapshot.visibleText,
            structureText: snapshot.structureText,
            axSummary: snapshot.axSummary,
            overflowNote: snapshot.overflowNote,
            dialogMessage: snapshot.dialogMessage,
            interactiveElements: snapshot.interactiveElements,
            step: this.currentStep,
            history: this.history,
            threadContext: this.threadContext,
            model: this.model,
            effort: this.effort,
            runId: this.runId,
            consoleText: logs.consoleText,
            networkText: logs.networkText,
            downloadText: snapshot.downloadText || '',
            repeatNote: repeat.repeatNote || '',
            dialogType: snapshot.dialogType || '',
            siteTools: snapshot.siteTools || [],
          });
        } catch (e) {
          if (this.isStopped) break;
          throw new Error('agy CLI 질의 실패: ' + e.message);
        }

        if (this.isStopped) break;

        if (!bridgeResponse.success) {
          this.onStepLog({
            step: this.currentStep,
            url: snapshot.url,
            action: 'error',
            reason: bridgeResponse.error || '행동 결정 실패',
            badge: 'blocked',
            status: '실패',
          });
          this.stop();
          return { success: false, reason: bridgeResponse.error };
        }

        const action = bridgeResponse.action;
        const actionType = action.action?.toLowerCase();
        const modelReason = [action.reason, bridgeResponse.reasoning].filter(Boolean).join('\n');

        if (actionType === 'done') {
          const finalAnswer = (action.message || action.answer || action.text || action.result || '').trim()
            || action.reason
            || '목표를 성공적으로 완수했습니다.';
          this.onStepLog({
            step: this.currentStep,
            url: snapshot.url,
            action: 'done',
            message: finalAnswer,
            reason: finalAnswer,
            thought: modelReason || action.reason || '',
            badge: 'done',
            status: '완료',
            screenshot: snapshot.screenshot,
          });
          this.onStatusChange({ status: 'done', text: '목표 달성 완료' });
          this.stop();
          return { success: true, message: finalAnswer };
        }

        if (actionType === 'ask_user') {
          this.rememberAction(action);
          this.history.push({
            step: this.currentStep,
            action: 'ask_user',
            url: snapshot.url,
            reason: action.question || action.reason || '',
            status: 'continued',
            signature,
          });
          continue;
        }

        let targetElement = null;
        if (action.ref && snapshot.interactiveElements) {
          targetElement = snapshot.interactiveElements.find((el) => String(el.ref) === String(action.ref)) || null;
        }

        if (snapshot.blockingDialog && actionType !== 'dialog') {
          this.recordFailure(
            snapshot,
            action,
            'A dialog is open. Reply with a dialog action before any other action.',
            signature,
          );
          this.onStatusChange({ status: 'running', text: `Step ${this.currentStep} 대화상자를 기다리는 중` });
          continue;
        }

        try {
          const outcome = await this.executeAction(action, targetElement);
          if (outcome && outcome.ok === false) {
            if (this.isStopped) break;
            this.recordFailure(snapshot, action, outcome.reason, signature);
            this.onStatusChange({ status: 'running', text: `Step ${this.currentStep} 대상을 다시 찾는 중` });
            continue;
          }

          this.recordSuccess(snapshot, action, modelReason, signature, outcome);
          this.onStatusChange({ status: 'running', text: `Step ${this.currentStep} 완료` });
          await this.afterAction(snapshot, action);
        } catch (e) {
          if (this.isStopped) break;
          this.recordFailure(snapshot, action, e.message || 'action_failed', signature);
          this.onStatusChange({ status: 'running', text: `Step ${this.currentStep} 실패, 다시 시도` });
          continue;
        }
      }

      return { success: false, reason: '작업이 중지되었습니다.' };
    } finally {
      abortController.abort();
      await this.releaseDebugger();
      this.isRunning = false;
    }
  }

  async handoff({ snapshot, action, type, reason, status }) {
    this.isPaused = true;
    const actionType = action?.action?.toLowerCase() || type;
    this.onStepLog({
      step: this.currentStep,
      url: snapshot?.url || '',
      action: actionType === 'ask_user' || actionType === 'dialog' ? actionType : `${actionType} [Ref ${action?.ref || '-'}]`,
      reason,
      badge: 'boundary',
      status,
      screenshot: snapshot?.screenshot,
    });
    this.onStatusChange({
      status: type === 'ASK_USER' ? 'ask_user' : 'boundary_halt',
      text: status,
    });
    const pending = this.waitForUser();
    this.onBoundaryHalt({ reason, type, action });
    const detail = await pending;
    if (!detail) return null;
    const note = detail.note || '';
    this.history.push({
      step: this.currentStep,
      action: actionType,
      ref: action?.ref,
      url: snapshot?.url || '',
      status: 'handed_off',
      reason: note ? `사용자 답변: ${note}` : `사용자가 ${type} 이후 계속을 눌렀습니다.`,
      userNote: note,
      signature: 'user-resume',
    });
    this.onStatusChange({ status: 'running', text: '작업 재개됨' });
    return detail;
  }

  rememberAction(action) {
    const actionType = action?.action?.toLowerCase() || '';
    this.repeatState = {
      ...(this.repeatState || {}),
      lastActionType: actionType,
      lastActionRef: action?.ref || '',
    };
  }

  recordSuccess(snapshot, action, modelReason, signature, outcome) {
    const actionType = action.action?.toLowerCase();
    this.rememberAction(action);
    this.history.push({
      step: this.currentStep,
      action: actionType,
      ref: action.ref,
      text: action.text,
      url: snapshot.url,
      reason: [action.reason, outcome?.detail].filter(Boolean).join(' | '),
      status: 'success',
      signature,
    });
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

  recordFailure(snapshot, action, reason, signature) {
    const actionType = action.action?.toLowerCase();
    this.rememberAction(action);
    this.history.push({
      step: this.currentStep,
      action: actionType,
      ref: action.ref,
      text: action.text,
      url: snapshot.url,
      reason: `실행 실패: ${reason}`,
      status: 'failed',
      signature,
    });
    this.onStepLog({
      step: this.currentStep,
      url: snapshot.url,
      action: actionType,
      reason: reason === 'timeout'
        ? '기다리는 동안 조건이 맞지 않았습니다 (timeout). 다음 스텝에서 다시 봅니다.'
        : reason === 'no_site_tools'
          ? '이 페이지는 사이트 도구를 등록하지 않았습니다. 다음 스텝에서 ref로 진행합니다.'
          : `대상을 찾지 못했거나 다른 요소가 가리고 있습니다 (${reason}). 다음 스텝에서 다시 봅니다.`,
      badge: 'blocked',
      status: '재시도',
    });
  }

  async afterAction(snapshotBefore, action) {
    const actionType = action?.action?.toLowerCase() || '';
    const key = String(action?.key || '').toLowerCase();
    const skipSettle = actionType === 'hover' || actionType === 'scroll' || actionType === 'list_tabs' || actionType === 'snapshot' || actionType === 'read_console' || actionType === 'read_network' || actionType === 'read' || actionType === 'wait' || actionType === 'find_search' || actionType === 'list_tools' || actionType === 'close_tab' || (actionType === 'press_key' && (key === 'escape' || key === 'esc'));
    if (!skipSettle && typeof this.cdpController.waitForSettle === 'function') {
      try {
        await this.cdpController.waitForSettle(this.targetTabId);
      } catch (_) {}
    }
    if (actionType !== 'list_tabs') await this.maybeFollowOpenedTab(snapshotBefore);
  }

  async rememberOpenTabs() {
    this.followedTabIds = new Set();
    if (typeof chrome === 'undefined' || !chrome.tabs?.query) return;
    try {
      const tabs = await chrome.tabs.query({ currentWindow: true });
      for (const tab of tabs) {
        if (tab.openerTabId === this.targetTabId) this.followedTabIds.add(tab.id);
      }
    } catch (_) {}
  }

  async maybeFollowOpenedTab(snapshotBefore) {
    if (typeof chrome === 'undefined' || !chrome.tabs?.query) return;
    let tabs = [];
    try {
      tabs = await chrome.tabs.query({ currentWindow: true });
    } catch (_) {
      return;
    }
    const spawned = tabs.filter((tab) => tab.openerTabId === this.targetTabId && !this.followedTabIds.has(tab.id));
    if (spawned.length === 0) return;
    let tab = spawned[spawned.length - 1];
    this.followedTabIds.add(tab.id);
    if (!tab.url || tab.url === 'about:blank') {
      await new Promise((resolve) => setTimeout(resolve, 400));
      try {
        tab = await chrome.tabs.get(tab.id);
      } catch (_) {
        return;
      }
    }
    this.targetTabId = tab.id;
    await this.ensureDebugger(tab.id);
    await this.ensureAgentTabGroup(tab.id);
    this.history.push({
      step: this.currentStep,
      action: 'new_tab',
      url: tab.url,
      status: 'followed',
      reason: `페이지가 연 새 탭을 따라갔습니다 (${tab.url || ''}). 이전 페이지: ${snapshotBefore?.url || ''}`,
      signature: 'new-tab',
    });
  }

  elementByRef(ref) {
    if (!ref || !this.lastElements) return null;
    return this.lastElements.find((el) => String(el.ref) === String(ref)) || null;
  }

  async executeAction(action, targetElement) {
    const actionType = action.action?.toLowerCase();
    const tabId = this.targetTabId;
    const role = targetElement?.role || targetElement?.tag || '';
    const name = targetElement?.ariaLabel || targetElement?.text || targetElement?.placeholder || '';
    const frame = {
      frameId: targetElement?.frameId,
      sessionId: targetElement?.sessionId,
    };

    switch (actionType) {
      case 'snapshot':
        return { ok: true };

      case 'click':
        return this.cdpController.click(tabId, { ref: action.ref, role, name, modifiers: action.modifiers, ...frame });

      case 'double_click':
        return this.cdpController.doubleClick(tabId, { ref: action.ref, role, name, x: action.x, y: action.y, modifiers: action.modifiers, ...frame });

      case 'right_click':
        return this.cdpController.rightClick(tabId, { ref: action.ref, role, name, x: action.x, y: action.y, modifiers: action.modifiers, ...frame });

      case 'drag': {
        const toElement = this.elementByRef(action.toRef);
        return this.cdpController.drag(tabId, {
          ref: action.ref,
          role,
          name,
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
        return this.cdpController.clickAt(tabId, { x: action.x, y: action.y });

      case 'javascript':
        return this.cdpController.runPageScript(tabId, { code: action.code || action.script || action.text || '' });

      case 'read_console':
        return { ok: true, detail: this.cdpController.consoleDetail?.() || '(empty)' };

      case 'read_network':
        return { ok: true, detail: this.cdpController.networkDetail?.() || '(empty)' };

      case 'read':
        return this.cdpController.readText(tabId, {
          ref: action.ref,
          cursor: action.cursor || '',
          maxLength: action.maxLength,
        });

      case 'wait':
        return this.cdpController.waitFor(tabId, {
          ref: action.ref,
          text: action.text || '',
          url: action.url || '',
          state: action.state || 'visible',
          timeoutMs: action.timeoutMs,
          signal: this.abortController?.signal,
          ...frame,
        });

      case 'find_search':
        return this.cdpController.findSearch(tabId);

      case 'list_tools':
        return this.cdpController.listSiteTools(tabId);

      case 'call_tool':
        return this.cdpController.callSiteTool(tabId, { tool: action.tool || action.text || '', args: action.args });

      case 'history': {
        const go = String(action.go || 'reload').toLowerCase();
        if (typeof chrome === 'undefined' || !chrome.tabs) return { ok: false, reason: 'tabs_unavailable' };
        if (go === 'back') {
          if (!chrome.tabs.goBack) return { ok: false, reason: 'tabs_unavailable' };
          await chrome.tabs.goBack(tabId);
          return { ok: true, detail: 'back' };
        }
        if (go === 'forward') {
          if (!chrome.tabs.goForward) return { ok: false, reason: 'tabs_unavailable' };
          await chrome.tabs.goForward(tabId);
          return { ok: true, detail: 'forward' };
        }
        if (go !== 'reload' || !chrome.tabs.reload) return { ok: false, reason: go === 'reload' ? 'tabs_unavailable' : 'bad_history' };
        await chrome.tabs.reload(tabId);
        return { ok: true, detail: 'reload' };
      }

      case 'form_input':
        return this.cdpController.formInput(tabId, {
          ref: action.ref,
          text: action.text || '',
          option: action.option || '',
          checked: action.checked,
          ...frame,
        });

      case 'upload':
        return this.cdpController.upload(tabId, {
          ref: action.ref,
          path: action.path || action.text || '',
          files: action.files,
          ...frame,
        });

      case 'dialog': {
        const result = await this.cdpController.acknowledgeDialog(tabId, action.accept !== false, action.text || '');
        if (result && result.ok === false) {
          return result;
        }
        return { ok: true, detail: result?.detail || (action.accept === false ? 'dismissed' : 'accepted') };
      }

      case 'find':
        return this.cdpController.find(tabId, { query: action.query || action.text || '' });

      case 'type':
        return this.cdpController.type(tabId, {
          ref: action.ref,
          text: action.text || '',
          press_enter: Boolean(action.press_enter),
          ...frame,
        });

      case 'scroll':
        return this.cdpController.scroll(tabId, {
          direction: action.direction || 'down',
          amount: action.amount || 300,
          ref: action.ref,
          ...frame,
        });

      case 'press_key':
        return this.cdpController.pressKey(tabId, { key: action.key || 'Enter', modifiers: action.modifiers });

      case 'list_tabs': {
        if (typeof chrome === 'undefined' || !chrome.tabs?.query) return { ok: false, reason: 'tabs_unavailable' };
        const tabs = await chrome.tabs.query({ currentWindow: true });
        const detail = tabs.map((tab) => `#${tab.id} ${tab.title || ''} ${publicTabUrl(tab.url || '')}`).join('\n');
        return { ok: true, detail: detail || 'no tabs' };
      }

      case 'switch_tab': {
        const nextId = Number(action.tabId);
        if (!nextId || typeof chrome === 'undefined' || !chrome.tabs?.update) return { ok: false, reason: 'tab_not_found' };
        await chrome.tabs.update(nextId, { active: true });
        this.targetTabId = nextId;
        await this.ensureDebugger(nextId);
        await this.ensureAgentTabGroup(nextId);
        return { ok: true, detail: `switched to tab ${nextId}` };
      }

      case 'new_tab': {
        const dest = String(action.url || '');
        if (!dest || typeof chrome === 'undefined' || !chrome.tabs?.create) {
          return { ok: false, reason: 'bad_url' };
        }
        const created = await chrome.tabs.create({ url: dest, active: true, openerTabId: tabId });
        this.targetTabId = created.id;
        await this.ensureDebugger(created.id);
        await this.ensureAgentTabGroup(created.id);
        return { ok: true, detail: `opened ${dest}` };
      }

      case 'close_tab': {
        const id = Number(action.tabId) || tabId;
        if (typeof chrome === 'undefined' || !chrome.tabs?.remove) return { ok: false, reason: 'tabs_unavailable' };
        await chrome.tabs.remove(id);
        if (id === this.targetTabId) {
          const tabs = await chrome.tabs.query({ currentWindow: true });
          const next = tabs.find((item) => item.active) || tabs[0];
          if (!next?.id) return { ok: false, reason: 'no_tab' };
          this.targetTabId = next.id;
          await this.ensureDebugger(next.id);
          return { ok: true, detail: `closed ${id}; switched to ${next.id}` };
        }
        return { ok: true, detail: `closed ${id}` };
      }

      case 'hover':
        return this.cdpController.hover(tabId, { ref: action.ref, ...frame });

      case 'navigate': {
        const dest = String(action.url || '');
        if (!dest) {
          return { ok: false, reason: 'bad_url' };
        }
        await chrome.tabs.update(tabId, { url: dest });
        return { ok: true };
      }

      default:
        throw new Error('지원되지 않는 행동 타입: ' + actionType);
    }
  }
}
