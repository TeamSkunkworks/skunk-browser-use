import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getLocale, setLocale, t } from '../extension/shared/i18n.js';
import { createSidepanelState } from '../extension/ui/sidepanel-state.js';
import { createTurnRenderer } from '../extension/ui/turn-renderer.js';

function createClassList(initial = []) {
  const classes = new Set(initial);
  return {
    add: (name) => classes.add(name),
    remove: (name) => classes.delete(name),
    contains: (name) => classes.has(name),
    toggle: (name, force) => {
      if (force === undefined) {
        if (classes.has(name)) {
          classes.delete(name);
          return false;
        }
        classes.add(name);
        return true;
      }
      if (force) classes.add(name);
      else classes.delete(name);
      return force;
    },
  };
}

function createFakeElement(initialClasses = [], dataset = {}) {
  const listeners = new Map();
  const attributes = new Map();
  return {
    id: '',
    textContent: '',
    innerHTML: '',
    disabled: false,
    dataset,
    classList: createClassList(initialClasses),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    click() {
      for (const fn of listeners.get('click') || []) fn();
    },
    focus() {},
    scrollIntoView() {},
    setAttribute(name, value) {
      attributes.set(name, String(value));
    },
    removeAttribute(name) {
      attributes.delete(name);
    },
    replaceChildren(...children) {
      this.textContent = children.join('');
    },
    getAttribute(name) {
      return attributes.get(name) ?? null;
    },
  };
}

function createFakeCard() {
  const card = createFakeElement(['confirm-card']);
  const titleEl = createFakeElement(['confirm-card-title']);
  const metaEl = createFakeElement(['confirm-card-meta']);
  const targetEl = createFakeElement(['confirm-card-review-target']);
  const dataEl = createFakeElement(['confirm-card-review-data']);
  const copyButton = createFakeElement(['confirm-card-review-copy']);
  const copyStatusEl = createFakeElement(['confirm-card-review-status', 'hidden']);
  const statusEl = createFakeElement(['confirm-card-status', 'hidden']);
  const decisionButtons = {
    allow: createFakeElement([], { decision: 'allow' }),
    skip: createFakeElement([], { decision: 'skip' }),
    stop: createFakeElement([], { decision: 'stop' }),
  };

  card.querySelector = (selector) => {
    switch (selector) {
      case '.confirm-card-title': return titleEl;
      case '.confirm-card-meta': return metaEl;
      case '.confirm-card-review-target': return targetEl;
      case '.confirm-card-review-data': return dataEl;
      case '[data-copy-risk-review]': return copyButton;
      case '.confirm-card-review-status': return copyStatusEl;
      case '.confirm-card-status': return statusEl;
      case '[data-decision="allow"]': return decisionButtons.allow;
      case '[data-decision="skip"]': return decisionButtons.skip;
      case '[data-decision="stop"]': return decisionButtons.stop;
      default: return null;
    }
  };
  card.querySelectorAll = (selector) => (
    selector === 'button[data-decision]' ? Object.values(decisionButtons) : []
  );

  return {
    card,
    copyButton,
    copyStatusEl,
    statusEl,
    decisionButtons,
  };
}

function setupRenderer(context, clipboard) {
  const previousLocale = getLocale();
  const previousDocument = globalThis.document;
  const previousRaf = globalThis.requestAnimationFrame;
  const previousClipboard = Object.getOwnPropertyDescriptor(globalThis.navigator, 'clipboard');
  const cards = [];

  setLocale('ko');
  globalThis.requestAnimationFrame = () => 1;
  globalThis.document = {
    activeElement: null,
    body: {},
    createElement: () => {
      const fake = createFakeCard();
      cards.push(fake);
      return fake.card;
    },
    querySelectorAll: () => [],
  };
  Object.defineProperty(globalThis.navigator, 'clipboard', {
    configurable: true,
    value: clipboard,
  });

  context.after(() => {
    setLocale(previousLocale);
    globalThis.document = previousDocument;
    globalThis.requestAnimationFrame = previousRaf;
    if (previousClipboard) Object.defineProperty(globalThis.navigator, 'clipboard', previousClipboard);
    else delete globalThis.navigator.clipboard;
  });

  const state = createSidepanelState();
  state.secretVault = { redact: (value) => value };
  const renderer = createTurnRenderer({
    state,
    dom: {
      promptInput: { focus() {} },
      settingsDrawer: {
        classList: createClassList(['hidden']),
        parentElement: { querySelector: () => null },
      },
      messageStream: { appendChild() {} },
    },
    services: {
      stepShots: new Map(),
      turnsByLogs: new WeakMap(),
      historyView: { isOpen: () => false, close() {} },
    },
    api: {
      armInteractiveConfirmNotice: () => () => {},
      closeSettingsDrawer() {},
      scrollChatToBottom() {},
    },
  });

  return { renderer, cards };
}

