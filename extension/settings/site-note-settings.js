import { t } from '../shared/i18n.js';
import {
  SITE_NOTES_KEY,
  SITE_NOTES_MAX_ENTRIES,
  SITE_NOTE_LIMIT,
  normalizeSiteHost,
  normalizeSiteNoteText,
  normalizeSiteNotes,
  withSiteNotesLock,
} from './site-notes.js';
import { appendSettingsListEmpty, appendSettingsListRow, createSettingsListStorage, focusSettingsListAfterDelete, settingsListError } from './settings-list.js';

export function createSiteNoteSettings({ elements, onChange }) {
  const { list, hostInput, noteInput, count, error, saveButton, cancelButton } = elements;
  let entries = [];
  let editingHost = null;
  const setError = settingsListError(error);
  const storage = createSettingsListStorage({
    key: SITE_NOTES_KEY,
    withLock: withSiteNotesLock,
    normalize: normalizeSiteNotes,
    apply: applyEntries,
  });

  function renderCount() {
    if (!count) return;
    const length = noteInput ? noteInput.value.length : 0;
    count.textContent = `${length}/${SITE_NOTE_LIMIT}`;
  }

  function applyEntries(next) {
    entries = next;
    onChange?.(entries);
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
      const saved = await storage.commit((latest) => {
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
    const index = entries.findIndex((entry) => entry.host === host);
    try {
      await storage.commit((latest) => latest.filter((entry) => entry.host !== host));
      if (editingHost === host) resetForm();
      focusSettingsListAfterDelete(list, index, hostInput);
    } catch {
      setError(t('siteNote.deleteFailed'));
    }
  }

  function renderList() {
    if (!list) return;
    list.textContent = '';
    if (entries.length === 0) {
      appendSettingsListEmpty(list, t('siteNote.empty'));
      return;
    }
    for (const entry of entries) {
      appendSettingsListRow(list, {
        title: entry.host,
        detail: entry.note,
        labelPrefix: 'siteNote',
        labels: { host: entry.host },
        onEdit: () => startEdit(entry),
        onDelete: () => handleDelete(entry.host),
      });
    }
  }

  noteInput?.addEventListener('input', renderCount);
  if (saveButton) saveButton.onclick = handleSave;
  if (cancelButton) cancelButton.onclick = resetForm;
  resetForm();

  function refresh() {
    if (saveButton) saveButton.textContent = t(editingHost === null ? 'siteNote.save' : 'siteNote.saveEdit');
    renderCount();
    renderList();
  }

  return { load: storage.load, refresh };
}
