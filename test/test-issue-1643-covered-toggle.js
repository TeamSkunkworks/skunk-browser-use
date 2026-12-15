import assert from 'node:assert/strict';
import test from 'node:test';
import { CdpController } from '../extension/agent/cdp/cdp-controller.js';
import { buildFormInputScript } from '../extension/agent/page-scripts/input.js';

class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    this.composed = Boolean(init.composed);
  }
}

function rectOf(left, top, right, bottom) {
  return { left, top, right, bottom, width: right - left, height: bottom - top, x: left, y: top };
}

function chainIncludes(root, node) {
  for (let current = node; current; current = current.parentElement) {
    if (current === root) return true;
  }
  return false;
}

function makeHarness({
  type = 'checkbox',
  checked = false,
  wrapped = true,
  inputRect = rectOf(20, 20, 36, 36),
  labelRect = null,
  overlayRect = null,
  visibilityState = 'visible',
} = {}) {
  const effects = [];
  let clicks = 0;
  const doc = {
    defaultView: { innerWidth: 800, innerHeight: 600 },
    activeElement: null,
    visibilityState,
  };

  function makeNode(name, rect, parent) {
    const node = {
      tagName: name.toUpperCase(),
      parentElement: parent,
      ownerDocument: doc,
      getBoundingClientRect: () => rect,
      contains: (other) => chainIncludes(node, other),
      matches: () => false,
      hasAttribute: () => false,
      getAttribute: () => null,
      getRootNode: () => doc,
    };
    return node;
  }

  const body = makeNode('body', rectOf(0, 0, 800, 600), null);
  const label = makeNode('label', labelRect || (wrapped ? rectOf(20, 20, 220, 60) : rectOf(20, 80, 220, 140)), body);
  const overlay = overlayRect ? makeNode('div', rectOf(...overlayRect), body) : null;
  const el = {
    tagName: 'INPUT',
    type,
    checked,
    labels: [label],
    parentElement: wrapped ? label : body,
    ownerDocument: doc,
    getAttribute: (name) => (name === 'type' ? type : null),
    hasAttribute: () => false,
    matches: () => false,
    contains: (other) => chainIncludes(el, other),
    getBoundingClientRect: () => inputRect,
    getRootNode: () => doc,
    closest: (selector) => (selector === 'label' && wrapped ? label : null),
    scrollIntoView: () => effects.push('scroll'),
    focus: () => effects.push('focus'),
    click() {
      clicks += 1;
      el.checked = type === 'radio' ? true : !el.checked;
    },
  };
  const layers = [overlay, el, label, body].filter(Boolean);
  doc.elementFromPoint = (x, y) => {
    for (const node of layers) {
      const rect = node.getBoundingClientRect();
      const left = rect.left ?? rect.x;
      const top = rect.top ?? rect.y;
      const right = rect.right ?? left + rect.width;
      const bottom = rect.bottom ?? top + rect.height;
      if (x >= left && x < right && y >= top && y < bottom) return node;
    }
    return null;
  };
  doc.querySelector = () => el;
  doc.querySelectorAll = (selector) => (selector === '*' ? [body, label, el, ...overlay ? [overlay] : []] : []);

  return {
    doc,
    el,
    effects,
    get clicks() { return clicks; },
  };
}

function runScript(doc, script) {
  return new Function('document', 'requestAnimationFrame', 'Event', `return ${script}`)(
    doc,
    (cb) => setTimeout(cb, 0),
    FakeEvent,
  );
}

async function runToggle(harness, checked) {
  return runScript(harness.doc, buildFormInputScript(1, '', null, checked));
}

test('일반 오버레이가 체크박스와 연결된 라벨을 모두 가리면 covered로 실패하고 상태를 바꾸지 않는다', async () => {
  const harness = makeHarness({ overlayRect: [0, 0, 400, 200] });
  assert.deepEqual(await runToggle(harness, true), { ok: false, reason: 'covered' });
  assert.equal(harness.clicks, 0);
  assert.equal(harness.el.checked, false);
});

test('일반 오버레이가 라디오 버튼을 완전히 가리면 새 선택을 하지 않는다', async () => {
  const harness = makeHarness({ type: 'radio', overlayRect: [0, 0, 400, 200] });
  assert.deepEqual(await runToggle(harness, true), { ok: false, reason: 'covered' });
  assert.equal(harness.clicks, 0);
  assert.equal(harness.el.checked, false);
});

