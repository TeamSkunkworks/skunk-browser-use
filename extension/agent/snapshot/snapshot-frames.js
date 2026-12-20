import { clipText, redactNetUrl } from '../page-tools.js';
import { redactSensitiveBodyText } from './snapshot-masking.js';
import { composePageText } from './snapshot-page-text.js';

export const FRAME_TEXT_LIMIT = 1000;
export const MAX_FRAME_TEXTS = 8;
export const MAX_FRAME_PROBES = MAX_FRAME_TEXTS * 4;
export const UNREAD_FRAME_LABEL_LIMIT = 5;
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

export function isNonEmptyFrameDoc(doc) {
  const root = doc?.body || doc?.documentElement;
  if (!root) return false;
  if (String(root.innerText ?? root.textContent ?? '').trim()) return true;
  const contentQuery = 'input, textarea, select, button, a, img, svg, canvas, video, audio, iframe, frame, object, embed, [role], [tabindex], [contenteditable]';
  if (root.querySelector(contentQuery)) return true;

  const roots = [root];
  if (root.shadowRoot) roots.push(root.shadowRoot);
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
      if (node.shadowRoot) roots.push(node.shadowRoot);
    }
  }
  return false;
}

export function composeFrameTexts(doc, { limit = Infinity, liveLimit = Infinity, max = Infinity, maxProbes = Infinity } = {}) {
  const blocks = [];
  const skipped = [];
  let blankOrder = 0;
  let probes = 0;
  let uncheckedBlank = 0;
  function visit(root) {
    let nodes = [];
    try { nodes = Array.from(root.querySelectorAll('*')); } catch {}
    for (const node of nodes) {
      if (node.shadowRoot) visit(node.shadowRoot);
      const tag = String(node.tagName || '').toUpperCase();
      if (tag !== 'IFRAME' && tag !== 'FRAME') continue;
      let inner = null;
      try { inner = node.contentDocument; } catch { inner = null; }
      if (!inner) continue;
      const blank = inner.URL === 'about:blank';
      if (blank) blankOrder += 1;
      const box = node.getBoundingClientRect();
      if (!(box.width >= 1 && box.height >= 1)) continue;
      if (blocks.length < max) {
        const text = composePageText(inner, { limit, liveLimit });
        if (text) blocks.push(frameTextBlock(inner.URL, text));
      } else if (!blank) {
        skipped.push(redactFrameLabel(inner.URL));
      } else if (probes < maxProbes) {
        probes += 1;
        if (isNonEmptyFrameDoc(inner)) skipped.push(`about:blank #${blankOrder}`);
      } else {
        uncheckedBlank += 1;
      }
      visit(inner);
    }
  }
  visit(doc);
  if (skipped.length) blocks.push(unreadFramesNote(skipped));
  if (uncheckedBlank) blocks.push(uncheckedBlankFramesNote(uncheckedBlank));
  return blocks;
}

export function frameTextHelpersSource() {
  return [
    frameLabelHelpersSource(),
    [redactSensitiveBodyText, frameTextBlock, formatUnreadFrameLabels, unreadFramesNote, uncheckedBlankFramesNote, isNonEmptyFrameDoc, composeFrameTexts].map((fn) => fn.toString()).join('\n'),
    `const FRAME_TEXT_LIMIT = ${FRAME_TEXT_LIMIT};`,
    `const MAX_FRAME_TEXTS = ${MAX_FRAME_TEXTS};`,
    `const MAX_FRAME_PROBES = ${MAX_FRAME_PROBES};`,
    `const UNREAD_FRAME_LABEL_LIMIT = ${UNREAD_FRAME_LABEL_LIMIT};`,
    `const SRCDOC_FRAME_LABEL = ${JSON.stringify(SRCDOC_FRAME_LABEL)};`,
  ].join('\n');
}
