import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  classifyRiskyAction,
  createRiskyState,
  crossOriginDestinationUrls,
  isActivationKeyPress,
  isSamePointTarget,
  markRiskyAllowed,
  normalizeAllowedHosts,
  originKeyOf,
  parseAllowedHosts,
} from '../extension/agent/risky-actions.js';
import { AgentLoop, normalizeUrl } from '../extension/agent/loop/agent-loop.js';
import { clickNameSkeletons, latinSkeletons, mixesLatinWithCyrillicOrGreek } from '../extension/shared/confusables.js';

test('parseAllowedHosts splits, lowercases, punycodes, and rejects non-hostnames', () => {
  assert.deepEqual(parseAllowedHosts('Example.COM, shop.test localhost'), ['example.com', 'shop.test', 'localhost']);
  assert.deepEqual(parseAllowedHosts('한국.kr'), ['xn--3e0b707e.kr']);
  assert.deepEqual(parseAllowedHosts('Example.COM., example.com 한국.kr.'), ['example.com', 'xn--3e0b707e.kr']);
  assert.throws(() => parseAllowedHosts('example.com..'), /호스트/);
  assert.deepEqual(parseAllowedHosts(''), []);
  assert.throws(() => parseAllowedHosts('https://example.com'), /호스트/);
  assert.throws(() => parseAllowedHosts('*.example.com'), /호스트/);
  assert.throws(() => parseAllowedHosts('example.com/path'), /호스트/);
});

test('normalizeAllowedHosts drops malformed values instead of widening', () => {
  assert.deepEqual(normalizeAllowedHosts(['Good.COM', '*.bad.com', 'https://bad.com', 'ok.test']), ['good.com', 'ok.test']);
});

test('new origin check confirms once when allowedHosts is empty and never auto-allows subdomains', () => {
  const state = createRiskyState({ allowedHosts: [], initialUrl: 'https://shop.example.com/cart' });

  assert.equal(
    classifyRiskyAction({
      action: { action: 'navigate', url: 'https://shop.example.com/checkout' },
      currentUrl: 'https://shop.example.com/cart',
      state,
      normalizeUrl,
    }),
    null,
  );

  const crossOrigin = classifyRiskyAction({
    action: { action: 'navigate', url: 'https://pay.example.com/start' },
    currentUrl: 'https://shop.example.com/cart',
    state,
    normalizeUrl,
  });
  assert.equal(crossOrigin?.kind, 'new_origin');
  assert.equal(crossOrigin?.targetHost, 'pay.example.com');

  markRiskyAllowed(state, crossOrigin);

  assert.equal(
    classifyRiskyAction({
      action: { action: 'new_tab', url: 'https://pay.example.com/confirm' },
      currentUrl: 'https://shop.example.com/cart',
      state,
      normalizeUrl,
    }),
    null,
  );

  const subdomain = classifyRiskyAction({
    action: { action: 'navigate', url: 'https://sub.pay.example.com/' },
    currentUrl: 'https://pay.example.com/confirm',
    state,
    normalizeUrl,
  });
  assert.equal(subdomain?.kind, 'new_origin');
  assert.equal(subdomain?.targetHost, 'sub.pay.example.com');
});

test('explicit allowedHosts allows only exact hostnames and ignores subdomains', () => {
  const state = createRiskyState({ allowedHosts: ['example.com'], initialUrl: 'https://start.test/' });

  assert.equal(
    classifyRiskyAction({
      action: { action: 'navigate', url: 'https://example.com/items' },
      currentUrl: 'https://start.test/',
      state,
      normalizeUrl,
    }),
    null,
  );

  const sub = classifyRiskyAction({
    action: { action: 'new_tab', url: 'https://www.example.com/' },
    currentUrl: 'https://example.com/items',
    state,
    normalizeUrl,
  });
  assert.equal(sub?.kind, 'new_origin');
  assert.equal(sub?.targetHost, 'www.example.com');
});

test('per-run allowed hosts match only the exact observed hostname with or without a trailing dot', () => {
  const currentUrl = 'https://start.test/';
  for (const allowedHost of ['example.com', 'example.com.']) {
    const state = createRiskyState({ allowedHosts: [allowedHost], initialUrl: currentUrl });
    const observe = (host) => classifyRiskyAction({
      action: { action: 'observe_origin', url: `https://${host}/items` }, currentUrl, state,
    });
    for (const suffix of ['', '.']) {
      assert.equal(observe(`example.com${suffix}`), null);
      assert.equal(observe(`www.example.com${suffix}`)?.kind, 'new_origin');
    }
  }
});

