import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { AgentLoop } from '../extension/agent/loop/agent-loop.js';
import { observeTurn } from '../extension/agent/loop/agent-turn-observation.js';
import { CdpController } from '../extension/agent/cdp/cdp-controller.js';
import { labelHelpersSource } from '../extension/agent/snapshot/dom-snapshot.js';
import { createRiskyState } from '../extension/agent/risky-actions.js';
import {
  RISKY_HOST_RULES_MAX,
  matchRiskyHostRule,
  normalizeRiskyHost,
  normalizeRiskyHostRules,
  riskyAllowCoversAction,
  riskyHostBlocksRunStart,
  riskyHostRuleForAction,
  riskyHostnameOf,
} from '../extension/settings/risky-host-rules.js';

const SHOP_URL = 'https://shop.example.com/cart';
const PAY_BUTTON = { ref: 2, tag: 'button', text: '결제하기', flags: {} };
const NEXT_BUTTON = { ref: 3, tag: 'button', text: '다음', flags: {} };
const ENTER_FIELD = { ref: 4, tag: 'input', type: 'text', text: '', ariaLabel: '수량', flags: {}, enterFormAction: 'https://pay.example.com/checkout' };
const ENTER_SUBMIT = { action: 'type', ref: 4, text: '2', press_enter: true };

function snapshotAt(url) {
  return { url, title: '', visibleText: '', interactiveElements: [] };
}

function loopWith(options = {}) {
  return new AgentLoop({ cdpController: {}, ...options });
}

