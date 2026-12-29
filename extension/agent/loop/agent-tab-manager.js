import { mcpGoalHostAllowed } from '../../mcp/mcp-policy.js';
import { ignoreErrorAsync } from '../../shared/ignore-error.js';
import { publicPageUrl } from '../page-tools.js';

const AGENT_TAB_GROUP_TITLE = 'skunk-browser-use';
const NO_OWNED_TAB_REASON = '예약 실행이 소유한 대체 탭이 없어 작업을 중단했습니다.';

export class AgentTabManager {
  constructor({ isScheduled, goalHosts, getSignal, assertRunTimeRemaining, withRunTimeLimit, deferDebugger, onTargetChanged, recordTabEvent, stop }) {
    this.isScheduled = isScheduled;
    this.goalHosts = goalHosts;
    this.getSignal = getSignal;
    this.assertRunTimeRemaining = assertRunTimeRemaining;
    this.withRunTimeLimit = withRunTimeLimit;
    this.deferDebugger = deferDebugger;
    this.onTargetChanged = onTargetChanged;
    this.recordTabEvent = recordTabEvent;
    this.stop = stop;
    this.agentGroupId = null;
    this.openedTabIds = new Set();
    this.closeTabsOnSuccess = false;
    this.targetWindowId = null;
    this.reset(null);
  }

  reset(targetTabId, closeTabsOnSuccess) {
    if (closeTabsOnSuccess !== undefined) this.closeTabsOnSuccess = closeTabsOnSuccess === true;
    this.targetTabId = targetTabId;
    this.initialTabId = targetTabId;
    this.scheduledTabId = this.isScheduled() ? targetTabId : null;
    this.openedTabIds.clear();
    this.returnTabIds = [];
    this.userActivatedTabIds = new Set();
    this.stopWatchingActivation();
    this.knownTabIds = new Set();
    this.preExistingTabIds = new Set();
  }

  get tracksScheduledActivation() {
    return this.isScheduled() && this.closeTabsOnSuccess;
  }

  async startWatchingActivation() {
    this.detachScheduledActivation = this.watchScheduledTabActivation();
    await this.noteActiveOwnedTabs();
  }

  stopWatchingActivation() {
    this.detachScheduledActivation?.();
    this.detachScheduledActivation = null;
  }

