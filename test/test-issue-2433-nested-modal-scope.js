import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { interactionScopeSource } from '../extension/agent/snapshot/interaction-scope.js';

function createRect(left, top, right, bottom) {
  return { x: left, y: top, left, top, right, bottom, width: right - left, height: bottom - top };
}

function createElement(tag, {
  attrs = {},
  rect = createRect(0, 0, 100, 40),
  nativeModal = false,
  popoverOpen = false,
  style = {},
  backdropStyle = {},
  parent = null,
  doc = null,
} = {}) {
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    localName: tag.toLowerCase(),
    parentElement: parent,
    parentNode: parent,
    ownerDocument: doc,
    _style: { display: 'block', visibility: 'visible', opacity: '1', pointerEvents: 'auto', ...style },
    _backdropStyle: { display: 'block', visibility: 'visible', pointerEvents: 'auto', ...backdropStyle },
    getBoundingClientRect: () => rect,
    checkVisibility: () => true,
    hasAttribute: (name) => Object.hasOwn(attrs, name),
    getAttribute: (name) => attrs[name] ?? null,
    getRootNode: () => doc,
    matches(selector) {
      if (selector === 'dialog:modal') return nativeModal;
      if (selector === ':popover-open') return popoverOpen;
      if (selector === '[aria-modal="true"]') return attrs['aria-modal'] === 'true';
      return false;
    },
  };
  return el;
}

function createDoc({ width = 1280, height = 800, innerWidth = width, innerHeight = height, modals = [], elementFromPoint, withSheets = false } = {}) {
  const sheets = [];
  const doc = {
    nodeType: 9,
    documentElement: { clientWidth: width, clientHeight: height },
    adoptedStyleSheets: sheets,
    defaultView: {
      innerWidth,
      innerHeight,
      getComputedStyle(node, pseudo) {
        if (pseudo === '::backdrop') return node?._backdropStyle;
        return node?._style;
      },
      ...(withSheets ? {
        CSSStyleSheet: class MockCSSStyleSheet {
          constructor() {
            this.cssText = '';
          }
          replaceSync(text) {
            this.cssText = text;
          }
        },
      } : {}),
    },
    body: {
      nodeType: 1,
      tagName: 'BODY',
      parentElement: null,
      parentNode: null,
      _style: { display: 'block', visibility: 'visible', opacity: '1' },
    },
    querySelectorAll(selector) {
      if (selector.includes('dialog')) return modals;
      return [];
    },
    ...(elementFromPoint ? { elementFromPoint: (x, y) => elementFromPoint(x, y, doc) } : {}),
  };
  doc.body.ownerDocument = doc;
  for (const modal of modals) {
    modal.ownerDocument = doc;
    if (!modal.parentElement) {
      modal.parentElement = doc.body;
      modal.parentNode = doc.body;
    }
  }
  return doc;
}

function attachChild(parent, child, doc) {
  child.parentElement = parent;
  child.parentNode = parent;
  child.ownerDocument = doc;
  return child;
}

function loadCreateInteractionScope() {
  return vm.runInNewContext(interactionScopeSource(), {});
}

test('중첩 네이티브 모달 아래의 화면 내·뷰포트 밖 컨트롤은 모두 modal로 차단된다', () => {
  const dialogA = createElement('dialog', {
    attrs: { open: '' },
    nativeModal: true,
    rect: createRect(100, 100, 600, 700),
  });
  const dialogB = createElement('dialog', {
    attrs: { open: '' },
    nativeModal: true,
    rect: createRect(200, 200, 500, 500),
  });
  const doc = createDoc({
    modals: [dialogA, dialogB],
    elementFromPoint: () => dialogB,
  });
  const btnAInView = attachChild(dialogA, createElement('button', { rect: createRect(120, 120, 220, 160) }), doc);
  const btnAOffscreen = attachChild(dialogA, createElement('button', { rect: createRect(120, 1200, 220, 1240) }), doc);
  const btnBInView = attachChild(dialogB, createElement('button', { rect: createRect(240, 240, 340, 280) }), doc);
  const btnBOffscreen = attachChild(dialogB, createElement('button', { rect: createRect(240, 1200, 340, 1240) }), doc);

  const blockedBy = loadCreateInteractionScope()({ rootsOf: () => [doc] });
  assert.equal(blockedBy(btnAInView), 'modal');
  assert.equal(blockedBy(btnAOffscreen), 'modal');
  assert.equal(blockedBy(btnBInView), '');
  assert.equal(blockedBy(btnBOffscreen), '');
});

