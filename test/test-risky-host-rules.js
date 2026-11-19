import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentLoop } from '../extension/agent/agent-loop.js';
import {
  RISKY_HOST_RULES_MAX,
  matchRiskyHostRule,
  normalizeRiskyHost,
  normalizeRiskyHostRules,
  riskyAllowCoversAction,
  riskyHostRuleForAction,
  riskyHostnameOf,
} from '../extension/risky-host-rules.js';

const SHOP_URL = 'https://shop.example.com/cart';
const PAY_BUTTON = { ref: 2, tag: 'button', text: '결제하기', flags: {} };
const NEXT_BUTTON = { ref: 3, tag: 'button', text: '다음', flags: {} };

function snapshotAt(url) {
  return { url, title: '', visibleText: '', interactiveElements: [] };
}

function loopWith(options = {}) {
  return new AgentLoop({ cdpController: {}, ...options });
}

function enforce(loop, url, action, targetElement = null) {
  return loop.enforceRiskyAction(snapshotAt(url), action, targetElement);
}

test('normalizeRiskyHost keeps only bare lowercase hostnames', () => {
  assert.equal(normalizeRiskyHost(' Shop.Example.COM '), 'shop.example.com');
  assert.equal(normalizeRiskyHost('한국.kr'), 'xn--3e0b707e.kr');
  for (const raw of ['', null, 'https://shop.example.com', 'shop.example.com/cart', 'shop.example.com:8443', '*.example.com', 'shop example.com', 'user@example.com']) {
    assert.equal(normalizeRiskyHost(raw), '', String(raw));
  }
});

test('normalizeRiskyHostRules drops invalid entries, lets the last entry win for the same scope, and keeps scopes separate', () => {
  assert.deepEqual(normalizeRiskyHostRules([
    { host: 'Shop.example.com', mode: 'allow' },
    { host: 'shop.example.com', mode: 'block' },
    { host: 'shop.example.com', mode: 'confirm', includeSubdomains: true },
    { host: 'shop.example.com', mode: 'bogus' },
    { host: 'bad host', mode: 'allow' },
    { host: 'x.example.com', mode: 'allow', includeSubdomains: 'yes' },
  ]), [
    { host: 'shop.example.com', mode: 'block', includeSubdomains: false },
    { host: 'shop.example.com', mode: 'confirm', includeSubdomains: true },
    { host: 'x.example.com', mode: 'allow', includeSubdomains: false },
  ]);
  assert.deepEqual(normalizeRiskyHostRules(undefined), []);
});

test('normalizeRiskyHostRules caps the stored rules at the maximum', () => {
  const entries = Array.from({ length: RISKY_HOST_RULES_MAX + 5 }, (_, index) => ({ host: `h${index}.example.com`, mode: 'allow' }));
  const rules = normalizeRiskyHostRules(entries);
  assert.equal(rules.length, RISKY_HOST_RULES_MAX);
  assert.equal(rules.at(-1).host, `h${RISKY_HOST_RULES_MAX - 1}.example.com`);
});

test('riskyHostnameOf returns the hostname only for http and https pages', () => {
  assert.equal(riskyHostnameOf('https://Shop.Example.com/cart?x=1'), 'shop.example.com');
  assert.equal(riskyHostnameOf('http://localhost:3000/'), 'localhost');
  for (const raw of ['file:///tmp/a.html', 'chrome://settings', 'about:blank', 'not a url', '', undefined]) {
    assert.equal(riskyHostnameOf(raw), '', String(raw));
  }
});

test('matchRiskyHostRule matches exact hosts only unless includeSubdomains is set', () => {
  const exact = { host: 'example.com', mode: 'allow', includeSubdomains: false };
  const wide = { host: 'shop.example.com', mode: 'block', includeSubdomains: true };
  assert.equal(matchRiskyHostRule([exact], 'example.com'), exact);
  assert.equal(matchRiskyHostRule([exact], 'a.example.com'), null);
  assert.equal(matchRiskyHostRule([wide], 'shop.example.com'), wide);
  assert.equal(matchRiskyHostRule([wide], 'a.b.shop.example.com'), wide);
  assert.equal(matchRiskyHostRule([wide], 'notshop.example.com'), null);
  assert.equal(matchRiskyHostRule([wide], ''), null);
});

test('matchRiskyHostRule picks block over confirm over allow regardless of rule order', () => {
  const rules = [
    { host: 'shop.example.com', mode: 'allow', includeSubdomains: false },
    { host: 'example.com', mode: 'confirm', includeSubdomains: true },
    { host: 'pay.shop.example.com', mode: 'block', includeSubdomains: true },
  ];
  for (const ordered of [rules, [...rules].reverse()]) {
    assert.equal(matchRiskyHostRule(ordered, 'shop.example.com').mode, 'confirm');
    assert.equal(matchRiskyHostRule(ordered, 'other.example.com').mode, 'confirm');
    assert.equal(matchRiskyHostRule(ordered, 'pay.shop.example.com').mode, 'block');
  }
});

