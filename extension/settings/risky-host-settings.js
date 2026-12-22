import { t } from '../shared/i18n.js';
import {
  RISKY_HOST_RULES_KEY,
  RISKY_HOST_RULES_MAX,
  normalizeRiskyHost,
  normalizeRiskyHostRules,
  riskyHostRuleKey,
} from './risky-host-rules.js';
import { appendSettingsListEmpty, appendSettingsListRow, createSettingsListStorage, focusSettingsListAfterDelete, settingsListError } from './settings-list.js';

const MODE_LABEL_KEYS = Object.freeze({
  allow: 'riskyHost.mode.allow',
  block: 'riskyHost.mode.block',
  confirm: 'riskyHost.mode.confirm',
});

export function createRiskyHostSettings({ elements }) {
  const { list, hostInput, modeInput, subdomainsInput, error, saveButton, cancelButton } = elements;
  let rules = [];
  const setError = settingsListError(error);
  const storage = createSettingsListStorage({
    key: RISKY_HOST_RULES_KEY,
    withLock: (task) => navigator.locks?.request ? navigator.locks.request('agy-risky-host-rules', task) : task(),
    normalize: normalizeRiskyHostRules,
    apply: applyRules,
  });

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
      const saved = await storage.commit((latest) => {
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
    const index = rules.findIndex((entry) => riskyHostRuleKey(entry) === key);
    try {
      await storage.commit((latest) => latest.filter((entry) => riskyHostRuleKey(entry) !== key));
      focusSettingsListAfterDelete(list, index, hostInput);
    } catch {
      setError(t('riskyHost.deleteFailed'));
    }
  }

  function renderList() {
    if (!list) return;
    list.textContent = '';
    if (rules.length === 0) {
      appendSettingsListEmpty(list, t('riskyHost.empty'));
      return;
    }
    for (const entry of rules) {
      const scope = entry.includeSubdomains ? t('riskyHost.scopeSubdomains') : t('riskyHost.scopeExact');
      appendSettingsListRow(list, {
        title: entry.host,
        detail: `${t(MODE_LABEL_KEYS[entry.mode])} · ${scope}`,
        labelPrefix: 'riskyHost',
        labels: { host: entry.host },
        onDelete: () => handleDelete(riskyHostRuleKey(entry)),
      });
    }
  }

  if (saveButton) saveButton.onclick = handleSave;
  if (cancelButton) cancelButton.onclick = resetForm;
  resetForm();

  return { load: storage.load, refresh: renderList };
}
