import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { copyWithFeedback } from '../extension/copy-feedback.js';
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
    const first = { innerHTML: icon('copy', 14) };
    const second = { innerHTML: icon('copy', 16) };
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
    mock.timers.tick(1200);
    assert.equal(first.innerHTML, icon('copy', 14));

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
  } finally {
    mock.timers.reset();
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
    else delete navigator.clipboard;
  }
});
