import assert from 'node:assert/strict';
import test from 'node:test';
import { CdpController } from '../extension/agent/cdp/cdp-controller.js';
import { buildCommitValueScript, buildFocusAndSelectScript, buildFormInputScript, buildReadValueScript } from '../extension/agent/page-scripts/input.js';

class FakeInputEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    this.composed = Boolean(init.composed);
    this.cancelable = Boolean(init.cancelable);
    this.data = init.data;
    this.inputType = init.inputType;
  }
}

class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    this.composed = Boolean(init.composed);
  }
}

function makeHarness({ tagName = 'DIV', ariaReadonly = 'true', text = '요약 내용' } = {}) {
  const attrs = new Map([['aria-label', '메모']]);
  if (ariaReadonly !== null) attrs.set('aria-readonly', ariaReadonly);
  const effects = [];
  const events = [];
  const doc = {
    activeElement: null,
    hasFocus: () => true,
    defaultView: { getSelection: () => null, getComputedStyle: () => ({}) },
    querySelector: () => el,
    querySelectorAll: () => [],
    createRange: () => ({ selectNodeContents() {} }),
    createElement: () => ({ type: '', value: '' }),
  };
  doc.defaultView.parent = doc.defaultView;
  const el = {
    nodeType: 1,
    tagName,
    isContentEditable: tagName === 'DIV',
    readOnly: false,
    textContent: text,
    innerText: text,
    style: {},
    parentElement: null,
    ownerDocument: doc,
    matches: () => false,
    getAttribute: (name) => (attrs.has(name) ? attrs.get(name) : null),
    setAttribute: (name, value) => attrs.set(name, String(value)),
    removeAttribute: (name) => attrs.delete(name),
    hasAttribute: (name) => attrs.has(name),
    scrollIntoView: () => effects.push('scroll'),
    focus() {
      effects.push('focus');
      doc.activeElement = el;
    },
    getRootNode: () => doc,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20 }),
    dispatchEvent(ev) {
      events.push(ev.type);
      return true;
    },
  };
  if (tagName === 'INPUT') {
    el.type = 'text';
    el.value = text;
    el.select = () => effects.push('select');
  }
  return { el, doc, effects, events, attrs };
}

function runScript(doc, script, location) {
  return new Function('document', 'requestAnimationFrame', 'InputEvent', 'Event', 'location', 'self', `return ${script}`)(
    doc,
    (cb) => setTimeout(cb, 0),
    FakeInputEvent,
    FakeEvent,
    location,
    location,
  );
}

test('aria-readonly=true인 커스텀 편집기는 type 준비 단계에서 거부되고 포커스를 옮기지 않는다', () => {
  const harness = makeHarness();
  const result = runScript(harness.doc, buildFocusAndSelectScript(1));
  assert.deepEqual(result, { ok: false, reason: 'not_editable' });
  assert.deepEqual(harness.effects, []);
  assert.equal(harness.el.textContent, '요약 내용');
});

test('aria-readonly=true인 네이티브 입력란도 readOnly 속성 없이 type 준비 단계에서 거부된다', () => {
  const harness = makeHarness({ tagName: 'INPUT', text: 'original' });
  assert.equal(harness.el.readOnly, false);
  const result = runScript(harness.doc, buildFocusAndSelectScript(1));
  assert.deepEqual(result, { ok: false, reason: 'not_editable' });
  assert.deepEqual(harness.effects, []);
  assert.equal(harness.el.value, 'original');
});

test('aria-readonly=true인 편집기는 form_input 확인과 직접 값 대입에서도 편집 이벤트를 보내지 않는다', async () => {
  const formHarness = makeHarness();
  const formResult = runScript(formHarness.doc, buildFormInputScript(1, '바꿀 내용', null, null));
  assert.deepEqual(formResult, { ok: false, reason: 'not_editable' });
  assert.deepEqual(formHarness.events, []);
  assert.equal(formHarness.el.textContent, '요약 내용');

  const commitHarness = makeHarness();
  const commitResult = await runScript(commitHarness.doc, buildCommitValueScript(1, '바꿀 내용'));
  assert.deepEqual(commitResult, { ok: false, reason: 'not_editable' });
  assert.deepEqual(commitHarness.events, []);
  assert.equal(commitHarness.el.textContent, '요약 내용');
});

test('같은 편집기에서 aria-readonly를 제거하면 focus·form_input 확인과 직접 대입이 다시 된다', async () => {
  const harness = makeHarness();
  assert.deepEqual(runScript(harness.doc, buildFocusAndSelectScript(1)), { ok: false, reason: 'not_editable' });

  harness.el.removeAttribute('aria-readonly');

  const focused = runScript(harness.doc, buildFocusAndSelectScript(1));
  assert.equal(focused.ok, true);
  assert.ok(harness.effects.includes('focus'));

  assert.deepEqual(runScript(harness.doc, buildFormInputScript(1, '새 내용', null, null)), { ok: true, editable: true });

  const committed = await runScript(harness.doc, buildCommitValueScript(1, '새 내용'));
  assert.deepEqual(committed, { ok: true, value: '새 내용' });
  assert.equal(harness.el.textContent, '새 내용');
  assert.deepEqual(harness.events, ['beforeinput', 'input', 'change']);
});