test('riskyHostRuleForAction checks the destination host only for new_origin actions', () => {
  const rules = [{ host: 'pay.example.com', mode: 'block', includeSubdomains: false }];
  assert.equal(riskyHostRuleForAction(rules, { kind: 'new_origin', hostname: 'pay.example.com' }, SHOP_URL).mode, 'block');
  assert.equal(riskyHostRuleForAction(rules, { kind: 'risky_click', hostname: 'pay.example.com' }, SHOP_URL), null);
  assert.equal(riskyHostRuleForAction([{ host: 'shop.example.com', mode: 'allow', includeSubdomains: false }], { kind: 'new_origin', hostname: 'pay.example.com' }, SHOP_URL).mode, 'allow');
});

test('riskyAllowCoversAction covers only same-host interactions on a known http page', () => {
  const click = { kind: 'risky_click', targetHost: 'shop.example.com' };
  assert.equal(riskyAllowCoversAction(click, SHOP_URL), true);
  assert.equal(riskyAllowCoversAction({ ...click, kind: 'payment_input' }, SHOP_URL), true);
  assert.equal(riskyAllowCoversAction({ ...click, kind: 'new_origin' }, SHOP_URL), false);
  assert.equal(riskyAllowCoversAction({ ...click, kind: 'javascript' }, SHOP_URL), false);
  assert.equal(riskyAllowCoversAction({ ...click, targetHost: 'pay.example.com' }, SHOP_URL), false);
  assert.equal(riskyAllowCoversAction(click, ''), false);
  assert.equal(riskyAllowCoversAction(click, 'file:///tmp/a.html'), false);
});

test('a block rule refuses a risky click even when the global confirm setting is off', async () => {
  const prompts = [];
  const loop = loopWith({
    riskyHostRules: [{ host: 'shop.example.com', mode: 'block' }],
    onConfirmRisky: async () => {
      prompts.push('called');
      return 'allow';
    },
  });
  const res = await enforce(loop, SHOP_URL, { action: 'click', ref: 2 }, PAY_BUTTON);
  assert.equal(res.status, 'blocked');
  assert.match(res.reason, /차단 규칙\(shop\.example\.com\)/);
  assert.match(res.reason, /다시 시도하지 말고/);
  assert.deepEqual(prompts, []);
  assert.equal(loop.isStopped, false);
});

test('a block rule leaves ordinary clicks on the same host alone', async () => {
  const loop = loopWith({ riskyHostRules: [{ host: 'shop.example.com', mode: 'block' }] });
  assert.deepEqual(await enforce(loop, SHOP_URL, { action: 'click', ref: 3 }, NEXT_BUTTON), { status: 'allow' });
});

test('a confirm rule asks before a risky click even when the global confirm setting is off', async () => {
  const prompts = [];
  const loop = loopWith({
    riskyHostRules: [{ host: 'shop.example.com', mode: 'confirm' }],
    onConfirmRisky: async (info) => {
      prompts.push(info.kind);
      return 'allow';
    },
  });
  assert.deepEqual(await enforce(loop, SHOP_URL, { action: 'click', ref: 2 }, PAY_BUTTON), { status: 'allow' });
  assert.deepEqual(prompts, ['risky_click']);
});

test('without a rule and with the global confirm setting off, a risky click runs without asking', async () => {
  const prompts = [];
  const loop = loopWith({
    onConfirmRisky: async () => {
      prompts.push('called');
      return 'stop';
    },
  });
  assert.deepEqual(await enforce(loop, SHOP_URL, { action: 'click', ref: 2 }, PAY_BUTTON), { status: 'allow' });
  assert.deepEqual(prompts, []);
});

test('an allow rule skips the card for a risky click on the same host even with the global confirm setting on', async () => {
  const prompts = [];
  const loop = loopWith({
    confirmRiskyActions: true,
    riskyHostRules: [{ host: 'shop.example.com', mode: 'allow' }],
    onConfirmRisky: async () => {
      prompts.push('called');
      return 'stop';
    },
  });
  assert.deepEqual(await enforce(loop, SHOP_URL, { action: 'click', ref: 2 }, PAY_BUTTON), { status: 'allow' });
  assert.deepEqual(prompts, []);
});

test('an allow rule does not skip the card for a cross-host navigation', async () => {
  const prompts = [];
  const loop = loopWith({
    confirmRiskyActions: true,
    riskyHostRules: [{ host: 'shop.example.com', mode: 'allow' }],
    onConfirmRisky: async (info) => {
      prompts.push(info.kind);
      return 'skip';
    },
  });
  assert.deepEqual(await enforce(loop, SHOP_URL, { action: 'navigate', url: 'https://pay.example.com/checkout' }), { status: 'skip' });
  assert.deepEqual(prompts, ['new_origin']);
});

