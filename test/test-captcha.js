import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import {
  captchaKindOfHost,
  captchaKindOfTokenName,
  captchaKindOfUrl,
  captchaSignature,
  detectCaptchaWidgets,
  formatCaptchaLines,
  manualCaptchaOf,
  needsManualCaptcha,
  summarizeCaptchas,
} from '../extension/agent/captcha/captcha-detection.js';
import { buildObservation, pageIdentities } from '../bridge/backends/observation-builder.js';
import { buildSessionPreamble } from '../bridge/backends/session-prompts.js';
import { extractAndValidateAction } from '../bridge/backends/action-parser.js';
import { classifyRiskyAction, createRiskyState } from '../extension/agent/risky-actions.js';
import { pageSignature } from '../extension/agent/snapshot/page-fingerprint.js';
import { AgentLoop } from '../extension/agent/loop/agent-loop.js';
import { CdpController } from '../extension/agent/cdp/cdp-controller.js';
import { getFrameContextScript } from '../extension/agent/snapshot/dom-snapshot.js';
import { formatObservation } from '../extension/mcp/mcp-panel.js';

test('captchaKindOfUrl recognizes provider frames and rejects lookalikes', () => {
  assert.equal(captchaKindOfUrl('https://www.google.com/recaptcha/api2/anchor?k=site'), 'recaptcha');
  assert.equal(captchaKindOfUrl('https://www.google.com/recaptcha/api2/bframe'), 'recaptcha');
  assert.equal(captchaKindOfUrl('https://www.recaptcha.net/recaptcha/api2/anchor'), 'recaptcha');
  assert.equal(captchaKindOfUrl('https://www.gstatic.com/recaptcha/releases/x/recaptcha__en.js'), 'recaptcha');
  assert.equal(captchaKindOfUrl('https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html'), 'hcaptcha');
  assert.equal(captchaKindOfUrl('https://js.hcaptcha.com/1/api.js'), 'hcaptcha');
  assert.equal(captchaKindOfUrl('https://challenges.cloudflare.com/turnstile/v0/api.js'), 'turnstile');
  assert.equal(captchaKindOfUrl('https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2'), 'turnstile');
  assert.equal(captchaKindOfUrl('https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1'), 'turnstile');
  assert.equal(captchaKindOfUrl('https://www.google.com/maps/embed?pb=xyz'), '');
  assert.equal(captchaKindOfUrl('https://challenges.cloudflare.com/cdn-cgi/'), '');
  assert.equal(captchaKindOfUrl('https://example.com/recaptcha-clone'), '');
  assert.equal(captchaKindOfUrl('https://recaptcha.evil.example/api2/anchor'), '');
  assert.equal(captchaKindOfUrl('https://www.google.com.evil.example/recaptcha/api2/anchor'), '');
  assert.equal(captchaKindOfUrl('https://www.google.cn/recaptcha/api2/anchor'), 'recaptcha');
  assert.equal(captchaKindOfUrl('https://evilgstatic.com/recaptcha/api2/anchor'), '');
  assert.equal(captchaKindOfUrl('not a url'), '');

  assert.equal(captchaKindOfHost('https://challenges.cloudflare.com'), 'turnstile');
  assert.equal(captchaKindOfHost('https://newassets.hcaptcha.com'), 'hcaptcha');
  assert.equal(captchaKindOfHost('https://www.recaptcha.net'), 'recaptcha');
  assert.equal(captchaKindOfHost('https://www.google.com'), '');
  assert.equal(captchaKindOfHost('https://www.gstatic.com'), '');
  assert.equal(captchaKindOfHost('https://recaptcha.evil.example'), '');
  assert.equal(captchaKindOfHost('https://evilgstatic.com'), '');
});

test('captchaKindOfTokenName maps response field names', () => {
  assert.equal(captchaKindOfTokenName('g-recaptcha-response'), 'recaptcha');
  assert.equal(captchaKindOfTokenName('h-captcha-response'), 'hcaptcha');
  assert.equal(captchaKindOfTokenName('cf-turnstile-response'), 'turnstile');
  assert.equal(captchaKindOfTokenName('email'), '');
});

function fakeElement({ attrs = {}, value = '', textContent = '', className = '', src = '' } = {}) {
  return {
    getAttribute: (name) => attrs[name] ?? null,
    value,
    textContent,
    className,
    src,
    closest: () => null,
    contains: () => false,
  };
}

function fakeDocument(bySelectorPart) {
  return {
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null;
    },
    querySelectorAll(selector) {
      for (const [part, elements] of Object.entries(bySelectorPart)) {
        if (selector.includes(part)) return elements;
      }
      return [];
    },
  };
}

function withPageDocument({ url, pathname, document }, run) {
  const originalDocument = globalThis.document;
  const originalLocation = globalThis.location;
  globalThis.document = document;
  globalThis.location = { href: url, pathname };
  try {
    return run();
  } finally {
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
    if (originalLocation === undefined) delete globalThis.location;
    else globalThis.location = originalLocation;
  }
}