test('대상이 보이면 기존처럼 클릭해 체크 상태를 바꾼다', async () => {
  const harness = makeHarness();
  assert.deepEqual(await runToggle(harness, true), { ok: true, checked: true });
  assert.equal(harness.clicks, 1);
  assert.equal(harness.el.checked, true);
});

test('대상 일부만 가려져 드러난 지점이 있어도 기존처럼 클릭한다', async () => {
  const harness = makeHarness({ overlayRect: [0, 0, 30, 100] });
  assert.deepEqual(await runToggle(harness, true), { ok: true, checked: true });
  assert.equal(harness.clicks, 1);
  assert.equal(harness.el.checked, true);
});

test('입력 자체는 가려졌지만 감싼 라벨이 보이면 라벨을 통해 조작할 수 있어 기존처럼 클릭한다', async () => {
  const harness = makeHarness({ inputRect: rectOf(20, 20, 21, 21), overlayRect: [10, 10, 50, 50] });
  assert.deepEqual(await runToggle(harness, true), { ok: true, checked: true });
  assert.equal(harness.clicks, 1);
  assert.equal(harness.el.checked, true);
});

test('for로 연결된 라벨이 보이면 입력이 가려져 있어도 기존처럼 클릭한다', async () => {
  const harness = makeHarness({ wrapped: false, overlayRect: [0, 0, 60, 60] });
  assert.deepEqual(await runToggle(harness, true), { ok: true, checked: true });
  assert.equal(harness.clicks, 1);
  assert.equal(harness.el.checked, true);
});

test('for로 연결된 라벨까지 가려지면 covered로 실패하고 상태를 바꾸지 않는다', async () => {
  const harness = makeHarness({ wrapped: false, overlayRect: [0, 0, 400, 200] });
  assert.deepEqual(await runToggle(harness, true), { ok: false, reason: 'covered' });
  assert.equal(harness.clicks, 0);
  assert.equal(harness.el.checked, false);
});

test('left/top 대신 x/y와 width/height만 있는 사각형에서도 가림을 판정한다', async () => {
  const covered = makeHarness({ overlayRect: [0, 0, 400, 200] });
  covered.el.getBoundingClientRect = () => ({ x: 20, y: 20, width: 16, height: 16 });
  assert.deepEqual(await runToggle(covered, true), { ok: false, reason: 'covered' });
  assert.equal(covered.clicks, 0);

  const visible = makeHarness();
  visible.el.getBoundingClientRect = () => ({ x: 20, y: 20, width: 16, height: 16 });
  assert.deepEqual(await runToggle(visible, true), { ok: true, checked: true });
  assert.equal(visible.clicks, 1);
});

test('이미 원하는 상태면 오버레이에 완전히 가려져 있어도 클릭 없이 성공한다', async () => {
  for (const checked of [true, false]) {
    const harness = makeHarness({ checked, overlayRect: [0, 0, 400, 200] });
    assert.deepEqual(await runToggle(harness, checked), { ok: true, checked });
    assert.equal(harness.clicks, 0);
    assert.equal(harness.el.checked, checked);
  }
});

test('숨김 탭에서는 히트 테스트를 건너뛰어 기존처럼 클릭한다', async () => {
  const harness = makeHarness({ visibilityState: 'hidden', overlayRect: [0, 0, 400, 200] });
  assert.deepEqual(await runToggle(harness, true), { ok: true, checked: true });
  assert.equal(harness.clicks, 1);
  assert.equal(harness.el.checked, true);
});

test('컨트롤러도 가려진 토글의 covered를 그대로 전하고 보이는 토글은 성공으로 전한다', async () => {
  for (const [overlayRect, expected] of [
    [[0, 0, 400, 200], { ok: false, reason: 'covered' }],
    [null, { ok: true, detail: 'checked=true' }],
  ]) {
    const harness = makeHarness({ overlayRect });
    const controller = new CdpController();
    const target = { tabId: 1 };
    controller.withSession = async (_tabId, run) => run(target);
    controller.scopeStrict = async () => ({ ok: true, scoped: { target } });
    controller.evaluate = async (_target, script) => runScript(harness.doc, script);

    assert.deepEqual(await controller.formInput(1, { ref: 1, checked: true }), expected);
    assert.equal(harness.el.checked, overlayRect === null);
  }
});