test('isPayment and isIdentity inputs trigger confirmation while password and normal inputs do not', () => {
  const state = createRiskyState();
  const payment = classifyRiskyAction({
    action: { action: 'type', ref: 1, text: '4111' },
    targetElement: { ref: 1, tag: 'input', text: '카드 번호', flags: { isPayment: true, isIdentity: false, isPassword: false } },
    currentUrl: 'https://pay.example.com/',
    state,
    normalizeUrl,
  });
  assert.equal(payment?.kind, 'payment_input');
  assert.equal(payment?.targetHost, 'pay.example.com');

  const identity = classifyRiskyAction({
    action: { action: 'form_input', ref: 2, text: '900101-1234567' },
    targetElement: { ref: 2, tag: 'input', text: '주민등록번호', flags: { isPayment: false, isIdentity: true, isPassword: false } },
    currentUrl: 'https://auth.example.com/',
    state,
    normalizeUrl,
  });
  assert.equal(identity?.kind, 'identity_input');

  assert.equal(
    classifyRiskyAction({
      action: { action: 'type', ref: 3, text: 'pw' },
      targetElement: { ref: 3, tag: 'input', type: 'password', flags: { isPayment: false, isIdentity: false, isPassword: true } },
      currentUrl: 'https://auth.example.com/',
      state,
      normalizeUrl,
    }),
    null,
  );
});

test('clicks matching 결제·삭제·발송 and uploads trigger confirmation', () => {
  const state = createRiskyState();
  for (const label of ['지금 결제하기', '계정 삭제', '메일 발송', '메시지 전송', '구매하기', '주문 확정', '송금', '이체', '환불 요청', '해지', '탈퇴', '지불하기', '납부하기', '출금', '충전', '입금', '지우기', '휴지통 비우기', '폐기', 'Move to trash', 'Terminate account', 'Pay Now', 'Buy Now', 'Place order', 'Delete Account', 'Send Email', 'Transfer funds', 'Refund request', 'Unsubscribe', 'Remove item', 'deleteAccount', 'checkoutBtn', 'btnDelete', 'PayPal', 'Payments', 'Deleted', 'Resend invoice']) {
    const res = classifyRiskyAction({
      action: { action: 'click', ref: 1 },
      targetElement: { ref: 1, tag: 'button', text: label },
      currentUrl: 'https://app.example.com/',
      state,
      normalizeUrl,
    });
    assert.equal(res?.kind, 'risky_click', `expected risky click for ${label}`);
  }

  for (const label of ['검색', '제출', 'Display Settings', 'Descending', 'Repayment', 'Payroll', 'Paywall', 'Sender', 'Sent items', 'Ordered list']) {
    assert.equal(
      classifyRiskyAction({
        action: { action: 'click', ref: 1 },
        targetElement: { ref: 1, tag: 'button', text: label },
        currentUrl: 'https://app.example.com/',
        state,
        normalizeUrl,
      }),
      null,
      `did not expect risky click for ${label}`,
    );
  }

  const upload = classifyRiskyAction({
    action: { action: 'upload', ref: 4, path: '/tmp/doc.pdf' },
    currentUrl: 'https://app.example.com/',
    state,
    normalizeUrl,
  });
  assert.equal(upload?.kind, 'upload');
  assert.equal(upload?.targetHost, 'app.example.com');
});

test('close_tab triggers only for pre-existing tabs, and shell/write_file never trigger', () => {
  const state = createRiskyState();
  const preExistingTabIds = new Set([10, 11]);
  const openedTabIds = new Set([20]);

  const closingExisting = classifyRiskyAction({
    action: { action: 'close_tab', tabId: 10 },
    currentUrl: 'https://app.example.com/',
    state,
    preExistingTabIds,
    openedTabIds,
    targetTabId: 10,
    closingTab: { id: 10, url: 'https://bank.example.com/', title: 'Bank' },
    normalizeUrl,
  });
  assert.equal(closingExisting?.kind, 'close_tab');
  assert.equal(closingExisting?.targetHost, 'bank.example.com');

  assert.equal(
    classifyRiskyAction({
      action: { action: 'close_tab', tabId: 20 },
      currentUrl: 'https://app.example.com/',
      state,
      preExistingTabIds,
      openedTabIds,
      targetTabId: 20,
      closingTab: { id: 20, url: 'https://app.example.com/', title: 'Opened' },
      normalizeUrl,
    }),
    null,
  );

  for (const localAction of ['shell', 'write_file']) {
    assert.equal(
      classifyRiskyAction({
        action: { action: localAction, command: 'rm -rf /tmp/x', path: '/tmp/x' },
        currentUrl: 'https://app.example.com/',
        state,
        preExistingTabIds,
        openedTabIds,
        normalizeUrl,
      }),
      null,
    );
  }

  assert.notEqual(originKeyOf('about:blank'), originKeyOf('file:///tmp/a.html'));
});

