import { t } from '../shared/i18n.js';
import { subscribeStorageChanges } from '../shared/storage-hub.js';

export function createSettingsListStorage({ key, withLock, normalize = (value) => value, apply }) {
  const read = async () => (await chrome.storage.local.get(key))[key];

  function applyStored(raw) {
    apply(normalize(raw));
  }

  subscribeStorageChanges((changes, area) => {
    if (area === 'local' && key in changes) applyStored(changes[key].newValue);
  });

  return {
    async load() {
      applyStored(await read());
    },
    commit(update, afterWrite = apply) {
      return withLock(async () => {
        const next = update(normalize(await read()));
        if (!next) return false;
        const saved = normalize(next);
        await chrome.storage.local.set({ [key]: saved });
        afterWrite(saved);
        return true;
      });
    },
  };
}

export function settingsListError(error) {
  return (message) => {
    if (!error) return;
    error.textContent = message;
    error.classList.toggle('hidden', !message);
  };
}

export function settingsListButton(label, onClick, ariaLabel) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn btn-secondary btn-sm';
  button.textContent = label;
  if (ariaLabel) button.setAttribute('aria-label', ariaLabel);
  button.onclick = onClick;
  return button;
}

export function appendSettingsListRow(list, { title, detail, labelPrefix, labels, onEdit, onDelete }) {
  const row = document.createElement('li');
  row.className = 'shortcut';
  const main = document.createElement('div');
  main.className = 'shortcut-main';
  const head = document.createElement('div');
  head.className = 'shortcut-head';
  const titleEl = document.createElement('span');
  titleEl.className = 'shortcut-cmd';
  titleEl.textContent = title;
  const detailEl = document.createElement('span');
  detailEl.className = 'shortcut-title';
  detailEl.textContent = detail;
  head.append(titleEl, detailEl);
  main.appendChild(head);
  row.appendChild(main);
  if (onEdit) row.appendChild(settingsListButton(t(`${labelPrefix}.edit`), onEdit, t(`${labelPrefix}.editLabel`, labels)));
  row.appendChild(settingsListButton(t(`${labelPrefix}.delete`), onDelete, t(`${labelPrefix}.deleteLabel`, labels)));
  list.appendChild(row);
}

export function focusSettingsListAfterDelete(list, index, fallback) {
  const rows = list ? [...list.querySelectorAll('.shortcut')] : [];
  const targetRow = rows[Math.min(Math.max(index, 0), rows.length - 1)];
  const buttons = targetRow ? targetRow.querySelectorAll('button') : [];
  const target = buttons[buttons.length - 1] || fallback;
  target?.focus?.();
}

export function appendSettingsListEmpty(list, message) {
  const empty = document.createElement('li');
  empty.className = 'shortcut-empty';
  empty.textContent = message;
  list.appendChild(empty);
}