test('aria-readonly=false인 편집기는 관찰과 같이 읽기 전용으로 보지 않는다', () => {
  const harness = makeHarness({ ariaReadonly: 'false' });
  const result = runScript(harness.doc, buildFocusAndSelectScript(1));
  assert.equal(result.ok, true);
});

test('aria-readonly=true여도 값 읽기는 그대로 된다', () => {
  const editor = makeHarness();
  assert.equal(runScript(editor.doc, buildReadValueScript(1)), '요약 내용');
  const input = makeHarness({ tagName: 'INPUT', text: 'original' });
  assert.equal(runScript(input.doc, buildReadValueScript(1)), 'original');
});

test('Backspace로 비운 입력란이 사라지면 type은 성공으로 보고하지 않는다', async () => {
  for (const removed of [false, true]) {
    const harness = makeHarness({ tagName: 'INPUT', ariaReadonly: null, text: 'original' });
    const controller = new CdpController();
    const target = { tabId: 1 };
    controller.withSession = async (_tabId, run) => run(target);
    controller.scopeStrict = async () => ({ ok: true, scoped: { target } });
    controller.evaluate = async (_target, script) => runScript(harness.doc, script);
    controller.sendCommand = async (_target, method, params) => {
      if (method !== 'Input.dispatchKeyEvent' || params.key !== 'Backspace' || params.type !== 'rawKeyDown') return;
      harness.el.value = '';
      if (removed) harness.doc.querySelector = () => null;
    };

    const result = await controller.type(1, { ref: 1, text: '' });
    if (removed) assert.deepEqual(result, { ok: false, reason: 'not_cleared' });
    else assert.equal(result.ok, true);
  }
});

test('type은 aria-readonly=true인 편집기에 입력 명령을 보내지 않고, 표시를 제거하면 입력한다', async () => {
  const harness = makeHarness();
  const controller = new CdpController();
  const target = { tabId: 1 };
  const commands = [];
  controller.withSession = async (_tabId, run) => run(target);
  controller.scopeStrict = async () => ({ ok: true, scoped: { target } });
  controller.evaluate = async (_target, script) => runScript(harness.doc, script);
  controller.sendCommand = async (_target, method, params) => {
    commands.push([method, params]);
    if (method === 'Input.insertText') {
      harness.el.textContent = params.text;
      harness.el.innerText = params.text;
    }
  };

  const rejected = await controller.type(1, { ref: 1, text: '새 내용' });
  assert.deepEqual(rejected, { ok: false, reason: 'not_editable' });
  assert.deepEqual(commands, []);
  assert.equal(harness.el.textContent, '요약 내용');

  harness.el.removeAttribute('aria-readonly');

  const applied = await controller.type(1, { ref: 1, text: '새 내용' });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.deepEqual(commands, [['Input.insertText', { text: '새 내용' }]]);
  assert.equal(harness.el.textContent, '새 내용');
});

for (const focusChange of ['End', 'select', 'iframe', 'cross-origin iframe', null, 'cross-origin focused']) {
  test(`비활성 창에서 입력 직전 포커스 확인: ${focusChange ?? '포커스 유지'}`, async () => {
    const { doc, el } = makeHarness({ tagName: 'INPUT', ariaReadonly: null, text: 'original' });
    doc.hasFocus = () => false;
    const neighbor = { value: 'untouched' };
    const siblingInput = { value: 'untouched' };
    const siblingFrame = { tagName: 'IFRAME', contentDocument: { activeElement: siblingInput } };
    const parentDoc = { querySelectorAll: () => [] };
    const frame = { ownerDocument: parentDoc, getRootNode: () => parentDoc };
    const crossOrigin = focusChange?.startsWith('cross-origin');
    if (focusChange === 'iframe' || crossOrigin) {
      parentDoc.activeElement = frame;
      doc.defaultView.parent = {};
      if (!crossOrigin) doc.defaultView.frameElement = frame;
    }
    el.select = () => { doc.activeElement = neighbor; };
    const controller = new CdpController();
    const target = { tabId: 1 };
    controller.withSession = async (_tabId, run) => run(target);
    controller.scopeStrict = async () => ({ ok: true, scoped: { target } });
    controller.evaluate = async (_target, script) => runScript(doc, script);
    if (crossOrigin) {
      controller.focusedElementScope = async () => ({
        target, objectGroup: 'focused', node: { backendNodeId: parentDoc.activeElement === frame ? 1 : 2 },
      });
    }
    controller.sendCommand = async (_target, method, params) => {
      if (method === 'Input.dispatchKeyEvent' && params.key === 'End' && params.type === 'rawKeyDown') {
        if (focusChange === 'End') doc.activeElement = neighbor;
        if (focusChange === 'iframe' || focusChange === 'cross-origin iframe') parentDoc.activeElement = siblingFrame;
      }
      if (method === 'Runtime.evaluate' && runScript(doc, params.expression) === el) {
        return { result: { subtype: 'node', objectId: 'requested' } };
      }
      if (method === 'DOM.describeNode' && params.objectId === 'requested') return { node: { backendNodeId: 1 } };
      if (method === 'Input.insertText') {
        const recipient = doc.defaultView.parent === doc.defaultView || parentDoc.activeElement === frame
          ? doc.activeElement
          : parentDoc.activeElement.contentDocument.activeElement;
        recipient.value += params.text;
      }
    };

    const result = await controller.type(1, { ref: 1, text: ' appended', append: focusChange !== 'select' });
    assert.equal(neighbor.value, 'untouched');
    assert.equal(siblingInput.value, 'untouched');
    if (focusChange && focusChange !== 'cross-origin focused') {
      assert.deepEqual(result, { ok: false, reason: 'input_focus_changed' });
      assert.equal(el.value, 'original');
    } else {
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(el.value, 'original appended');
    }
  });
}

