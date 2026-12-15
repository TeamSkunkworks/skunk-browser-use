import { t } from '../shared/i18n.js';

export function bindHistoryLimitInput(input, storageKey, onSaved) {
  input.addEventListener('input', () => input.setCustomValidity(''));
  input.addEventListener('change', async () => {
    const { value } = input;
    const limit = Number(value);
    const max = Number(input.max);
    if (input.validity.badInput || (value !== '' && (!/^\d+$/.test(value) || limit < 1 || limit > max))) {
      input.setCustomValidity(t('settings.historyLimitInvalid', { max }));
      input.reportValidity();
      return;
    }
    input.setCustomValidity('');
    if (value === '') await chrome.storage.local.remove(storageKey);
    else await chrome.storage.local.set({ [storageKey]: limit });
    await onSaved();
  });
}
