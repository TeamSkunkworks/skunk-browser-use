import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { findOpenDrawer, syncConfirmationPendingBanner } from '../extension/ui/drawer-focus.js';
import { createSidepanelState } from '../extension/ui/sidepanel-state.js';
import { createTurnRenderer } from '../extension/ui/turn-renderer.js';
import { messages } from '../extension/locales/panel.js';

const entrySource = readFileSync(new URL('../extension/sidepanel.js', import.meta.url), 'utf8');
const turnSource = readFileSync(new URL('../extension/ui/turn-renderer.js', import.meta.url), 'utf8');
const settingsSource = readFileSync(new URL('../extension/settings/settings-controller.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../extension/sidepanel.html', import.meta.url), 'utf8');
const css = ['tokens.css', 'chat.css', 'composer.css', 'settings.css', 'history.css']
  .map((name) => readFileSync(new URL(`../extension/styles/${name}`, import.meta.url), 'utf8'))
  .join('\n');
const historyViewSource = readFileSync(new URL('../extension/history/history-view.js', import.meta.url), 'utf8');

function functionBody(name, fileSource) {
  const match = fileSource.match(new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n  \\}`));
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
    contains: (target) => target === 'inside',
  };
}

test('열린 서랍을 찾아 계획·위험 카드 초기 포커스를 서랍 상태로 가른다', () => {
  const closed = fakeChild(false);
  const open = fakeChild(true);
  assert.equal(findOpenDrawer({ children: [closed] }), null);
  assert.equal(findOpenDrawer({ children: [closed, open] }), open);
  assert.equal(open.contains('inside'), true);
  assert.equal(open.contains('outside'), false);
});

test('대기 배너는 두 서랍 모두에 대기 문구와 카드 이동 버튼을 연결하고 결정하면 지운다', () => {
  const banners = [0, 1].map(() => ({
    root: { classList: fakeClassList(['hidden']) },
    text: { textContent: '' },
    button: { onclick: null },
  }));
  const onJump = () => {};

  syncConfirmationPendingBanner(banners, { text: '계획 승인 대기 중', onJump });
  for (const banner of banners) {
    assert.equal(banner.root.classList.contains('hidden'), false);
    assert.equal(banner.text.textContent, '계획 승인 대기 중');
    assert.equal(banner.button.onclick, onJump);
  }

  syncConfirmationPendingBanner(banners, null);
  for (const banner of banners) {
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
  const state = createSidepanelState();
  state.pendingConfirmation = { card, safeButton };
  const renderer = createTurnRenderer({
    state,
    dom: { settingsDrawer },
    services: {
      historyView: { isOpen: () => historyOpen, close: () => { historyOpen = false; } },
      stepShots: new Map(),
      turnsByLogs: new WeakMap(),
    },
    api: {
      closeSettingsDrawer: () => settingsDrawer.classList.add('hidden'),
    },
  });
  renderer.jumpToPendingConfirmation();
  assert.equal(ownerDocument.activeElement, safeButton);
});

test('대기 배너의 이동 버튼을 현재 확인 카드에 연결한다', () => {
  const renderBody = functionBody('renderConfirmationPendingBanner', turnSource);
  assert.match(renderBody, /t\(state\.pendingConfirmation\.textKey\)/);
  assert.match(renderBody, /onJump: jumpToPendingConfirmation/);
});

test('서랍을 열거나 닫을 때와 언어를 바꿀 때 배너 상태를 다시 맞춘다', () => {
  assert.match(functionBody('openSettingsDrawer', settingsSource), /renderConfirmationPendingBanner\(\);/);
  assert.match(functionBody('closeSettingsDrawer', settingsSource), /renderConfirmationPendingBanner\(\);/);
  assert.match(functionBody('renderLocale', settingsSource), /renderConfirmationPendingBanner\(\);/);
  assert.match(entrySource, /onDrawerToggle: \(\) => api\.renderConfirmationPendingBanner\(\),/);
  assert.equal(historyViewSource.match(/onDrawerToggle\(\);/g).length, 2);
});