test('상위 네이티브 모달의 ::backdrop이 비활성화돼도 오버라이드 후 하위 모달을 modal로 차단한다', () => {
  for (const backdropStyle of [
    { pointerEvents: 'none' },
    { display: 'none' },
    { visibility: 'hidden' },
    { width: '0px' },
    { height: '0px' },
    { left: '20px' },
    { position: 'absolute' },
    { transform: 'matrix(0, 0, 0, 0, 0, 0)' },
    { clipPath: 'inset(100%)' },
    { clip: 'rect(0px, 0px, 0px, 0px)' },
    { marginTop: '20px' },
    { top: 'auto', right: 'auto', bottom: 'auto', left: 'auto' },
  ]) {
    const dialogA = createElement('dialog', {
      attrs: { open: '' },
      nativeModal: true,
      rect: createRect(100, 100, 600, 700),
    });
    const dialogB = createElement('dialog', {
      attrs: { open: '' },
      nativeModal: true,
      rect: createRect(200, 200, 500, 500),
      backdropStyle,
    });
    let btnAInView;
    const doc = createDoc({
      modals: [dialogA, dialogB],
      withSheets: true,
      elementFromPoint: (_x, _y, d) => (d.adoptedStyleSheets.length > 0 ? dialogB : btnAInView),
    });
    btnAInView = attachChild(dialogA, createElement('button', { rect: createRect(120, 120, 220, 160) }), doc);
    const btnAOffscreen = attachChild(dialogA, createElement('button', { rect: createRect(120, 1200, 220, 1240) }), doc);
    const btnBInView = attachChild(dialogB, createElement('button', { rect: createRect(240, 240, 340, 280) }), doc);

    const blockedBy = loadCreateInteractionScope()({ rootsOf: () => [doc] });
    assert.equal(blockedBy(btnAInView), 'modal');
    assert.equal(blockedBy(btnAOffscreen), 'modal');
    assert.equal(blockedBy(btnBInView), '');
    assert.equal(doc.adoptedStyleSheets.length, 0);
  }
});

test('전체 화면 aria-modal 아래 비모달 dialog·popover의 뷰포트 밖 컨트롤은 modal로 차단된다', () => {
  const ariaModal = createElement('div', {
    attrs: { role: 'dialog', 'aria-modal': 'true' },
    rect: createRect(0, 0, 1280, 800),
  });
  const openDialog = createElement('dialog', {
    attrs: { open: '' },
    rect: createRect(100, 100, 500, 600),
  });
  const popover = createElement('div', {
    attrs: { popover: '' },
    popoverOpen: true,
    rect: createRect(100, 100, 500, 600),
  });
  const offscreenPopover = createElement('div', {
    attrs: { popover: '' },
    popoverOpen: true,
    rect: createRect(100, 1000, 500, 1400),
  });
  const doc = createDoc({
    innerWidth: 1295,
    innerHeight: 815,
    modals: [ariaModal, openDialog, popover, offscreenPopover],
    elementFromPoint: () => ariaModal,
  });
  const dialogOffscreenBtn = attachChild(openDialog, createElement('button', { rect: createRect(120, 1200, 220, 1240) }), doc);
  const popoverOffscreenBtn = attachChild(popover, createElement('button', { rect: createRect(120, 1200, 220, 1240) }), doc);
  const offscreenPopoverBtn = attachChild(offscreenPopover, createElement('button', { rect: createRect(120, 1200, 220, 1240) }), doc);

  const blockedBy = loadCreateInteractionScope()({ rootsOf: () => [doc] });
  assert.equal(blockedBy(dialogOffscreenBtn), 'modal');
  assert.equal(blockedBy(popoverOffscreenBtn), 'modal');
  assert.equal(blockedBy(offscreenPopoverBtn), 'modal');
});

test('elementFromPoint가 없는 환경에서도 전체 화면 aria-modal 아래 오버레이의 뷰포트 밖 컨트롤을 차단한다', () => {
  const ariaModal = createElement('div', {
    attrs: { role: 'dialog', 'aria-modal': 'true' },
    rect: createRect(0, 0, 1280, 800),
  });
  const openDialog = createElement('dialog', {
    attrs: { open: '' },
    rect: createRect(100, 100, 500, 600),
  });
  const doc = createDoc({
    innerWidth: 1295,
    innerHeight: 815,
    modals: [ariaModal, openDialog],
  });
  const dialogOffscreenBtn = attachChild(openDialog, createElement('button', { rect: createRect(120, 1200, 220, 1240) }), doc);

  const blockedBy = loadCreateInteractionScope()({ rootsOf: () => [doc] });
  assert.equal(blockedBy(dialogOffscreenBtn), 'modal');
});