async function withFakeChrome(chromeValue, run) {
  const originalChrome = globalThis.chrome;
  globalThis.chrome = chromeValue;
  try {
    return await run();
  } finally {
    if (originalChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = originalChrome;
  }
}

test('in-page detection reads token fields, widget containers, and provider iframes on the host page', () => {
  const token = fakeElement({ attrs: { name: 'cf-turnstile-response' }, value: '' });
  const container = { ...fakeElement({ className: 'cf-turnstile' }), contains: (node) => node === token };
  const document = fakeDocument({
    response: [token],
    '.cf-turnstile': [container],
    'iframe[src]': [fakeElement({ src: 'https://challenges.cloudflare.com/turnstile/v0/f/abc' })],
  });
  const pending = withPageDocument({ url: 'https://shop.example/join', pathname: '/join', document }, () => detectCaptchaWidgets());
  assert.deepEqual(pending.map(({ kind, hasToken }) => ({ kind, hasToken })), [
    { kind: 'turnstile', hasToken: false },
  ]);

  token.value = 'token-from-page';
  const ready = withPageDocument({ url: 'https://shop.example/join', pathname: '/join', document }, () => detectCaptchaWidgets());
  assert.equal(ready.find((widget) => widget.kind === 'turnstile')?.hasToken, true);
});

test('in-page detection reads the reCAPTCHA anchor checkbox and spinner in the provider frame', () => {
  const checkbox = fakeElement({ attrs: { role: 'checkbox', 'aria-checked': 'false', 'aria-label': '' } });
  const document = fakeDocument({
    'role="checkbox"': [checkbox],
    spinner: [fakeElement({ className: 'recaptcha-checkbox-spinner' })],
  });
  const widgets = withPageDocument({
    url: 'https://www.google.com/recaptcha/api2/anchor?k=site',
    pathname: '/recaptcha/api2/anchor',
    document,
  }, () => detectCaptchaWidgets());
  const entry = widgets.find((widget) => widget.kind === 'recaptcha');
  assert.equal(entry?.checkboxChecked, false);
  assert.equal(entry?.verifying, true);
  assert.equal(entry?.challengeVisible, false);
});

test('in-page detection ignores hidden or zero-size spinners in the provider frame', () => {
  const originalGetComputedStyle = globalThis.getComputedStyle;
  const hiddenCases = [
    { display: 'none', visibility: 'visible', opacity: '1', rect: { width: 20, height: 20 } },
    { display: 'block', visibility: 'hidden', opacity: '1', rect: { width: 20, height: 20 } },
    { display: 'block', visibility: 'visible', opacity: '0', rect: { width: 20, height: 20 } },
    { display: 'block', visibility: 'visible', opacity: '1', rect: { width: 0, height: 0 } },
  ];
  try {
    for (const styleCase of hiddenCases) {
      const spinner = {
        ...fakeElement({ className: 'recaptcha-checkbox-spinner' }),
        getBoundingClientRect: () => styleCase.rect,
      };
      globalThis.getComputedStyle = () => styleCase;
      const widgets = withPageDocument({
        url: 'https://www.google.com/recaptcha/api2/anchor?k=site',
        pathname: '/recaptcha/api2/anchor',
        document: fakeDocument({ spinner: [spinner] }),
      }, () => detectCaptchaWidgets());
      assert.equal(widgets.find((widget) => widget.kind === 'recaptcha')?.verifying, false);
    }

    const visibleSpinner = {
      ...fakeElement({ className: 'recaptcha-checkbox-spinner' }),
      getBoundingClientRect: () => ({ width: 20, height: 20 }),
    };
    globalThis.getComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1' });
    const visibleWidgets = withPageDocument({
      url: 'https://www.google.com/recaptcha/api2/anchor?k=site',
      pathname: '/recaptcha/api2/anchor',
      document: fakeDocument({ spinner: [visibleSpinner] }),
    }, () => detectCaptchaWidgets());
    assert.equal(visibleWidgets.find((widget) => widget.kind === 'recaptcha')?.verifying, true);
  } finally {
    if (originalGetComputedStyle === undefined) delete globalThis.getComputedStyle;
    else globalThis.getComputedStyle = originalGetComputedStyle;
  }
});

test('in-page detection marks provider challenge documents only when challenge elements are visible', () => {
  const originalGetComputedStyle = globalThis.getComputedStyle;
  const hiddenCases = [
    { display: 'none', visibility: 'visible', opacity: '1', rect: { width: 300, height: 400 } },
    { display: 'block', visibility: 'hidden', opacity: '1', rect: { width: 300, height: 400 } },
    { display: 'block', visibility: 'visible', opacity: '0', rect: { width: 300, height: 400 } },
    { display: 'block', visibility: 'visible', opacity: '1', rect: { width: 0, height: 0 } },
  ];
  try {
    const emptyBframe = withPageDocument({
      url: 'https://www.google.com/recaptcha/api2/bframe',
      pathname: '/recaptcha/api2/bframe',
      document: fakeDocument({}),
    }, () => detectCaptchaWidgets());
    assert.equal(emptyBframe.find((widget) => widget.kind === 'recaptcha')?.challengeVisible, false);

    const emptyHcaptchaChallenge = withPageDocument({
      url: 'https://newassets.hcaptcha.com/captcha/v1/abc/static/challenge.html',
      pathname: '/captcha/v1/abc/static/challenge.html',
      document: fakeDocument({}),
    }, () => detectCaptchaWidgets());
    assert.equal(emptyHcaptchaChallenge.find((widget) => widget.kind === 'hcaptcha')?.challengeVisible, false);

    for (const styleCase of hiddenCases) {
      globalThis.getComputedStyle = () => styleCase;
      const hiddenEl = {
        ...fakeElement({}),
        getBoundingClientRect: () => styleCase.rect,
      };
      const hiddenRecaptcha = withPageDocument({
        url: 'https://www.google.com/recaptcha/api2/bframe',
        pathname: '/recaptcha/api2/bframe',
        document: fakeDocument({ 'rc-imageselect': [hiddenEl] }),
      }, () => detectCaptchaWidgets());
      assert.equal(hiddenRecaptcha.find((widget) => widget.kind === 'recaptcha')?.challengeVisible, false);

      const hiddenHcaptcha = withPageDocument({
        url: 'https://newassets.hcaptcha.com/captcha/v1/abc/static/challenge.html',
        pathname: '/captcha/v1/abc/static/challenge.html',
        document: fakeDocument({ 'challenge-container': [hiddenEl] }),
      }, () => detectCaptchaWidgets());
      assert.equal(hiddenHcaptcha.find((widget) => widget.kind === 'hcaptcha')?.challengeVisible, false);
    }

    globalThis.getComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1' });
    const visibleEl = {
      ...fakeElement({}),
      getBoundingClientRect: () => ({ width: 300, height: 400 }),
    };
    const recaptcha = withPageDocument({
      url: 'https://www.google.com/recaptcha/api2/bframe',
      pathname: '/recaptcha/api2/bframe',
      document: fakeDocument({ 'rc-imageselect': [visibleEl] }),
    }, () => detectCaptchaWidgets());
    assert.equal(recaptcha.find((widget) => widget.kind === 'recaptcha')?.challengeVisible, true);

    const hcaptcha = withPageDocument({
      url: 'https://newassets.hcaptcha.com/captcha/v1/abc/static/challenge.html',
      pathname: '/captcha/v1/abc/static/challenge.html',
      document: fakeDocument({ 'challenge-container': [visibleEl] }),
    }, () => detectCaptchaWidgets());
    assert.equal(hcaptcha.find((widget) => widget.kind === 'hcaptcha')?.challengeVisible, true);
  } finally {
    if (originalGetComputedStyle === undefined) delete globalThis.getComputedStyle;
    else globalThis.getComputedStyle = originalGetComputedStyle;
  }
});

test('hidden or collapsed parent iframe clears challengeVisible during frame collection', async () => {
  const collectWithOffset = async (offset, widgetOverrides = {}, extraElements = []) => {
    const ctl = new CdpController();
    ctl.frameContext = async () => offset;
    ctl.eachChildFrame = async () => ({
      visited: 1,
      unread: [],
      frameParents: new Map([['top', ''], ['bframe', 'top']]),
      results: [{ value: { scope: { target: { tabId: 1 }, contextId: 2 }, meta: { frameId: 'bframe', url: 'https://www.google.com/recaptcha/api2/bframe' }, refBases: [] } }],
    });
    ctl.evaluate = async () => ({
      url: 'https://www.google.com/recaptcha/api2/bframe',
      interactiveElements: extraElements,
      visibleText: '',
      captchaWidgets: [{
        kind: 'recaptcha',
        challengeVisible: true,
        verifying: true,
        checkboxChecked: true,
        refs: [12],
        seen: true,
        ...widgetOverrides,
      }],
    });
    const snapshot = { url: 'https://shop.example/join', viewport: { width: 800, height: 600 }, interactiveElements: [] };
    await ctl.collectChildFrames({ tabId: 1 }, snapshot);
    return snapshot;
  };

  const hiddenSnap = await collectWithOffset(
    { x: 0, y: 0, hostHidden: true },
    { hasToken: false },
    [{ ref: 12, role: 'checkbox', tag: 'div', type: '', sourceOrigin: 'https://www.google.com', captchaKind: 'recaptcha', checked: false }],
  );
  const hiddenByHost = hiddenSnap.captchaWidgets?.[0];
  assert.equal(hiddenByHost?.hasToken, null);
  assert.equal(hiddenByHost?.challengeVisible, false);
  assert.equal(hiddenByHost?.verifying, false);
  assert.equal(hiddenByHost?.checkboxChecked, null);
  assert.equal(hiddenByHost?.seen, false);
  assert.deepEqual(hiddenByHost?.refs, []);
  assert.deepEqual(hiddenSnap.captchaFrameUrls ?? [], []);
  assert.deepEqual(hiddenSnap.hiddenCaptchaFrameIds, ['bframe']);
  assert.ok(hiddenSnap.hiddenCaptchaFrameUrls?.includes('https://www.google.com/recaptcha/api2/bframe'));

  const visibleUrls = new Set(hiddenSnap.captchaFrameUrls || []);
  const hiddenUrls = new Set((hiddenSnap.hiddenCaptchaFrameUrls || []).filter((url) => !visibleUrls.has(url)));
  assert.deepEqual(summarizeCaptchas({
    widgets: hiddenSnap.captchaWidgets,
    frameUrls: (hiddenSnap.documentSources || []).map((source) => source?.url).filter((url) => url && !hiddenUrls.has(url)),
    elements: hiddenSnap.interactiveElements,
    hiddenFrameIds: hiddenSnap.hiddenCaptchaFrameIds,
  }), []);

  assert.deepEqual(summarizeCaptchas({
    widgets: [
      { kind: 'recaptcha', hasToken: true, seen: true },
      { kind: 'recaptcha', frameId: 'bframe', hasToken: false, seen: true },
    ],
    frameUrls: ['https://www.google.com/recaptcha/api2/bframe'],
    elements: [{ ref: 12, frameId: 'bframe', role: 'checkbox', tag: 'div', type: '', sourceOrigin: 'https://www.google.com', captchaKind: 'recaptcha', checked: false }],
    hiddenFrameIds: ['bframe'],
  }), [{
    kind: 'recaptcha',
    state: 'solved',
    hasToken: true,
    ref: null,
    refs: [],
  }]);

  const hiddenByClip = (await collectWithOffset({ x: 0, y: 0, clip: { left: 0, right: 0, top: 0, bottom: 0, collapsed: true } })).captchaWidgets?.[0];
  assert.equal(hiddenByClip?.hasToken, null);
  assert.equal(hiddenByClip?.challengeVisible, false);
  assert.equal(hiddenByClip?.verifying, false);
  assert.equal(hiddenByClip?.checkboxChecked, null);
  assert.equal(hiddenByClip?.seen, false);
  assert.deepEqual(hiddenByClip?.refs, []);
  const hiddenWithToken = (await collectWithOffset({ x: 0, y: 0, hostHidden: true }, { hasToken: true })).captchaWidgets?.[0];
  assert.equal(hiddenWithToken?.hasToken, null);
  assert.equal(hiddenWithToken?.seen, false);
  const visibleSnap = await collectWithOffset({ x: 0, y: 0 });
  const visible = visibleSnap.captchaWidgets?.[0];
  assert.equal(visible?.challengeVisible, true);
  assert.equal(visible?.verifying, true);
  assert.equal(visible?.checkboxChecked, true);
  assert.equal(visible?.seen, true);
  assert.deepEqual(visible?.refs, [12]);
  assert.ok(visibleSnap.captchaFrameUrls?.includes('https://www.google.com/recaptcha/api2/bframe'));

  const ctl = new CdpController();
  ctl.localFrameContext = async (_target, id) => (id === 'outer'
    ? { x: 0, y: 0, hostHidden: true, clip: { left: 0, right: 100, top: 0, bottom: 100, collapsed: false } }
    : { x: 10, y: 20, clip: { left: 0, right: 80, top: 0, bottom: 80, collapsed: false } });
  const nested = await ctl.frameContext({ tabId: 1 }, 'inner', new Map([['top', ''], ['outer', 'top'], ['inner', 'outer']]), new Map());
  assert.equal(nested.hostHidden, true);

  const evalFrameContext = (el, style, viewOverrides = {}) => {
    const view = { getComputedStyle: () => style, ...viewOverrides };
    Object.assign(el, {
      ownerDocument: { defaultView: view },
      getRootNode: () => ({ querySelectorAll: () => [] }),
      clientLeft: 0,
      clientTop: 0,
      clientWidth: el.getBoundingClientRect().width,
      clientHeight: el.getBoundingClientRect().height,
      offsetWidth: el.getBoundingClientRect().width,
      offsetHeight: el.getBoundingClientRect().height,
    });
    return new Function(`return (${getFrameContextScript()}).call(this)`).call(el);
  };
  assert.equal(evalFrameContext({ getBoundingClientRect: () => ({ left: 0, top: 0, width: 300, height: 400 }) }, { display: 'block', visibility: 'hidden', opacity: '1' }).hostHidden, true);
  assert.equal(evalFrameContext({ getBoundingClientRect: () => ({ left: 0, top: 0, width: 300, height: 400 }) }, { display: 'block', visibility: 'visible', opacity: '0' }).hostHidden, true);
  assert.equal(evalFrameContext({ getBoundingClientRect: () => ({ left: 0, top: 0, width: 300, height: 400 }), checkVisibility: () => false }, { display: 'block', visibility: 'visible', opacity: '1' }).hostHidden, true);
  assert.equal(evalFrameContext({ getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }) }, { display: 'block', visibility: 'visible', opacity: '1' }).hostHidden, true);
  assert.equal(evalFrameContext({ getBoundingClientRect: () => ({ left: -9999, top: 0, width: 300, height: 400 }) }, { display: 'block', visibility: 'visible', opacity: '1' }).hostHidden, true);
  assert.equal(evalFrameContext({ getBoundingClientRect: () => ({ left: 0, top: -9999, width: 300, height: 400 }) }, { display: 'block', visibility: 'visible', opacity: '1' }).hostHidden, true);
  assert.equal(evalFrameContext(
    { getBoundingClientRect: () => ({ left: 2000, top: 0, width: 300, height: 400 }) },
    { display: 'block', visibility: 'visible', opacity: '1', position: 'fixed' },
    { innerWidth: 1280, innerHeight: 800 },
  ).hostHidden, true);
  assert.equal('hostHidden' in evalFrameContext(
    { getBoundingClientRect: () => ({ left: 0, top: -500, width: 300, height: 400 }) },
    { display: 'block', visibility: 'visible', opacity: '1' },
    { scrollY: 1000 },
  ), false);
  assert.equal('hostHidden' in evalFrameContext({ getBoundingClientRect: () => ({ left: 0, top: 1200, width: 300, height: 400 }) }, { display: 'block', visibility: 'visible', opacity: '1' }), false);
  assert.equal('hostHidden' in evalFrameContext({ getBoundingClientRect: () => ({ left: 0, top: 0, width: 300, height: 400 }) }, { display: 'block', visibility: 'visible', opacity: '1' }), false);

  const ancestorStyleMap = new WeakMap();
  const ancestorDoc = { defaultView: { getComputedStyle: (node) => ancestorStyleMap.get(node) } };
  const hiddenParent = {
    ownerDocument: ancestorDoc,
    getRootNode: () => ({ querySelectorAll: () => [] }),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 300, height: 400 }),
    clientLeft: 0,
    clientTop: 0,
    clientWidth: 300,
    clientHeight: 400,
    offsetWidth: 300,
    offsetHeight: 400,
    parentElement: null,
  };
  const visibleIframe = {
    ownerDocument: ancestorDoc,
    getRootNode: () => ({ querySelectorAll: () => [] }),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 300, height: 400 }),
    clientLeft: 0,
    clientTop: 0,
    clientWidth: 300,
    clientHeight: 400,
    offsetWidth: 300,
    offsetHeight: 400,
    parentElement: hiddenParent,
  };
  ancestorStyleMap.set(hiddenParent, { display: 'block', visibility: 'visible', opacity: '0' });
  ancestorStyleMap.set(visibleIframe, { display: 'block', visibility: 'visible', opacity: '1' });
  assert.equal(new Function(`return (${getFrameContextScript()}).call(this)`).call(visibleIframe).hostHidden, true);
});

