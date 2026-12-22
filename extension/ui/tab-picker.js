import { headerTabId } from './header-tab.js';
import { icon } from './ui-icons.js';
import { t } from '../shared/i18n.js';

export function tabDomain(tab) {
  try {
    return new URL(tab.url).hostname || tab.url;
  } catch {
    return tab.url || 'browser';
  }
}

export function createTabPickerController({
  state,
  dom,
  boundTabId,
  maybePrepareSession,
}) {
  const {
    contextIcon,
    contextHost,
    tabContextPill,
    tabPicker,
    tabPickerList,
    tabPickerStatus,
    btnResetTargetTab,
    promptInput,
  } = dom;

  function showTabIcon(tab, container = contextIcon) {
    container.innerHTML = '';
    if (tab?.favIconUrl && tab.favIconUrl.startsWith('http')) {
      const img = document.createElement('img');
      img.src = tab.favIconUrl;
      img.alt = '';
      img.width = 14;
      img.height = 14;
      img.onerror = () => {
        container.innerHTML = icon('globe', 14);
      };
      container.appendChild(img);
    } else {
      container.innerHTML = icon('globe', 14);
    }
  }

  function closeTabPicker() {
    state.tabPickerGeneration += 1;
    tabPicker.classList.add('hidden');
    tabContextPill.setAttribute('aria-expanded', 'false');
  }

  async function openTabPicker({ onSelect, targetTabId, returnFocus = tabContextPill } = {}) {
    if (state.runActive || state.currentAgentLoop?.isRunning) return;
    if (!tabPicker.classList.contains('hidden')) {
      closeTabPicker();
      return;
    }
    const generation = ++state.tabPickerGeneration;
    tabPicker.classList.remove('hidden');
    tabContextPill.setAttribute('aria-expanded', 'true');
    tabPickerList.replaceChildren();
    btnResetTargetTab.classList.toggle('hidden', Boolean(onSelect));
    tabPickerStatus.textContent = t('tabPicker.loading');
    try {
      const tabs = await chrome.tabs.query({ currentWindow: true });
      if (generation !== state.tabPickerGeneration) return;
      for (const tab of tabs) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'tab-picker-option';
        button.dataset.tabId = tab.id;
        button.setAttribute('aria-pressed', String(tab.id === (onSelect ? targetTabId : state.selectedTargetTabId || state.currentTab?.id)));
        const favicon = document.createElement('span');
        favicon.className = 'tab-chip-icon';
        showTabIcon(tab, favicon);
        const copy = document.createElement('span');
        copy.className = 'tab-picker-copy';
        const title = document.createElement('span');
        title.className = 'tab-chip-host';
        title.textContent = tab.title || tabDomain(tab);
        const domain = document.createElement('span');
        domain.className = 'tab-picker-domain tab-chip-host';
        domain.textContent = tabDomain(tab);
        copy.append(title, domain);
        button.append(favicon, copy);
        button.addEventListener('click', () => {
          if (generation !== state.tabPickerGeneration) return;
          closeTabPicker();
          if (onSelect) {
            onSelect(tab);
          } else {
            state.selectedTargetTabId = tab.id;
            refreshActiveTab();
          }
          returnFocus.focus();
        });
        tabPickerList.appendChild(button);
      }
      tabPickerStatus.textContent = t(tabs.length ? 'tabPicker.hint' : 'tabPicker.empty');
      if (onSelect) tabPickerList.firstElementChild?.focus();
      else btnResetTargetTab.focus();
    } catch {
      if (generation === state.tabPickerGeneration) tabPickerStatus.textContent = t('tabPicker.failed');
    }
  }

  async function refreshActiveTab() {
    const generation = ++state.tabRefreshGeneration;
    try {
      const running = Boolean(state.currentAgentLoop?.isRunning && state.currentAgentLoop.targetTabId);
      let active = null;
      if (!running) {
        if (boundTabId) {
          try {
            active = await chrome.tabs.get(boundTabId);
          } catch {
            active = null;
          }
        } else {
          const [queried] = await chrome.tabs.query({ active: true, currentWindow: true });
          active = queried || null;
        }
      }
      if (generation !== state.tabRefreshGeneration) return;
      const tabId = headerTabId({
        running,
        targetTabId: state.currentAgentLoop?.targetTabId,
        activeTabId: active?.id,
      });
      if (!tabId) {
        if (!running) {
          state.currentTab = null;
          contextHost.textContent = t('tab.none');
          showTabIcon(null);
        }
        return;
      }
      let tab = active;
      if (running) {
        try {
          tab = await chrome.tabs.get(tabId);
        } catch {
          tab = state.currentTab?.id === tabId ? state.currentTab : null;
        }
        if (generation !== state.tabRefreshGeneration) return;
      }
      if (!tab) {
        if (!running) contextHost.textContent = t('tab.none');
        return;
      }
      if (!running) {
        state.currentTab = tab;
        if (promptInput.value.trim()) maybePrepareSession();
      }
      const oneShot = !running && state.selectedTargetTabId;
      if (oneShot) {
        try {
          tab = await chrome.tabs.get(oneShot);
        } catch {
          tab = null;
        }
        if (generation !== state.tabRefreshGeneration || oneShot !== state.selectedTargetTabId) return;
        if (!tab) {
          contextHost.textContent = t('tab.oneShotClosed');
          tabContextPill.title = t('tab.closedTitle');
          showTabIcon(null);
          return;
        }
      }

      contextHost.textContent = `${oneShot ? t('tab.oneShotPrefix') : ''}${tabDomain(tab)}`;
      const label = t(oneShot ? 'tab.oneShotLabel' : 'composer.targetTab');
      tabContextPill.title = tab.title ? `${label} · ${tab.title}` : label;
      showTabIcon(tab);
    } catch {
      if (generation === state.tabRefreshGeneration) contextHost.textContent = t('tab.error');
    }
  }

  return { showTabIcon, closeTabPicker, openTabPicker, refreshActiveTab };
}