test('상위에 열린 popover나 네이티브 모달 안의 뷰포트 밖 컨트롤은 가려지지 않으면 허용한다', () => {
  const ariaModal = createElement('div', {
    attrs: { role: 'dialog', 'aria-modal': 'true' },
    rect: createRect(0, 0, 1280, 800),
  });
  const topPopover = createElement('div', {
    attrs: { popover: '' },
    popoverOpen: true,
    rect: createRect(100, 100, 500, 600),
  });
  const docWithTopPopover = createDoc({
    modals: [ariaModal, topPopover],
    elementFromPoint: () => topPopover,
  });
  const popoverBtn = attachChild(topPopover, createElement('button', { rect: createRect(120, 1200, 220, 1240) }), docWithTopPopover);
  assert.equal(loadCreateInteractionScope()({ rootsOf: () => [docWithTopPopover] })(popoverBtn), '');

  const openDialog = createElement('dialog', {
    attrs: { open: '' },
    rect: createRect(100, 100, 500, 600),
  });
  const smallPopover = createElement('div', {
    attrs: { popover: '' },
    popoverOpen: true,
    rect: createRect(150, 150, 300, 250),
  });
  const docWithoutModal = createDoc({
    modals: [openDialog, smallPopover],
    elementFromPoint: () => smallPopover,
  });
  const dialogOffscreenBtn = attachChild(openDialog, createElement('button', { rect: createRect(120, 1200, 220, 1240) }), docWithoutModal);
  assert.equal(loadCreateInteractionScope()({ rootsOf: () => [docWithoutModal] })(dialogOffscreenBtn), '');

  const nativeDialog = createElement('dialog', {
    attrs: { open: '' },
    nativeModal: true,
    rect: createRect(100, 100, 500, 600),
  });
  const lowerAriaModal = createElement('div', {
    attrs: { role: 'dialog', 'aria-modal': 'true' },
    rect: createRect(0, 0, 1280, 800),
  });
  const docWithNativeTop = createDoc({
    modals: [lowerAriaModal, nativeDialog],
    elementFromPoint: () => lowerAriaModal,
  });
  const nativeOffscreenBtn = attachChild(nativeDialog, createElement('button', { rect: createRect(120, 1200, 220, 1240) }), docWithNativeTop);
  assert.equal(loadCreateInteractionScope()({ rootsOf: () => [docWithNativeTop] })(nativeOffscreenBtn), '');
});

test('네이티브 모달의 pointer-events 오버라이드는 문서와 Shadow DOM 스타일시트를 적용하고 복구한다', () => {
  const dialogA = createElement('dialog', { nativeModal: true });
  const dialogB = createElement('dialog', { nativeModal: true, style: { pointerEvents: 'none' } });
  const initialDocumentSheet = {};
  const initialShadowSheet = {};
  const shadowRoot = {
    adoptedStyleSheets: [initialShadowSheet],
    querySelectorAll: () => [dialogB],
  };
  dialogB.getRootNode = () => shadowRoot;
  const probeSheets = [];
  const doc = createDoc({
    modals: [dialogA],
    withSheets: true,
    elementFromPoint: (_x, _y, d) => {
      if (d.adoptedStyleSheets.length > 1) {
        probeSheets.push([d.adoptedStyleSheets[1], shadowRoot.adoptedStyleSheets[1]]);
        return dialogB;
      }
      return dialogA;
    },
  });
  doc.adoptedStyleSheets = [initialDocumentSheet];
  dialogB.ownerDocument = doc;
  const bottomButton = attachChild(dialogA, createElement('button'), doc);
  const topButton = attachChild(dialogB, createElement('button'), doc);
  const blockedBy = loadCreateInteractionScope()({ rootsOf: () => [doc, shadowRoot] });
  assert.equal(blockedBy(bottomButton), 'modal');
  assert.equal(blockedBy(topButton), '');
  assert.ok(probeSheets.length > 0);
  for (const [documentSheet, shadowSheet] of probeSheets) {
    assert.ok(documentSheet);
    assert.equal(documentSheet, shadowSheet);
  }
  assert.deepEqual(Array.from(doc.adoptedStyleSheets), [initialDocumentSheet]);
  assert.deepEqual(Array.from(shadowRoot.adoptedStyleSheets), [initialShadowSheet]);
});

test('문서의 clientWidth와 clientHeight가 0이면 유효한 뷰포트 크기를 사용한다', () => {
  const modal = createElement('div', {
    attrs: { role: 'dialog', 'aria-modal': 'true' },
    rect: createRect(0, 0, 1280, 800),
  });
  const button = createElement('button', { rect: createRect(120, 120, 220, 160) });
  const doc = createDoc({
    width: 0,
    height: 0,
    innerWidth: 1280,
    innerHeight: 800,
    modals: [modal],
    elementFromPoint: () => button,
  });
  attachChild(doc.body, button, doc);
  assert.equal(loadCreateInteractionScope()({ rootsOf: () => [doc] })(button), '');
});