test('격자 사이에 1px 노출 구간만 남아도 클릭 경로와 동일하게 찾아 성공한다', async () => {
  const harness = makeHarness({
    wrapped: false,
    inputRect: rectOf(20, 20, 40, 40),
    labelRect: rectOf(20, 80, 220, 140),
    overlayRect: [21, 20, 220, 140],
  });
  assert.deepEqual(await runToggle(harness, true), { ok: true, checked: true });
  assert.equal(harness.clicks, 1);
  assert.equal(harness.el.checked, true);
});

test('프레임 조상 문서의 오버레이가 토글을 가리면 covered로 실패한다', async () => {
  const harness = makeHarness();
  const parentDoc = {
    defaultView: {
      innerWidth: 1000,
      innerHeight: 800,
      frameElement: null,
      getComputedStyle: () => ({ borderLeftWidth: '0px', borderTopWidth: '0px', paddingLeft: '0px', paddingTop: '0px' }),
    },
    querySelectorAll: () => [],
  };
  const parentOverlay = {
    tagName: 'DIV',
    parentElement: null,
    ownerDocument: parentDoc,
    contains: (other) => other === parentOverlay,
  };
  const frameEl = {
    tagName: 'IFRAME',
    parentElement: null,
    ownerDocument: parentDoc,
    clientLeft: 0,
    clientTop: 0,
    clientWidth: 400,
    clientHeight: 400,
    getBoundingClientRect: () => rectOf(100, 100, 500, 500),
    contains: (other) => other === frameEl,
  };
  parentDoc.elementFromPoint = () => parentOverlay;
  harness.doc.defaultView.frameElement = frameEl;

  assert.deepEqual(await runToggle(harness, true), { ok: false, reason: 'covered' });
  assert.equal(harness.clicks, 0);
  assert.equal(harness.el.checked, false);
});

test('라벨 안의 중첩 인터랙티브 요소가 노출 영역을 덮으면 covered로 실패한다', async () => {
  const harness = makeHarness({
    wrapped: false,
    inputRect: rectOf(20, 20, 36, 36),
    labelRect: rectOf(20, 80, 220, 140),
    overlayRect: [20, 20, 36, 36],
  });
  const label = harness.el.labels[0];
  const button = {
    tagName: 'BUTTON',
    parentElement: label,
    ownerDocument: harness.doc,
    getBoundingClientRect: () => rectOf(20, 80, 220, 140),
    contains: (other) => other === button,
    matches: (selector) => typeof selector === 'string' && selector.includes('button'),
    getRootNode: () => harness.doc,
  };
  const baseFromPoint = harness.doc.elementFromPoint;
  harness.doc.elementFromPoint = (x, y) => {
    if (x >= 20 && x < 220 && y >= 80 && y < 140) return button;
    return baseFromPoint(x, y);
  };

  assert.deepEqual(await runToggle(harness, true), { ok: false, reason: 'covered' });
  assert.equal(harness.clicks, 0);
  assert.equal(harness.el.checked, false);
});

test('정수 좌표를 포함하지 않는 소수점 영역만 노출되어도 중앙 좌표로 토글에 성공한다', async () => {
  const harness = makeHarness({
    wrapped: false,
    inputRect: rectOf(20.1, 20, 20.9, 40),
    labelRect: rectOf(20, 80, 220, 140),
    overlayRect: [20, 80, 220, 140],
  });
  assert.deepEqual(await runToggle(harness, true), { ok: true, checked: true });
  assert.equal(harness.clicks, 1);
  assert.equal(harness.el.checked, true);
});

test('정수 후보가 가려지고 소수점 영역만 노출되어도 소수점 샘플로 토글에 성공한다', async () => {
  const harness = makeHarness({
    wrapped: false,
    inputRect: rectOf(20.1, 20, 21.1, 40),
    labelRect: rectOf(20.8, 80, 220, 140),
    overlayRect: [20.8, 20, 220, 140],
  });
  assert.deepEqual(await runToggle(harness, true), { ok: true, checked: true });
  assert.equal(harness.clicks, 1);
  assert.equal(harness.el.checked, true);
});