function enforce(loop, url, action, targetElement = null) {
  return loop.actionGuard.enforceRiskyAction(snapshotAt(url), action, targetElement);
}
function mockPointHit(controller, hit, node = {}, frameId = '', contextId = 7) {
  const ids = new Map();
  const objects = new Map();
  const objectIdFor = (element) => {
    if (!ids.has(element)) {
      const id = ids.size + 1;
      ids.set(element, id);
      objects.set(String(id), element);
    }
    return ids.get(element);
  };
  controller.scopeFor = async (target, { sessionId } = {}) => ({
    target: sessionId ? { ...target, sessionId } : target,
    contextId,
  });
  controller.sendCommand = async (_target, method, params = {}) => {
    if (method === 'DOM.getNodeForLocation') {
      return { backendNodeId: objectIdFor(typeof hit === 'function' ? hit() : hit), ...(frameId ? { frameId } : {}) };
    }
    if (method === 'DOM.describeNode') {
      return { node: params.objectId ? { backendNodeId: ids.get(objects.get(params.objectId)) } : node };
    }
    if (method === 'DOM.resolveNode') {
      assert.equal(params.executionContextId, contextId);
      return { object: { objectId: String(params.backendNodeId) } };
    }
    if (method === 'Runtime.callFunctionOn') {
      const element = objects.get(params.objectId);
      const value = runInNewContext(`(${params.functionDeclaration}).call(element, ...args)`, {
        args: (params.arguments || []).map((arg) => objects.get(arg.objectId)),
        document: element.ownerDocument || {},
        element,
        URL,
      });
      return { result: params.returnByValue || !value ? { value } : { objectId: String(objectIdFor(value)) } };
    }
    if (method === 'Runtime.releaseObjectGroup') return {};
    throw new Error(`Unexpected CDP command: ${method}`);
  };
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

test('trailing dots on hostnames do not change rule matching', () => {
  assert.equal(normalizeRiskyHost('Pay.Example.com.'), 'pay.example.com');
  assert.equal(normalizeRiskyHost('pay.example.com..'), 'pay.example.com');
  assert.equal(riskyHostnameOf('https://pay.example.com./checkout'), 'pay.example.com');
  assert.deepEqual(normalizeRiskyHostRules([{ host: 'pay.example.com.', mode: 'block' }]), [{ host: 'pay.example.com', mode: 'block', includeSubdomains: false }]);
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

test('riskyHostRuleForAction checks the destination host for every action kind', () => {
  const pay = [{ host: 'pay.example.com', mode: 'block', includeSubdomains: false }];
  const shopRule = (mode) => ({ host: 'shop.example.com', mode, includeSubdomains: false });
  assert.equal(riskyHostRuleForAction(pay, { kind: 'new_origin', hostname: 'pay.example.com' }, SHOP_URL).mode, 'block');
  assert.equal(riskyHostRuleForAction(pay, { kind: 'risky_click', hostname: 'pay.example.com' }, SHOP_URL).mode, 'block');
  assert.equal(riskyHostRuleForAction(pay, { kind: 'risky_click' }, SHOP_URL), null);
  assert.equal(riskyHostRuleForAction([shopRule('allow')], { kind: 'new_origin', hostname: 'pay.example.com' }, SHOP_URL).mode, 'allow');
  assert.equal(riskyHostRuleForAction([...pay, shopRule('allow')], { kind: 'risky_click', hostname: 'pay.example.com' }, SHOP_URL).mode, 'block');
  assert.equal(riskyHostRuleForAction([shopRule('confirm'), { host: 'pay.example.com', mode: 'allow', includeSubdomains: false }], { kind: 'risky_click', hostname: 'pay.example.com' }, SHOP_URL).mode, 'confirm');
});

test('riskyAllowCoversAction covers only same-host interactions on a known http page', () => {
  const click = { kind: 'risky_click', targetHost: 'shop.example.com' };
  assert.equal(riskyAllowCoversAction(click, SHOP_URL), true);
  assert.equal(riskyAllowCoversAction(click, SHOP_URL, ['http://shop.example.com/pay']), false);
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

test('an allow rule does not cover a link that only changes the scheme to http', async () => {
  const prompts = [];
  const loop = loopWith({
    confirmRiskyActions: true,
    riskyHostRules: [{ host: 'shop.example.com', mode: 'allow' }],
    onConfirmRisky: async (info) => {
      prompts.push(info.kind);
      return 'skip';
    },
  });
  const downgradeLink = { ref: 2, tag: 'a', text: '결제하기', flags: {}, resolvedHref: 'http://shop.example.com/pay' };
  assert.deepEqual(await enforce(loop, SHOP_URL, { action: 'click', ref: 2 }, downgradeLink), { status: 'skip' });
  assert.deepEqual(prompts, ['risky_click']);
});

test('an allow rule still skips the card for a risky link to the same origin', async () => {
  const loop = loopWith({
    confirmRiskyActions: true,
    riskyHostRules: [{ host: 'shop.example.com', mode: 'allow' }],
    onConfirmRisky: async () => 'stop',
  });
  const sameOriginLink = { ref: 2, tag: 'a', text: '결제하기', flags: {}, resolvedHref: 'https://shop.example.com/pay' };
  assert.deepEqual(await enforce(loop, SHOP_URL, { action: 'click', ref: 2 }, sameOriginLink), { status: 'allow' });
});

test('a block rule on the form destination refuses Enter submit from a text field', async () => {
  const loop = loopWith({ riskyHostRules: [{ host: 'pay.example.com', mode: 'block' }] });
  const res = await enforce(loop, SHOP_URL, ENTER_SUBMIT, ENTER_FIELD);
  assert.equal(res.status, 'blocked');
  assert.match(res.reason, /차단 규칙\(pay\.example\.com\)/);
  assert.match(res.reason, /입력 후 Enter 제출/);
});

test('Enter submit into a form on the same origin keeps the press_enter card', async () => {
  const prompts = [];
  const loop = loopWith({
    confirmRiskyActions: true,
    riskyHostRules: [{ host: 'pay.example.com', mode: 'block' }],
    onConfirmRisky: async (info) => {
      prompts.push(info.kind);
      return 'skip';
    },
  });
  const sameOriginField = { ...ENTER_FIELD, enterFormAction: 'https://shop.example.com/search' };
  assert.deepEqual(await enforce(loop, SHOP_URL, ENTER_SUBMIT, sameOriginField), { status: 'skip' });
  assert.deepEqual(prompts, ['press_enter']);
});

test('a confirm rule on both the page and the form destination names the destination host on the card', async () => {
  const infos = [];
  const loop = loopWith({
    riskyHostRules: [{ host: 'shop.example.com', mode: 'confirm' }, { host: 'pay.example.com', mode: 'confirm' }],
    onConfirmRisky: async (info) => {
      infos.push(info);
      return 'skip';
    },
  });
  assert.deepEqual(await enforce(loop, SHOP_URL, ENTER_SUBMIT, ENTER_FIELD), { status: 'skip' });
  assert.equal(infos[0].kind, 'press_enter');
  assert.equal(infos[0].targetHost, 'pay.example.com');
});

test('implicit submission uses the first submit control owned by the form in tree order', () => {
  const attributes = (values) => ({
    hasAttribute: (name) => Object.hasOwn(values, name),
    getAttribute: (name) => values[name] ?? null,
  });
  const destination = 'https://pay.example.com/image-checkout';
  const base = { baseURI: SHOP_URL, ownerDocument: { URL: SHOP_URL } };
  const form = { ...base, ...attributes({ action: '/form' }), getRootNode: () => root };
  const control = (tagName, type, owner, action) => ({
    ...base, ...attributes({ formaction: action }), tagName, type, form: owner, matches: () => false,
  });
  const unrelated = control('INPUT', 'image', {}, '/unrelated');
  const image = control('INPUT', 'image', form, destination);
  const button = control('BUTTON', 'submit', form, '/button');
  const root = { querySelectorAll: () => [unrelated, image, button] };
  form.elements = [button];
  const field = control('INPUT', 'text', form, null);
  const readDestination = () => runInNewContext(`${labelHelpersSource()}\nenterFormActionOf(field)`, { field, URL });
  assert.equal(readDestination(), destination);
  image.matches = (selector) => selector === ':disabled';
  assert.equal(readDestination(), '');
});

test('type with truthy press_enter compares the live destination against the destination shown on the card', async () => {
  const controller = new CdpController();
  controller.withSession = (_tab, run) => run({ tabId: 1 });
  controller.scopeStrict = async (target) => ({ ok: true, scoped: { target } });
  controller.evaluate = async () => ({ ok: true });
  let liveDestination = 'https://pay.example.com/other';
  controller.focusedKeyDestination = async () => liveDestination;
  const events = [];
  controller.sendCommand = async (_target, method, params) => events.push([method, params.key]);
  const cards = [];
  const loop = loopWith({
    cdpController: controller,
    confirmRiskyActions: true,
    onConfirmRisky: async (info) => { cards.push([info.kind, info.targetHost]); return 'allow'; },
  });
  const action = { ...ENTER_SUBMIT, text: '', append: true, press_enter: 1 };
  const decision = await enforce(loop, SHOP_URL, action, ENTER_FIELD);
  assert.deepEqual(cards, [['press_enter', 'pay.example.com']]);
  assert.equal(decision.status, 'allow');
  const execute = () => loop.executeAction(action, ENTER_FIELD, decision.enterDestination);
  assert.deepEqual(await execute(), { ok: false, reason: 'submit_destination_changed' });
  assert.deepEqual(events, []);
  liveDestination = ENTER_FIELD.enterFormAction;
  assert.equal((await execute()).ok, true);
  assert.ok(events.some(([method, key]) => method === 'Input.dispatchKeyEvent' && key === 'Enter'));
});

test('coordinate approval shows and rechecks the link hit inside nested shadow roots', async () => {
  const controller = new CdpController();
  controller.modelPointToCss = () => ({ cssX: 10, cssY: 20 });
  controller.withSession = (_tab, run) => run({});
  const document = { defaultView: { frameElement: null, location: { origin: 'https://shop.example.com' } } };
  let href = 'https://pay.example.com/first';
  const anchor = {
    tagName: 'A', nodeType: 1, baseURI: SHOP_URL, ownerDocument: document, textContent: '계속',
    getAttribute: (name) => ({ href, role: 'link', 'aria-label': '계속' })[name] ?? null,
  };
  anchor.matches = (selector) => selector.includes('a[href]');
  const span = { nodeType: 1, parentElement: anchor };
  mockPointHit(controller, span);
  const point = { x: 10, y: 20 };
  const hit = await controller.inspectPoint(1, point);
  assert.deepEqual([hit.tag, hit.role, hit.ariaLabel, hit.resolvedHref], ['a', 'link', '계속', href]);
  const cards = [];
  const loop = loopWith({
    cdpController: controller,
    confirmRiskyActions: true,
    onConfirmRisky: async (info) => {
      cards.push(info.targetHost);
      href = 'https://pay.example.com/second';
      return 'allow';
    },
  });
  assert.deepEqual(await enforce(loop, SHOP_URL, { action: 'click_at', ...point }), { status: 'skip' });
  assert.deepEqual(cards, ['pay.example.com']);
});
for (const replaceButton of [true, false]) {
  test(`coordinate approval ${replaceButton ? 'rejects a different identical button' : 'survives replacing the icon inside the same button'}`, async () => {
    const controller = new CdpController();
    controller.modelPointToCss = () => ({ cssX: 10, cssY: 20 });
    controller.withSession = (_tab, run) => run({});
    const document = { URL: SHOP_URL, defaultView: { location: { origin: new URL(SHOP_URL).origin } } };
    const button = {
      tagName: 'BUTTON', type: 'submit', nodeType: 1, ownerDocument: document, baseURI: SHOP_URL,
      textContent: '결제하기', matches: (selector) => selector.includes('button'),
      getAttribute: () => null, hasAttribute: () => false,
      form: { getAttribute: (name) => name === 'action' ? 'https://pay.example.com/checkout' : null },
    };
    const otherButton = { ...button };
    let icon = { nodeType: 1, parentElement: button };
    mockPointHit(controller, () => icon);
    const clicks = [];
    controller.clickAt = async (_tabId, { x, y }) => {
      clicks.push([x, y]);
      return { ok: true };
    };
    const cards = [];
    const loop = loopWith({
      cdpController: controller,
      confirmRiskyActions: true,
      onConfirmRisky: async (info) => {
        cards.push(info.targetHost);
        icon = { nodeType: 1, parentElement: replaceButton ? otherButton : button };
        return 'allow';
      },
    });
    await loop.runBatch(snapshotAt(SHOP_URL), {
      action: 'batch',
      actions: [{ action: 'click_at', x: 10, y: 20 }],
    }, '');
    assert.deepEqual(cards, ['pay.example.com']);
    assert.deepEqual(clicks, replaceButton ? [] : [[10, 20]]);
  });
}

test('coordinate inspection resolves an empty href against the effective base URL', async () => {
  const controller = new CdpController();
  controller.modelPointToCss = () => ({ cssX: 10, cssY: 20 });
  controller.withSession = (_tab, run) => run({});
  const document = { defaultView: { frameElement: null, location: { origin: 'https://outside.test' } } };
  const anchor = {
    tagName: 'A',
    nodeType: 1,
    baseURI: 'https://outside.test/base/',
    ownerDocument: document,
    getAttribute: (name) => ({ href: '', role: 'link', 'aria-label': 'Continue' })[name] ?? null,
    matches: (selector) => selector.includes('a[href]'),
  };
  mockPointHit(controller, anchor);

  const hit = await controller.inspectPoint(1, { x: 10, y: 20 });

  assert.deepEqual([hit.href, hit.hasHref, hit.resolvedHref], ['', true, 'https://outside.test/base/']);
});
test('coordinate inspection resolves SVG xlink navigation destinations', async () => {
  const controller = new CdpController();
  controller.modelPointToCss = () => ({ cssX: 10, cssY: 20 });
  controller.withSession = (_tab, run) => run({});
  const document = { defaultView: { frameElement: null, location: { origin: 'https://shop.example.com' } } };
  const anchor = {
    tagName: 'A',
    nodeType: 1,
    baseURI: SHOP_URL,
    ownerDocument: document,
    getAttribute: (name) => name === 'aria-label' ? 'Continue' : null,
    getAttributeNS: (namespace, name) => namespace === 'http://www.w3.org/1999/xlink' && name === 'href'
      ? 'https://outside.test/path'
      : null,
    matches: () => false,
  };
  mockPointHit(controller, anchor);

  const hit = await controller.inspectPoint(1, { x: 10, y: 20 });

  assert.equal(hit.hasHref, true);
  assert.equal(hit.resolvedHref, 'https://outside.test/path');
});

test('coordinate inspection resolves a label-associated submit control destination', async () => {
  const controller = new CdpController();
  controller.modelPointToCss = () => ({ cssX: 10, cssY: 20 });
  controller.withSession = (_tab, run) => run({});
  const document = { defaultView: { frameElement: null, location: { origin: 'https://shop.example.com' } } };
  const form = { getAttribute: (name) => name === 'action' ? '/submit' : null };
  const submit = {
    tagName: 'BUTTON',
    type: 'submit',
    nodeType: 1,
    baseURI: SHOP_URL,
    ownerDocument: document,
    textContent: 'Submit',
    hasAttribute: (name) => name === 'formaction',
    getAttribute: (name) => name === 'formaction' ? 'https://outside.test/submit' : null,
    form,
    matches: () => false,
  };
  const label = {
    tagName: 'LABEL',
    nodeType: 1,
    ownerDocument: document,
    control: submit,
    getAttribute: () => null,
    matches: () => false,
  };
  mockPointHit(controller, label);

  const hit = await controller.inspectPoint(1, { x: 10, y: 20 });

  assert.equal(hit.tag, 'button');
  assert.equal(hit.resolvedFormAction, 'https://outside.test/submit');
});

test('coordinate inspection resolves nodes in an isolated execution context', async () => {
  const controller = new CdpController();
  controller.modelPointToCss = () => ({ cssX: 10, cssY: 20 });
  controller.withSession = (_tab, run) => run({});
  const document = { defaultView: { frameElement: null, location: { origin: 'https://shop.example.com' } } };
  const isolatedHit = {
    tagName: 'A', nodeType: 1, baseURI: SHOP_URL, ownerDocument: document,
    getAttribute: (name) => name === 'href' ? 'https://outside.test/private' : name === 'aria-label' ? 'Continue' : null,
    matches: (selector) => selector.includes('a[href]'),
  };
  mockPointHit(controller, isolatedHit, {}, '', 19);

  const hit = await controller.inspectPoint(1, { x: 10, y: 20 });

  assert.equal(hit.resolvedHref, 'https://outside.test/private');
});

test('coordinate inspection retains the hit frame and OOPIF session', async () => {
  const controller = new CdpController();
  controller.modelPointToCss = () => ({ cssX: 10, cssY: 20 });
  controller.withSession = (_tab, run) => run({ tabId: 1 });
  const frameId = 'checkout-frame';
  const sessionId = 'checkout-session';
  controller.childSessions.set(sessionId, { sessionId, frameId, type: 'iframe' });
  const document = { defaultView: { frameElement: {}, location: { origin: 'https://pay.example.com' } } };
  const button = {
    tagName: 'BUTTON', nodeType: 1, ownerDocument: document, textContent: 'Continue',
    getAttribute: () => null, matches: () => false,
  };
  mockPointHit(controller, button, {}, frameId);

  const hit = await controller.inspectPoint(1, { x: 10, y: 20 });

  assert.deepEqual([hit.frameId, hit.sessionId, hit.sourceOrigin], [frameId, sessionId, 'https://pay.example.com']);
});

for (const kind of ['link', 'submit']) {
  test(`coordinate approval shows and rechecks the outer ${kind} destination across shadow hosts`, async () => {
    const controller = new CdpController();
    controller.modelPointToCss = () => ({ cssX: 10, cssY: 20 });
    controller.withSession = (_tab, run) => run({});
    const document = { defaultView: { frameElement: null, location: { origin: 'https://shop.example.com' } } };
    let destination = 'https://pay.example.com/first';
    const isLink = kind === 'link';
    const activation = {
      tagName: isLink ? 'A' : 'BUTTON',
      type: isLink ? '' : 'submit',
      nodeType: 1,
      baseURI: SHOP_URL,
      ownerDocument: document,
      textContent: 'Continue',
      matches: (selector) => selector.includes(isLink ? 'a[href]' : 'button'),
      getAttribute: (name) => isLink && name === 'href'
        ? destination
        : name === 'aria-label' ? 'Continue' : null,
      hasAttribute: () => false,
      form: isLink ? null : { getAttribute: (name) => name === 'action' ? destination : null },
    };
    const hit = { nodeType: 1, matches: (selector) => selector.includes('[role="button"]'), getRootNode: () => nested.shadowRoot };
    const nested = {
      shadowRoot: { get host() { return nested; }, elementFromPoint: () => hit },
      getRootNode: () => host.shadowRoot,
    };
    const host = {
      parentElement: { parentElement: activation },
      shadowRoot: { get host() { return host; }, elementFromPoint: () => nested },
    };
    mockPointHit(controller, hit);
    const cards = [];
    const loop = loopWith({
      cdpController: controller,
      confirmRiskyActions: true,
      onConfirmRisky: async (info) => {
        cards.push(info.targetHost);
        destination = 'https://pay.example.com/second';
        return 'allow';
      },
    });
    assert.deepEqual(await enforce(loop, SHOP_URL, { action: 'click_at', x: 10, y: 20 }), { status: 'skip' });
    assert.deepEqual(cards, ['pay.example.com']);
  });
}

for (const kind of ['link', 'submit']) {
  test(`coordinate approval reads and rechecks a ${kind} inside a closed shadow root`, async () => {
    const controller = new CdpController();
    controller.modelPointToCss = () => ({ cssX: 10, cssY: 20 });
    controller.withSession = (_tab, run) => run({});
    const document = {
      URL: SHOP_URL,
      defaultView: { frameElement: null, location: { origin: 'https://shop.example.com' } },
    };
    const closedRoot = {};
    const host = { tagName: 'CHECKOUT-COMPONENT', getAttribute: () => null };
    closedRoot.host = host;
    let destination = 'https://pay.example.com/first';
    const isLink = kind === 'link';
    const activation = {
      tagName: isLink ? 'A' : 'BUTTON',
      type: isLink ? '' : 'submit',
      nodeType: 1,
      baseURI: SHOP_URL,
      ownerDocument: document,
      textContent: 'Continue',
      getRootNode: () => closedRoot,
      matches: (selector) => selector.includes(isLink ? 'a[href]' : 'button'),
      getAttribute: (name) => isLink && name === 'href'
        ? destination
        : name === 'aria-label' ? 'Continue' : null,
      hasAttribute: () => false,
      form: isLink ? null : { getAttribute: (name) => name === 'action' ? destination : null },
    };
    mockPointHit(controller, activation);
    const point = { x: 10, y: 20 };
    const hit = await controller.inspectPoint(1, point);
    assert.equal(isLink ? hit.resolvedHref : hit.resolvedFormAction, destination);
    const cards = [];
    const loop = loopWith({
      cdpController: controller,
      confirmRiskyActions: true,
      onConfirmRisky: async (info) => {
        cards.push(info.targetHost);
        destination = 'https://pay.example.com/second';
        return 'allow';
      },
    });
    assert.deepEqual(await enforce(loop, SHOP_URL, { action: 'click_at', ...point }), { status: 'skip' });
    assert.deepEqual(cards, ['pay.example.com']);
  });
}

test('coordinate inspection refuses a closed shadow host when CDP cannot identify its inner target', async () => {
  const controller = new CdpController();
  controller.modelPointToCss = () => ({ cssX: 10, cssY: 20 });
  controller.withSession = (_tab, run) => run({});
  const host = { nodeType: 1, tagName: 'CHECKOUT-COMPONENT' };
  mockPointHit(controller, host, { shadowRoots: [{ shadowRootType: 'closed' }] });

  assert.equal(await controller.inspectPoint(1, { x: 10, y: 20 }), null);
  const closedRoot = { nodeType: 11, host };
  mockPointHit(controller, closedRoot, { shadowRootType: 'closed' });
  assert.equal(await controller.inspectPoint(1, { x: 10, y: 20 }), null);
});

test('a block rule on both the page and the form destination names the destination host in the block reason', async () => {
  const loop = loopWith({ riskyHostRules: [{ host: 'shop.example.com', mode: 'block' }, { host: 'pay.example.com', mode: 'block' }] });
  const res = await enforce(loop, SHOP_URL, ENTER_SUBMIT, ENTER_FIELD);
  assert.equal(res.status, 'blocked');
  assert.match(res.reason, /차단 규칙\(pay\.example\.com\)/);
  assert.match(res.reason, /목적지 pay\.example\.com/);
});

test('clicking a text field does not check the form destination it would submit to', async () => {
  const loop = loopWith({ riskyHostRules: [{ host: 'pay.example.com', mode: 'block' }] });
  assert.deepEqual(await enforce(loop, SHOP_URL, { action: 'click', ref: 4 }, ENTER_FIELD), { status: 'allow' });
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

test('a scheduled run stops at a risky click under an allow rule, with or without allowRisky', async () => {
  for (const allowRisky of [false, true]) {
    const loop = loopWith({
      isScheduled: true,
      allowRisky,
      confirmRiskyActions: true,
      riskyHostRules: [{ host: 'shop.example.com', mode: 'allow' }],
    });
    const res = await enforce(loop, SHOP_URL, { action: 'click', ref: 2 }, PAY_BUTTON);
    assert.equal(res.status, 'needs_confirm', `allowRisky=${allowRisky}`);
    assert.equal(loop.isStopped, true);
  }
});

test('a block rule on the destination of observe_origin refuses the origin change', async () => {
  const statuses = [];
  const loop = loopWith({ riskyHostRules: [{ host: 'pay.example.com', mode: 'block' }], onStatusChange: (entry) => statuses.push(entry) });
  const res = await enforce(loop, '', { action: 'observe_origin', url: 'https://pay.example.com/checkout' });
  assert.equal(res.status, 'stop');
  assert.equal(loop.stopOutcome, 'error');
  assert.equal(loop.isStopped, true);
  assert.equal(loop.actionGuard.blockedStreak, 0);
  assert.deepEqual(statuses, [{ status: 'error', text: res.reason }]);
});

for (const [mode, options, outcome, status] of [
  ['block rule', { riskyHostRules: [{ host: 'pay.example.com', mode: 'block' }] }, 'error', 'error'],
  ['user stops', { confirmRiskyActions: true, onConfirmRisky: async () => 'stop' }, 'stopped', 'stopped'],
  ['scheduled confirmation', { isScheduled: true, riskyHostRules: [{ host: 'pay.example.com', mode: 'confirm' }] }, 'needs_confirm', 'error'],
]) {
  test(`observeTurn preserves the stop outcome for ${mode}`, async (t) => {
    const previous = globalThis.chrome;
    t.after(() => { globalThis.chrome = previous; });
    const url = 'https://pay.example.com/checkout';
    globalThis.chrome = { tabs: { get: async () => ({ id: 1, windowId: 1, url }) } };
    const statuses = [];
    const loop = loopWith({ ...options, onStatusChange: (entry) => statuses.push(entry) });
    loop.tabs.reset(1);
    loop.lastObservedOrigin = 'https://shop.example.com';
    loop.observationDocument = async () => ({ id: 'payment-document', url });
    loop.observePage = async () => assert.fail('blocked observation must not read the page');
    const response = await observeTurn(loop, {}, {
      abortController: new AbortController(),
      checkReadContinuation() {},
    });
    assert.equal(loop.isStopped, true);
    assert.equal(loop.stopOutcome, outcome);
    assert.deepEqual(response.result, { success: false, outcome, reason: loop.stopReason });
    assert.deepEqual(statuses, [{ status, text: loop.stopReason }]);
  });
}

test('a block rule on the destination refuses cross-origin links and forms with the global confirm setting off', async () => {
  const cases = [
    ['submit form', { ref: 2, tag: 'button', text: '제출', flags: {}, resolvedFormAction: 'https://pay.example.com/checkout' }],
    ['결제하기 form', { ref: 2, tag: 'button', text: '결제하기', flags: {}, resolvedFormAction: 'https://pay.example.com/checkout' }],
    ['이동 link', { ref: 2, tag: 'a', text: '이동', flags: {}, resolvedHref: 'https://pay.example.com/checkout' }],
    ['결제하기 link', { ref: 2, tag: 'a', text: '결제하기', flags: {}, resolvedHref: 'https://pay.example.com/checkout' }],
  ];
  for (const [label, target] of cases) {
    const loop = loopWith({ confirmRiskyActions: false, riskyHostRules: [{ host: 'pay.example.com', mode: 'block' }] });
    const res = await enforce(loop, SHOP_URL, { action: 'click', ref: 2 }, target);
    assert.equal(res.status, 'blocked', label);
    assert.match(res.reason, /차단 규칙\(pay\.example\.com\)/, label);
  }
});

test('a trailing dot on the destination hostname does not slip past its block rule', async () => {
  const rules = [{ host: 'pay.example.com', mode: 'block' }];
  const dotted = 'https://pay.example.com./checkout';
  assert.equal((await enforce(loopWith({ riskyHostRules: rules }), SHOP_URL, { action: 'click', ref: 2 }, { ref: 2, tag: 'a', text: '이동', flags: {}, resolvedHref: dotted })).status, 'blocked');
  assert.equal((await enforce(loopWith({ riskyHostRules: rules }), SHOP_URL, { action: 'click', ref: 2 }, { ref: 2, tag: 'button', text: '결제하기', flags: {}, resolvedFormAction: dotted })).status, 'blocked');
});

test('an allow rule on the page does not auto-allow a risky click that goes to another host', async () => {
  const prompts = [];
  const loop = loopWith({
    confirmRiskyActions: true,
    riskyHostRules: [{ host: 'shop.example.com', mode: 'allow' }],
    onConfirmRisky: async (info) => {
      prompts.push(info.kind);
      return 'skip';
    },
  });
  const res = await enforce(loop, SHOP_URL, { action: 'click', ref: 2 }, { ref: 2, tag: 'a', text: '결제하기', flags: {}, resolvedHref: 'https://pay.example.com/checkout' });
  assert.equal(res.status, 'skip');
  assert.deepEqual(prompts, ['risky_click']);
});

const PAY_POINT = { ...PAY_BUTTON, activationBackendNodeId: 42 };
const CANCEL_POINT = { ...PAY_POINT, text: '취소' };

test('an allow rule skips a coordinate click whose target changes before it runs', async () => {
  const inspected = [PAY_POINT, CANCEL_POINT];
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
    cdpController: { inspectPoint: async () => ({ ...PAY_POINT }) },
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

test('a block rule on the destination holds even when the destination origin was already confirmed or allowed for the run', async () => {
  const blockRules = [{ host: 'pay.example.com', mode: 'block' }];
  const loops = [
    ['confirmed origin', () => {
      const loop = loopWith({ riskyHostRules: blockRules });
      loop.actionGuard.riskyState = createRiskyState({ confirmedOrigins: ['https://pay.example.com'] });
      return loop;
    }],
    ['allowed host', () => loopWith({ riskyHostRules: blockRules, allowedHosts: ['pay.example.com'] })],
  ];
  const actions = [
    ['navigate', { action: 'navigate', url: 'https://pay.example.com/checkout' }, null],
    ['link', { action: 'click', ref: 2 }, { ref: 2, tag: 'a', text: '이동', flags: {}, resolvedHref: 'https://pay.example.com/checkout' }],
    ['form', { action: 'click', ref: 2 }, { ref: 2, tag: 'button', text: '제출', flags: {}, resolvedFormAction: 'https://pay.example.com/checkout' }],
  ];
  for (const [setupLabel, makeLoop] of loops) {
    for (const [label, action, target] of actions) {
      const res = await enforce(makeLoop(), SHOP_URL, action, target);
      assert.equal(res.status, 'blocked', `${setupLabel} ${label}`);
      assert.match(res.reason, /차단 규칙\(pay\.example\.com\)/, `${setupLabel} ${label}`);
    }
  }
});

test('an allow rule on a confirmed destination does not skip the card for a risky click on the page', async () => {
  const prompts = [];
  const loop = loopWith({
    confirmRiskyActions: true,
    riskyHostRules: [{ host: 'pay.example.com', mode: 'allow' }],
    onConfirmRisky: async (info) => {
      prompts.push(info.kind);
      return 'skip';
    },
  });
  loop.actionGuard.riskyState = createRiskyState({ confirmedOrigins: ['https://pay.example.com'] });
  const res = await enforce(loop, SHOP_URL, { action: 'click', ref: 2 }, { ref: 2, tag: 'a', text: '결제하기', flags: {}, resolvedHref: 'https://pay.example.com/checkout' });
  assert.equal(res.status, 'skip');
  assert.deepEqual(prompts, ['risky_click']);
});

test('a confirm rule on a confirmed destination asks before a risky click on the page', async () => {
  const prompts = [];
  const loop = loopWith({
    riskyHostRules: [{ host: 'pay.example.com', mode: 'confirm' }],
    onConfirmRisky: async (info) => {
      prompts.push(info.kind);
      return 'allow';
    },
  });
  loop.actionGuard.riskyState = createRiskyState({ confirmedOrigins: ['https://pay.example.com'] });
  assert.deepEqual(await enforce(loop, SHOP_URL, { action: 'click', ref: 2 }, { ref: 2, tag: 'a', text: '결제하기', flags: {}, resolvedHref: 'https://pay.example.com/checkout' }), { status: 'allow' });
  assert.deepEqual(prompts, ['risky_click']);
});

const PAY_CHECKOUT = 'https://pay.example.com/checkout';
const PAY_LINK = { ref: 2, tag: 'a', text: '이동', flags: {}, resolvedHref: PAY_CHECKOUT };

function confirmedPayLoop(options = {}) {
  const loop = loopWith({ riskyHostRules: [{ host: 'pay.example.com', mode: 'confirm' }], ...options });
  loop.actionGuard.riskyState = createRiskyState({ confirmedOrigins: ['https://pay.example.com'] });
  return loop;
}

test('a confirm rule asks every time a confirmed destination is reached', async () => {
  const prompts = [];
  const loop = confirmedPayLoop({
    onConfirmRisky: async (info) => {
      prompts.push(`${info.kind} ${info.targetHost}`);
      return 'allow';
    },
  });
  assert.deepEqual(await enforce(loop, SHOP_URL, { action: 'navigate', url: PAY_CHECKOUT }), { status: 'allow' });
  assert.deepEqual(await enforce(loop, SHOP_URL, { action: 'click', ref: 2 }, PAY_LINK), { status: 'allow' });
  assert.deepEqual(await enforce(loop, SHOP_URL, { action: 'navigate', url: PAY_CHECKOUT }), { status: 'allow' });
  assert.deepEqual(prompts, Array(3).fill('host_rule_confirm pay.example.com'));
});

test('a scheduled run stops at a confirm rule on a confirmed destination, even when allowRisky is on', async () => {
  const prompts = [];
  for (const [action, target] of [[{ action: 'navigate', url: PAY_CHECKOUT }, null], [{ action: 'click', ref: 2 }, PAY_LINK]]) {
    const loop = confirmedPayLoop({
      isScheduled: true,
      allowRisky: true,
      onConfirmRisky: async () => {
        prompts.push('called');
        return 'allow';
      },
    });
    assert.equal((await enforce(loop, SHOP_URL, action, target)).status, 'needs_confirm');
    assert.equal(loop.isStopped, true);
  }
  assert.deepEqual(prompts, []);
});

test('a block rule on the current host leaves same-origin navigation alone', async () => {
  const loop = loopWith({ riskyHostRules: [{ host: 'shop.example.com', mode: 'block' }] });
  assert.deepEqual(await enforce(loop, SHOP_URL, { action: 'navigate', url: 'https://shop.example.com/checkout' }), { status: 'allow' });
});

test('a blocked action in a batch stops the batch before the remaining actions run', async () => {
  const loop = loopWith({ riskyHostRules: [{ host: 'pay.example.com', mode: 'block' }] });
  const executed = [];
  loop.executeAction = async (sub) => {
    executed.push(sub.action);
    return { ok: true };
  };
  const batch = {
    action: 'batch',
    reason: 'check out',
    actions: [
      { action: 'navigate', url: 'https://pay.example.com/checkout' },
      { action: 'click', ref: 3 },
    ],
  };
  const outcome = await loop.runBatch({ url: SHOP_URL, title: '', visibleText: '', interactiveElements: [NEXT_BUTTON] }, batch, 'check out');
  assert.deepEqual(outcome, { ok: false });
  assert.deepEqual(executed, []);
  assert.equal(loop.history.at(-1).status, 'interrupted');
  assert.match(loop.history.at(-1).reason, /1\/2 actions: host rule blocked risky action/);
});

test('riskyHostBlocksRunStart refuses an MCP run only when the current tab host is blocked', () => {
  const block = normalizeRiskyHostRules([{ host: 'shop.example.com', mode: 'block', includeSubdomains: true }]);
  assert.equal(riskyHostBlocksRunStart(block, SHOP_URL), true);
  assert.equal(riskyHostBlocksRunStart(block, 'https://cart.shop.example.com/'), true);
  assert.equal(riskyHostBlocksRunStart(block, 'https://other.example.com/'), false);
  assert.equal(riskyHostBlocksRunStart(block, undefined), true);
  assert.equal(riskyHostBlocksRunStart(normalizeRiskyHostRules([{ host: 'shop.example.com', mode: 'confirm' }]), undefined), false);
});

function focusedDestinationLoop(focusedDestination, options = {}) {
  return loopWith({
    cdpController: { focusedKeyDestination: async () => focusedDestination },
    ...options,
  });
}

const ENTER_KEY = { action: 'press_key', key: 'Enter' };

test('three host-rule blocks in a row end the run as a failure', async () => {
  const loop = loopWith({ riskyHostRules: [{ host: 'shop.example.com', mode: 'block' }] });
  assert.equal((await enforce(loop, SHOP_URL, { action: 'click', ref: 2 }, PAY_BUTTON)).status, 'blocked');
  assert.equal((await enforce(loop, SHOP_URL, { action: 'click', ref: 2 }, PAY_BUTTON)).status, 'blocked');
  const res = await enforce(loop, SHOP_URL, { action: 'click', ref: 2 }, PAY_BUTTON);
  assert.equal(res.status, 'stop');
  assert.match(res.reason, /3회 연속 시도되어 작업을 종료합니다/);
  assert.equal(loop.isStopped, true);
  assert.equal(loop.stopOutcome, 'error');
});

test('an executed action between host-rule blocks resets the blocked streak', async () => {
  const loop = loopWith({ riskyHostRules: [{ host: 'shop.example.com', mode: 'block' }] });
  const blocked = () => enforce(loop, SHOP_URL, { action: 'click', ref: 2 }, PAY_BUTTON);
  assert.equal((await blocked()).status, 'blocked');
  assert.equal((await blocked()).status, 'blocked');
  loop.recordSuccess(snapshotAt(SHOP_URL), { action: 'click', ref: 3 }, '', undefined);
  assert.equal((await blocked()).status, 'blocked');
  assert.equal((await blocked()).status, 'blocked');
  assert.equal(loop.isStopped, false);
});

test('a batch that reaches the blocked-action cap ends with the error outcome', async () => {
  const loop = loopWith({ riskyHostRules: [{ host: 'shop.example.com', mode: 'block' }] });
  await enforce(loop, SHOP_URL, { action: 'click', ref: 2 }, PAY_BUTTON);
  await enforce(loop, SHOP_URL, { action: 'click', ref: 2 }, PAY_BUTTON);
  const outcome = await loop.runBatch(
    { url: SHOP_URL, title: '', visibleText: '', interactiveElements: [PAY_BUTTON] },
    { action: 'batch', reason: 'pay', actions: [{ action: 'click', ref: 2 }] },
    'pay',
  );
  assert.equal(outcome.aborted, true);
  assert.equal(outcome.outcome, 'error');
  assert.match(outcome.reason, /3회 연속 시도되어 작업을 종료합니다/);
});

test('an allow-only host rule with the global confirm setting off skips the risky check without reading the page', async () => {
  const inspected = [];
  const loop = loopWith({
    riskyHostRules: [{ host: 'shop.example.com', mode: 'allow' }],
    cdpController: {
      inspectPoint: async () => {
        inspected.push('called');
        return PAY_BUTTON;
      },
    },
  });
  assert.deepEqual(await enforce(loop, SHOP_URL, { action: 'click_at', x: 10, y: 20 }), { status: 'allow' });
  assert.deepEqual(inspected, []);
});

test('a block rule on the focused form destination refuses an Enter key press', async () => {
  const loop = focusedDestinationLoop('https://pay.example.com/checkout', { riskyHostRules: [{ host: 'pay.example.com', mode: 'block' }] });
  const res = await enforce(loop, SHOP_URL, ENTER_KEY);
  assert.equal(res.status, 'blocked');
  assert.match(res.reason, /차단 규칙\(pay\.example\.com\)/);
});

test('an Enter key press with an unreadable focused element asks before running under a block rule', async () => {
  const logs = [];
  const prompts = [];
  const loop = focusedDestinationLoop(null, {
    riskyHostRules: [{ host: 'pay.example.com', mode: 'block' }],
    onStepLog: (entry) => logs.push(entry),
    onConfirmRisky: async (info) => {
      prompts.push(info.kind);
      return 'skip';
    },
  });
  assert.deepEqual(await enforce(loop, SHOP_URL, ENTER_KEY), { status: 'skip' });
  assert.deepEqual(prompts, ['unverified_destination']);
  assert.equal(logs[0].badge, 'auto');
  assert.equal(logs[0].status, '목적지 미확인');
  assert.match(logs[0].reason, /이 키 입력의 목적지를 확인하지 못했습니다/);
});

test('an unreadable focused element asks before an Enter key press under a confirm rule', async () => {
  const prompts = [];
  const loop = focusedDestinationLoop(null, {
    riskyHostRules: [{ host: 'pay.example.com', mode: 'confirm' }],
    onConfirmRisky: async (info) => {
      prompts.push(info.kind);
      return 'allow';
    },
  });
  assert.deepEqual(await enforce(loop, SHOP_URL, ENTER_KEY), { status: 'skip' });
  assert.deepEqual(prompts, ['unverified_destination']);
});

test('an allow rule on the page host does not skip the card for an unreadable Enter key press when a block rule exists', async () => {
  const prompts = [];
  const loop = focusedDestinationLoop(null, {
    riskyHostRules: [{ host: 'shop.example.com', mode: 'allow' }, { host: 'pay.example.com', mode: 'block' }],
    onConfirmRisky: async (info) => {
      prompts.push(info.kind);
      return 'skip';
    },
  });
  assert.deepEqual(await enforce(loop, SHOP_URL, ENTER_KEY), { status: 'skip' });
  assert.deepEqual(prompts, ['unverified_destination']);
});

test('a page-host confirm rule names the unverified destination on the card for an unreadable Enter key press', async () => {
  const prompts = [];
  const loop = focusedDestinationLoop(null, {
    riskyHostRules: [{ host: 'shop.example.com', mode: 'confirm' }],
    onConfirmRisky: async (info) => {
      prompts.push(info);
      return 'skip';
    },
  });
  assert.deepEqual(await enforce(loop, SHOP_URL, ENTER_KEY), { status: 'skip' });
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].kind, 'unverified_destination');
  assert.equal(prompts[0].targetHost, '목적지 미확인');
});

test('an unreadable focused element runs an Enter key press without asking when the only rules are allow rules', async () => {
  const prompts = [];
  const loop = focusedDestinationLoop(null, {
    riskyHostRules: [{ host: 'shop.example.com', mode: 'allow' }],
    onConfirmRisky: async (info) => {
      prompts.push(info.kind);
      return 'skip';
    },
  });
  assert.deepEqual(await enforce(loop, SHOP_URL, ENTER_KEY), { status: 'allow' });
  assert.deepEqual(prompts, []);
});

test('a scheduled run stops at an unreadable Enter key press even when allowRisky is on', async () => {
  const loop = focusedDestinationLoop(null, {
    isScheduled: true,
    allowRisky: true,
    riskyHostRules: [{ host: 'pay.example.com', mode: 'block' }],
  });
  const res = await enforce(loop, SHOP_URL, ENTER_KEY);
  assert.equal(res.status, 'needs_confirm');
  assert.equal(loop.isStopped, true);
});

test('an approved Enter key press is skipped when its destination is still unreadable', async () => {
  const loop = focusedDestinationLoop(null, {
    riskyHostRules: [{ host: 'pay.example.com', mode: 'block' }],
    onConfirmRisky: async () => 'allow',
  });
  assert.deepEqual(await enforce(loop, SHOP_URL, ENTER_KEY), { status: 'skip' });
});

test('an Enter key press into a same-origin form is not checked against the destination rules', async () => {
  const loop = focusedDestinationLoop('https://shop.example.com/search', { riskyHostRules: [{ host: 'pay.example.com', mode: 'block' }] });
  assert.deepEqual(await enforce(loop, SHOP_URL, ENTER_KEY), { status: 'allow' });
});

test('a confirm rule on the focused form destination asks before an Enter key press', async () => {
  const prompts = [];
  const loop = focusedDestinationLoop('https://pay.example.com/checkout', {
    riskyHostRules: [{ host: 'pay.example.com', mode: 'confirm' }],
    onConfirmRisky: async (info) => {
      prompts.push(info.kind);
      return 'skip';
    },
  });
  assert.deepEqual(await enforce(loop, SHOP_URL, ENTER_KEY), { status: 'skip' });
  assert.deepEqual(prompts, ['press_key']);
});

test('a block rule on the focused submit button destination refuses a Space key press', async () => {
  const loop = focusedDestinationLoop('https://pay.example.com/checkout', { riskyHostRules: [{ host: 'pay.example.com', mode: 'block' }] });
  const res = await enforce(loop, SHOP_URL, { action: 'press_key', key: 'Space' });
  assert.equal(res.status, 'blocked');
  assert.match(res.reason, /차단 규칙\(pay\.example\.com\)/);
});

test('a Space key press on a focused text input or link is allowed under a block rule', async () => {
  const loop = focusedDestinationLoop('', { riskyHostRules: [{ host: 'pay.example.com', mode: 'block' }] });
  assert.deepEqual(await enforce(loop, SHOP_URL, { action: 'press_key', key: 'Space' }), { status: 'allow' });
});

test('a confirm rule on the focused form destination names the destination host on the card', async () => {
  const infos = [];
  const loop = focusedDestinationLoop('https://pay.example.com/checkout', {
    riskyHostRules: [{ host: 'pay.example.com', mode: 'confirm' }],
    onConfirmRisky: async (info) => {
      infos.push(info);
      return 'skip';
    },
  });
  assert.deepEqual(await enforce(loop, SHOP_URL, ENTER_KEY), { status: 'skip' });
  assert.equal(infos[0].kind, 'press_key');
  assert.equal(infos[0].targetHost, 'pay.example.com');
});

test('a block rule on the focused form destination names the destination host in the block reason', async () => {
  const loop = focusedDestinationLoop('https://checkout.pay.example.com/checkout', {
    riskyHostRules: [{ host: 'pay.example.com', mode: 'block', includeSubdomains: true }],
  });
  const res = await enforce(loop, SHOP_URL, ENTER_KEY);
  assert.equal(res.status, 'blocked');
  assert.match(res.reason, /차단 규칙\(pay\.example\.com\)/);
  assert.match(res.reason, /키보드로 동작 실행\(목적지 checkout\.pay\.example\.com\)/);
});

test('a confirmed Enter key press is skipped when the focused destination changes before it runs', async () => {
  const destinations = ['https://pay.example.com/checkout', 'https://pay.example.com/other'];
  const logs = [];
  const loop = loopWith({
    cdpController: { focusedKeyDestination: async () => destinations.shift() },
    riskyHostRules: [{ host: 'pay.example.com', mode: 'confirm' }],
    onConfirmRisky: async () => 'allow',
    onStepLog: (entry) => logs.push(entry),
  });
  assert.deepEqual(await enforce(loop, SHOP_URL, ENTER_KEY), { status: 'skip' });
  assert.equal(logs.at(-1).status, '건너뜀');
});

test('a confirmed Enter key press runs when the focused destination is unchanged', async () => {
  const loop = focusedDestinationLoop('https://pay.example.com/checkout', {
    riskyHostRules: [{ host: 'pay.example.com', mode: 'confirm' }],
    onConfirmRisky: async () => 'allow',
  });
  assert.deepEqual(await enforce(loop, SHOP_URL, ENTER_KEY), { status: 'allow' });
});

test('approved literal spaces and activation aliases dispatch the expected keyboard events', async () => {
  const controller = new CdpController();
  const destination = 'https://pay.example.com/checkout';
  controller.withSession = (tabId, run) => run({ tabId });
  const checkedKeys = [];
  controller.focusedKeyDestination = async (_tabId, { key }) => {
    checkedKeys.push(key);
    return destination;
  };
  const events = [];
  controller.sendCommand = async (_target, method, params) => {
    if (method === 'Input.dispatchKeyEvent') events.push(params);
  };
  const cards = [];
  const loop = loopWith({
    cdpController: controller,
    confirmRiskyActions: true,
    onConfirmRisky: async ({ kind, targetHost }) => {
      cards.push([kind, targetHost]);
      return 'allow';
    },
  });
  loop.targetTabId = 1;
  for (const [input, key, code, windowsVirtualKeyCode, text, modifiers, isKeypad] of [
    [' ', ' ', 'Space', 32, ' ', 0],
    ['Ctrl+ ', ' ', 'Space', 32, undefined, 2],
    ['Spacebar', ' ', 'Space', 32, ' ', 0],
    ['Return', 'Enter', 'Enter', 13, '\r', 0],
    ['NumpadEnter', 'Enter', 'NumpadEnter', 13, '\r', 0, true],
  ]) {
    const action = { action: 'press_key', key: input };
    const decision = await enforce(loop, SHOP_URL, action);
    assert.deepEqual(decision, { status: 'allow' }, input);
    assert.deepEqual(cards.splice(0), [['press_key', 'pay.example.com']], input);
    const destinationKey = key === ' ' ? 'Space' : 'Enter';
    assert.deepEqual(checkedKeys.splice(0), [destinationKey, destinationKey], input);
    assert.deepEqual(events, [], input);
    assert.deepEqual(await loop.executeAction(action), { ok: true }, input);
    const event = { key, code, windowsVirtualKeyCode, modifiers, ...(isKeypad ? { isKeypad } : {}) };
    assert.deepEqual(events.splice(0), [
      text ? { ...event, type: 'keyDown', text } : { ...event, type: 'rawKeyDown' },
      { ...event, type: 'keyUp' },
    ], input);
  }
});

test('an allow rule that skips the Enter key card still skips the press when the focused destination changes', async () => {
  const destinations = ['https://shop.example.com/checkout', 'https://shop.example.com/other'];
  const loop = loopWith({
    cdpController: { focusedKeyDestination: async () => destinations.shift() },
    riskyHostRules: [{ host: 'shop.example.com', mode: 'allow' }],
    confirmRiskyActions: true,
  });
  assert.deepEqual(await enforce(loop, SHOP_URL, ENTER_KEY), { status: 'skip' });
});

test('read-only actions between host-rule blocks do not reset the blocked streak', async () => {
  const loop = loopWith({ riskyHostRules: [{ host: 'shop.example.com', mode: 'block' }] });
  const blocked = () => enforce(loop, SHOP_URL, { action: 'click', ref: 2 }, PAY_BUTTON);
  const read = () => loop.recordSuccess(snapshotAt(SHOP_URL), { action: 'read' }, '', undefined);
  assert.equal((await blocked()).status, 'blocked');
  read();
  assert.equal((await blocked()).status, 'blocked');
  read();
  const res = await blocked();
  assert.equal(res.status, 'stop');
  assert.match(res.reason, /3회 연속 시도되어 작업을 종료합니다/);
  assert.equal(loop.isStopped, true);
  assert.equal(loop.stopOutcome, 'error');
});

test('failing read-only actions between host-rule blocks do not reset the blocked streak', async () => {
  const loop = loopWith({ riskyHostRules: [{ host: 'shop.example.com', mode: 'block' }] });
  const blocked = () => enforce(loop, SHOP_URL, { action: 'click', ref: 2 }, PAY_BUTTON);
  const failedFind = () => loop.recordFailure(snapshotAt(SHOP_URL), { action: 'find', text: '결제' }, 'not_found');
  assert.equal((await blocked()).status, 'blocked');
  failedFind();
  assert.equal((await blocked()).status, 'blocked');
  failedFind();
  const res = await blocked();
  assert.equal(res.status, 'stop');
  assert.match(res.reason, /3회 연속 시도되어 작업을 종료합니다/);
  assert.equal(loop.isStopped, true);
  assert.equal(loop.stopOutcome, 'error');
});

test('coordinate inspection checks both label and associated control ancestor destinations', async () => {
  const controller = new CdpController();
  controller.modelPointToCss = () => ({ cssX: 10, cssY: 20 });
  controller.withSession = (_tab, run) => run({});
  const document = { defaultView: { location: { origin: 'https://shop.example.com' } } };
  const anchor = (href) => ({
    tagName: 'A', nodeType: 1, baseURI: SHOP_URL, ownerDocument: document,
    getAttribute: (name) => ({ href, target: '_blank' })[name] ?? null,
    matches: (selector) => selector.includes('a[href]') || selector === 'a, area',
  });
  const submit = {
    tagName: 'BUTTON', type: 'submit', nodeType: 1, baseURI: SHOP_URL,
    ownerDocument: document, parentElement: anchor('https://outside.test/path'),
    form: { getAttribute: () => null },
    getAttribute: () => null, hasAttribute: () => false,
  };
  const label = {
    tagName: 'LABEL', nodeType: 1, ownerDocument: document,
    namespaceURI: 'http://www.w3.org/1999/xhtml',
    matches: (selector) => selector === 'label',
    control: submit, getAttribute: () => null,
  };
  mockPointHit(controller, label);
  const point = { x: 10, y: 20 };
  const hit = await controller.inspectPoint(1, point);
  assert.equal(hit.resolvedHref, 'https://outside.test/path');
  assert.equal(hit.opensNewTab, true);
  label.parentElement = anchor('https://elsewhere.test/path');
  assert.equal(await controller.inspectPoint(1, point), null);
  label.parentElement = null;
  label.control = undefined;
  assert.equal(await controller.inspectPoint(1, point), null);
});