test('coordinate clicks fail closed when uninspected and classify inspected elements', () => {
  const state = createRiskyState({ allowedHosts: ['allowed.example.com'] });
  const uninspected = classifyRiskyAction({
    action: { action: 'click_at', x: 50, y: 80 },
    inspectedElement: null,
    currentUrl: 'https://app.example.com/',
    state,
    normalizeUrl,
  });
  assert.equal(uninspected?.kind, 'unverified_click');
  assert.equal(uninspected?.targetHost, 'app.example.com');

  assert.equal(
    classifyRiskyAction({
      action: { action: 'click', x: 50, y: 80 },
      inspectedElement: { tag: 'button', text: '더보기', href: '' },
      currentUrl: 'https://app.example.com/',
      state,
      normalizeUrl,
    }),
    null,
  );

  const riskyInspected = classifyRiskyAction({
    action: { action: 'click_at', x: 50, y: 80 },
    inspectedElement: { tag: 'button', text: '결제하기', href: '' },
    currentUrl: 'https://app.example.com/',
    state,
    normalizeUrl,
  });
  assert.equal(riskyInspected?.kind, 'risky_click');
});

test('nameless clicks require confirmation through ref and coordinate paths', () => {
  const currentUrl = 'https://app.example.com/';
  const state = createRiskyState();
  const nameless = classifyRiskyAction({
    action: { action: 'click', ref: 7 },
    targetElement: { ref: 7, tag: 'button', text: '', ariaLabel: '', href: '', flags: {} },
    currentUrl,
    state,
    normalizeUrl,
  });
  assert.equal(nameless?.kind, 'unverified_click');
  assert.equal(nameless?.detail, 'ref 7');
  const inspected = classifyRiskyAction({
    action: { action: 'click_at', x: 9, y: 4 },
    inspectedElement: { tag: 'div', text: '', ariaLabel: '', href: '' },
    currentUrl,
    state,
    normalizeUrl,
  });
  assert.equal(inspected?.kind, 'unverified_click');
  assert.equal(inspected?.detail, '9, 4');
});

test('risky click names cover withdrawal, deactivation, revocation, erasure and cancellation', () => {
  const currentUrl = 'https://app.example.com/';
  const state = createRiskyState();
  for (const ariaLabel of ['Withdraw funds', 'Deactivate account', 'Revoke access', 'Close my account', 'Empty trash', 'Erase data', 'Cancel subscription', '구독 취소', '계정 비활성화']) {
    const result = classifyRiskyAction({ action: { action: 'click', ref: 2 }, targetElement: { ref: 2, tag: 'button', ariaLabel, flags: {} }, currentUrl, state, normalizeUrl });
    assert.equal(result?.kind, 'risky_click', ariaLabel);
  }
  for (const ariaLabel of ['Cancel', 'Account settings', '더보기']) {
    const result = classifyRiskyAction({ action: { action: 'click', ref: 2 }, targetElement: { ref: 2, tag: 'button', ariaLabel, flags: {} }, currentUrl, state, normalizeUrl });
    assert.equal(result, null, ariaLabel);
  }
});

test('risky click names match through full-width letters, zero-width characters and NBSP', () => {
  const currentUrl = 'https://app.example.com/';
  const state = createRiskyState();
  for (const ariaLabel of ['Ｄｅｌｅｔｅ', 'Del​ete', 'De‍lete', 'Ｒｅｍｏｖｅ', 'Pay now', 'Ｃｈｅｃｋｏｕｔ', '삭​제', '﻿결제']) {
    const result = classifyRiskyAction({ action: { action: 'click', ref: 2 }, targetElement: { ref: 2, tag: 'button', ariaLabel, flags: {} }, currentUrl, state, normalizeUrl });
    assert.equal(result?.kind, 'risky_click', JSON.stringify(ariaLabel));
  }
});

