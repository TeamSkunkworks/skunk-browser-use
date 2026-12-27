import { t } from '../shared/i18n.js';
import { SECRET_VALUE_MIN_LENGTH, containsSecretValueReference, isUsableSecretValue, isValidSecretDomain, normalizeSecretValues } from './secret-values.js';
import { appendSettingsListEmpty, appendSettingsListRow, createSettingsListStorage, focusSettingsListAfterDelete, settingsListButton, settingsListError } from './settings-list.js';

const SECRET_VALUES_KEY = 'secretValues';

const NAME_PATTERN = /^[^{}\r\n]{1,64}$/;
const HOST_PATTERN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

export function parseSecretDomains(text) {
  const hosts = [];
  for (const raw of String(text ?? '').split(/[\s,]+/)) {
    if (!raw) continue;
    let host = raw.toLowerCase();
    if (/[^\x00-\x7f]/.test(host) && !/[\s/:?#@*\\]/.test(host)) {
      try {
        host = new URL(`https://${host}`).hostname;
      } catch {}
    }
    if (!HOST_PATTERN.test(host) || !isValidSecretDomain(host)) {
      throw new Error(t('secret.invalidDomain', { domain: raw }));
    }
    if (!hosts.includes(host)) hosts.push(host);
  }
  return hosts;
}

export async function loadSecretEntries() {
  const stored = await chrome.storage.local.get(SECRET_VALUES_KEY);
  return normalizeSecretValues(stored[SECRET_VALUES_KEY] ?? []);
}

function sameDomains(a, b) {
  return a.length === b.length && a.every((domain) => b.includes(domain));
}

function rawSecretEntries(raw) {
  return Array.isArray(raw) ? raw : [];
}

function unreadableSecretEntries(raw) {
  return raw.filter((entry) => normalizeSecretValues([entry]).length === 0);
}

export function createSecretSettings({ elements, onChange }) {
  const { list, nameInput, valueInput, domainsInput, error, saveButton, cancelButton } = elements;
  let entries = [];
  let unreadableEntries = [];
  let editingName = null;
  let editingDomains = null;
  let allSitesAcknowledged = false;
  const setError = settingsListError(error);
  const storage = createSettingsListStorage({
    key: SECRET_VALUES_KEY,
    withLock: (task) => navigator.locks.request('agy-secret-values', task),
    normalize: rawSecretEntries,
    apply: applyStored,
  });

  function syncEditingDomains(entry) {
    if (!entry || sameDomains(editingDomains, entry.domains)) return;
    editingDomains = entry.domains;
    domainsInput.value = editingDomains.join(', ');
    allSitesAcknowledged = false;
    setError(t('secret.domainsChanged'));
  }

  function applyEntries(next) {
    entries = next;
    onChange(entries);
    renderList();
  }

  function applyStored(raw, syncDomains = true) {
    unreadableEntries = unreadableSecretEntries(raw);
    const next = normalizeSecretValues(raw);
    if (syncDomains) syncEditingDomains(next.find((entry) => entry.name === editingName));
    applyEntries(next);
  }

  function resetForm() {
    editingName = null;
    editingDomains = null;
    allSitesAcknowledged = false;
    nameInput.value = '';
    valueInput.value = '';
    valueInput.placeholder = '';
    domainsInput.value = '';
    saveButton.textContent = t('secret.save');
    cancelButton.classList.add('hidden');
    setError('');
  }

  function startEdit(entry) {
    editingName = entry.name;
    editingDomains = entry.domains;
    allSitesAcknowledged = false;
    nameInput.value = entry.name;
    valueInput.value = '';
    valueInput.placeholder = t('secret.keepPlaceholder');
    domainsInput.value = entry.domains.join(', ');
    saveButton.textContent = t('secret.saveEdit');
    cancelButton.classList.remove('hidden');
    setError('');
    nameInput.focus();
  }

  function commit(update) {
    let normalized;
    let unreadable;
    return storage.commit((raw) => {
      const next = update(normalizeSecretValues(raw));
      if (!next) return null;
      normalized = normalizeSecretValues(next);
      if (normalized.length !== next.length) throw new Error('secret_entry_rejected');
      unreadable = unreadableSecretEntries(raw);
      return [...normalized, ...unreadable];
    }, () => {
      unreadableEntries = unreadable;
      applyEntries(normalized);
    });
  }

  async function handleSave() {
    setError('');
    const name = nameInput.value.trim();
    let domains;
    try {
      domains = parseSecretDomains(domainsInput.value);
    } catch (err) {
      setError(err.message);
      return;
    }
    if (domains.length === 0 && !allSitesAcknowledged) {
      allSitesAcknowledged = true;
      setError(t('secret.allSitesWarning'));
      return;
    }
    if (!NAME_PATTERN.test(name)) {
      setError(t('secret.invalidName'));
      return;
    }
    const savedEditingName = editingName;
    const savedEditingDomains = editingDomains;
    const typedValue = valueInput.value;
    if (typedValue && !isUsableSecretValue(typedValue)) {
      setError(t('secret.valueTooShort', { min: SECRET_VALUE_MIN_LENGTH }));
      return;
    }
    try {
      const saved = await commit((latest) => {
        if (latest.some((entry) => entry.name === name && entry.name !== savedEditingName)) {
          setError(t('secret.duplicateName'));
          return null;
        }
        const current = savedEditingName ? latest.find((entry) => entry.name === savedEditingName) : null;
        if (savedEditingName && !current) {
          setError(t('secret.editedDeleted'));
          return null;
        }
        if (current && !sameDomains(savedEditingDomains, current.domains)) {
          if (editingName === savedEditingName) syncEditingDomains(current);
          return null;
        }
        if (!current && !typedValue) {
          setError(t('secret.valueRequired'));
          return null;
        }
        const record = { name, value: typedValue || current.value, domains };
        if (containsSecretValueReference(typedValue)) {
          setError(t('secret.referenceInValue'));
          return null;
        }
        return current
          ? latest.map((entry) => (entry === current ? record : entry))
          : [...latest, record];
      });
      if (saved) resetForm();
    } catch {
      setError(t('secret.saveFailed'));
    }
  }

  async function handleDelete(name) {
    const index = unreadableEntries.length + entries.findIndex((entry) => entry.name === name);
    if (editingName === name) resetForm();
    try {
      await commit((latest) => latest.filter((entry) => entry.name !== name));
      focusSettingsListAfterDelete(list, index, nameInput);
    } catch {
      setError(t('secret.deleteFailed'));
    }
  }

  function renderList() {
    list.replaceChildren();
    if (entries.length === 0 && unreadableEntries.length === 0) {
      appendSettingsListEmpty(list, t('secret.empty'));
      return;
    }
    for (const [index, entry] of unreadableEntries.entries()) {
      const row = document.createElement('li');
      row.className = 'shortcut';
      const label = document.createElement('span');
      label.textContent = `${t('secret.invalidStored')} ${typeof entry?.name === 'string' ? entry.name : ''}`;
      const button = settingsListButton(t('secret.delete'), async () => {
        try {
          await storage.commit((raw) => {
            const invalid = unreadableSecretEntries(raw);
            if (JSON.stringify(invalid[index]) !== JSON.stringify(entry)) throw new Error('secret_entry_changed');
            raw.splice(raw.indexOf(invalid[index]), 1);
            return raw;
          }, (raw) => applyStored(raw, false));
        } catch {
          setError(t('secret.deleteFailed'));
        }
      });
      row.append(label, button);
      list.appendChild(row);
    }
    for (const entry of entries) {
      appendSettingsListRow(list, {
        title: `{{secret:${entry.name}}}`,
        detail: entry.domains.length ? entry.domains.join(', ') : t('secret.allSites'),
        labelPrefix: 'secret',
        labels: { name: entry.name },
        onEdit: () => startEdit(entry),
        onDelete: () => handleDelete(entry.name),
      });
    }
  }

  domainsInput.addEventListener('input', () => {
    allSitesAcknowledged = false;
  });
  saveButton.onclick = handleSave;
  cancelButton.onclick = resetForm;
  resetForm();

  function refresh() {
    valueInput.placeholder = editingName === null ? '' : t('secret.keepPlaceholder');
    saveButton.textContent = t(editingName === null ? 'secret.save' : 'secret.saveEdit');
    renderList();
  }

  return { load: storage.load, refresh };
}
