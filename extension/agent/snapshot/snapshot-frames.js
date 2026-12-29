import { clipText, redactNetUrl } from '../page-tools.js';
import { frameDocument, isFrameElement } from './dom-traversal.js';
import { computedStyleOf, hasLayoutBox, hiddenStyle, insideClosedDetails, parentNodeOf, redactSensitiveBodyText } from './snapshot-masking.js';
import { composePageText, zeroAreaClip } from './snapshot-page-text.js';
import { createInteractionScope } from './interaction-scope.js';

export const FRAME_TEXT_LIMIT = 1000;
export const MAX_FRAME_TEXTS = 8;
export const MAX_FRAME_PROBES = MAX_FRAME_TEXTS * 4;
const MAX_FRAME_VISITS = MAX_FRAME_TEXTS + MAX_FRAME_PROBES;
const MAX_SHADOW_VISITS = 256;
const UNREAD_FRAME_LABEL_LIMIT = 5;
export const SRCDOC_FRAME_LABEL = 'about:srcdoc';

export function redactFrameLabel(label) {
  const text = String(label || '');
  if (/^about:blank(?: #\d+)?$/.test(text) || text === SRCDOC_FRAME_LABEL) return text;
  if (/^about:/i.test(text)) return clipText(text.split(/[?#]/)[0], 180);
  return redactNetUrl(text) || 'frame';
}

export function frameLabelHelpersSource() {
  return [redactNetUrl, redactFrameLabel].map((fn) => fn.toString()).join('\n');
}

export function frameTextBlock(url, text) {
  return `[frame ${redactFrameLabel(url)}]\n${redactSensitiveBodyText(text)}`;
}

export function formatUnreadFrameLabels(labels) {
  const shown = labels.slice(0, UNREAD_FRAME_LABEL_LIMIT);
  const hidden = labels.length - shown.length;
  return hidden > 0 ? `${shown.join(', ')} 외 ${hidden}개` : shown.join(', ');
}

export function unreadFramesNote(labels) {
  return `[읽지 못한 프레임: ${formatUnreadFrameLabels(labels)}]`;
}

export function uncheckedBlankFramesNote(count) {
  return `[about:blank 프레임 ${count}개 확인 못 함]`;
}

export function isNonEmptyFrameDoc(doc, onSkippedShadow) {
  const root = doc?.body || doc?.documentElement;
  if (!root) return false;
  if (String(root.innerText ?? root.textContent ?? '').trim()) return true;
  const contentQuery = 'input, textarea, select, button, a, img, svg, canvas, video, audio, iframe, frame, object, embed, [role], [tabindex], [contenteditable]';
  if (root.querySelector(contentQuery)) return true;

  const roots = [root];
  function addShadow(node) {
    const shadow = node.shadowRoot;
    if (!shadow) return;
    if (onSkippedShadow) onSkippedShadow();
    else roots.push(shadow);
  }
  addShadow(root);
  while (roots.length) {
    const current = roots.pop();
    if (current !== root) {
      if (current.querySelector(contentQuery)) return true;
      const text = doc.createTreeWalker(current, 4);
      for (let node = text.nextNode(); node; node = text.nextNode()) {
        if (node.nodeValue.trim() && !node.parentElement?.matches('script, style')) return true;
      }
    }
    for (const node of current.querySelectorAll('*')) {
      addShadow(node);
    }
  }
  return false;
}

export function frameOwnerShown(frame) {
  const box = frame.getBoundingClientRect();
  if (!hasLayoutBox(frame, box) || insideClosedDetails(frame)) return false;
  for (let node = frame; node; node = parentNodeOf(node)) {
    if (typeof node.hasAttribute === 'function' && node.hasAttribute('hidden')) return false;
    const style = computedStyleOf(node);
    if ((style && hiddenStyle(style)) || style?.opacity === '0' || zeroAreaClip(style)) return false;
  }
  return true;
}

function frameTextShown(frame, blockedBy) {
  if (!frameOwnerShown(frame)) return false;
  for (let node = frame; node; node = parentNodeOf(node)) {
    if (typeof node.getAttribute === 'function' && node.getAttribute('aria-hidden') === 'true') return false;
  }
  return !frame.ownerDocument || !blockedBy(frame);
}

export function composeFrameTexts(doc, { limit = Infinity, liveLimit = Infinity, max = MAX_FRAME_TEXTS, blockedBy = createInteractionScope() } = {}) {
  const blocks = [];
  const skipped = [];
  let blankOrder = 0;
  let remainingFrames = MAX_FRAME_VISITS;
  let remainingShadows = MAX_SHADOW_VISITS;
  let skippedFrame = false;
  let skippedShadow = false;
  let hitShadowLimit = false;

  function markSkippedShadow() {
    skippedShadow = true;
  }

  function visit(root) {
    let nodes;
    try { nodes = root.querySelectorAll('*'); } catch { return; }
    for (const node of nodes) {
      const shadow = node.shadowRoot;
      if (shadow) {
        if (blocks.length >= max) markSkippedShadow();
        else if (remainingShadows === 0) hitShadowLimit = true;
        else {
          remainingShadows -= 1;
          visit(shadow);
          if (skippedFrame) return;
        }
      }
      if (!isFrameElement(node)) continue;
      if (remainingFrames === 0) {
        skippedFrame = true;
        return;
      }
      remainingFrames -= 1;
      if (!frameTextShown(node, blockedBy)) continue;
      const inner = frameDocument(node);
      if (!inner) continue;
      const blank = inner.URL === 'about:blank';
      if (blank) blankOrder += 1;
      if (blocks.length < max) {
        const text = composePageText(inner, { limit, liveLimit });
        if (text) blocks.push(frameTextBlock(inner.URL, text));
        visit(inner);
        if (skippedFrame) return;
      } else if (!blank) {
        skipped.push(redactFrameLabel(inner.URL));
      } else if (isNonEmptyFrameDoc(inner, markSkippedShadow)) {
        skipped.push(`about:blank #${blankOrder}`);
      }
    }
  }
  visit(doc);
  if (skipped.length) blocks.push(unreadFramesNote(skipped));
  if (skippedShadow) blocks.push('[프레임 텍스트 표시 한도에 도달해 일부 Shadow DOM 내부를 확인하지 않았습니다]');
  if (hitShadowLimit) blocks.push('[탐색 상한으로 일부 Shadow DOM 내부를 확인하지 못했습니다]');
  if (skippedFrame) blocks.push('[탐색 상한으로 일부 프레임을 확인하지 못했습니다]');
  return blocks;
}

export function frameTextHelpersSource() {
  return [
    frameLabelHelpersSource(),
    [frameTextBlock, formatUnreadFrameLabels, unreadFramesNote, isNonEmptyFrameDoc, frameOwnerShown, frameTextShown, composeFrameTexts].map((fn) => fn.toString()).join('\n'),
    `const FRAME_TEXT_LIMIT = ${FRAME_TEXT_LIMIT};`,
    `const MAX_FRAME_TEXTS = ${MAX_FRAME_TEXTS};`,
    `const MAX_FRAME_VISITS = ${MAX_FRAME_VISITS};`,
    `const MAX_SHADOW_VISITS = ${MAX_SHADOW_VISITS};`,
    `const UNREAD_FRAME_LABEL_LIMIT = ${UNREAD_FRAME_LABEL_LIMIT};`,
    `const SRCDOC_FRAME_LABEL = ${JSON.stringify(SRCDOC_FRAME_LABEL)};`,
  ].join('\n');
}