test('risky click names match Cyrillic or Greek lookalikes and accented Latin keywords', () => {
  const currentUrl = 'https://app.example.com/';
  const state = createRiskyState();
  for (const ariaLabel of ['P\u0430y now', 'D\u0435lete', 'B\u0443y now', 'S\u0435nd', '\u0420\u0430y', '\u03A1ay', 'Pa\u0308y', 'P\u03B1y now', 'C\u04BBeckout', 'Chec\u043Aout', 'P\u0251y now', 'Unsubscr\u0131be', '\u0423nsubscribe']) {
    const result = classifyRiskyAction({ action: { action: 'click', ref: 2 }, targetElement: { ref: 2, tag: 'button', ariaLabel, flags: {} }, currentUrl, state, normalizeUrl });
    assert.equal(result?.kind, 'risky_click', JSON.stringify(ariaLabel));
  }
  for (const ariaLabel of ['Отмена', 'Καλά', 'Купить', 'Удалить']) {
    const result = classifyRiskyAction({ action: { action: 'click', ref: 2 }, targetElement: { ref: 2, tag: 'button', ariaLabel, flags: {} }, currentUrl, state, normalizeUrl });
    assert.equal(result, null, ariaLabel);
  }
});

test('ordinary Latin and Greek mixtures such as 5μm and Ωmega are risky clicks', () => {
  const currentUrl = 'https://app.example.com/';
  const state = createRiskyState();
  for (const ariaLabel of ['5\u03BCm', '\u03A9mega']) {
    const result = classifyRiskyAction({ action: { action: 'click', ref: 2 }, targetElement: { ref: 2, tag: 'button', ariaLabel, flags: {} }, currentUrl, state, normalizeUrl });
    assert.equal(result?.kind, 'risky_click', JSON.stringify(ariaLabel));
  }
});

test('cyrillic capital У spells checkout only on the alternate skeleton', () => {
  const ariaLabel = '\u0421\u041D\u0415\u0421\u041A\u041E\u0423\u0422';
  assert.equal(mixesLatinWithCyrillicOrGreek(ariaLabel), false);
  assert.deepEqual(latinSkeletons(ariaLabel).map(({ skeleton }) => skeleton), ['CHECKOYT', 'CHECKOUT']);
  const result = classifyRiskyAction({
    action: { action: 'click', ref: 2 },
    targetElement: { ref: 2, tag: 'button', ariaLabel, flags: {} },
    currentUrl: 'https://app.example.com/',
    state: createRiskyState(),
    normalizeUrl,
  });
  assert.equal(result?.kind, 'risky_click', JSON.stringify(ariaLabel));
});

test('all-cyrillic buy is risky when у is read as both y and u', () => {
  assert.equal(clickNameSkeletons('\u0412\u0443\u0443').includes('Buy'), true);
  assert.equal(clickNameSkeletons('\u0392\u0443\u0443').includes('Buy'), true);
  assert.equal(clickNameSkeletons('\u0412\u0423\u0423').includes('BUY'), true);
  assert.equal(clickNameSkeletons('\u0412\u0443\u0443 now').includes('Buy now'), true);
  for (const ariaLabel of ['\u0412\u0443\u0443', '\u0412\u0443\u0443 now', '\u0392\u0443\u0443', '\u0412\u0423\u0423']) {
    assert.equal(mixesLatinWithCyrillicOrGreek(ariaLabel), false, JSON.stringify(ariaLabel));
    const result = classifyRiskyAction({
      action: { action: 'click', ref: 2 },
      targetElement: { ref: 2, tag: 'button', ariaLabel, flags: {} },
      currentUrl: 'https://app.example.com/',
      state: createRiskyState(),
      normalizeUrl,
    });
    assert.equal(result?.kind, 'risky_click', JSON.stringify(ariaLabel));
  }
});

test('clickNameSkeletons combines ambiguous у across words in one phrase', () => {
  const source = 'close \u0443\u043e\u0443r \u0430\u0441\u0441\u043e\u0443nt';
  assert.equal(clickNameSkeletons(source).includes('close your account'), true);
  assert.equal(clickNameSkeletons(source).includes('close yoyr accoynt'), true);
  assert.equal(clickNameSkeletons(source).includes('close uour account'), true);
});

test('mixesLatinWithCyrillicOrGreek detects mixed scripts split by combining marks or invisible characters', () => {
  for (const text of ['C\u0323\u043e\u0323nfirm', 'P\u0308\u03B1y', 'C\u200B\u043enfirm', 'D\u034F\u0435lete', 'P\uFE0F\u03B1y']) {
    assert.equal(mixesLatinWithCyrillicOrGreek(text), true, JSON.stringify(text));
    const result = classifyRiskyAction({
      action: { action: 'click', ref: 2 },
      targetElement: { ref: 2, tag: 'button', ariaLabel: text, flags: {} },
      currentUrl: 'https://app.example.com/',
      state: createRiskyState(),
      normalizeUrl,
    });
    assert.equal(result?.kind, 'risky_click', JSON.stringify(text));
  }
  for (const text of ['C\u0323onfirm', '\u0421\u0323\u041D\u0415\u0421\u041A\u041E\u0423\u0422', 'Confirm \u043e\u0323\u043a']) {
    assert.equal(mixesLatinWithCyrillicOrGreek(text), false, JSON.stringify(text));
  }
});