  async ensureAgentTabGroup(tabId, { preserveExistingGroup = false } = {}) {
    if (typeof chrome === 'undefined' || !chrome.tabGroups || !chrome.tabs) {
      return null;
    }

    const signal = this.getSignal();
    try {
      this.assertRunTimeRemaining(signal);
      const tab = await chrome.tabs.get(tabId);
      const noneGroupId = chrome.tabGroups.TAB_GROUP_ID_NONE ?? -1;
      if (preserveExistingGroup && Number.isInteger(tab.groupId) && tab.groupId !== noneGroupId) {
        const existingGroup = await ignoreErrorAsync(() => chrome.tabGroups.get(tab.groupId), null);
        this.assertRunTimeRemaining(signal);
        if (existingGroup && existingGroup.title !== AGENT_TAB_GROUP_TITLE) {
          return null;
        }
      }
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
    const signal = this.getSignal();
    this.assertRunTimeRemaining(signal);
    const target = await ignoreErrorAsync(() => chrome.tabs.get(tabId), null);
    this.assertRunTimeRemaining(signal);
    if (target && !(await this.isPopupWindow(target.windowId))) {
      this.assertRunTimeRemaining(signal);
      return chrome.tabs.create({ url, active: !this.isScheduled(), openerTabId: tabId, windowId: target.windowId });
    }
    this.assertRunTimeRemaining(signal);
    const opener = target ? await ignoreErrorAsync(() => chrome.tabs.get(target.openerTabId), null) : null;
    this.assertRunTimeRemaining(signal);
    if (opener && !(await this.isPopupWindow(opener.windowId))) {
      this.assertRunTimeRemaining(signal);
      return chrome.tabs.create({ url, active: !this.isScheduled(), openerTabId: opener.id, windowId: opener.windowId });
    }
    this.assertRunTimeRemaining(signal);
    const lastFocused = await ignoreErrorAsync(() => chrome.windows.getLastFocused({ windowTypes: ['normal'] }), null);
    this.assertRunTimeRemaining(signal);
    return chrome.tabs.create({ url, active: !this.isScheduled(), windowId: lastFocused?.id });
  }

  async isPopupWindow(windowId) {
    if (!Number.isInteger(windowId)) return false;
    const window = await ignoreErrorAsync(() => chrome.windows.get(windowId), null);
    return window?.type === 'popup';
  }

  async activeTabInWindow(windowId) {
    const signal = this.getSignal();
    this.assertRunTimeRemaining(signal);
    const inWindow = Number.isInteger(windowId) ? await ignoreErrorAsync(() => chrome.tabs.query({ windowId }), []) : [];
    this.assertRunTimeRemaining(signal);
    const tabs = inWindow.length ? inWindow : await ignoreErrorAsync(() => chrome.tabs.query({ currentWindow: true }), []);
    return tabs.find((item) => item.active) || tabs[0] || null;
  }

  async openedTabsLeftNotice() {
    if (typeof chrome === 'undefined' || !chrome.tabs?.get) return '';
    const signal = this.getSignal();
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
    if (!this.closeTabsOnSuccess || !this.isScheduled()) return;
    const signal = this.getSignal();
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
    if (!this.isScheduled() || !Number.isInteger(tabId)) return;
    if (typeof chrome === 'undefined' || !chrome.tabs?.remove) return;
    await ignoreErrorAsync(() => chrome.tabs.remove(tabId));
  }

  async rememberOpenTabs() {
    this.knownTabIds = new Set();
    this.preExistingTabIds = new Set();
    if (typeof chrome !== 'undefined' && chrome.tabs?.query) {
      const tabs = await this.withRunTimeLimit(() => ignoreErrorAsync(() => chrome.tabs.query({}), []));
      for (const tab of tabs) {
        this.knownTabIds.add(tab.id);
        if (!this.isScheduled() || tab.id !== this.scheduledTabId) {
          this.preExistingTabIds.add(tab.id);
        }
      }
    }
    if (!this.isScheduled() && Number.isInteger(this.targetTabId)) {
      this.preExistingTabIds.add(this.targetTabId);
    }
  }

  async maybeFollowOpenedTab(snapshotBefore) {
    if (this.goalHosts()?.length === 0) return;
    if (typeof chrome === 'undefined' || !chrome.tabs?.query) return;
    const signal = this.getSignal();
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
    let followedEntry;
    for (const opened of spawned) {
      const candidate = opened.id === tab?.id ? tab : opened;
      if (this.goalTabError(candidate, true)) continue;
      this.openedTabIds.add(opened.id);
      followedEntry = this.recordTabEvent({
        action: 'new_tab',
        url: publicPageUrl(opened.url),
        status: 'success',
        reason: `페이지가 새 탭을 열었습니다 (${publicPageUrl(opened.url)}). 이전 페이지: ${publicPageUrl(snapshotBefore?.url)}`,
      });
    }
    if (!tab) return;
    const scopeError = this.goalTabError(tab, true);
    if (scopeError) throw new Error(scopeError);
    this.moveTargetTab(tab);
    if (!this.isScheduled()) await ignoreErrorAsync(() => chrome.tabs.update(tab.id, { active: true }));
    this.assertRunTimeRemaining(signal);
    await this.deferDebugger(tab.id);
    this.assertRunTimeRemaining(signal);
    await this.ensureAgentTabGroup(tab.id);
    this.assertRunTimeRemaining(signal);
    followedEntry.url = publicPageUrl(tab.url);
    followedEntry.status = 'followed';
    followedEntry.reason = `페이지가 연 새 탭을 따라갔습니다 (${publicPageUrl(tab.url)}). 이전 페이지: ${publicPageUrl(snapshotBefore?.url)}`;
  }

  async currentTabUrl(tabId) {
    if (typeof chrome === 'undefined' || !chrome.tabs?.get || !tabId) return null;
    const tab = await this.withRunTimeLimit(() => ignoreErrorAsync(() => chrome.tabs.get(tabId), null));
    return tab?.url || null;
  }

  moveTargetTab(tab) {
    if (this.targetTabId && this.targetTabId !== tab.id) {
      this.returnTabIds = this.returnTabIds.filter((id) => id !== tab.id);
      this.returnTabIds.push(this.targetTabId);
    }
    this.targetTabId = tab.id;
    this.targetWindowId = tab.windowId;
    this.onTargetChanged();
  }

  ownsScheduledTab(tabId) {
    return tabId === this.scheduledTabId || this.openedTabIds.has(tabId);
  }

  async returnToLiveTab(closedTabId) {
    const signal = this.getSignal();
    const tab = await this.findReturnTab();
    this.assertRunTimeRemaining(signal);
    if (!tab?.id) {
      if (this.isScheduled()) this.stop(NO_OWNED_TAB_REASON, 'error');
      return null;
    }
    this.targetTabId = tab.id;
    this.targetWindowId = tab.windowId;
    this.onTargetChanged();
    await this.deferDebugger(tab.id);
    this.assertRunTimeRemaining(signal);
    await this.ensureAgentTabGroup(tab.id);
    this.assertRunTimeRemaining(signal);
    this.recordTabEvent({
      action: 'return_tab',
      url: publicPageUrl(tab.url),
      status: 'returned',
      reason: `target tab #${closedTabId} closed; returned to #${tab.id}`,
    });
    return tab;
  }

  async findReturnTab() {
    if (this.goalHosts()?.length === 0) return null;
    const signal = this.getSignal();
    while (this.returnTabIds.length) {
      const id = this.returnTabIds.pop();
      if (this.isScheduled() && !this.ownsScheduledTab(id)) continue;
      this.assertRunTimeRemaining(signal);
      const tab = await ignoreErrorAsync(() => chrome.tabs.get(id), null);
      this.assertRunTimeRemaining(signal);
      if (this.goalHosts() !== null && (!this.ownsGoalTab(id) || !tab || this.goalTabError(tab))) continue;
      if (tab) return tab;
    }
    if (this.goalHosts() !== null) return null;
    if (this.isScheduled()) {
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

  ownsGoalTab(tabId) {
    return tabId === this.initialTabId || this.openedTabIds.has(tabId);
  }

  goalTabError(tab, opened = false) {
    const allowedHosts = this.goalHosts();
    if (!allowedHosts) return '';
    if ((!opened && !this.ownsGoalTab(tab?.id)) || (!allowedHosts.length && tab?.id !== this.initialTabId)) return 'mcp_tab_not_allowed';
    if (!allowedHosts.length) return '';
    return mcpGoalHostAllowed(tab?.pendingUrl || tab?.url, allowedHosts) ? '' : 'mcp_host_not_allowed';
  }

  async listTabs() {
    const signal = this.getSignal();
    if (typeof chrome === 'undefined' || !chrome.tabs?.query) return { ok: false, reason: 'tabs_unavailable' };
    const tabs = await chrome.tabs.query({});
    this.assertRunTimeRemaining(signal);
    const windows = chrome.windows?.getAll ? await chrome.windows.getAll() : [];
    const popupWindowIds = new Set(windows.filter((window) => window.type === 'popup').map((window) => window.id));
    const visibleTabs = this.goalHosts() !== null
      ? tabs.filter((tab) => this.ownsGoalTab(tab.id) && !this.goalTabError(tab))
      : this.isScheduled() ? tabs.filter((tab) => this.ownsScheduledTab(tab.id)) : tabs;
    const detail = visibleTabs.map((tab) => {
      const popup = popupWindowIds.has(tab.windowId)
        ? ` (popup${Number.isInteger(tab.openerTabId) ? `, opener #${tab.openerTabId}` : ''})`
        : '';
      return `#${tab.id}${popup} ${tab.title || ''} ${publicPageUrl(tab.url || '')}`;
    }).join('\n');
    return { ok: true, detail: detail || 'no tabs' };
  }

  async switchTab(tabId) {
    const signal = this.getSignal();
    const nextId = Number(tabId);
    if (!nextId || typeof chrome === 'undefined' || !chrome.tabs?.update) return { ok: false, reason: 'tab_not_found' };
    if (this.isScheduled() && !this.ownsScheduledTab(nextId)) {
      return { ok: false, reason: '예약 실행이 소유하지 않은 탭으로 전환할 수 없습니다.' };
    }
    const tab = this.isScheduled() ? await chrome.tabs.get(nextId) : await chrome.tabs.update(nextId, { active: true });
    this.assertRunTimeRemaining(signal);
    if (!this.isScheduled() && chrome.windows?.update && Number.isInteger(tab.windowId)) {
      await chrome.windows.update(tab.windowId, { focused: true });
    }
    this.assertRunTimeRemaining(signal);
    this.moveTargetTab(tab);
    await this.deferDebugger(nextId);
    this.assertRunTimeRemaining(signal);
    await this.ensureAgentTabGroup(nextId);
    return { ok: true, detail: `switched to tab ${nextId}` };
  }

  async openTab(tabId, dest) {
    const signal = this.getSignal();
    if (typeof chrome === 'undefined' || !chrome.tabs?.create) {
      return { ok: false, reason: 'tabs_unavailable' };
    }
    const created = await this.createTabNearTab(tabId, dest);
    this.assertRunTimeRemaining(signal);
    const createdScopeError = this.goalTabError(created, true);
    if (createdScopeError) {
      await ignoreErrorAsync(() => chrome.tabs.remove(created.id));
      return { ok: false, reason: createdScopeError };
    }
    this.moveTargetTab(created);
    this.openedTabIds.add(created.id);
    await this.deferDebugger(created.id);
    this.assertRunTimeRemaining(signal);
    await this.ensureAgentTabGroup(created.id);
    return { ok: true, detail: `opened ${dest}` };
  }

  async closeTab(tabId, requestedId) {
    const signal = this.getSignal();
    const requestedTabId = requestedId == null || String(requestedId).trim() === '' ? null : Number(requestedId);
    if (requestedTabId !== null && !(Number.isSafeInteger(requestedTabId) && requestedTabId > 0)) {
      return { ok: false, reason: 'bad_tab_id' };
    }
    const id = requestedTabId ?? tabId;
    if (typeof chrome === 'undefined' || !chrome.tabs?.remove) return { ok: false, reason: 'tabs_unavailable' };
    if (this.isScheduled() && !this.ownsScheduledTab(id)) {
      return { ok: false, reason: '예약 실행이 소유하지 않은 탭을 닫을 수 없습니다.' };
    }
    const closing = await ignoreErrorAsync(() => chrome.tabs.get(id), null);
    this.assertRunTimeRemaining(signal);
    await chrome.tabs.remove(id);
    if (id === this.targetTabId) {
      this.assertRunTimeRemaining(signal);
      const next = this.isScheduled() || this.goalHosts() !== null
        ? await this.findReturnTab()
        : await this.activeTabInWindow(closing?.windowId);
      this.assertRunTimeRemaining(signal);
      if (!next?.id) {
        if (this.isScheduled()) this.stop(NO_OWNED_TAB_REASON, 'error');
        return { ok: false, reason: this.isScheduled() ? NO_OWNED_TAB_REASON : 'no_tab' };
      }
      if (!this.isScheduled()) await ignoreErrorAsync(() => chrome.tabs.update(next.id, { active: true }));
      this.assertRunTimeRemaining(signal);
      this.targetTabId = next.id;
      this.targetWindowId = next.windowId;
      this.onTargetChanged();
      await this.deferDebugger(next.id);
      this.assertRunTimeRemaining(signal);
      if (!this.isScheduled()) await this.ensureAgentTabGroup(next.id);
      return { ok: true, detail: `closed ${id}; switched to ${next.id}` };
    }
    return { ok: true, detail: `closed ${id}` };
  }
}