test('a block rule on the destination refuses cross-host navigation even when the page host is allowed', async () => {
  const prompts = [];
  const loop = loopWith({
    confirmRiskyActions: true,
    riskyHostRules: [
      { host: 'shop.example.com', mode: 'allow' },
      { host: 'pay.example.com', mode: 'block' },
    ],
    onConfirmRisky: async () => {
      prompts.push('called');
      return 'allow';
    },
  });
  const res = await enforce(loop, SHOP_URL, { action: 'navigate', url: 'https://pay.example.com/checkout' });
  assert.equal(res.status, 'blocked');
  assert.match(res.reason, /차단 규칙\(pay\.example\.com\)/);
  assert.deepEqual(prompts, []);
});

test('a scheduled run stops at a confirm rule even when allowRisky is on', async () => {
  const loop = loopWith({
    isScheduled: true,
    allowRisky: true,
    riskyHostRules: [{ host: 'shop.example.com', mode: 'confirm' }],
  });
  const res = await enforce(loop, SHOP_URL, { action: 'click', ref: 2 }, PAY_BUTTON);
  assert.equal(res.status, 'needs_confirm');
  assert.equal(loop.isStopped, true);
});

test('a scheduled run skips the card for a same-host risky click under an allow rule', async () => {
  const loop = loopWith({
    isScheduled: true,
    confirmRiskyActions: true,
    riskyHostRules: [{ host: 'shop.example.com', mode: 'allow' }],
  });
  assert.deepEqual(await enforce(loop, SHOP_URL, { action: 'click', ref: 2 }, PAY_BUTTON), { status: 'allow' });
});

test('a block rule on the destination of observe_origin refuses the origin change', async () => {
  const loop = loopWith({ riskyHostRules: [{ host: 'pay.example.com', mode: 'block' }] });
  const res = await enforce(loop, '', { action: 'observe_origin', url: 'https://pay.example.com/checkout' });
  assert.equal(res.status, 'blocked');
});

const CANCEL_POINT = { tag: 'button', text: '취소', flags: {} };

test('an allow rule skips a coordinate click whose target changes before it runs', async () => {
  const inspected = [PAY_BUTTON, CANCEL_POINT];
  const prompts = [];
  const loop = loopWith({
    confirmRiskyActions: true,
    riskyHostRules: [{ host: 'shop.example.com', mode: 'allow' }],
    cdpController: { inspectPoint: async () => inspected.shift() ?? null },
    onConfirmRisky: async (info) => {
      prompts.push(info.kind);
      return 'allow';
    },
  });
  assert.deepEqual(await enforce(loop, SHOP_URL, { action: 'click_at', x: 10, y: 20 }), { status: 'skip' });
  assert.deepEqual(prompts, []);
});

test('an allow rule runs a coordinate click without a card when the target is unchanged', async () => {
  const prompts = [];
  const loop = loopWith({
    confirmRiskyActions: true,
    riskyHostRules: [{ host: 'shop.example.com', mode: 'allow' }],
    cdpController: { inspectPoint: async () => ({ ...PAY_BUTTON }) },
    onConfirmRisky: async (info) => {
      prompts.push(info.kind);
      return 'allow';
    },
  });
  assert.deepEqual(await enforce(loop, SHOP_URL, { action: 'click_at', x: 10, y: 20 }), { status: 'allow' });
  assert.deepEqual(prompts, []);
});

test('riskyAllowCoversAction leaves unverified clicks, unverified inputs, and history navigation to confirm', () => {
  for (const kind of ['unverified_click', 'unverified_input', 'history_navigation']) {
    assert.equal(riskyAllowCoversAction({ kind, targetHost: 'shop.example.com' }, SHOP_URL), false, kind);
  }
});

test('an allow rule still asks before unnamed clicks, unverified inputs, and history navigation', async () => {
  const prompts = [];
  const loop = loopWith({
    confirmRiskyActions: true,
    riskyHostRules: [{ host: 'shop.example.com', mode: 'allow' }],
    onConfirmRisky: async (info) => {
      prompts.push(info.kind);
      return 'skip';
    },
  });
  assert.deepEqual(await enforce(loop, SHOP_URL, { action: 'click', ref: 3 }), { status: 'skip' });
  assert.deepEqual(await enforce(loop, SHOP_URL, { action: 'type', ref: 4, text: 'hello' }), { status: 'skip' });
  assert.deepEqual(await enforce(loop, SHOP_URL, { action: 'history', go: 'back' }), { status: 'skip' });
  assert.deepEqual(prompts, ['unverified_click', 'unverified_input', 'history_navigation']);
});
