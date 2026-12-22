import { mcpGoalSourceAllowed } from '../../mcp/mcp-policy.js';
import { formatConsoleRow, formatNetworkRow, isUploadPathAllowed } from '../cdp/cdp-controller.js';
import { invalidUrlReason, normalizeUrl } from './agent-loop-utils.js';

export async function dispatchActionSwitch(loop, action, targetElement, actionType, tabId, frame, { enterDestination, activation, sourceOrigin, connectionGeneration }, riskyApproval = null, document = null) {
  const signal = loop.abortController?.signal;
  const goalGuards = loop.mcpGoal && loop.mcpAllowedHosts.length
    ? loop.actionGuard.goalDispatchOptions(action, targetElement, actionType, tabId, { activation, sourceOrigin })
    : null;

  switch (actionType) {
    case 'snapshot':
      return { ok: true };

    case 'get_read_result': {
      await loop.refreshSecretVault();
      const retained = loop.retainedReadResults.find(({ id }) => id === action.id);
      if (!retained) return { ok: false, reason: 'read_result_not_available' };
      return { ok: true, detail: loop.secretVault.redact(retained.detail) };
    }

    case 'click':
      return loop.cdpController.click(tabId, { ref: action.ref, x: action.x, y: action.y, modifiers: action.modifiers, resolvePoint: goalGuards?.resolveGoalPoint, ...frame });

    case 'double_click':
      return loop.cdpController.doubleClick(tabId, { ref: action.ref, x: action.x, y: action.y, modifiers: action.modifiers, resolvePoint: goalGuards?.resolveGoalPoint, ...frame });

    case 'right_click':
      return loop.cdpController.rightClick(tabId, { ref: action.ref, x: action.x, y: action.y, modifiers: action.modifiers, resolvePoint: goalGuards?.resolveGoalPoint, ...frame });

    case 'drag': {
      const toElement = loop.elementByRef(action.toRef);
      return loop.cdpController.drag(tabId, {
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
      return loop.cdpController.clickAt(tabId, { x: action.x, y: action.y, resolvePoint: goalGuards?.resolveGoalPoint });

    case 'javascript':
      if (loop.secretVault.entries.length) return { ok: false, reason: 'secret_values_registered' };
      return loop.cdpController.runPageScript(tabId, {
        code: riskyApproval?.actionType === 'javascript' ? riskyApproval.code : action.code || action.script || action.text || '',
        maxLength: action.maxLength,
      });
    case 'read_console': {
      if (loop.mcpGoal && loop.mcpAllowedHosts.length) {
        const rows = (loop.cdpController.consoleLogs || [])
          .filter((row) => mcpGoalSourceAllowed(row?.sourceOrigin, loop.mcpAllowedHosts));
        return { ok: true, detail: rows.slice(-40).map(formatConsoleRow).join('\n') || '(empty)' };
      }
      return { ok: true, detail: loop.cdpController.consoleDetail?.() || '(empty)' };
    }

    case 'read_network': {
      if (loop.mcpGoal && loop.mcpAllowedHosts.length) {
        const rows = (loop.cdpController.networkLogs || [])
          .filter((row) => mcpGoalSourceAllowed(row?.sourceOrigin, loop.mcpAllowedHosts));
        return { ok: true, detail: rows.slice(-40).map(formatNetworkRow).join('\n') || '(empty)' };
      }
      return { ok: true, detail: loop.cdpController.networkDetail?.() || '(empty)' };
    }

    case 'read': {
      const sourceTabId = tabId;
      const sourceUrl = await loop.tabs.currentTabUrl(sourceTabId);
      loop.assertRunTimeRemaining(signal);
      const result = await loop.cdpController.readText(sourceTabId, {
        ref: action.ref,
        cursor: action.cursor || '',
        maxLength: action.maxLength,
        ...frame,
        ...(loop.mcpGoal && loop.mcpAllowedHosts.length
          ? { sourceAllowed: (url) => mcpGoalSourceAllowed(url, loop.mcpAllowedHosts) }
          : {}),
      });
      loop.assertRunTimeRemaining(signal);
      loop.downloads.storeDownloadSource('read', action, sourceTabId, result, sourceUrl, document);
      return result;
    }

    case 'extract_table': {
      const sourceTabId = tabId;
      const sourceUrl = await loop.tabs.currentTabUrl(sourceTabId);
      loop.assertRunTimeRemaining(signal);
      const result = await loop.cdpController.extractTable(sourceTabId, {
        ref: action.ref,
        cursor: action.cursor || '',
        maxRows: action.maxRows,
        maxLength: action.maxLength,
        format: action.format,
        ...frame,
        ...(loop.mcpGoal && loop.mcpAllowedHosts.length
          ? { sourceAllowed: (url) => mcpGoalSourceAllowed(url, loop.mcpAllowedHosts) }
          : {}),
      });
      loop.assertRunTimeRemaining(signal);
      loop.downloads.storeDownloadSource('extract_table', action, sourceTabId, result, sourceUrl, document);
      return result;
    }

    case 'wait':
      return loop.cdpController.waitFor(tabId, {
        ref: action.ref,
        text: loop.secretVault.redact(action.text || ''),
        url: action.url || '',
        state: action.state || 'visible',
        timeoutMs: action.timeoutMs,
        signal: loop.abortController?.signal,
        ...frame,
        ...(loop.mcpGoal && loop.mcpAllowedHosts.length
          ? { sourceAllowed: (url) => mcpGoalSourceAllowed(url, loop.mcpAllowedHosts) }
          : {}),
      });

    case 'find_search':
      return loop.cdpController.findSearch(tabId, {
        ...(loop.mcpGoal && loop.mcpAllowedHosts.length
          ? { sourceAllowed: (url) => mcpGoalSourceAllowed(url, loop.mcpAllowedHosts) }
          : {}),
      });

    case 'list_tools':
      return loop.cdpController.listSiteTools(tabId);

    case 'call_tool':
      return loop.cdpController.callSiteTool(tabId, {
        tool: riskyApproval?.actionType === 'call_tool' ? riskyApproval.tool : action.tool || action.text || '',
        args: riskyApproval?.actionType === 'call_tool' ? riskyApproval.args : loop.secretVault.redact(action.args),
      });

    case 'save_pdf':
      if (loop.secretVault.entries.length) return { ok: false, reason: 'secret_values_registered', downloadState: 'failed' };
      return loop.cdpController.savePdf(tabId, {
        landscape: action.landscape,
        printBackground: action.printBackground,
        filename: action.filename,
        maxBytes: action.maxBytes,
        signal: loop.abortController?.signal,
      });

    case 'save_download':
      return loop.downloads.saveDownloadFromSource(tabId, {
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
        loop.downloads.clearDownloadSources();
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
        loop.downloads.clearDownloadSources();
        return { ok: true, detail: 'forward' };
      }
      if (go !== 'reload' || !chrome.tabs.reload) return { ok: false, reason: go === 'reload' ? 'tabs_unavailable' : 'bad_history' };
      await chrome.tabs.reload(tabId);
      loop.downloads.clearDownloadSources();
      return { ok: true, detail: 'reload' };
    }

    case 'form_input':
      return loop.cdpController.formInput(tabId, {
        ref: action.ref,
        text: loop.secretVault.redact(action.text),
        option: loop.secretVault.redact(action.option),
        checked: action.checked,
        ...goalGuards?.goalInputGuard,
        ...frame,
      });

    case 'upload': {
      const goalAndContext = [loop.goal, ...(loop.threadContext || []).map((t) => t.goal || '')].join('\n');
      const path = loop.secretVault.redact(action.path || action.text || '');
      const files = loop.secretVault.redact(action.files);
      const filesToCheck = [];
      if (Array.isArray(files)) filesToCheck.push(...files);
      if (path) filesToCheck.push(path);
      for (const file of filesToCheck) {
        if (!isUploadPathAllowed(file, { allowedContext: goalAndContext })) {
          return { ok: false, reason: 'path_not_allowed' };
        }
      }
      return loop.cdpController.upload(tabId, {
        ref: action.ref,
        path,
        files,
        allowedContext: goalAndContext,
        signal,
        ...frame,
      });
    }

    case 'dialog': {
      if (typeof action.accept !== 'boolean') return { ok: false, reason: 'bad_args' };
      const result = await loop.cdpController.acknowledgeDialog(tabId, action.accept, loop.secretVault.redact(action.text || ''));
      if (result && result.ok === false) {
        return result;
      }
      return { ok: true, detail: result?.detail || (action.accept ? 'accepted' : 'dismissed') };
    }

    case 'find':
      return loop.cdpController.find(tabId, {
        query: loop.secretVault.redact(action.query || action.text || ''),
        ...(loop.mcpGoal && loop.mcpAllowedHosts.length
          ? { sourceAllowed: (url) => mcpGoalSourceAllowed(url, loop.mcpAllowedHosts) }
          : {}),
      });

    case 'type':
      if (typeof action.text !== 'string') return { ok: false, reason: 'bad_args' };
      return loop.cdpController.type(tabId, {
        ref: action.ref,
        ...(activation && action.press_enter ? {
          beforeEnter: () => loop.actionGuard.checkGoalEnter(activation),
        } : {}),
        text: loop.secretVault.redact(action.text),
        press_enter: Boolean(action.press_enter),
        ...(enterDestination !== undefined ? { enterDestination } : {}),
        append: action.append === true,
        ...goalGuards?.goalInputGuard,
        ...frame,
      });

    case 'scroll':
      return loop.cdpController.scroll(tabId, {
        direction: action.direction || 'down',
        amount: action.amount ?? undefined,
        ref: action.ref,
        ...frame,
      });

    case 'press_key':
      if (action.key !== ' ' && !String(action.key || '').trim()) return { ok: false, reason: 'bad_args' };
      return loop.cdpController.pressKey(tabId, { key: action.key, modifiers: action.modifiers, beforeInput: goalGuards?.validateGoalKey });

    case 'list_tabs':
      return loop.tabs.listTabs();

    case 'switch_tab':
      return loop.tabs.switchTab(action.tabId);

    case 'navigate':
    case 'new_tab': {
      const dest = normalizeUrl(action.url);
      if (!dest) {
        return { ok: false, reason: invalidUrlReason(action.url) };
      }
      if (loop.secretVault.entries.length) {
        const decoded = dest.replace(/(?:%[0-9a-f]{2})+/gi, (part) => new URLSearchParams(`v=${part}`).get('v'));
        if (loop.secretVault.entries.some(({ value }) => action.url.includes(value) || dest.includes(value) || decoded.includes(value))) {
          return { ok: false, reason: 'secret_in_navigation_url' };
        }
        for (const [queryKey, queryValue] of new URL(dest).searchParams) {
          if (loop.secretVault.entries.some(({ value }) => queryKey.includes(value) || queryValue.includes(value))) {
            return { ok: false, reason: 'secret_in_navigation_url' };
          }
        }
      }
      if (actionType === 'navigate') {
        if (typeof chrome === 'undefined' || !chrome.tabs?.update) {
          return { ok: false, reason: 'tabs_unavailable' };
        }
        await chrome.tabs.update(tabId, { url: dest });
        loop.downloads.clearDownloadSources();
        return { ok: true };
      }
      return loop.tabs.openTab(tabId, dest);
    }

    case 'close_tab':
      return loop.tabs.closeTab(tabId, action.tabId);

    case 'hover':
      return loop.cdpController.hover(tabId, { ref: action.ref, ...frame });

    case 'system_info':
    case 'list_dir':
    case 'read_file':
    case 'write_file':
    case 'shell':
      return loop.runLocalAction(action, connectionGeneration);

    default:
      throw new Error('지원되지 않는 행동 타입: ' + actionType);
  }
}
