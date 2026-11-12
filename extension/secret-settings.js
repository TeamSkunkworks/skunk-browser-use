import { SECRET_VALUE_MIN_LENGTH, isUsableSecretValue, normalizeSecretValues } from './secret-values.js';

export const SECRET_VALUES_KEY = 'secretValues';

const NAME_PATTERN = /^[^{}\r\n]{1,64}$/;
const HOST_PATTERN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
let sharedWriteChain = Promise.resolve();

export function parseSecretDomains(text) {
  const hosts = [];
  for (const raw of String(text ?? '').split(/[\s,]+/)) {
    if (!raw) continue;
    let host = raw.toLowerCase();
    if (/[^\x00-\x7f]/.test(host) && !/[\s/:?#@*]/.test(host)) {
      try {
        host = new URL(`https://${host}`).hostname;
      } catch (_) {}
    }
    if (!HOST_PATTERN.test(host)) {
      throw new Error(`도메인 "${raw}"은(는) 호스트 이름이 아니에요. 도메인만 적어 주세요 (예: example.com).`);
    }
    if (!hosts.includes(host)) hosts.push(host);
  }
  return hosts;
}

export async function loadSecretEntries() {
  const stored = await chrome.storage.local.get(SECRET_VALUES_KEY);
  return normalizeSecretValues(stored[SECRET_VALUES_KEY] ?? []);
}

export function createSecretSettings({ elements, onChange }) {
  const { list, nameInput, valueInput, domainsInput, error, saveButton, cancelButton } = elements;
  let entries = [];
  let editingName = null;
  let allSitesAcknowledged = false;

  function setError(message) {
    error.textContent = message;
    error.classList.toggle('hidden', !message);
  }

  function applyEntries(next) {
    entries = next;
    onChange(entries);
    renderList();
  }

  function resetForm() {
    editingName = null;
    allSitesAcknowledged = false;
    nameInput.value = '';
    valueInput.value = '';
    valueInput.placeholder = '';
    domainsInput.value = '';
    saveButton.textContent = '저장';
    cancelButton.classList.add('hidden');
    setError('');
  }

  function startEdit(entry) {
    editingName = entry.name;
    nameInput.value = entry.name;
    valueInput.value = '';
    valueInput.placeholder = '바꾸지 않으려면 비워 두세요';
    domainsInput.value = entry.domains.join(', ');
    saveButton.textContent = '수정 저장';
    cancelButton.classList.remove('hidden');
    setError('');
    nameInput.focus();
  }

  function commit(update) {
    const task = async () => {
      const latest = await loadSecretEntries();
      const next = update(latest);
      if (!next) return false;
      const normalized = normalizeSecretValues(next);
      await chrome.storage.local.set({ [SECRET_VALUES_KEY]: normalized });
      applyEntries(normalized);
      return true;
    };
    const locks = globalThis.navigator?.locks;
    if (typeof locks?.request === 'function') {
      return locks.request('agy-secret-values', task);
    }
    const run = sharedWriteChain.then(task, task);
    sharedWriteChain = run.then(() => {}, () => {});
    return run;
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
      setError('허용 도메인이 비어 있으면 페이지 지시에 속은 에이전트가 다른 사이트에도 이 값을 입력할 수 있어요. 도메인을 적거나, 모든 사이트를 허용하려면 저장을 한 번 더 눌러 주세요.');
      return;
    }
    if (!NAME_PATTERN.test(name)) {
      setError('이름은 중괄호와 줄바꿈 없이 1~64자로 적어 주세요.');
      return;
    }
    const savedEditingName = editingName;
    const typedValue = valueInput.value;
    if (typedValue && !isUsableSecretValue(typedValue)) {
      setError(`값은 공백을 제외하고 ${SECRET_VALUE_MIN_LENGTH}자 이상 적어 주세요.`);
      return;
    }
    try {
      const saved = await commit((latest) => {
        if (latest.some((entry) => entry.name === name && entry.name !== savedEditingName)) {
          setError('같은 이름의 비밀 값이 이미 있어요.');
          return null;
        }
        const current = savedEditingName ? latest.find((entry) => entry.name === savedEditingName) : null;
        if (!current && !typedValue) {
          setError('값을 입력해 주세요.');
          return null;
        }
        const record = { name, value: typedValue || current.value, domains };
        return current
          ? latest.map((entry) => (entry === current ? record : entry))
          : [...latest, record];
      });
      if (saved) resetForm();
    } catch (_) {
      setError('저장하지 못했어요. 다시 시도해 주세요.');
    }
  }

  async function handleDelete(name) {
    if (editingName === name) resetForm();
    try {
      await commit((latest) => latest.filter((entry) => entry.name !== name));
    } catch (_) {
      setError('삭제하지 못했어요. 다시 시도해 주세요.');
    }
  }

  function renderList() {
    list.replaceChildren();
    if (entries.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'shortcut-empty';
      empty.textContent = '저장된 비밀 값이 없습니다.';
      list.appendChild(empty);
      return;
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
      scope.textContent = domains.length > 0 ? domains.join(', ') : '모든 사이트';
      head.append(placeholder, scope);
      main.appendChild(head);

      const editButton = document.createElement('button');
      editButton.type = 'button';
      editButton.className = 'btn btn-secondary btn-sm';
      editButton.textContent = '수정';
      editButton.setAttribute('aria-label', `${entry.name} 수정`);
      editButton.onclick = () => startEdit({ ...entry, domains });

      const deleteButton = document.createElement('button');
      deleteButton.type = 'button';
      deleteButton.className = 'btn btn-secondary btn-sm';
      deleteButton.textContent = '삭제';
      deleteButton.setAttribute('aria-label', `${entry.name} 삭제`);
      deleteButton.onclick = () => handleDelete(entry.name);

      row.append(main, editButton, deleteButton);
      list.appendChild(row);
    }
  }

  async function load() {
    const stored = await chrome.storage.local.get(SECRET_VALUES_KEY);
    entries = normalizeSecretValues(stored[SECRET_VALUES_KEY] ?? []);
    onChange(entries);
    renderList();
  }

  domainsInput.addEventListener('input', () => {
    allSitesAcknowledged = false;
  });
  saveButton.onclick = handleSave;
  cancelButton.onclick = resetForm;
  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area !== 'local' || !(SECRET_VALUES_KEY in changes)) return;
    entries = normalizeSecretValues(changes[SECRET_VALUES_KEY].newValue ?? []);
    onChange(entries);
    renderList();
  });
  resetForm();

  return { load };
}
