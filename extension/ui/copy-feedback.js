import { icon } from './ui-icons.js';
import { t } from '../shared/i18n.js';

const feedbackStates = new WeakMap();
const feedbackTimers = new WeakMap();

export async function copyWithFeedback(button, text, size) {
  const originalIcon = feedbackStates.get(button)?.originalIcon ?? button.firstElementChild;
  const state = { originalIcon };
  feedbackStates.set(button, state);
  let feedbackIcon = 'check';
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    feedbackIcon = 'alert';
  }
  if (feedbackStates.get(button) !== state) return;
  clearTimeout(feedbackTimers.get(button));
  button.firstElementChild.outerHTML = icon(feedbackIcon, size);
  const status = button.ownerDocument.getElementById('copyStatus');
  status?.replaceChildren(t(feedbackIcon === 'alert' ? 'copyFeedback.failed' : 'copyFeedback.done'));
  const timer = setTimeout(() => {
    button.firstElementChild.replaceWith(originalIcon);
    feedbackTimers.delete(button);
    if (feedbackStates.get(button) === state) feedbackStates.delete(button);
  }, 1200);
  feedbackTimers.set(button, timer);
}

export function bindCodeCopyButtons(root) {
  for (const button of root.querySelectorAll('.md-copy')) {
    const code = button.closest('.md-codeblock')?.querySelector('pre code');
    button.innerHTML = icon('copy', 14);
    button.disabled = !code;
    button.onclick = code ? () => copyWithFeedback(button, code.textContent || '', 14) : null;
  }
}