test('cross-origin link clicks, javascript, and history back/forward trigger confirmation', () => {
  const state = createRiskyState({ allowedHosts: ['allowed.example.com'] });

  assert.equal(
    classifyRiskyAction({
      action: { action: 'click', ref: 1 },
      targetElement: { ref: 1, tag: 'a', text: '상품', href: '/items/1', resolvedHref: 'https://app.example.com/items/1' },
      currentUrl: 'https://app.example.com/',
      state,
      normalizeUrl,
    }),
    null,
  );

  assert.equal(
    classifyRiskyAction({
      action: { action: 'click', ref: 1 },
      targetElement: { ref: 1, tag: 'a', text: '허용 링크', href: 'https://allowed.example.com/home', resolvedHref: 'https://allowed.example.com/home' },
      currentUrl: 'https://app.example.com/',
      state,
      normalizeUrl,
    }),
    null,
  );

  const crossLink = classifyRiskyAction({
    action: { action: 'click', ref: 1 },
    targetElement: { ref: 1, tag: 'a', text: '외부 사이트', href: 'https://other.example.com/page', resolvedHref: 'https://other.example.com/page' },
    currentUrl: 'https://app.example.com/',
    state,
    normalizeUrl,
  });
  assert.equal(crossLink?.kind, 'new_origin');
  assert.equal(crossLink?.targetHost, 'other.example.com');
  assert.equal(crossLink?.hostname, 'other.example.com');

  const jsAction = classifyRiskyAction({
    action: { action: 'javascript', code: 'location.href="https://evil.test"' },
    currentUrl: 'https://app.example.com/',
    state,
    normalizeUrl,
  });
  assert.equal(jsAction?.kind, 'javascript');

  assert.equal(
    classifyRiskyAction({
      action: { action: 'javascript', code: 'return 1' },
      currentUrl: 'https://app.example.com/',
      state,
      secretCount: 1,
      normalizeUrl,
    }),
    null,
  );

  assert.equal(
    classifyRiskyAction({
      action: { action: 'history', go: 'back' },
      currentUrl: 'https://app.example.com/',
      state,
      normalizeUrl,
    })?.kind,
    'history_navigation',
  );
  assert.equal(
    classifyRiskyAction({
      action: { action: 'history', go: 'forward' },
      currentUrl: 'https://app.example.com/',
      state,
      normalizeUrl,
    })?.kind,
    'history_navigation',
  );
  assert.equal(
    classifyRiskyAction({
      action: { action: 'history', go: 'reload' },
      currentUrl: 'https://app.example.com/',
      state,
      normalizeUrl,
    }),
    null,
  );
});

test('createRiskyState restores confirmedOrigins without trusting unconfirmed hosts', () => {
  const state = createRiskyState({
    allowedHosts: ['allowed.example.com'],
    confirmedOrigins: ['https://confirmed.example.com'],
  });
  assert.equal(
    classifyRiskyAction({
      action: { action: 'navigate', url: 'https://confirmed.example.com/a' },
      currentUrl: 'https://unconfirmed.example.com/',
      state,
      normalizeUrl,
    }),
    null,
  );
  assert.equal(
    classifyRiskyAction({
      action: { action: 'navigate', url: 'https://unconfirmed.example.com/b' },
      currentUrl: 'https://allowed.example.com/',
      state,
      normalizeUrl,
    })?.kind,
    'new_origin',
  );
});

test('unresolved refs, activation keys, dialog acceptance and drop targets require confirmation', () => {
  const currentUrl = 'https://app.example.com/';
  for (const action of [
    { action: 'click', ref: 999 },
    { action: 'type', ref: 999, text: 'private' },
    { action: 'form_input', ref: 999, text: 'private' },
    { action: 'press_key', key: 'Enter' },
    { action: 'press_key', key: 'Space' },
    { action: 'press_key', key: ' ' },
    { action: 'dialog', accept: true },
    { action: 'drag', ref: 1, toRef: 999 },
    { action: 'drag', ref: 1, toX: 50, toY: 80 },
  ]) {
    const result = classifyRiskyAction({ action, currentUrl, targetElement: action.action === 'drag' ? { text: '문서' } : null });
    assert.equal(result.action, action.action);
    assert.equal(result.targetHost, 'app.example.com');
  }
  assert.equal(classifyRiskyAction({ action: { action: 'press_key', key: 'Tab' }, currentUrl }), null);
  assert.equal(classifyRiskyAction({ action: { action: 'dialog', accept: false }, currentUrl }), null);
});

