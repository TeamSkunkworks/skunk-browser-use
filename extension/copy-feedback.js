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


export function bindCodeCopyButtons(root) {
  for (const button of root.querySelectorAll('.md-copy')) {
    const code = button.closest('.md-codeblock')?.querySelector('pre code');
    button.innerHTML = icon('copy', 14);
    button.onclick = () => copyWithFeedback(button, code?.textContent || '', 14);
  }
}
