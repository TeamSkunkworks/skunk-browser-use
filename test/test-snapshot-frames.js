import assert from 'node:assert/strict';
import test from 'node:test';
import { composeFrameTexts, MAX_FRAME_PROBES, MAX_FRAME_TEXTS } from '../extension/agent/snapshot/snapshot-frames.js';

const visitLimit = MAX_FRAME_PROBES + MAX_FRAME_TEXTS;
const incomplete = '[탐색 상한으로 일부 프레임을 확인하지 못했습니다]';
const skippedShadow = '[프레임 텍스트 표시 한도에 도달해 일부 Shadow DOM 내부를 확인하지 않았습니다]';

function doc(nodes = [], text = '', URL = 'about:blank') {
  return {
    URL,
    body: { tagName: 'BODY', innerText: text, querySelector: () => nodes[0] || null, querySelectorAll: () => nodes },
    querySelector: () => null,
    querySelectorAll: (selector) => selector === '*' ? nodes : [],
  };
}

function frame(inner, onRead = () => {}) {
  return {
    tagName: 'IFRAME',
    get contentDocument() {
      onRead();
      return inner;
    },
    getBoundingClientRect: () => ({ width: 100, height: 100 }),
  };
}

function shadowHost(nodes = []) {
  return { tagName: 'DIV', shadowRoot: { querySelectorAll: () => nodes } };
}

test('more than forty shadow roots neither warn about skipped frames nor hide a trailing frame', () => {
  const hosts = Array.from({ length: 41 }, () => shadowHost());
  assert.deepEqual(composeFrameTexts(doc(hosts)), []);

  const trailing = frame(doc([], 'trailing iframe'));
  assert.deepEqual(composeFrameTexts(doc([...hosts, trailing])), ['[frame about:blank]\ntrailing iframe']);
  assert.deepEqual(composeFrameTexts(doc([...hosts, shadowHost([trailing])])), ['[frame about:blank]\ntrailing iframe']);
});

test('the shadow search cap warns separately and does not prevent reading a trailing frame', () => {
  const hosts = Array.from({ length: 1024 }, () => shadowHost());
  const trailing = frame(doc([], 'trailing iframe'));
  assert.deepEqual(composeFrameTexts(doc([...hosts, trailing])), [
    '[frame about:blank]\ntrailing iframe',
    '[탐색 상한으로 일부 Shadow DOM 내부를 확인하지 못했습니다]',
  ]);
});

test('empty frames consume the visit budget, but only an additional frame triggers the warning', () => {
  const reads = [];
  const empty = doc();
  const frames = Array.from({ length: visitLimit }, (_, i) => frame(empty, () => reads.push(i)));
  const firstPass = Array.from({ length: visitLimit }, (_, i) => i);
  assert.deepEqual(composeFrameTexts(doc([...frames, shadowHost()])), []);
  assert.deepEqual(reads, firstPass);

  reads.length = 0;
  const outside = frame(doc([], 'outside the budget'), () => reads.push('outside'));
  assert.deepEqual(composeFrameTexts(doc([...frames, shadowHost([outside])])), [incomplete]);
  assert.deepEqual(reads, firstPass);
});

test('frames in nested documents and shadow roots share the frame visit budget with sibling frames', () => {
  let frameReads = 0;
  const readFrame = () => { frameReads += 1; };
  const frames = Array.from({ length: visitLimit - 2 }, () => frame(doc(), readFrame));
  frames.push(frame(doc([], 'last readable frame'), readFrame));
  const parent = frame(doc([shadowHost(frames)]), readFrame);
  const sibling = frame(doc([], 'outside sibling'), readFrame);
  assert.deepEqual(composeFrameTexts(doc([parent, sibling])), ['[frame about:blank]\nlast readable frame', incomplete]);
  assert.equal(frameReads, visitLimit);
});