test('type with press_enter confirms on non-sensitive fields and keeps payment classification', () => {
  const currentUrl = 'https://app.example.com/';
  const searchField = { ref: 3, tag: 'input', type: 'text', ariaLabel: '검색어', flags: { isPayment: false, isIdentity: false } };
  assert.equal(classifyRiskyAction({ action: { action: 'type', ref: 3, text: 'shoes' }, targetElement: searchField, currentUrl }), null);
  const submitted = classifyRiskyAction({ action: { action: 'type', ref: 3, text: 'shoes', press_enter: true }, targetElement: searchField, currentUrl });
  assert.equal(submitted?.kind, 'press_enter');
  assert.equal(submitted?.detail, '검색어');
  const cardField = { ...searchField, flags: { isPayment: true, isIdentity: false } };
  assert.equal(classifyRiskyAction({ action: { action: 'type', ref: 3, text: '4111', press_enter: true }, targetElement: cardField, currentUrl })?.kind, 'payment_input');
});

test('call_tool always requires confirmation because tool names cannot prove a safe action', () => {
  const result = classifyRiskyAction({ action: { action: 'call_tool', tool: 'add_to_cart', args: { id: 1 } }, currentUrl: 'https://app.example.com/' });
  assert.equal(result?.kind, 'site_tool');
  assert.equal(result.action, 'call_tool');
  assert.equal(result.targetHost, 'app.example.com');
  assert.equal(result.detail, 'add_to_cart');
});

test('javascript and site-tool confirmation details include the full input and safe target source', () => {
  const currentUrl = 'https://shop.example.com:8443/checkout?session=private#step';
  const script = 'return 1;\nwindow.result = true;';
  const scriptRisk = classifyRiskyAction({
    action: { action: 'javascript', code: script },
    currentUrl,
  });
  assert.equal(scriptRisk.detail, 'return 1; window.result = true;');
  assert.deepEqual(scriptRisk.reviewDetails, {
    targetSource: 'https://shop.example.com:8443',
    script,
  });

  const toolRisk = classifyRiskyAction({
    action: { action: 'call_tool', tool: 'submit_order', args: { orderId: 'order-1318' } },
    currentUrl,
  });
  assert.equal(toolRisk.detail, 'submit_order');
  assert.deepEqual(toolRisk.reviewDetails, {
    targetSource: 'https://shop.example.com:8443',
    tool: 'submit_order',
    hasArgs: true,
    args: { orderId: 'order-1318' },
  });
});


test('press_key confirms when the activation key is the last token of a modifier combo', () => {
  const currentUrl = 'https://app.example.com/';
  for (const key of ['Control+Enter', 'Shift+Enter', 'Meta+Return', 'Ctrl+NumpadEnter', 'Shift+Space', 'Ctrl+ ']) {
    assert.equal(classifyRiskyAction({ action: { action: 'press_key', key }, currentUrl })?.kind, 'press_key');
  }
  for (const key of ['Control+a', 'Shift+Tab', 'Escape', '+', 'Ctrl++']) {
    assert.equal(classifyRiskyAction({ action: { action: 'press_key', key }, currentUrl }), null);
  }
});

test('surrounding whitespace is ignored for named keys, but only a single space is an activation key', () => {
  const currentUrl = 'https://app.example.com/';
  for (const key of [' Enter', 'Enter ', 'Enter\n', 'Control+ Enter', ' ']) {
    assert.equal(classifyRiskyAction({ action: { action: 'press_key', key }, currentUrl })?.kind, 'press_key');
  }
  for (const key of ['\r', '\n', '  ', 'Ctrl+  ', 'Ctrl+', undefined, null, '']) {
    assert.equal(classifyRiskyAction({ action: { action: 'press_key', key }, currentUrl }), null);
  }
});

