import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { findOpenDrawer, focusFirstAvailable, syncConfirmationPendingBanner } from '../extension/ui/drawer-focus.js';
import { messages } from '../extension/locales/panel.js';

const source = readFileSync(new URL('../extension/sidepanel.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../extension/sidepanel.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../extension/sidepanel.css', import.meta.url), 'utf8');
const historyViewSource = readFileSync(new URL('../extension/history/history-view.js', import.meta.url), 'utf8');

function functionBody(name) {
  const match = source.match(new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`));
  assert.ok(match, `${name} missing`);
  return match[0];
}

function fakeClassList(initial = []) {
  const classes = new Set(initial);
  return {
    add: (name) => classes.add(name),
    remove: (name) => classes.delete(name),
    contains: (name) => classes.has(name),
  };
}

function fakeChild(open) {
  return {
    matches: (selector) => selector === '.settings:not(.hidden)' && open,
  };
}

function fakeBanner() {
  return {
    root: { classList: fakeClassList(['hidden']) },
    text: { textContent: '' },
    button: { onclick: null },
  };
}

test('열린 서랍을 찾아 계획·위험 카드 초기 포커스를 서랍 상태로 가른다', () => {
  assert.equal(findOpenDrawer({ children: [fakeChild(false), fakeChild(false)] }), null);
  assert.equal(findOpenDrawer(null), null);
  assert.equal(findOpenDrawer({}), null);
  const settings = fakeChild(true);
  assert.equal(findOpenDrawer({ children: [fakeChild(false), settings] }), settings);
  const history = fakeChild(true);
  assert.equal(findOpenDrawer({ children: [history, fakeChild(false)] }), history);
});

test('대기 배너는 두 서랍 모두에 대기 문구와 카드 이동 버튼을 연결하고 결정하면 지운다', () => {
  const settingsBanner = fakeBanner();
  const historyBanner = fakeBanner();
  let jumps = 0;
  syncConfirmationPendingBanner([settingsBanner, historyBanner], {
    text: '계획 승인 대기 중',
    onJump: () => { jumps += 1; },
  });
  for (const banner of [settingsBanner, historyBanner]) {
    assert.equal(banner.root.classList.contains('hidden'), false);
    assert.equal(banner.text.textContent, '계획 승인 대기 중');
    assert.equal(typeof banner.button.onclick, 'function');
    banner.button.onclick();
  }
  assert.equal(jumps, 2);

  syncConfirmationPendingBanner([settingsBanner, historyBanner], null);
  for (const banner of [settingsBanner, historyBanner]) {
    assert.equal(banner.root.classList.contains('hidden'), true);
    assert.equal(banner.text.textContent, '');
    assert.equal(banner.button.onclick, null);
  }
});

test('대기 배너는 숨김을 먼저 풀고 문구를 넣어 스크린 리더가 새로 읽는다', () => {
  const order = [];
  const classes = new Set(['hidden']);
  let textValue = '';
  const banner = {
    root: {
      classList: {
        add: (name) => classes.add(name),
        remove: (name) => { order.push('show'); classes.delete(name); },
        contains: (name) => classes.has(name),
      },
    },
    text: {
      get textContent() { return textValue; },
      set textContent(value) { order.push(value); textValue = value; },
    },
    button: { onclick: null },
  };
  syncConfirmationPendingBanner([banner], { text: '계획 승인 대기 중', onJump: () => {} });
  assert.deepEqual(order, ['show', '계획 승인 대기 중']);
  assert.equal(banner.text.textContent, '계획 승인 대기 중');
  assert.equal(banner.root.classList.contains('hidden'), false);
});

test('설정·기록 서랍 본문 앞 배너는 화면과 스크린 리더에 대기 사실을 알린다', () => {
  assert.equal(html.match(/data-confirmation-pending-banner/g).length, 2);
  assert.equal(html.match(/data-confirmation-pending-text/g).length, 2);
  assert.equal(html.match(/role="status" aria-live="polite" aria-atomic="true" data-confirmation-pending-text/g).length, 2);
  assert.equal(html.match(/data-confirmation-pending-jump/g).length, 2);
  assert.equal(html.match(/data-i18n="confirm\.jumpToCard"/g).length, 2);
  assert.match(css, /\.confirmation-pending-banner \{[\s\S]*?border: 1px solid var\(--warn-line\)/);
  assert.equal(messages.ko['confirm.jumpToCard'], '확인 카드로 이동');
  assert.equal(messages.en['confirm.jumpToCard'], 'Go to confirmation card');
});

test('계획 카드는 서랍이 열려 있으면 포커스를 빼앗지 않고 안전한 중지 버튼을 배너에 연결한다', () => {
  const body = functionBody('promptUserPlanConfirmation');
  assert.match(body, /const safeButton = card\.querySelector\('\[data-decision="stop"\]'\);/);
  assert.match(body, /const pending = \{ textKey: 'plan\.waiting', card, safeButton \};/);
  assert.match(body, /pendingConfirmation = pending;/);
  assert.match(body, /renderConfirmationPendingBanner\(\);/);
  assert.match(body, /if \(!findOpenDrawer\(settingsDrawer\.parentElement\)\) safeButton\?\.focus\(\);/);
  assert.match(body, /if \(pendingConfirmation === pending\) pendingConfirmation = null;/);
});

test('위험 카드는 서랍이 열려 있으면 포커스를 빼앗지 않고 건너뛰기 또는 중지 버튼을 배너에 연결한다', () => {
  const body = functionBody('promptUserRiskyConfirmation');
  assert.match(body, /const safeButton = card\.querySelector\('\[data-decision="skip"\]'\) \|\| card\.querySelector\('\[data-decision="stop"\]'\);/);
  assert.match(body, /const pending = \{ textKey: 'risk\.waiting', card, safeButton \};/);
  assert.match(body, /pendingConfirmation = pending;/);
  assert.match(body, /renderConfirmationPendingBanner\(\);/);
  assert.match(body, /if \(!findOpenDrawer\(settingsDrawer\.parentElement\)\) safeButton\?\.focus\(\);/);
  assert.match(body, /if \(pendingConfirmation === pending\) pendingConfirmation = null;/);
});

test('배너 버튼은 열린 서랍을 닫은 뒤 대기 카드와 안전한 버튼을 보여 준다', () => {
  const settingsDrawer = { classList: fakeClassList() };
  let historyOpen = true;
  let visible;
  const ownerDocument = {};
  const card = {
    scrollIntoView() {
      assert.ok(settingsDrawer.classList.contains('hidden'));
      assert.equal(historyOpen, false);
      visible = card;
    },
  };
  const safeButton = {
    isConnected: true,
    ownerDocument,
    scrollIntoView() {
      assert.equal(visible, card);
      visible = safeButton;
    },
    getClientRects: () => [1],
    focus({ preventScroll }) {
      assert.equal(preventScroll, true);
      assert.equal(visible, safeButton);
      ownerDocument.activeElement = safeButton;
    },
  };
  runInNewContext(`${functionBody('jumpToPendingConfirmation')}\njumpToPendingConfirmation();`, {
    pendingConfirmation: { card, safeButton },
    settingsDrawer,
    closeSettingsDrawer: () => settingsDrawer.classList.add('hidden'),
    historyView: { isOpen: () => historyOpen, close: () => { historyOpen = false; } },
    focusFirstAvailable,
  });
  assert.equal(ownerDocument.activeElement, safeButton);
});

test('대기 배너의 이동 버튼을 현재 확인 카드에 연결한다', () => {
  const renderBody = functionBody('renderConfirmationPendingBanner');
  assert.match(renderBody, /t\(pendingConfirmation\.textKey\)/);
  assert.match(renderBody, /onJump: jumpToPendingConfirmation/);
});

test('서랍을 열거나 닫을 때와 언어를 바꿀 때 배너 상태를 다시 맞춘다', () => {
  assert.match(functionBody('openSettingsDrawer'), /renderConfirmationPendingBanner\(\);/);
  assert.match(functionBody('closeSettingsDrawer'), /renderConfirmationPendingBanner\(\);/);
  assert.match(functionBody('renderLocale'), /renderConfirmationPendingBanner\(\);/);
  assert.match(source, /onDrawerToggle: \(\) => renderConfirmationPendingBanner\(\),/);
  assert.equal(historyViewSource.match(/onDrawerToggle\(\);/g).length, 2);
});
