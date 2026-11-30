import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { copyWithFeedback } from '../extension/copy-feedback.js';
import { setLocale } from '../extension/i18n.js';
import { icon } from '../extension/ui-icons.js';

test('복사 피드백은 버튼별로 재클릭 시 타이머를 갱신하고 실패와 역순 완료를 처리한다', async () => {
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  let writeText = async () => {};
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: (text) => writeText(text) },
  });
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const makeButton = (size, label) => {
      const attributes = new Map([['aria-label', label]]);
      return {
        innerHTML: icon('copy', size),
        title: label,
        getAttribute: (name) => attributes.get(name) ?? null,
        setAttribute: (name, value) => attributes.set(name, value),
        getLabel: () => attributes.get('aria-label'),
      };
    };
    const first = makeButton(14, '코드 복사');
    const second = makeButton(16, '답변 복사');
    await copyWithFeedback(first, 'first', 14);
    await copyWithFeedback(second, 'second', 16);
    mock.timers.tick(800);
    await copyWithFeedback(first, 'again', 14);
    mock.timers.tick(400);
    assert.equal(first.innerHTML, icon('check', 14));
    assert.equal(second.innerHTML, icon('copy', 16));
    mock.timers.tick(800);
    assert.equal(first.innerHTML, icon('copy', 14));

    writeText = async () => { throw new Error('denied'); };
    await copyWithFeedback(first, 'failure', 14);
    assert.equal(first.innerHTML, icon('alert', 14));
    assert.equal(first.getLabel(), '코드 복사 실패');
    assert.equal(first.title, '코드 복사 실패');
    mock.timers.tick(1200);
    assert.equal(first.innerHTML, icon('copy', 14));
    assert.equal(first.getLabel(), '코드 복사');
    assert.equal(first.title, '코드 복사');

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
    assert.equal(first.getLabel(), '코드 복사 완료');
    assert.equal(first.title, '코드 복사 완료');
    mock.timers.tick(800);
    assert.equal(first.innerHTML, icon('check', 14));
    assert.equal(first.getLabel(), '코드 복사 완료');
    assert.equal(first.title, '코드 복사 완료');
    mock.timers.tick(400);
    assert.equal(first.innerHTML, icon('copy', 14));
    assert.equal(first.getLabel(), '코드 복사');
    assert.equal(first.title, '코드 복사');

    writeText = async () => {};
    const tableButtonHTML = `${icon('copy', 16)}<span>표 복사(TSV)</span>`;
    second.innerHTML = tableButtonHTML;
    await copyWithFeedback(second, 'table', 16);
    await copyWithFeedback(second, 'latest table', 16);
    mock.timers.tick(1200);
    assert.equal(second.innerHTML, tableButtonHTML);

    const localized = makeButton(14, '코드 복사');
    localized.setAttribute('data-i18n-aria-label', 'markdown.copyCode');
    localized.setAttribute('data-i18n-title', 'markdown.copyCode');
    let completeCopy;
    writeText = () => new Promise((resolve) => { completeCopy = resolve; });
    const copying = copyWithFeedback(localized, 'code', 14);
    setLocale('en');
    completeCopy();
    await copying;
    assert.equal(localized.getLabel(), 'Copy code done');
    assert.equal(localized.title, 'Copy code done');
    mock.timers.tick(1200);
    assert.equal(localized.getLabel(), 'Copy code');
    assert.equal(localized.title, 'Copy code');
  } finally {
    setLocale('ko');
    mock.timers.reset();
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
    else delete navigator.clipboard;
  }
});
