import { icon } from './ui-icons.js';
import { t } from './i18n.js';

const feedbackStates = new WeakMap();
const feedbackTimers = new WeakMap();

function localizedAttribute(button, attribute, fallback) {
  const key = button.getAttribute(`data-i18n-${attribute}`);
  return key ? t(key) : fallback;
}

export async function copyWithFeedback(button, text, size) {
  const previousState = feedbackStates.get(button);
  const state = {
    originalLabel: previousState ? previousState.originalLabel : button.getAttribute('aria-label'),
    originalTitle: previousState ? previousState.originalTitle : (button.title || ''),
    originalHTML: previousState ? previousState.originalHTML : button.innerHTML,
  };
  feedbackStates.set(button, state);
  let feedbackIcon = 'check';
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    feedbackIcon = 'alert';
  }
  if (feedbackStates.get(button) !== state) return;
  clearTimeout(feedbackTimers.get(button));
  button.innerHTML = icon(feedbackIcon, size);
  const status = feedbackIcon === 'alert' ? t('copyFeedback.failed') : t('copyFeedback.done');
  const label = localizedAttribute(button, 'aria-label', state.originalLabel);
  const title = localizedAttribute(button, 'title', state.originalTitle);
  if (label !== null) button.setAttribute('aria-label', `${label} ${status}`);
  button.title = title ? `${title} ${status}` : '';
  const timer = setTimeout(() => {
    button.innerHTML = state.originalHTML;
    const label = localizedAttribute(button, 'aria-label', state.originalLabel);
    if (label !== null) button.setAttribute('aria-label', label);
    button.title = localizedAttribute(button, 'title', state.originalTitle);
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
