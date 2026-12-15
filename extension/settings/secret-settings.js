import { t } from '../shared/i18n.js';
import { SECRET_VALUE_MIN_LENGTH, containsSecretValueReference, isUsableSecretValue, isValidSecretDomain, normalizeSecretValues } from './secret-values.js';

export const SECRET_VALUES_KEY = 'secretValues';

const NAME_PATTERN = /^[^{}\r\n]{1,64}$/;
const HOST_PATTERN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

export function parseSecretDomains(text) {
  const hosts = [];
  for (const raw of String(text ?? '').split(/[\s,]+/)) {
    if (!raw) continue;
    let host = raw.toLowerCase();
    if (/[^\x00-\x7f]/.test(host) && !/[\s/:?#@*]/.test(host)) {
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

export function createSecretSettings({ elements, onChange }) {
  const { list, nameInput, valueInput, domainsInput, error, saveButton, cancelButton } = elements;
  let entries = [];
  let unreadableEntries = [];
  let editingName = null;
  let editingDomains = null;
  let allSitesAcknowledged = false;

  function setError(message) {
    error.textContent = message;
    error.classList.toggle('hidden', !message);
  }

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
    const task = async () => {
      const stored = await chrome.storage.local.get(SECRET_VALUES_KEY);
      const raw = Array.isArray(stored[SECRET_VALUES_KEY]) ? stored[SECRET_VALUES_KEY] : [];
      const next = update(normalizeSecretValues(raw));
      if (!next) return false;
      const normalized = normalizeSecretValues(next);
      if (normalized.length !== next.length) throw new Error('secret_entry_rejected');
      const unreadable = raw.filter((entry) => normalizeSecretValues([entry]).length === 0);
      await chrome.storage.local.set({ [SECRET_VALUES_KEY]: [...normalized, ...unreadable] });
      unreadableEntries = unreadable;
      applyEntries(normalized);
      return true;
    };
    return navigator.locks.request('agy-secret-values', task);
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
    if (editingName === name) resetForm();
    try {
      await commit((latest) => latest.filter((entry) => entry.name !== name));
    } catch {
      setError(t('secret.deleteFailed'));
    }
  }

  function renderList() {
    list.replaceChildren();
    if (entries.length === 0 && unreadableEntries.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'shortcut-empty';
      empty.textContent = t('secret.empty');
      list.appendChild(empty);
      return;
    }
    for (const [index, entry] of unreadableEntries.entries()) {
      const row = document.createElement('li');
      row.className = 'shortcut';
      const label = document.createElement('span');
      label.textContent = `${t('secret.invalidStored')} ${typeof entry?.name === 'string' ? entry.name : ''}`;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn btn-secondary btn-sm';
      button.textContent = t('secret.delete');
      button.onclick = async () => {
        try {
          await navigator.locks.request('agy-secret-values', async () => {
            const stored = await chrome.storage.local.get(SECRET_VALUES_KEY);
            const raw = Array.isArray(stored[SECRET_VALUES_KEY]) ? stored[SECRET_VALUES_KEY] : [];
            const invalid = raw.filter((item) => normalizeSecretValues([item]).length === 0);
            if (JSON.stringify(invalid[index]) !== JSON.stringify(entry)) throw new Error('secret_entry_changed');
            const target = raw.indexOf(invalid[index]);
            raw.splice(target, 1);
            await chrome.storage.local.set({ [SECRET_VALUES_KEY]: raw });
            unreadableEntries = raw.filter((item) => normalizeSecretValues([item]).length === 0);
            applyEntries(normalizeSecretValues(raw));
          });
        } catch {
          setError(t('secret.deleteFailed'));
        }
      };
      row.append(label, button);
      list.appendChild(row);
    }
    for (const entry of entries) {
      const domains = Array.isArray(entry.domains) ? entry.domains : [];
      const row = document.createElement('li');
      row.className = 'shortcut';

      const main = document.createElement('div');
      main.className = 'shortcut-main';
      const head = document.createElement('div');
      head.className = 'shortcut-head';
      const placeholder = document.createElement('span');
      placeholder.className = 'shortcut-cmd';
      placeholder.textContent = `{{secret:${entry.name}}}`;
      const scope = document.createElement('span');
      scope.className = 'shortcut-title';
      scope.textContent = domains.length > 0 ? domains.join(', ') : t('secret.allSites');
      head.append(placeholder, scope);
      main.appendChild(head);

      const editButton = document.createElement('button');
      editButton.type = 'button';
      editButton.className = 'btn btn-secondary btn-sm';
      editButton.textContent = t('secret.edit');
      editButton.setAttribute('aria-label', t('secret.editLabel', { name: entry.name }));
      editButton.onclick = () => startEdit({ ...entry, domains });

      const deleteButton = document.createElement('button');
      deleteButton.type = 'button';
      deleteButton.className = 'btn btn-secondary btn-sm';
      deleteButton.textContent = t('secret.delete');
      deleteButton.setAttribute('aria-label', t('secret.deleteLabel', { name: entry.name }));
      deleteButton.onclick = () => handleDelete(entry.name);

      row.append(main, editButton, deleteButton);
      list.appendChild(row);
    }
  }

  async function load() {
    const stored = await chrome.storage.local.get(SECRET_VALUES_KEY);
    unreadableEntries = (Array.isArray(stored[SECRET_VALUES_KEY]) ? stored[SECRET_VALUES_KEY] : []).filter((entry) => normalizeSecretValues([entry]).length === 0);
    const next = normalizeSecretValues(stored[SECRET_VALUES_KEY] ?? []);
    syncEditingDomains(next.find((entry) => entry.name === editingName));
    applyEntries(next);
  }

  domainsInput.addEventListener('input', () => {
    allSitesAcknowledged = false;
  });
  saveButton.onclick = handleSave;
  cancelButton.onclick = resetForm;
  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area !== 'local' || !(SECRET_VALUES_KEY in changes)) return;
    const raw = changes[SECRET_VALUES_KEY].newValue;
    unreadableEntries = (Array.isArray(raw) ? raw : []).filter((entry) => normalizeSecretValues([entry]).length === 0);
    const next = normalizeSecretValues(raw ?? []);
    syncEditingDomains(next.find((entry) => entry.name === editingName));
    applyEntries(next);
  });
  resetForm();

  function refresh() {
    valueInput.placeholder = editingName === null ? '' : t('secret.keepPlaceholder');
    saveButton.textContent = t(editingName === null ? 'secret.save' : 'secret.saveEdit');
    renderList();
  }

  return { load, refresh };
}