test('summarizeCaptchas merges host widget, frame checkbox, and token state', () => {
  const checkbox = {
    ref: 1234,
    role: 'checkbox',
    tag: 'div',
    type: '',
    sourceOrigin: 'https://www.google.com',
    captchaKind: 'recaptcha',
    ariaLabel: '',
    text: '',
    state: 'focused',
  };
  const unchecked = summarizeCaptchas({
    widgets: [{ kind: 'recaptcha', hasToken: false, checkboxChecked: null, verifying: false, challengeVisible: false, seen: true }],
    elements: [checkbox],
  });
  assert.deepEqual(unchecked, [{
    kind: 'recaptcha',
    state: 'checkbox',
    hasToken: false,
    ref: 1234,
    refs: [1234],
  }]);
  assert.equal(checkbox.captchaKind, 'recaptcha');

  const tokenReady = summarizeCaptchas({
    widgets: [{ kind: 'turnstile', hasToken: true, seen: true }],
    elements: [],
  });
  assert.equal(tokenReady[0]?.state, 'solved');
  assert.equal(tokenReady[0]?.hasToken, true);

  const checked = summarizeCaptchas({
    widgets: [{ kind: 'hcaptcha', checkboxChecked: true, seen: true }],
    elements: [],
  });
  assert.equal(checked[0]?.state, 'solved');
});

test('summarizeCaptchas links host human-verification checkbox ref and does not mutate frozen elements', () => {
  const humanBox = Object.freeze({
    ref: 55,
    role: 'checkbox',
    tag: 'div',
    type: '',
    ariaLabel: 'I am not a robot',
    text: '',
    state: '',
  });
  const textInput = Object.freeze({
    ref: 77,
    role: 'textbox',
    tag: 'input',
    type: 'text',
    name: 'captcha_code',
    placeholder: 'Enter captcha',
    state: '',
  });
  const result = summarizeCaptchas({
    widgets: [{ kind: 'hcaptcha', checkboxChecked: false, seen: true }],
    elements: [humanBox, textInput],
  });
  assert.deepEqual(result, [
    { kind: 'hcaptcha', state: 'checkbox', hasToken: false, ref: 55, refs: [55] },
    { kind: 'text', state: 'input', hasToken: false, ref: 77, refs: [77] },
  ]);
  assert.equal(humanBox.captchaKind, undefined);
  assert.equal(textInput.captchaKind, undefined);
});

test('same-provider widgets report each widget separately and wait for token on checked widget', () => {
  const fields = [
    fakeElement({ attrs: { name: 'g-recaptcha-response' }, value: 'ready' }),
    fakeElement({ attrs: { name: 'g-recaptcha-response' }, value: '' }),
  ];
  const widgets = withPageDocument({
    url: 'https://shop.example/join',
    document: fakeDocument({ response: fields }),
  }, () => detectCaptchaWidgets());
  assert.deepEqual(widgets.map((widget) => widget.hasToken), [true, false]);

  const elements = [
    { ref: 1, role: 'checkbox', captchaKind: 'recaptcha', state: 'checked' },
    { ref: 2, role: 'checkbox', captchaKind: 'recaptcha', state: '' },
  ];
  const mixed = summarizeCaptchas({
    widgets: [...widgets, { kind: 'recaptcha', checkboxChecked: true }, { kind: 'recaptcha', checkboxChecked: false }],
    elements,
  });
  assert.deepEqual(mixed, [
    { kind: 'recaptcha', state: 'solved', hasToken: true, ref: 1, refs: [1] },
    { kind: 'recaptcha', state: 'checkbox', hasToken: false, ref: 2, refs: [2] },
  ]);

  const [verifying] = summarizeCaptchas({
    widgets: [{ kind: 'recaptcha', hasToken: false }, { kind: 'recaptcha', checkboxChecked: true }],
  });
  assert.equal(verifying.state, 'verifying');
  assert.match(formatCaptchaLines([verifying])[0], /Wait for the next observation; do not click or submit yet/);

  const [tokenReady] = summarizeCaptchas({
    widgets: [{ kind: 'recaptcha', hasToken: true }, { kind: 'recaptcha', checkboxChecked: false }],
  });
  assert.equal(tokenReady.state, 'solved');
  assert.equal(tokenReady.hasToken, true);
  assert.doesNotMatch(formatCaptchaLines([tokenReady])[0], /click/i);

  const [solved] = summarizeCaptchas({
    widgets: [{ kind: 'recaptcha', hasToken: true }, { kind: 'recaptcha', checkboxChecked: true }],
  });
  assert.equal(solved.state, 'solved');
});