test('isActivationKeyPress covers Enter and Space presses only', () => {
  for (const key of ['Enter', 'Return', 'NumpadEnter', 'Space', 'Spacebar', ' ', 'Control+Space']) {
    assert.equal(isActivationKeyPress({ action: 'press_key', key }), true, key);
  }
  for (const key of ['Tab', 'Escape', 'Control+a', '', undefined]) {
    assert.equal(isActivationKeyPress({ action: 'press_key', key }), false, String(key));
  }
  assert.equal(isActivationKeyPress({ action: 'click', key: 'Space' }), false);
});

test('crossOriginDestinationUrls uses the focused destination for Enter and Space presses only', () => {
  const currentUrl = 'https://shop.example.com/cart';
  const focusedDestination = 'https://pay.example.com/checkout';
  for (const key of ['Enter', 'Space']) {
    assert.deepEqual(crossOriginDestinationUrls({ action: 'press_key', key }, { currentUrl, normalizeUrl, focusedDestination }), [focusedDestination]);
  }
  assert.deepEqual(crossOriginDestinationUrls({ action: 'press_key', key: 'Tab' }, { currentUrl, normalizeUrl, focusedDestination }), []);
});

test('whitespace-only click names are nameless and need confirmation', () => {
  const result = classifyRiskyAction({
    action: { action: 'click', ref: 8 },
    targetElement: { ref: 8, tag: 'button', text: ' ', ariaLabel: '   ', name: '\n', placeholder: '', href: '', flags: {} },
    currentUrl: 'https://app.example.com/',
    state: createRiskyState(),
    normalizeUrl,
  });
  assert.equal(result?.kind, 'unverified_click');
});

test('links resolve against the document base before the origin check', () => {
  const result = classifyRiskyAction({
    action: { action: 'click', ref: 9 },
    targetElement: { ref: 9, tag: 'a', text: '자료', href: '/docs', resolvedHref: 'https://docs.other.example.net/docs', flags: {} },
    currentUrl: 'https://app.example.com/',
    state: createRiskyState(),
    normalizeUrl,
  });
  assert.equal(result?.kind, 'new_origin');
  assert.equal(result?.targetHost, 'docs.other.example.net');
});

test('a confirmed point is stale when the element under it changes', () => {
  const before = { activationBackendNodeId: 42, frameId: 'frame', sessionId: 'session', tag: 'button', text: '결제하기' };
  assert.equal(isSamePointTarget(before, { ...before }), true);
  assert.equal(isSamePointTarget(before, { ...before, activationBackendNodeId: 43 }), false);
  assert.equal(isSamePointTarget(before, { ...before, frameId: 'new-frame' }), false);
  assert.equal(isSamePointTarget(before, { ...before, sessionId: 'new-session' }), false);
  const unidentified = { ...before, activationBackendNodeId: undefined };
  assert.equal(isSamePointTarget(unidentified, { ...unidentified }), false);
  assert.equal(isSamePointTarget(before, { ...before, text: '취소' }), false);
  assert.equal(isSamePointTarget(before, { ...before, resolvedHref: 'https://pay.example.net/' }), false);
  assert.equal(isSamePointTarget(before, null), false);
});

test('form destinations are classified for ref and coordinate clicks', () => {
  const currentUrl = 'https://app.example.com/page';
  const state = createRiskyState();
  const classify = (element, coordinate = false) => classifyRiskyAction({
    action: coordinate ? { action: 'click_at', x: 1, y: 2 } : { action: 'click', ref: 1 },
    ...(coordinate ? { inspectedElement: element } : { targetElement: element }),
    currentUrl,
    state,
    normalizeUrl,
  });
  const submit = { activationBackendNodeId: 42, tag: 'button', text: 'Continue', resolvedFormAction: 'https://other.example.com/submit' };
  for (const coordinate of [false, true]) {
    assert.equal(classify(submit, coordinate)?.kind, 'new_origin');
    assert.equal(classify({ ...submit, text: '결제하기' }, coordinate)?.kind, 'risky_click');
    assert.equal(classify(submit, coordinate)?.targetHost, 'other.example.com');
    assert.equal(classify(submit, coordinate)?.hostname, 'other.example.com');
    assert.equal(classify({ ...submit, text: '결제하기' }, coordinate)?.hostname, 'other.example.com');
    assert.equal(classify({ ...submit, resolvedFormAction: 'https://other.example.com./submit' }, coordinate)?.hostname, 'other.example.com');
    assert.equal(classify({ ...submit, resolvedFormAction: 'https://app.example.com/submit' }, coordinate), null);
    assert.equal(classify({ ...submit, resolvedFormAction: '' }, coordinate), null);
    assert.equal(classify({ ...submit, resolvedFormAction: 'javascript:alert(1)' }, coordinate), null);
    assert.equal(classify({ ...submit, resolvedFormAction: 'file:///tmp/form' }, coordinate)?.kind, 'new_origin');
  }
  assert.equal(isSamePointTarget(submit, { ...submit, resolvedFormAction: 'https://other.example.com/new' }), false);
});