test('after filling the output, keep unread labels without descending into omitted frames or shadow roots', () => {
  let nestedReads = 0;
  let shadowReads = 0;
  const visible = Array.from({ length: MAX_FRAME_TEXTS }, (_, i) => `visible ${i}`);
  const frames = visible.map((text) => frame(doc([], text)));
  frames.push(frame(doc([frame(doc([], 'unread descendant'), () => { nestedReads += 1; })])));
  frames.push(frame(doc()));
  frames.push(frame(doc([], 'unread srcdoc', 'about:srcdoc')));
  frames.push({ tagName: 'DIV', shadowRoot: { querySelectorAll: () => { shadowReads += 1; return []; } } });

  assert.deepEqual(composeFrameTexts(doc(frames)), [
    ...visible.map((text) => `[frame about:blank]\n${text}`),
    `[읽지 못한 프레임: about:blank #${MAX_FRAME_TEXTS + 1}, about:srcdoc]`,
    skippedShadow,
  ]);
  assert.equal(nestedReads, 0);
  assert.equal(shadowReads, 0);
});

test('an empty shadow root in an omitted blank frame reports only the text limit unless a visit is denied', () => {
  const blank = doc();
  let shadowReads = 0;
  blank.body.shadowRoot = { querySelectorAll: () => { shadowReads += 1; return []; } };
  const frames = [frame(doc([], 'visible')), frame(blank)];
  const expected = ['[frame about:blank]\nvisible', skippedShadow];
  assert.deepEqual(composeFrameTexts(doc(frames), { max: 1 }), expected);

  for (let i = frames.length; i < visitLimit; i += 1) frames.push(frame(doc()));
  assert.deepEqual(composeFrameTexts(doc(frames), { max: 1 }), expected);

  frames.push(frame(doc()));
  assert.deepEqual(composeFrameTexts(doc(frames), { max: 1 }), [...expected, incomplete]);
  assert.equal(shadowReads, 0);
});


test('frame text excludes hidden and inert frame owners', () => {
  const hidden = frame(doc([], 'hidden-frame-content'));
  const invisible = frame(doc([], 'invisible-frame-content'));
  const inert = frame(doc([], 'inert-frame-content'));
  const ariaHidden = frame(doc([], 'aria-hidden-frame-content'));
  ariaHidden.parentElement = { getAttribute: (name) => name === 'aria-hidden' ? 'true' : null };
  const collapsed = frame(doc([], 'collapsed-frame-content'));
  collapsed.getBoundingClientRect = () => ({ width: 0, height: 0 });
  const visible = frame(doc([], 'visible-frame-content'));
  const main = doc([hidden, invisible, inert, ariaHidden, collapsed, visible]);
  main.defaultView = { getComputedStyle(node) {
    return { opacity: node === hidden ? '0' : '1', visibility: node === invisible ? 'hidden' : 'visible', display: 'block' };
  } };
  for (const owner of [hidden, invisible, inert, ariaHidden, collapsed, visible]) Object.assign(owner, { ownerDocument: main });
  inert.inert = true;
  assert.deepEqual(composeFrameTexts(main), ['[frame about:blank]\nvisible-frame-content']);
});

test('frame text excludes frames blocked by an open modal and reuses the provided blockedBy scope', () => {
  const modal = {
    tagName: 'DIALOG',
    matches: (selector) => selector === 'dialog:modal',
    hasAttribute: (name) => name === 'open',
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 200, bottom: 200, width: 200, height: 200 }),
    checkVisibility: () => true,
  };
  const insideFrame = frame(doc([], 'modal-frame-content'));
  const outsideFrame = frame(doc([], 'blocked-frame-content'));
  insideFrame.parentElement = modal;
  const main = doc([modal, insideFrame, outsideFrame]);
  main.documentElement = { clientWidth: 200, clientHeight: 200 };
  main.querySelectorAll = (selector) => {
    if (selector === '*') return [modal, insideFrame, outsideFrame];
    if (selector === 'dialog, [aria-modal="true"], :popover-open') return [modal];
    return [];
  };
  for (const owner of [modal, insideFrame, outsideFrame]) Object.assign(owner, { ownerDocument: main });
  assert.deepEqual(composeFrameTexts(main), ['[frame about:blank]\nmodal-frame-content']);

  const seen = [];
  const blockedBy = (node) => {
    seen.push(node);
    return node === insideFrame;
  };
  assert.deepEqual(composeFrameTexts(main, { blockedBy }), ['[frame about:blank]\nblocked-frame-content']);
  assert.deepEqual(seen, [insideFrame, outsideFrame]);
});
