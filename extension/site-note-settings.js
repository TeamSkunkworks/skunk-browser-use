import { t } from './i18n.js';
import {
  SITE_NOTES_KEY,
  SITE_NOTES_MAX_ENTRIES,
  SITE_NOTE_LIMIT,
  normalizeSiteHost,
  normalizeSiteNoteText,
  normalizeSiteNotes,
} from './site-notes.js';

export function createSiteNoteSettings({ elements, onChange = () => {} }) {
  const { list, hostInput, noteInput, count, error, saveButton, cancelButton } = elements;
  let entries = [];
  let editingHost = null;

  function setError(message) {
    if (!error) return;
    error.textContent = message;
    error.classList.toggle('hidden', !message);
  }

  function renderCount() {
    if (!count) return;
    const length = noteInput ? noteInput.value.length : 0;
    count.textContent = `${length}/${SITE_NOTE_LIMIT}`;
  }

  function applyEntries(next) {
    entries = next;
    onChange(entries);
    renderList();
  }

  function resetForm() {
    editingHost = null;
    if (hostInput) hostInput.value = '';
    if (noteInput) noteInput.value = '';
    if (saveButton) saveButton.textContent = t('siteNote.save');
    if (cancelButton) cancelButton.classList.add('hidden');
    setError('');
    renderCount();
  }

  function startEdit(entry) {
    editingHost = entry.host;
    if (hostInput) hostInput.value = entry.host;
    if (noteInput) noteInput.value = entry.note;
    if (saveButton) saveButton.textContent = t('siteNote.saveEdit');
    if (cancelButton) cancelButton.classList.remove('hidden');
    setError('');
    renderCount();
    hostInput?.focus();
  }

  async function commit(update) {
    const task = async () => {
      const stored = await chrome.storage.local.get(SITE_NOTES_KEY);
      const current = normalizeSiteNotes(stored[SITE_NOTES_KEY] ?? []);
      const next = update(current);
      if (!next) return false;
      const normalized = normalizeSiteNotes(next);
      await chrome.storage.local.set({ [SITE_NOTES_KEY]: normalized });
      applyEntries(normalized);
      return true;
    };
    if (navigator.locks?.request) {
      return navigator.locks.request('agy-site-notes', task);
    }
    return task();
  }

  async function handleSave() {
    setError('');
    const host = normalizeSiteHost(hostInput?.value);
    if (!host) {
      setError(t('siteNote.invalidHost'));
      return;
    }
    const note = normalizeSiteNoteText(noteInput?.value);
    if (!note) {
      setError(t('siteNote.emptyNote'));
      return;
    }
    const savedEditingHost = editingHost;
    try {
      const saved = await commit((latest) => {
        if (latest.some((entry) => entry.host === host && entry.host !== savedEditingHost)) {
          setError(t('siteNote.duplicateHost'));
          return null;
        }
        const filtered = savedEditingHost ? latest.filter((entry) => entry.host !== savedEditingHost) : [...latest];
        if (filtered.length >= SITE_NOTES_MAX_ENTRIES) {
          setError(t('siteNote.limitReached', { max: SITE_NOTES_MAX_ENTRIES }));
          return null;
        }
        filtered.push({ host, note, updatedAt: Date.now() });
        return filtered;
      });
      if (saved) resetForm();
    } catch {
      setError(t('siteNote.saveFailed'));
    }
  }

  async function handleDelete(host) {
    setError('');
    try {
      await commit((latest) => latest.filter((entry) => entry.host !== host));
      if (editingHost === host) resetForm();
    } catch {
      setError(t('siteNote.deleteFailed'));
    }
  }

  function renderList() {
    if (!list) return;
    list.textContent = '';
    for (const entry of entries) {
      const row = document.createElement('li');
      row.className = 'shortcut';

      const main = document.createElement('div');
      main.className = 'shortcut-main';
      const head = document.createElement('div');
      head.className = 'shortcut-head';
      const hostEl = document.createElement('span');
      hostEl.className = 'shortcut-cmd';
      hostEl.textContent = entry.host;
      const previewEl = document.createElement('span');
      previewEl.className = 'shortcut-title';
      previewEl.textContent = entry.note;
      head.append(hostEl, previewEl);
      main.appendChild(head);

      const editButton = document.createElement('button');
      editButton.type = 'button';
      editButton.className = 'btn btn-secondary btn-sm';
      editButton.textContent = t('siteNote.edit');
      editButton.setAttribute('aria-label', t('siteNote.editLabel', { host: entry.host }));
      editButton.onclick = () => startEdit(entry);

      const deleteButton = document.createElement('button');
      deleteButton.type = 'button';
      deleteButton.className = 'btn btn-secondary btn-sm';
      deleteButton.textContent = t('siteNote.delete');
      deleteButton.setAttribute('aria-label', t('siteNote.deleteLabel', { host: entry.host }));
      deleteButton.onclick = () => handleDelete(entry.host);

      row.append(main, editButton, deleteButton);
      list.appendChild(row);
    }
  }

  async function load() {
    const stored = await chrome.storage.local.get(SITE_NOTES_KEY);
    entries = normalizeSiteNotes(stored[SITE_NOTES_KEY] ?? []);
    onChange(entries);
    renderList();
  }

  noteInput?.addEventListener('input', renderCount);
  if (saveButton) saveButton.onclick = handleSave;
  if (cancelButton) cancelButton.onclick = resetForm;
  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area !== 'local' || !(SITE_NOTES_KEY in changes)) return;
    entries = normalizeSiteNotes(changes[SITE_NOTES_KEY].newValue ?? []);
    onChange(entries);
    renderList();
  });
  resetForm();

  function refresh() {
    if (saveButton) saveButton.textContent = t(editingHost === null ? 'siteNote.save' : 'siteNote.saveEdit');
    renderCount();
    renderList();
  }

  return { load, refresh };
}