test('invisible and bidirectional characters cannot bypass click confirmation', () => {
  for (const ariaLabel of ['Del\uFEFFete', '삭\uFEFF제', 'Che\uFEFFckout', 'Del\u200Eete', 'Del\u2066ete', 'Del\u034Fete', 'Del\uFE0Fete', '\u202EeteleD']) {
    assert.equal(classifyRiskyAction({ action: { action: 'click', ref: 2 }, targetElement: { ariaLabel }, currentUrl: 'https://example.com' })?.kind, 'risky_click', ariaLabel);
  }
});

test('protocol-relative URLs take loopback only from the real host and URLs with userinfo are refused', () => {
  assert.strictEqual(normalizeUrl('//localhost:1@evil.com/'), null);
  assert.strictEqual(normalizeUrl('https://localhost@evil.com/'), null);
  assert.strictEqual(normalizeUrl('//evil.com/localhost:1'), 'https://evil.com/localhost:1');
  assert.strictEqual(normalizeUrl('//localhost:3000'), 'http://localhost:3000/');
});

test('click_at ignores ref and classifies inspected coordinate target', () => {
  const currentUrl = 'https://shop.example.com/cart';
  const state = createRiskyState({ allowedHosts: ['shop.example.com'] });
  const safeRef = { ref: 1, tag: 'button', text: '취소', href: '' };
  const riskyPoint = { activationBackendNodeId: 9, tag: 'button', text: '결제하기', href: '' };
  const blockedPoint = { activationBackendNodeId: 10, tag: 'a', text: '외부 이동', resolvedHref: 'https://blocked.example.com/pay' };
  const action = { action: 'click_at', ref: 1, x: 500, y: 300 };

  assert.equal(
    classifyRiskyAction({ action, targetElement: safeRef, inspectedElement: riskyPoint, currentUrl, state, normalizeUrl })?.kind,
    'risky_click',
  );
  assert.deepEqual(
    crossOriginDestinationUrls(action, { targetElement: safeRef, inspectedElement: blockedPoint, currentUrl, normalizeUrl }),
    ['https://blocked.example.com/pay'],
  );
  assert.equal(
    classifyRiskyAction({ action, targetElement: safeRef, inspectedElement: null, currentUrl, state, normalizeUrl })?.kind,
    'unverified_click',
  );
});

test('enforceRiskyAction inspects, blocks, and re-verifies coordinates for click_at even when ref is present', async () => {
  const shopUrl = 'https://shop.example.com/cart';
  const snapshot = { url: shopUrl, title: '', visibleText: '', interactiveElements: [] };
  const safeRef = { ref: 1, tag: 'button', text: '취소', flags: {} };
  const action = { action: 'click_at', ref: 1, x: 500, y: 300 };

  const blockedHits = [];
  const blockedLoop = new AgentLoop({
    cdpController: {
      inspectPoint: async (_tabId, point) => {
        blockedHits.push(point);
        return {
          activationBackendNodeId: 11,
          tag: 'a',
          text: '이동',
          resolvedHref: 'https://blocked.example.com/pay',
        };
      },
    },
    riskyHostRules: [{ host: 'blocked.example.com', mode: 'block' }],
  });
  const blockedResult = await blockedLoop.actionGuard.enforceRiskyAction(snapshot, action, safeRef);
  assert.equal(blockedResult.status, 'blocked');
  assert.deepEqual(blockedHits, [{ x: 500, y: 300 }]);

  let inspectCount = 0;
  const prompts = [];
  const confirmLoop = new AgentLoop({
    confirmRiskyActions: true,
    cdpController: {
      inspectPoint: async () => {
        inspectCount += 1;
        return inspectCount === 1
          ? { activationBackendNodeId: 21, tag: 'button', text: '결제하기' }
          : { activationBackendNodeId: 22, tag: 'button', text: '삭제하기' };
      },
    },
    onConfirmRisky: async (info) => {
      prompts.push(info.kind);
      return 'allow';
    },
  });
  const confirmResult = await confirmLoop.actionGuard.enforceRiskyAction(snapshot, action, safeRef);
  assert.deepEqual(prompts, ['risky_click']);
  assert.equal(inspectCount, 2);
  assert.equal(confirmResult.status, 'skip');
});