test('cross-origin 프레임 URL이 입력 직전에 바뀌면 MCP 출처 차단 사유를 반환한다', async () => {
  const { doc } = makeHarness({ tagName: 'INPUT', ariaReadonly: null, text: 'original' });
  doc.defaultView.parent = {};
  const controller = new CdpController();
  const target = { tabId: 1 };
  const location = new URL('https://frame.example/original');
  controller.withSession = async (_tabId, run) => run(target);
  controller.scopeStrict = async () => ({ ok: true, scoped: { target, contextId: 1 } });
  controller.evaluate = async (_target, script) => runScript(doc, script, location);
  controller.focusedElementScope = async () => ({
    target, objectGroup: 'focused', node: { backendNodeId: 1 },
  });
  let remoteResult;
  controller.sendCommand = async (_target, method, params) => {
    if (method === 'Runtime.evaluate') {
      location.pathname = '/changed';
      remoteResult = runScript(doc, params.expression, location);
      return { result: { type: 'object', objectId: 'requested' } };
    }
    if (method === 'Runtime.getProperties') {
      assert.equal(params.objectId, 'requested');
      return {
        result: Object.entries(remoteResult).map(([name, value]) => ({ name, value: { type: typeof value, value } })),
      };
    }
    if (method !== 'Runtime.releaseObjectGroup') assert.fail(`Unexpected CDP command: ${method}`);
  };

  const result = await controller.type(1, { ref: 1, text: 'new', expectedOrigin: location.origin });
  assert.deepEqual(result, { ok: false, reason: 'mcp_host_not_allowed' });
});

for (const emptyResult of [null, undefined]) {
  test(`입력 직전 포커스 확인 결과가 ${emptyResult}이면 입력하지 않는다`, async () => {
    const { doc } = makeHarness({ tagName: 'INPUT', ariaReadonly: null, text: 'original' });
    const controller = new CdpController();
    const target = { tabId: 1 };
    controller.withSession = async (_tabId, run) => run(target);
    controller.scopeStrict = async () => ({ ok: true, scoped: { target } });
    controller.evaluate = async (_target, script, { userGesture }) => userGesture ? runScript(doc, script) : emptyResult;
    controller.sendCommand = async (_target, method) => assert.fail(`Unexpected CDP command: ${method}`);

    const result = await controller.type(1, { ref: 1, text: 'new' });
    assert.deepEqual(result, { ok: false, reason: 'input_focus_changed' });
  });
}


test('invalid native color and range values are rejected before input events', async () => {
  for (const [type, value, requested] of [['color', '#123456', '#fff'], ['color', '#123456', 'red'], ['range', '20', 'abc'], ['range', '20', 'Infinity'], ['range', '20', ''], ['range', '20', '0x20'], ['range', '20', '+10'], ['range', '20', '5.']]) {
    const harness = makeHarness({ tagName: 'INPUT', text: value, ariaReadonly: null });
    harness.el.type = type;
    const result = await runScript(harness.doc, buildCommitValueScript(1, requested));
    assert.equal(result.reason, 'value_rejected');
    assert.equal(harness.el.value, value);
    assert.deepEqual(harness.events, []);
  }
});

test('valid scientific notation range values pass validation', async (t) => {
  const previous = globalThis.HTMLInputElement;
  globalThis.HTMLInputElement = { prototype: {} };
  t.after(() => { globalThis.HTMLInputElement = previous; });
  const harness = makeHarness({ tagName: 'INPUT', text: '0', ariaReadonly: null });
  harness.el.type = 'range';
  const result = await runScript(harness.doc, buildCommitValueScript(1, '-10.5e2'));
  assert.equal(result.ok, true);
  assert.equal(harness.el.value, '-10.5e2');
  assert.deepEqual(harness.events, ['beforeinput', 'input', 'change']);
});
