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

test('empty frames consume the visit budget without turning a truncated snapshot into a blank one', () => {
  const reads = [];
  const empty = doc();
  const frames = Array.from({ length: visitLimit }, (_, i) => frame(empty, () => reads.push(i)));
  assert.deepEqual(composeFrameTexts(doc(frames)), []);
  const firstPass = Array.from({ length: visitLimit }, (_, i) => i);
  assert.deepEqual(reads, firstPass);

  reads.length = 0;
  frames.push(frame(doc([], 'outside the budget'), () => reads.push('outside')));
  assert.deepEqual(composeFrameTexts(doc(frames)), [incomplete]);
  assert.deepEqual(reads, firstPass);
});

test('nested documents and shadow roots share the visit budget with sibling frames', () => {
  let frameReads = 0;
  let shadowReads = 0;
  const readFrame = () => { frameReads += 1; };
  const frames = Array.from({ length: visitLimit - 3 }, () => frame(doc(), readFrame));
  frames.push(frame(doc([], 'last readable frame'), readFrame));
  frames.push(frame(doc([], 'outside the budget'), readFrame));
  const shadow = { querySelectorAll: () => { shadowReads += 1; return frames; } };
  const parent = frame(doc([{ tagName: 'DIV', shadowRoot: shadow }]), readFrame);
  const sibling = frame(doc([], 'outside sibling'), readFrame);
  assert.deepEqual(composeFrameTexts(doc([parent, sibling])), ['[frame about:blank]\nlast readable frame', incomplete]);
  assert.equal(frameReads, visitLimit - 1);
  assert.equal(shadowReads, 1);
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
