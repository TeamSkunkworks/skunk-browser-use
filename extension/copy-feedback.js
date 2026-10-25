import { icon } from './ui-icons.js';

export async function copyWithFeedback(button, text, size) {
  try {
    await navigator.clipboard.writeText(text);
    button.innerHTML = icon('check', size);
    setTimeout(() => {
      button.innerHTML = icon('copy', size);
    }, 1200);
  } catch (_) {}
}

