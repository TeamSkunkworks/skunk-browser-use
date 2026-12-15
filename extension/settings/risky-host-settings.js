import { t } from '../shared/i18n.js';
import {
  RISKY_HOST_RULES_KEY,
  RISKY_HOST_RULES_MAX,
  normalizeRiskyHost,
  normalizeRiskyHostRules,
  riskyHostRuleKey,
} from './risky-host-rules.js';

const MODE_LABEL_KEYS = Object.freeze({
  allow: 'riskyHost.mode.allow',
  block: 'riskyHost.mode.block',
  confirm: 'riskyHost.mode.confirm',
});

export function createRiskyHostSettings({ elements }) {
  const { list, hostInput, modeInput, subdomainsInput, error, saveButton, cancelButton } = elements;
  let rules = [];

  function setError(message) {
    if (!error) return;
    error.textContent = message;
    error.classList.toggle('hidden', !message);
  }

  function applyRules(next) {
    rules = next;
    renderList();
  }

  function resetForm() {
    if (hostInput) hostInput.value = '';
    if (modeInput) modeInput.value = 'confirm';
    if (subdomainsInput) subdomainsInput.checked = false;
    setError('');
  }

  async function commit(update) {
    const task = async () => {
      const stored = await chrome.storage.local.get(RISKY_HOST_RULES_KEY);
      const next = update(normalizeRiskyHostRules(stored[RISKY_HOST_RULES_KEY]));
      if (!next) return false;
      const normalized = normalizeRiskyHostRules(next);
      await chrome.storage.local.set({ [RISKY_HOST_RULES_KEY]: normalized });
      applyRules(normalized);
      return true;
    };
    if (navigator.locks?.request) {
      return navigator.locks.request('agy-risky-host-rules', task);
    }
    return task();
  }

  async function handleSave() {
    setError('');
    const host = normalizeRiskyHost(hostInput?.value);
    if (!host) {
      setError(t('riskyHost.invalidHost'));
      return;
    }
    const rule = { host, mode: modeInput?.value, includeSubdomains: subdomainsInput?.checked === true };
    const key = riskyHostRuleKey(rule);
    try {
      const saved = await commit((latest) => {
        const replacing = latest.some((entry) => riskyHostRuleKey(entry) === key);
        if (!replacing && latest.length >= RISKY_HOST_RULES_MAX) {
          setError(t('riskyHost.limitReached', { max: RISKY_HOST_RULES_MAX }));
          return null;
        }
        return [...latest.filter((entry) => riskyHostRuleKey(entry) !== key), rule];
      });
      if (saved) resetForm();
    } catch {
      setError(t('riskyHost.saveFailed'));
    }
  }

  async function handleDelete(key) {
    setError('');
    try {
      await commit((latest) => latest.filter((entry) => riskyHostRuleKey(entry) !== key));
    } catch {
      setError(t('riskyHost.deleteFailed'));
    }
  }

  function renderList() {
    if (!list) return;
    list.textContent = '';
    for (const entry of rules) {
      const row = document.createElement('li');
      row.className = 'shortcut';

      const main = document.createElement('div');
      main.className = 'shortcut-main';
      const head = document.createElement('div');
      head.className = 'shortcut-head';
      const hostEl = document.createElement('span');
      hostEl.className = 'shortcut-cmd';
      hostEl.textContent = entry.host;
      const modeEl = document.createElement('span');
      modeEl.className = 'shortcut-title';
      const scope = entry.includeSubdomains ? t('riskyHost.scopeSubdomains') : t('riskyHost.scopeExact');
      modeEl.textContent = `${t(MODE_LABEL_KEYS[entry.mode])} · ${scope}`;
      head.append(hostEl, modeEl);
      main.appendChild(head);

      const deleteButton = document.createElement('button');
      deleteButton.type = 'button';
      deleteButton.className = 'btn btn-secondary btn-sm';
      deleteButton.textContent = t('riskyHost.delete');
      deleteButton.setAttribute('aria-label', t('riskyHost.deleteLabel', { host: entry.host }));
      deleteButton.onclick = () => handleDelete(riskyHostRuleKey(entry));

      row.append(main, deleteButton);
      list.appendChild(row);
    }
  }

  async function load() {
    const stored = await chrome.storage.local.get(RISKY_HOST_RULES_KEY);
    applyRules(normalizeRiskyHostRules(stored[RISKY_HOST_RULES_KEY]));
  }

  if (saveButton) saveButton.onclick = handleSave;
  if (cancelButton) cancelButton.onclick = resetForm;
  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area !== 'local' || !(RISKY_HOST_RULES_KEY in changes)) return;
    applyRules(normalizeRiskyHostRules(changes[RISKY_HOST_RULES_KEY].newValue));
  });
  resetForm();

  return { load, refresh: renderList };
}
