import { icon } from './ui-icons.js';

const feedbackStates = new WeakMap();

export async function copyWithFeedback(button, text, size) {
  clearTimeout(feedbackStates.get(button)?.timer);
  const state = { timer: undefined };
  feedbackStates.set(button, state);
  let feedbackIcon = 'check';
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    feedbackIcon = 'alert';
  }
  if (feedbackStates.get(button) !== state) return;
  button.innerHTML = icon(feedbackIcon, size);
  state.timer = setTimeout(() => {
    button.innerHTML = icon('copy', size);
    feedbackStates.delete(button);
  }, 1200);
}

export function bindCodeCopyButtons(root) {
  for (const button of root.querySelectorAll('.md-copy')) {
    const code = button.closest('.md-codeblock')?.querySelector('pre code');
    button.innerHTML = icon('copy', 14);
    button.disabled = !code;
    button.onclick = code ? () => copyWithFeedback(button, code.textContent || '', 14) : null;
  }
}