test('summarizeCaptchas keeps unread provider frames unknown and detects text captcha inputs', () => {
  const unknown = summarizeCaptchas({
    widgets: [],
    frameUrls: ['https://www.google.com/recaptcha/api2/anchor?k=site', 'https://www.google.com/maps/embed'],
    elements: [],
  });
  assert.deepEqual(unknown, [{
    kind: 'recaptcha',
    state: 'unknown',
    hasToken: false,
    ref: null,
    refs: [],
  }]);

  const text = summarizeCaptchas({
    widgets: [],
    elements: [
      { ref: 55, tag: 'input', type: 'text', name: 'captcha_code', placeholder: '보안문자 입력', ariaLabel: '', text: '', sourceOrigin: 'https://shop.example' },
      { ref: 56, tag: 'input', type: 'text', name: 'nickname', placeholder: '닉네임', ariaLabel: '', text: '', sourceOrigin: 'https://shop.example' },
      { ref: 57, tag: 'input', type: 'text', name: 'verification_code', placeholder: 'Enter verification code', ariaLabel: '', text: '', sourceOrigin: 'https://shop.example' },
      { ref: 58, tag: 'input', type: 'text', name: 'security_code', placeholder: 'CVC / Security code', ariaLabel: '', text: '', sourceOrigin: 'https://shop.example' },
      { ref: 59, tag: 'input', type: 'text', name: 'otp', placeholder: '인증 코드를 입력하세요', ariaLabel: '', text: '', sourceOrigin: 'https://shop.example' },
      { ref: 60, tag: 'input', type: 'text', name: 'code', placeholder: 'Enter the characters shown', ariaLabel: '', text: '', sourceOrigin: 'https://shop.example' },
    ],
  });
  assert.deepEqual(text, [{
    kind: 'text',
    state: 'input',
    hasToken: false,
    ref: 55,
    refs: [55, 60],
  }]);
});

test('summarizeCaptchas ignores plain checkboxes on google and lookalike hosts', () => {
  const result = summarizeCaptchas({
    widgets: [],
    elements: [
      { ref: 101, role: 'checkbox', tag: 'input', type: 'checkbox', sourceOrigin: 'https://www.google.com', ariaLabel: '', text: '', state: '' },
      { ref: 102, role: 'checkbox', tag: 'input', type: 'checkbox', sourceOrigin: 'https://recaptcha.evil.example', ariaLabel: '', text: '', state: '' },
    ],
  });
  assert.deepEqual(result, []);
});

test('challenge state is the manual step and formats without token values', () => {
  const captchas = summarizeCaptchas({
    widgets: [{ kind: 'hcaptcha', challengeVisible: true, seen: true }],
    elements: [],
  });
  assert.equal(captchas[0]?.state, 'challenge');
  assert.equal(needsManualCaptcha(captchas), true);
  assert.equal(manualCaptchaOf(captchas)?.kind, 'hcaptcha');
  assert.equal(needsManualCaptcha([]), false);

  const lines = formatCaptchaLines([
    { kind: 'recaptcha', state: 'checkbox', hasToken: false, ref: 9, refs: [9] },
    { kind: 'turnstile', state: 'pending', hasToken: false, ref: null, refs: [] },
  ]);
  assert.match(lines[0], /ref 9/);
  assert.match(lines[0], /wait for the next observation/);
  assert.match(lines[1], /not ready yet/);
  assert.ok(!lines.join('\n').includes('token-from-page'));
});

test('captcha checkbox clicks skip the unnamed-click confirmation only for provider checkboxes', () => {
  const state = createRiskyState({ initialUrl: 'https://shop.example/join' });
  const providerBox = { role: 'checkbox', ariaLabel: '', text: '', sourceOrigin: 'https://www.google.com', captchaKind: 'recaptcha' };
  assert.equal(classifyRiskyAction({
    action: { action: 'click', ref: 3 },
    targetElement: providerBox,
    currentUrl: 'https://shop.example/join',
    state,
  }), null);

  const dedicatedHostBox = { role: 'checkbox', ariaLabel: '', text: '', sourceOrigin: 'https://newassets.hcaptcha.com' };
  assert.equal(classifyRiskyAction({
    action: { action: 'click', ref: 5 },
    targetElement: dedicatedHostBox,
    currentUrl: 'https://shop.example/join',
    state,
  }), null);

  for (const sourceOrigin of ['https://shop.example', 'https://www.google.com', 'https://recaptcha.evil.example']) {
    const verdict = classifyRiskyAction({
      action: { action: 'click', ref: 4 },
      targetElement: { role: 'checkbox', ariaLabel: '', text: '', sourceOrigin },
      currentUrl: 'https://shop.example/join',
      state,
    });
    assert.equal(verdict?.kind, 'unverified_click', `expected confirmation for ${sourceOrigin}`);
  }

  const nonCheckbox = classifyRiskyAction({
    action: { action: 'click', ref: 6 },
    targetElement: { role: 'button', ariaLabel: '', text: '', sourceOrigin: 'https://www.google.com', captchaKind: 'recaptcha' },
    currentUrl: 'https://shop.example/join',
    state,
  });
  assert.equal(nonCheckbox?.kind, 'unverified_click');

  const nonInputCheckboxType = classifyRiskyAction({
    action: { action: 'click', ref: 7 },
    targetElement: { tag: 'button', role: '', type: 'checkbox', ariaLabel: '', text: '', sourceOrigin: 'https://www.google.com', captchaKind: 'recaptcha' },
    currentUrl: 'https://shop.example/join',
    state,
  });
  assert.equal(nonInputCheckboxType?.kind, 'unverified_click');
});

