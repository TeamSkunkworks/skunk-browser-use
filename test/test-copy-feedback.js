import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { copyWithFeedback } from '../extension/ui/copy-feedback.js';
import { setLocale } from '../extension/shared/i18n.js';
import { icon } from '../extension/ui/ui-icons.js';

test('복사 결과를 공용 상태 영역에 알리고 버튼 이름과 타이머를 유지한다', async () => {
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  let writeText = async () => {};
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: (text) => writeText(text) },
  });
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const announcements = [];
    const status = {
      textContent: '',
      replaceChildren(text) {
        this.textContent = text;
        announcements.push(text);
      },
    };
    const ownerDocument = { getElementById: (id) => id === 'copyStatus' ? status : null };
    const makeButton = (size, label, trailingHTML = '') => {
      let currentIcon = makeIcon(icon('copy', size));
      const attributes = new Map([['aria-label', label]]);
      function makeIcon(markup) {
        return {
          get outerHTML() { return markup; },
          set outerHTML(html) { currentIcon = makeIcon(html); },
          replaceWith(replacement) { currentIcon = replacement; },
        };
      }
      return {
        ownerDocument,
        title: label,
        getAttribute: (name) => attributes.get(name) ?? null,
        setAttribute: (name, value) => attributes.set(name, value),
        get firstElementChild() { return currentIcon; },
        get innerHTML() { return currentIcon.outerHTML + trailingHTML; },
      };
    };
    const first = makeButton(14, '코드 복사');
    const second = makeButton(16, '답변 복사');
    await copyWithFeedback(first, 'first', 14);
    assert.equal(status.textContent, '복사 완료');
    await copyWithFeedback(second, 'second', 16);
    mock.timers.tick(800);
    await copyWithFeedback(first, 'again', 14);
    assert.deepEqual(announcements, ['복사 완료', '복사 완료', '복사 완료']);
    mock.timers.tick(400);
    assert.equal(first.innerHTML, icon('check', 14));
    assert.equal(second.innerHTML, icon('copy', 16));
    mock.timers.tick(800);
    assert.equal(first.innerHTML, icon('copy', 14));

    writeText = async () => { throw new Error('denied'); };
    await copyWithFeedback(first, 'failure', 14);
    assert.equal(first.innerHTML, icon('alert', 14));
    assert.equal(status.textContent, '복사 실패');
    assert.equal(first.getAttribute('aria-label'), '코드 복사');
    assert.equal(first.title, '코드 복사');
    mock.timers.tick(1200);
    assert.equal(first.innerHTML, icon('copy', 14));
    assert.equal(first.getAttribute('aria-label'), '코드 복사');
    assert.equal(first.title, '코드 복사');
    assert.equal(status.textContent, '복사 실패');

    const pending = [];
    writeText = () => new Promise((resolve, reject) => pending.push({ resolve, reject }));
    const oldCopy = copyWithFeedback(first, 'old', 14);
    const newCopy = copyWithFeedback(first, 'new', 14);
    pending[1].resolve();
    await newCopy;
    mock.timers.tick(800);
    pending[0].reject(new Error('stale failure'));
    await oldCopy;
    assert.equal(first.innerHTML, icon('check', 14));
    assert.equal(status.textContent, '복사 완료');
    mock.timers.tick(400);
    assert.equal(first.innerHTML, icon('copy', 14));

    writeText = async () => {};
    await copyWithFeedback(first, 'before pending copy', 14);
    writeText = () => new Promise((resolve, reject) => pending.push({ resolve, reject }));
    const delayed = copyWithFeedback(first, 'pending copy', 14);
    mock.timers.tick(1200);
    assert.equal(first.innerHTML, icon('copy', 14));
    pending[2].resolve();
    await delayed;
    assert.equal(first.innerHTML, icon('check', 14));
    mock.timers.tick(1200);
    assert.equal(first.innerHTML, icon('copy', 14));

    writeText = async () => {};
    await copyWithFeedback(first, 'triple click first', 14);
    assert.equal(first.innerHTML, icon('check', 14));
    mock.timers.tick(200);
    const racePending = [];
    writeText = () => new Promise((resolve, reject) => racePending.push({ resolve, reject }));
    const middleCopy = copyWithFeedback(first, 'triple click middle', 14);
    const lastCopy = copyWithFeedback(first, 'triple click last', 14);
    mock.timers.tick(200);
    racePending[0].resolve();
    await middleCopy;
    racePending[1].resolve();
    await lastCopy;
    assert.equal(first.innerHTML, icon('check', 14));
    assert.equal(status.textContent, '복사 완료');
    mock.timers.tick(800);
    assert.equal(first.innerHTML, icon('check', 14));
    assert.equal(first.getAttribute('aria-label'), '코드 복사');
    assert.equal(first.title, '코드 복사');
    mock.timers.tick(400);
    assert.equal(first.innerHTML, icon('copy', 14));
    assert.equal(first.getAttribute('aria-label'), '코드 복사');
    assert.equal(first.title, '코드 복사');

    writeText = async () => {};
    const table = makeButton(16, '표 복사(TSV)', '<span>표 복사(TSV)</span>');
    await copyWithFeedback(table, 'table', 16);
    await copyWithFeedback(table, 'latest table', 16);
    assert.equal(table.innerHTML, `${icon('check', 16)}<span>표 복사(TSV)</span>`);
    mock.timers.tick(1200);
    assert.equal(table.innerHTML, `${icon('copy', 16)}<span>표 복사(TSV)</span>`);

    const localized = makeButton(14, '코드 복사');
    let completeCopy;
    writeText = () => new Promise((resolve) => { completeCopy = resolve; });
    const copying = copyWithFeedback(localized, 'code', 14);
    setLocale('en');
    localized.setAttribute('aria-label', 'Copy code');
    localized.title = 'Copy code';
    completeCopy();
    await copying;
    assert.equal(status.textContent, 'Copied');
    mock.timers.tick(1200);
    assert.equal(localized.getAttribute('aria-label'), 'Copy code');
    assert.equal(localized.title, 'Copy code');
  } finally {
    setLocale('ko');
    mock.timers.reset();
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
    else delete navigator.clipboard;
  }
});