for (const [decision, expectedLabelKey] of [
  ['allow', 'risk.allowed'],
  ['skip', 'risk.skipped'],
  ['stop', 'risk.stopped'],
]) {
  test(`위험 확인 카드 ${decision} 확정 후 가린 내용 복사는 결정 상태 문구를 덮어쓰지 않는다`, async (context) => {
    const copied = [];
    const { renderer, cards } = setupRenderer(context, {
      writeText: async (text) => { copied.push(text); },
    });

    const decisionPromise = renderer.promptUserRiskyConfirmation(
      {
        cardsContainer: { appendChild() {} },
        statusBadge: { textContent: '' },
        statusLive: { textContent: '' },
      },
      {
        kind: 'risky_action',
        action: 'javascript',
        actionLabel: '스크립트 실행',
        targetHost: 'example.com',
        reviewDetails: {
          targetSource: 'https://example.com',
          script: 'console.log("redacted")',
        },
      },
    );

    const { card, copyButton, copyStatusEl, statusEl, decisionButtons } = cards[0];
    decisionButtons[decision].click();
    assert.equal(await decisionPromise, decision);
    assert.equal(card.classList.contains('is-resolved'), true);
    assert.equal(statusEl.textContent, t(expectedLabelKey));
    assert.equal(statusEl.classList.contains('hidden'), false);
    assert.equal(copyStatusEl.classList.contains('hidden'), true);

    await copyButton.onclick();
    assert.equal(copied.length, 1);
    assert.match(copied[0], /console\.log\("redacted"\)/);
    assert.equal(statusEl.textContent, t(expectedLabelKey));
    assert.equal(copyStatusEl.textContent, t('risk.copied'));
    assert.equal(copyStatusEl.classList.contains('hidden'), false);

    const secondCopy = copyButton.onclick();
    assert.equal(copyStatusEl.textContent, '');
    await secondCopy;
    assert.equal(copied.length, 2);
    assert.equal(copyStatusEl.textContent, t('risk.copied'));
    assert.equal(statusEl.textContent, t(expectedLabelKey));
  });
}

for (const [failure, clipboard] of [
  ['복사 거부', { writeText: async () => { throw new Error('denied'); } }],
  ['클립보드 미지원', undefined],
]) {
  test(`위험 확인 카드 확정 후 ${failure} 시 결정 상태 문구는 유지되고 실패 문구만 별도 영역에 표시된다`, async (context) => {
    const { renderer, cards } = setupRenderer(context, clipboard);

    const decisionPromise = renderer.promptUserRiskyConfirmation(
      {
        cardsContainer: { appendChild() {} },
        statusBadge: { textContent: '' },
        statusLive: { textContent: '' },
      },
      {
        kind: 'risky_action',
        action: 'call_tool',
        actionLabel: '도구 호출',
        targetHost: 'example.com',
        reviewDetails: {
          targetSource: 'https://example.com',
          tool: 'demo_tool',
          hasArgs: true,
          args: { id: 1 },
        },
      },
    );

    const { copyButton, copyStatusEl, statusEl, decisionButtons } = cards[0];
    decisionButtons.allow.click();
    assert.equal(await decisionPromise, 'allow');
    assert.equal(statusEl.textContent, t('risk.allowed'));

    await copyButton.onclick();
    assert.equal(statusEl.textContent, t('risk.allowed'));
    assert.equal(copyStatusEl.textContent, t('risk.copyFailed'));
    assert.equal(copyStatusEl.classList.contains('hidden'), false);
  });
}