test('observation lists captcha state even when the page is otherwise unchanged', () => {
  const base = { url: 'https://shop.example/join', title: 'Join', step: 2, snapshotText: 'form', interactiveElements: [] };
  const captchas = [{ kind: 'recaptcha', state: 'checkbox', hasToken: false, ref: 7, refs: [7] }];
  const observation = buildObservation({ ...base, captchas, pageUnchanged: true, unchangedSinceStep: 1 });
  assert.match(observation, /Captchas \(extension-checked/);
  assert.match(observation, /ref 7/);
  assert.match(observation, /token values are never included/);

  const solved = buildObservation({ ...base, captchas: [{ kind: 'turnstile', state: 'solved', hasToken: true, ref: null, refs: [] }] });
  assert.match(solved, /turnstile captcha solved \(token ready\)/);

  const readOnly = buildObservation({
    ...base,
    scope: 'read-only',
    captchas: [{ kind: 'hcaptcha', state: 'challenge', hasToken: false, ref: null, refs: [] }],
  });
  assert.match(readOnly, /hcaptcha captcha challenge is showing/);
  assert.match(readOnly, /before the goal can continue/);

  const scheduled = buildObservation({
    ...base,
    isScheduled: true,
    captchas: [{ kind: 'hcaptcha', state: 'challenge', hasToken: false, ref: null, refs: [] }],
  });
  assert.match(scheduled, /before the goal can continue/);

  const mcpRun = buildObservation({
    ...base,
    mcpGoal: true,
    captchas: [{ kind: 'hcaptcha', state: 'challenge', hasToken: false, ref: null, refs: [] }],
  });
  assert.match(mcpRun, /before the goal can continue/);
});

test('captcha state breaks page reuse keys and signatures', () => {
  const pending = [{ kind: 'turnstile', state: 'pending', hasToken: false, ref: null, refs: [] }];
  const solved = [{ kind: 'turnstile', state: 'solved', hasToken: true, ref: null, refs: [] }];
  const base = { url: 'https://shop.example/join', snapshotText: 'form', interactiveElements: [] };
  assert.notEqual(
    pageIdentities({ ...base, captchas: pending }).elements,
    pageIdentities({ ...base, captchas: solved }).elements,
  );
  assert.equal(
    pageIdentities(base).elements,
    pageIdentities({ ...base, captchas: [] }).elements,
  );

  const snapshot = (captchas) => ({ url: base.url, title: 'Join', visibleText: 'form', interactiveElements: [], captchas });
  assert.notEqual(pageSignature(snapshot(pending)), pageSignature(snapshot(solved)));
  assert.equal(pageSignature(snapshot(undefined)), pageSignature(snapshot([])));
  assert.equal(captchaSignature(undefined), '');
});

test('session prompts explain captcha handling for browser and read-only scopes', () => {
  const browser = buildSessionPreamble({ goal: '가입하기' });
  assert.match(browser, /Captcha handling:/);
  assert.match(browser, /click that ref once and then wait/);
  assert.match(browser, /submit the form once to trigger on-submit execution/);
  assert.match(browser, /instead of submitting repeatedly/);
  assert.match(browser, /goalAchieved: false/);
  assert.match(browser, /Never read, copy, or send a captcha token value/);

  const readOnly = buildSessionPreamble({ goal: '가입하기', scope: 'read-only' });
  assert.match(readOnly, /If a captcha blocks the goal in this read-only run/);
});

test('multiple widgets from the same provider keep solved and unsolved states separate', () => {
  const solvedToken = fakeElement({ attrs: { name: 'g-recaptcha-response' }, value: 'token-1' });
  const pendingToken = fakeElement({ attrs: { name: 'g-recaptcha-response' }, value: '' });
  const document = fakeDocument({
    response: [solvedToken, pendingToken],
    '.g-recaptcha': [
      { ...fakeElement({ className: 'g-recaptcha' }), contains: (node) => node === solvedToken },
      { ...fakeElement({ className: 'g-recaptcha' }), contains: (node) => node === pendingToken },
    ],
  });
  const hostWidgets = withPageDocument({
    url: 'https://shop.example/checkout',
    pathname: '/checkout',
    document,
  }, () => detectCaptchaWidgets());
  assert.equal(hostWidgets.length, 2);
  assert.deepEqual(hostWidgets.map((w) => w.hasToken), [true, false]);

  const tokenOnlySummary = summarizeCaptchas({ widgets: hostWidgets, elements: [] });
  assert.deepEqual(tokenOnlySummary.map(({ kind, state, hasToken }) => ({ kind, state, hasToken })), [
    { kind: 'recaptcha', state: 'solved', hasToken: true },
    { kind: 'recaptcha', state: 'pending', hasToken: false },
  ]);

  const frameWidgets = [
    ...hostWidgets,
    { kind: 'recaptcha', frameId: 'f1', checkboxChecked: true, verifying: false, challengeVisible: false, seen: true },
    { kind: 'recaptcha', frameId: 'f2', checkboxChecked: false, verifying: false, challengeVisible: false, seen: true },
  ];
  const elements = [
    { ref: 10, frameId: 'f1', role: 'checkbox', tag: 'div', type: '', sourceOrigin: 'https://www.google.com', captchaKind: 'recaptcha', checked: true },
    { ref: 20, frameId: 'f2', role: 'checkbox', tag: 'div', type: '', sourceOrigin: 'https://www.google.com', captchaKind: 'recaptcha', checked: false },
  ];
  const merged = summarizeCaptchas({ widgets: frameWidgets, elements });
  assert.deepEqual(merged, [
    { kind: 'recaptcha', state: 'solved', hasToken: true, ref: 10, refs: [10] },
    { kind: 'recaptcha', state: 'checkbox', hasToken: false, ref: 20, refs: [20] },
  ]);

  const lines = formatCaptchaLines(merged);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /recaptcha captcha #1 solved \(token ready\)/);
  assert.match(lines[1], /recaptcha captcha #2 checkbox is not verified yet \(ref 20\)/);
});

test('in-page detection recognizes visible Turnstile interactive challenges without false positives', () => {
  const originalGetComputedStyle = globalThis.getComputedStyle;
  try {
    globalThis.getComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1' });
    const visibleBox = { ...fakeElement({}), getBoundingClientRect: () => ({ width: 300, height: 200 }) };

    const explicit = withPageDocument({
      url: 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2',
      pathname: '/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2',
      document: fakeDocument({ 'turnstile-challenge': [visibleBox] }),
    }, () => detectCaptchaWidgets());
    assert.equal(explicit.find((w) => w.kind === 'turnstile')?.challengeVisible, true);

    const stageOnly = withPageDocument({
      url: 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2',
      pathname: '/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2',
      document: fakeDocument({ 'challenge-stage': [visibleBox] }),
    }, () => detectCaptchaWidgets());
    assert.equal(stageOnly.find((w) => w.kind === 'turnstile')?.challengeVisible, false);

    const checkboxStage = withPageDocument({
      url: 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2',
      pathname: '/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2',
      document: fakeDocument({
        'challenge-stage': [visibleBox],
        'role="checkbox"': [{ ...fakeElement({ attrs: { type: 'checkbox' } }), checked: false, getBoundingClientRect: () => ({ width: 20, height: 20 }) }],
      }),
    }, () => detectCaptchaWidgets());
    assert.equal(checkboxStage.find((w) => w.kind === 'turnstile')?.challengeVisible, false);
    assert.equal(checkboxStage.find((w) => w.kind === 'turnstile')?.checkboxChecked, false);

    globalThis.getComputedStyle = () => ({ display: 'none', visibility: 'visible', opacity: '1' });
    const hiddenChallenge = withPageDocument({
      url: 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2',
      pathname: '/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2',
      document: fakeDocument({ 'turnstile-challenge': [visibleBox] }),
    }, () => detectCaptchaWidgets());
    assert.equal(hiddenChallenge.find((w) => w.kind === 'turnstile')?.challengeVisible, false);
  } finally {
    if (originalGetComputedStyle === undefined) delete globalThis.getComputedStyle;
    else globalThis.getComputedStyle = originalGetComputedStyle;
  }
});

test('on-submit reCAPTCHA v3 buttons and pending checks allow triggering submission once', () => {
  const submitBtn = {
    ...fakeElement({ className: 'g-recaptcha', attrs: { 'data-sitekey': 'site-key', type: 'submit' } }),
    tagName: 'BUTTON',
    type: 'submit',
  };
  const widgets = withPageDocument({
    url: 'https://shop.example/contact',
    pathname: '/contact',
    document: fakeDocument({ '.g-recaptcha': [submitBtn] }),
  }, () => detectCaptchaWidgets());
  assert.equal(widgets[0]?.submitTrigger, true);

  const summary = summarizeCaptchas({ widgets, elements: [] });
  assert.deepEqual(summary, [{
    kind: 'recaptcha',
    state: 'pending',
    hasToken: false,
    ref: null,
    refs: [],
    submitTrigger: true,
  }]);

  const submitLines = formatCaptchaLines(summary);
  assert.match(submitLines[0], /runs when the form is submitted/);
  assert.match(submitLines[0], /Submit the form once when ready/);

  const genericPendingLines = formatCaptchaLines([{ kind: 'recaptcha', state: 'pending', hasToken: false, ref: null, refs: [] }]);
  assert.match(genericPendingLines[0], /Wait briefly once and recheck/);
  assert.match(genericPendingLines[0], /submit once to trigger on-submit execution/);

  const form = {};
  const siblingToken = {
    ...fakeElement({ attrs: { name: 'g-recaptcha-response' }, value: '' }),
    form,
    closest: (sel) => (sel === 'form' ? form : null),
  };
  const siblingSubmitBtn = {
    ...fakeElement({ className: 'g-recaptcha', attrs: { 'data-sitekey': 'site-key', type: 'submit' } }),
    tagName: 'BUTTON',
    type: 'submit',
    form,
    closest: (sel) => (sel === 'form' ? form : null),
    contains: () => false,
  };
  const formWidgets = withPageDocument({
    url: 'https://shop.example/contact',
    pathname: '/contact',
    document: fakeDocument({
      response: [siblingToken],
      '.g-recaptcha': [siblingSubmitBtn],
    }),
  }, () => detectCaptchaWidgets());
  assert.equal(formWidgets.length, 1);
  assert.equal(formWidgets[0]?.hasToken, false);
  assert.equal(formWidgets[0]?.submitTrigger, true);

  const formSummary = summarizeCaptchas({ widgets: formWidgets, elements: [] });
  assert.deepEqual(formSummary, [{
    kind: 'recaptcha',
    state: 'pending',
    hasToken: false,
    ref: null,
    refs: [],
    submitTrigger: true,
  }]);

  const outsideToken = {
    ...fakeElement({ attrs: { name: 'g-recaptcha-response' }, value: '' }),
    closest: () => null,
  };
  const outsideWidgets = withPageDocument({
    url: 'https://shop.example/contact',
    pathname: '/contact',
    document: fakeDocument({
      response: [outsideToken],
      '.g-recaptcha': [siblingSubmitBtn],
    }),
  }, () => detectCaptchaWidgets());
  const outsideSummary = summarizeCaptchas({ widgets: outsideWidgets, elements: [] });
  assert.deepEqual(outsideSummary, [{
    kind: 'recaptcha',
    state: 'pending',
    hasToken: false,
    ref: null,
    refs: [],
    submitTrigger: true,
  }]);

  const solvedForm = {};
  const pendingForm = {};
  const solvedFormToken = {
    ...fakeElement({ attrs: { name: 'g-recaptcha-response' }, value: 'solved-token' }),
    form: solvedForm,
    closest: (sel) => (sel === 'form' ? solvedForm : null),
  };
  const secondFormSubmitBtn = {
    ...fakeElement({ className: 'g-recaptcha', attrs: { 'data-sitekey': 'site-key-2', type: 'submit' } }),
    tagName: 'BUTTON',
    type: 'submit',
    form: pendingForm,
    closest: (sel) => (sel === 'form' ? pendingForm : null),
    contains: () => false,
  };
  const twoFormWidgets = withPageDocument({
    url: 'https://shop.example/account',
    pathname: '/account',
    document: fakeDocument({
      response: [solvedFormToken],
      '.g-recaptcha': [secondFormSubmitBtn],
    }),
  }, () => detectCaptchaWidgets());
  assert.deepEqual(summarizeCaptchas({ widgets: twoFormWidgets, elements: [] }), [
    {
      kind: 'recaptcha',
      state: 'solved',
      hasToken: true,
      ref: null,
      refs: [],
    },
    {
      kind: 'recaptcha',
      state: 'pending',
      hasToken: false,
      ref: null,
      refs: [],
      submitTrigger: true,
    },
  ]);

  const twoFormWithBadgeWidgets = withPageDocument({
    url: 'https://shop.example/account',
    pathname: '/account',
    document: fakeDocument({
      response: [solvedFormToken, outsideToken],
      '.g-recaptcha': [secondFormSubmitBtn],
    }),
  }, () => detectCaptchaWidgets());
  assert.deepEqual(summarizeCaptchas({ widgets: twoFormWithBadgeWidgets, elements: [] }), [
    {
      kind: 'recaptcha',
      state: 'solved',
      hasToken: true,
      ref: null,
      refs: [],
    },
    {
      kind: 'recaptcha',
      state: 'pending',
      hasToken: false,
      ref: null,
      refs: [],
      submitTrigger: true,
    },
  ]);
});

test('Turnstile interactive challenge pauses interactive runs and notifies scheduled and MCP runs', async () => {
  const tab = { id: 1, windowId: 1, url: 'https://shop.example/join', title: 'Join' };
  await withFakeChrome({ tabs: { get: async () => tab, query: async () => [tab] } }, async () => {
  const turnstileChallengeSnapshot = () => ({
    url: tab.url,
    title: tab.title,
    visibleText: '확인 중',
    interactiveElements: [],
    captchas: [{ kind: 'turnstile', state: 'challenge', hasToken: false, ref: null, refs: [] }],
  });
  const solvedSnapshot = () => ({
    url: tab.url,
    title: tab.title,
    visibleText: '완료',
    interactiveElements: [],
    captchas: [{ kind: 'turnstile', state: 'solved', hasToken: true, ref: null, refs: [] }],
  });

  let interactiveSnapshots = 0;
  let interactiveQueries = 0;
  const interactiveLoop = new AgentLoop({
    cdpController: {
      beginSession: async () => {},
      endSession: async () => {},
      takeSnapshot: async () => (++interactiveSnapshots === 1 ? turnstileChallengeSnapshot() : solvedSnapshot()),
    },
  });
  const interactiveRun = interactiveLoop.start({
    goal: '가입하기',
    targetTabId: 1,
    vision: false,
    bridgeClient: {
      queryAction: async () => {
        interactiveQueries += 1;
        return {
          success: true,
          action: extractAndValidateAction(JSON.stringify({ action: 'done', message: '완료', goalAchieved: true })),
        };
      },
      stop() {},
    },
  });
  for (let attempt = 0; attempt < 200 && !interactiveLoop.isPaused; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(interactiveLoop.isPaused, true);
  assert.equal(interactiveQueries, 0);
  assert.equal(interactiveLoop.resume('완료했습니다.'), true);
  assert.equal((await interactiveRun).success, true);
  assert.equal(interactiveQueries, 1);

  for (const mode of [{ isScheduled: true }, { mcpGoal: true, mcpAllowedHosts: ['shop.example'] }]) {
    const receivedContexts = [];
    const loop = new AgentLoop({
      cdpController: {
        beginSession: async () => {},
        endSession: async () => {},
        takeSnapshot: async () => turnstileChallengeSnapshot(),
      },
    });
    const result = await loop.start({
      goal: '가입하기',
      targetTabId: 1,
      vision: false,
      ...mode,
      bridgeClient: {
        queryAction: async (context) => {
          receivedContexts.push(context);
          return {
            success: true,
            action: extractAndValidateAction(JSON.stringify({
              action: 'done',
              message: 'Turnstile 챌린지를 사람이 완료해야 합니다.',
              goalAchieved: false,
            })),
          };
        },
        stop() {},
      },
    });
    assert.equal(loop.isPaused, false);
    assert.equal(result.success, false);
    assert.equal(receivedContexts.length, 1);
    const observation = buildObservation({
      url: tab.url,
      title: tab.title,
      step: 1,
      snapshotText: '확인 중',
      interactiveElements: [],
      captchas: receivedContexts[0].captchas,
      isScheduled: receivedContexts[0].isScheduled,
      mcpGoal: receivedContexts[0].mcpGoal,
    });
    assert.match(observation, /turnstile captcha challenge is showing/);
    assert.match(observation, /before the goal can continue/);
  }
  });
});

test('interactive run pauses for a manual challenge and resumes without querying first', async () => {
  const tab = { id: 1, windowId: 1, url: 'https://shop.example/join', title: 'Join' };
  await withFakeChrome({ tabs: { get: async () => tab, query: async () => [tab] } }, async () => {
  const challengeSnapshot = () => ({
    url: tab.url,
    title: tab.title,
    visibleText: '보안 확인',
    interactiveElements: [],
    captchas: [{ kind: 'hcaptcha', state: 'challenge', hasToken: false, ref: null, refs: [] }],
  });
  const solvedSnapshot = () => ({
    url: tab.url,
    title: tab.title,
    visibleText: '가입 양식',
    interactiveElements: [],
    captchas: [{ kind: 'hcaptcha', state: 'solved', hasToken: true, ref: null, refs: [] }],
  });
  let snapshots = 0;
  const cdp = {
    beginSession: async () => {},
    endSession: async () => {},
    takeSnapshot: async () => (++snapshots === 1 ? challengeSnapshot() : solvedSnapshot()),
  };
  const logs = [];
  let queries = 0;
  const bridgeClient = {
    queryAction: async () => {
      queries += 1;
      return {
        success: true,
        action: extractAndValidateAction(JSON.stringify({
          action: 'done',
          message: '캡차 해결 후 확인했습니다.',
          goalAchieved: true,
        })),
      };
    },
    stop() {},
  };
  const loop = new AgentLoop({ cdpController: cdp, onStepLog: (entry) => logs.push(entry) });
  const running = loop.start({ goal: '가입하기', targetTabId: 1, bridgeClient, vision: false });
  for (let attempt = 0; attempt < 200 && !loop.isPaused; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(loop.isPaused, true, 'run must pause while the challenge is showing');
  assert.equal(queries, 0, 'model must not be queried before the user solves the challenge');
  assert.ok(logs.some((entry) => entry.action === 'captcha'), 'captcha pause must be logged');
  assert.equal(loop.resume('페이지에서 직접 풀었습니다.'), true);

  const result = await running;
  assert.equal(result.success, true);
  assert.equal(queries, 1);
  });
});

test('read-only runs do not pause on challenge and omit click or submit instructions', async () => {
  const base = { url: 'https://shop.example/join', title: 'Join', step: 1, snapshotText: 'form', interactiveElements: [] };
  const readOnlyChallenge = buildObservation({
    ...base,
    scope: 'read-only',
    captchas: [{ kind: 'hcaptcha', state: 'challenge', hasToken: false, ref: null, refs: [] }],
  });
  assert.match(readOnlyChallenge, /read-only/);
  assert.match(readOnlyChallenge, /done \{ goalAchieved: false \}/);

  const readOnlyCheckbox = buildObservation({
    ...base,
    scope: 'read-only',
    captchas: [{ kind: 'recaptcha', state: 'checkbox', hasToken: false, ref: 7, refs: [7] }],
  });
  assert.match(readOnlyCheckbox, /read-only; do not click it/);
  assert.match(readOnlyCheckbox, /done \{ goalAchieved: false \}/);
  assert.doesNotMatch(readOnlyCheckbox, /Click ref 7 once/);

  const readOnlySubmitPending = buildObservation({
    ...base,
    scope: 'read-only',
    captchas: [{ kind: 'recaptcha', state: 'pending', hasToken: false, ref: null, refs: [], submitTrigger: true }],
  });
  assert.match(readOnlySubmitPending, /read-only; do not submit the form/);
  assert.match(readOnlySubmitPending, /done \{ goalAchieved: false \}/);
  assert.doesNotMatch(readOnlySubmitPending, /Submit the form once/);

  const readOnlyPending = buildObservation({
    ...base,
    scope: 'read-only',
    captchas: [{ kind: 'turnstile', state: 'pending', hasToken: false, ref: null, refs: [] }],
  });
  assert.match(readOnlyPending, /read-only; do not submit the form/);
  assert.doesNotMatch(readOnlyPending, /submit once to trigger/);

  const tab = { id: 1, windowId: 1, url: 'https://shop.example/join', title: 'Join' };
  await withFakeChrome({ tabs: { get: async () => tab, query: async () => [tab] } }, async () => {
  let queries = 0;
  const loop = new AgentLoop({
    cdpController: {
      beginSession: async () => {},
      endSession: async () => {},
      takeSnapshot: async () => ({
        url: tab.url,
        title: tab.title,
        visibleText: '보안 확인',
        interactiveElements: [],
        captchas: [{ kind: 'hcaptcha', state: 'challenge', hasToken: false, ref: null, refs: [] }],
      }),
    },
  });
  const result = await loop.start({
    goal: '내용 확인',
    scope: 'read-only',
    targetTabId: 1,
    vision: false,
    bridgeClient: {
      queryAction: async () => {
        queries += 1;
        return {
          success: true,
          action: extractAndValidateAction(JSON.stringify({
            action: 'done',
            message: 'hcaptcha 챌린지로 인해 읽기 전용 실행을 완료할 수 없습니다.',
            goalAchieved: false,
          })),
        };
      },
      stop() {},
    },
  });
  assert.equal(loop.isPaused, false);
  assert.equal(queries, 1);
  assert.equal(result.success, false);
  });
});

test('interactive challenge guidance forbids guessing after resume and tracks full challenge list', async () => {
  const prompt = buildSessionPreamble({ goal: '가입하기' });
  assert.match(prompt, /never try to solve a challenge yourself/);
  assert.match(prompt, /if the challenge is still showing after resume/);

  const interactiveLine = formatCaptchaLines([
    { kind: 'recaptcha', state: 'challenge', hasToken: false, ref: null, refs: [] },
  ], { interactive: true })[0];
  assert.match(interactiveLine, /Do not try to solve it yourself/);
  assert.match(interactiveLine, /done \{ goalAchieved: false \}/);

  const tab = { id: 1, windowId: 1, url: 'https://shop.example/join', title: 'Join' };
  await withFakeChrome({ tabs: { get: async () => tab, query: async () => [tab] } }, async () => {
  let snapshotIndex = 0;
  const snapshots = [
    {
      url: tab.url,
      title: tab.title,
      visibleText: '보안 확인',
      interactiveElements: [],
      captchas: [{ kind: 'recaptcha', state: 'challenge', hasToken: false, ref: null, refs: [] }],
    },
    {
      url: tab.url,
      title: tab.title,
      visibleText: '보안 확인 2',
      interactiveElements: [],
      captchas: [
        { kind: 'recaptcha', state: 'challenge', hasToken: false, ref: null, refs: [] },
        { kind: 'recaptcha', state: 'challenge', hasToken: false, ref: null, refs: [] },
      ],
    },
    {
      url: tab.url,
      title: tab.title,
      visibleText: '완료',
      interactiveElements: [],
      captchas: [{ kind: 'recaptcha', state: 'solved', hasToken: true, ref: null, refs: [] }],
    },
  ];
  let pauseCount = 0;
  let queries = 0;
  const loop = new AgentLoop({
    cdpController: {
      beginSession: async () => {},
      endSession: async () => {},
      takeSnapshot: async () => snapshots[Math.min(snapshotIndex++, snapshots.length - 1)],
    },
    onPauseStateChange: (state) => {
      if (state === 'paused') pauseCount += 1;
    },
  });
  const running = loop.start({
    goal: '가입하기',
    targetTabId: 1,
    vision: false,
    bridgeClient: {
      queryAction: async () => {
        queries += 1;
        return {
          success: true,
          action: extractAndValidateAction(JSON.stringify({ action: 'done', message: '완료', goalAchieved: true })),
        };
      },
      stop() {},
    },
  });
  for (let attempt = 0; attempt < 200 && pauseCount < 1; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(pauseCount, 1);
  assert.equal(loop.resume('첫 번째 확인'), true);
  for (let attempt = 0; attempt < 200 && pauseCount < 2; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(pauseCount, 2);
  assert.equal(queries, 0);
  assert.equal(loop.resume('두 번째도 완료'), true);
  assert.equal((await running).success, true);
  assert.equal(queries, 1);
  });
});

test('plain generic containers without token fields are preserved alongside solved and submit-trigger widgets', () => {
  const summary = summarizeCaptchas({
    widgets: [
      { kind: 'recaptcha', hasToken: true, seen: true },
      { kind: 'recaptcha', hasToken: false, seen: true },
      { kind: 'recaptcha', hasToken: null, submitTrigger: true, seen: true },
      { kind: 'recaptcha', hasToken: null, seen: true },
    ],
    elements: [],
  });
  assert.deepEqual(summary, [
    { kind: 'recaptcha', state: 'solved', hasToken: true, ref: null, refs: [] },
    { kind: 'recaptcha', state: 'pending', hasToken: false, ref: null, refs: [], submitTrigger: true },
    { kind: 'recaptcha', state: 'pending', hasToken: false, ref: null, refs: [] },
  ]);

  const formA = {};
  const formB = {};
  const tokenA = {
    ...fakeElement({ attrs: { name: 'g-recaptcha-response' }, value: '' }),
    form: formA,
    closest: (sel) => (sel === 'form' ? formA : null),
  };
  const containerA = {
    ...fakeElement({ className: 'g-recaptcha' }),
    form: formA,
    closest: (sel) => (sel === 'form' ? formA : null),
    contains: () => false,
  };
  const containerB = {
    ...fakeElement({ className: 'g-recaptcha' }),
    form: formB,
    closest: (sel) => (sel === 'form' ? formB : null),
    contains: () => false,
  };
  const hostWidgets = withPageDocument({
    url: 'https://shop.example/multi',
    pathname: '/multi',
    document: fakeDocument({
      response: [tokenA],
      '.g-recaptcha': [containerA, containerB],
    }),
  }, () => detectCaptchaWidgets());
  assert.equal(hostWidgets.length, 2);
  assert.deepEqual(summarizeCaptchas({ widgets: hostWidgets, elements: [] }), [
    { kind: 'recaptcha', state: 'pending', hasToken: false, ref: null, refs: [] },
    { kind: 'recaptcha', state: 'pending', hasToken: false, ref: null, refs: [] },
  ]);
});

test('MCP formatObservation includes sanitized captcha state without token values', () => {
  const observation = formatObservation({
    url: 'https://shop.example/join',
    title: 'Join',
    visibleText: '가입',
    interactiveElements: [],
    captchas: [
      { kind: 'recaptcha', state: 'checkbox', hasToken: false, ref: 12, refs: [12], token: 'secret-token-value' },
      { kind: 'turnstile', state: 'pending', hasToken: false, ref: null, refs: [], submitTrigger: true },
    ],
  });
  assert.deepEqual(observation.captchas, [
    { kind: 'recaptcha', state: 'checkbox', hasToken: false, ref: 12, refs: [12] },
    { kind: 'turnstile', state: 'pending', hasToken: false, ref: null, refs: [], submitTrigger: true },
  ]);
  assert.equal(JSON.stringify(observation).includes('secret-token-value'), false);
  assert.deepEqual(formatObservation(null).captchas, []);
});

test('inspectPoint reports input checkbox type and captchaKind for Turnstile native checkboxes', async () => {
  const inspectElement = async (hit, frameId = 'turnstile-frame') => {
    const controller = new CdpController();
    controller.modelPointToCss = () => ({ cssX: 10, cssY: 20 });
    controller.withSession = (_tab, run) => run({});
    const ids = new Map();
    const objects = new Map();
    const objectIdFor = (el) => {
      if (!ids.has(el)) {
        const id = ids.size + 1;
        ids.set(el, id);
        objects.set(String(id), el);
      }
      return ids.get(el);
    };
    controller.scopeFor = async (target, { sessionId } = {}) => ({
      target: sessionId ? { ...target, sessionId } : target,
      contextId: 7,
    });
    controller.sendCommand = async (_target, method, params = {}) => {
      if (method === 'DOM.getNodeForLocation') {
        return { backendNodeId: objectIdFor(hit), ...(frameId ? { frameId } : {}) };
      }
      if (method === 'DOM.describeNode') {
        return { node: { backendNodeId: ids.get(objects.get(params.objectId)) } };
      }
      if (method === 'DOM.resolveNode') {
        return { object: { objectId: String(params.backendNodeId) } };
      }
      if (method === 'Runtime.callFunctionOn') {
        const element = objects.get(params.objectId);
        const value = runInNewContext(`(${params.functionDeclaration}).call(element)`, {
          document: element.ownerDocument || {},
          element,
          URL,
        });
        return { result: params.returnByValue || !value ? { value } : { objectId: String(objectIdFor(value)) } };
      }
      if (method === 'Runtime.releaseObjectGroup') return {};
      throw new Error(`Unexpected CDP command: ${method}`);
    };
    return controller.inspectPoint(1, { x: 10, y: 20 });
  };

  const turnstileDoc = {
    defaultView: {
      frameElement: null,
      location: {
        origin: 'https://challenges.cloudflare.com',
        href: 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2',
      },
    },
  };
  const turnstileInput = {
    tagName: 'INPUT',
    nodeType: 1,
    ownerDocument: turnstileDoc,
    getAttribute: (name) => ({ type: 'checkbox' })[name] ?? null,
    matches: (selector) => selector.includes('input'),
  };
  const hit = await inspectElement(turnstileInput);
  assert.equal(hit.tag, 'input');
  assert.equal(hit.type, 'checkbox');
  assert.equal(hit.role, '');
  assert.equal(hit.captchaKind, 'turnstile');

  const state = createRiskyState({ initialUrl: 'https://shop.example/join' });
  assert.equal(classifyRiskyAction({
    action: { action: 'click_at', x: 10, y: 20 },
    inspectedElement: hit,
    currentUrl: 'https://shop.example/join',
    state,
  }), null);

  const hostDoc = {
    defaultView: {
      frameElement: null,
      location: { origin: 'https://shop.example', href: 'https://shop.example/join' },
    },
  };
  const hostInput = {
    tagName: 'INPUT',
    nodeType: 1,
    ownerDocument: hostDoc,
    getAttribute: (name) => ({ type: 'checkbox' })[name] ?? null,
    matches: (selector) => selector.includes('input'),
  };
  const hostHit = await inspectElement(hostInput, '');
  assert.equal(hostHit.tag, 'input');
  assert.equal(hostHit.type, 'checkbox');
  assert.equal(hostHit.captchaKind, undefined);
  assert.equal(classifyRiskyAction({
    action: { action: 'click_at', x: 10, y: 20 },
    inspectedElement: hostHit,
    currentUrl: 'https://shop.example/join',
    state,
  })?.kind, 'unverified_click');
});

test('host human-label checkbox reuses sole detected provider kind instead of defaulting to recaptcha', () => {
  const token = fakeElement({ attrs: { name: 'h-captcha-response' }, value: '' });
  const checkbox = fakeElement({ attrs: { role: 'checkbox', 'aria-checked': 'false', 'aria-label': 'Verify you are human' } });
  const singleProvider = withPageDocument({
    url: 'https://shop.example/join',
    pathname: '/join',
    document: fakeDocument({
      response: [token],
      'role="checkbox"': [checkbox],
    }),
  }, () => detectCaptchaWidgets());
  assert.deepEqual(
    singleProvider.map(({ kind, checkboxChecked, hasToken }) => ({ kind, checkboxChecked, hasToken })),
    [{ kind: 'hcaptcha', checkboxChecked: false, hasToken: false }],
  );

  const turnstileToken = fakeElement({ attrs: { name: 'cf-turnstile-response' }, value: '' });
  const multiProvider = withPageDocument({
    url: 'https://shop.example/join',
    pathname: '/join',
    document: fakeDocument({
      response: [token, turnstileToken],
      'role="checkbox"': [checkbox],
    }),
  }, () => detectCaptchaWidgets());
  assert.deepEqual(
    multiProvider.map(({ kind, checkboxChecked }) => ({ kind, checkboxChecked })),
    [
      { kind: 'hcaptcha', checkboxChecked: null },
      { kind: 'turnstile', checkboxChecked: null },
      { kind: 'recaptcha', checkboxChecked: false },
    ],
  );
});

test('generic data-sitekey container prefers descendant iframe provider over first script', () => {
  const turnstileFrame = fakeElement({ src: 'https://challenges.cloudflare.com/turnstile/v0/f/abc' });
  const genericContainer = {
    ...fakeElement({ attrs: { 'data-sitekey': 'site-key' } }),
    querySelectorAll: (sel) => (sel.includes('iframe[src]') ? [turnstileFrame] : []),
  };
  const widgets = withPageDocument({
    url: 'https://shop.example/join',
    pathname: '/join',
    document: fakeDocument({
      '[data-sitekey]': [genericContainer],
      'script[src]': [fakeElement({ src: 'https://www.google.com/recaptcha/api.js' })],
    }),
  }, () => detectCaptchaWidgets());
  assert.deepEqual(widgets.map((w) => w.kind), ['turnstile']);
});

test('generic data-sitekey script fallback ignores unrelated containers, requires a sole provider, and queries scripts once', () => {
  const unrelated = fakeElement({ attrs: { 'data-sitekey': 'widget-key', id: 'newsletter-widget' } });
  const hintedA = fakeElement({ attrs: { 'data-sitekey': 'site-a', id: 'captcha-a' } });
  const hintedB = fakeElement({ attrs: { 'data-sitekey': 'site-b', 'data-callback': 'onCaptchaDone' } });
  let scriptQueries = 0;
  const makeDoc = (scripts, containers) => ({
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null;
    },
    querySelectorAll(selector) {
      if (selector.includes('script[src]')) {
        scriptQueries += 1;
        return scripts;
      }
      if (selector.includes('[data-sitekey]')) return containers;
      return [];
    },
  });

  const singleScriptWidgets = withPageDocument({
    url: 'https://shop.example/join',
    pathname: '/join',
    document: makeDoc(
      [fakeElement({ src: 'https://js.hcaptcha.com/1/api.js' })],
      [unrelated, hintedA, hintedB],
    ),
  }, () => detectCaptchaWidgets());
  assert.deepEqual(singleScriptWidgets.map((w) => w.kind), ['hcaptcha', 'hcaptcha']);
  assert.equal(scriptQueries, 1);

  scriptQueries = 0;
  const multiScriptWidgets = withPageDocument({
    url: 'https://shop.example/join',
    pathname: '/join',
    document: makeDoc(
      [
        fakeElement({ src: 'https://www.google.com/recaptcha/api.js' }),
        fakeElement({ src: 'https://js.hcaptcha.com/1/api.js' }),
      ],
      [unrelated, hintedA, hintedB],
    ),
  }, () => detectCaptchaWidgets());
  assert.deepEqual(multiScriptWidgets, []);
  assert.equal(scriptQueries, 1);
});

test('host human-label checkbox skips hidden unchecked elements without overwriting token widgets', () => {
  const originalGetComputedStyle = globalThis.getComputedStyle;
  const hiddenCases = [
    { display: 'none', visibility: 'visible', opacity: '1', rect: { width: 20, height: 20 }, checkVisibility: () => true },
    { display: 'block', visibility: 'hidden', opacity: '1', rect: { width: 20, height: 20 }, checkVisibility: () => true },
    { display: 'block', visibility: 'collapse', opacity: '1', rect: { width: 20, height: 20 }, checkVisibility: () => true },
    { display: 'block', visibility: 'visible', opacity: '0', rect: { width: 20, height: 20 }, checkVisibility: () => true },
    { display: 'block', visibility: 'visible', opacity: '1', rect: { width: 0, height: 0 }, checkVisibility: () => true },
    { display: 'block', visibility: 'visible', opacity: '1', rect: { width: 20, height: 20 }, checkVisibility: () => false },
  ];
  try {
    for (const styleCase of hiddenCases) {
      globalThis.getComputedStyle = () => styleCase;
      const hiddenCheckbox = {
        ...fakeElement({ attrs: { role: 'checkbox', 'aria-checked': 'false', 'aria-label': "I'm not a robot" } }),
        getBoundingClientRect: () => styleCase.rect,
        checkVisibility: styleCase.checkVisibility,
      };
      const standalone = withPageDocument({
        url: 'https://shop.example/join',
        pathname: '/join',
        document: fakeDocument({ 'role="checkbox"': [hiddenCheckbox] }),
      }, () => detectCaptchaWidgets());
      assert.deepEqual(standalone, []);

      const token = fakeElement({ attrs: { name: 'g-recaptcha-response' }, value: '' });
      const withToken = withPageDocument({
        url: 'https://shop.example/join',
        pathname: '/join',
        document: fakeDocument({
          response: [token],
          'role="checkbox"': [hiddenCheckbox],
        }),
      }, () => detectCaptchaWidgets());
      assert.equal(withToken.length, 1);
      assert.equal(withToken[0].kind, 'recaptcha');
      assert.equal(withToken[0].checkboxChecked, null);
    }

    globalThis.getComputedStyle = () => { assert.fail('checked elements should not require visibility'); };
    const hiddenChecked = {
      ...fakeElement({ attrs: { role: 'checkbox', 'aria-checked': 'true', 'aria-label': "I'm not a robot" } }),
      getBoundingClientRect: () => ({ width: 0, height: 0 }),
      checkVisibility: () => false,
    };
    const checkedResult = withPageDocument({
      url: 'https://shop.example/join',
      pathname: '/join',
      document: fakeDocument({ 'role="checkbox"': [hiddenChecked] }),
    }, () => detectCaptchaWidgets());
    assert.equal(checkedResult.length, 1);
    assert.equal(checkedResult[0].checkboxChecked, true);

    globalThis.getComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1' });
    const visibleUnchecked = {
      ...fakeElement({ attrs: { role: 'checkbox', 'aria-checked': 'false', 'aria-label': "I'm not a robot" } }),
      getBoundingClientRect: () => ({ width: 20, height: 20 }),
      checkVisibility: () => true,
    };
    const visibleResult = withPageDocument({
      url: 'https://shop.example/join',
      pathname: '/join',
      document: fakeDocument({ 'role="checkbox"': [visibleUnchecked] }),
    }, () => detectCaptchaWidgets());
    assert.equal(visibleResult.length, 1);
    assert.equal(visibleResult[0].checkboxChecked, false);
  } finally {
    if (originalGetComputedStyle === undefined) delete globalThis.getComputedStyle;
    else globalThis.getComputedStyle = originalGetComputedStyle;
  }
});
