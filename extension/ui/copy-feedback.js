import { icon } from './ui-icons.js';
import { t } from '../shared/i18n.js';

const feedbackStates = new WeakMap();
const feedbackTimers = new WeakMap();

async function writeClipboardText(text) {
  if (!navigator.clipboard?.writeText) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function announceCopyStatus(doc, ok) {
  const status = doc?.getElementById?.('copyStatus');
  status?.replaceChildren(t(ok ? 'copyFeedback.done' : 'copyFeedback.failed'));
}

async function runCopyFeedback({ button, text, doc, durationMs, initialState, onResult, onReset }) {
  const state = initialState ? initialState(feedbackStates.get(button)) : {};
  feedbackStates.set(button, state);
  const ok = await writeClipboardText(text);
  if (feedbackStates.get(button) !== state) return;
  clearTimeout(feedbackTimers.get(button));
  onResult(ok, state);
  announceCopyStatus(button.ownerDocument || doc, ok);
  const timer = setTimeout(() => {
    if (feedbackStates.get(button) !== state) return;
    onReset(state);
    feedbackTimers.delete(button);
    feedbackStates.delete(button);
  }, durationMs);
  feedbackTimers.set(button, timer);
}

function toResolver(value) {
  return typeof value === 'function' ? value : () => value;
}

export async function copyWithFeedback(button, text, size) {
  return runCopyFeedback({
    button,
    text,
    durationMs: 1200,
    initialState: (prev) => ({ originalIcon: prev?.originalIcon ?? button.firstElementChild }),
    onResult: (ok) => {
      button.firstElementChild.outerHTML = icon(ok ? 'check' : 'alert', size);
    },
    onReset: (state) => {
      button.firstElementChild.replaceWith(state.originalIcon);
    },
  });
}

export function createInlineCopyButton(value, {
  label,
  ariaLabel,
  copiedLabel = () => t('copyFeedback.done'),
  failedLabel = () => t('copyFeedback.failed'),
  doc = document,
} = {}) {
  const resolveLabel = toResolver(label);
  const resolveAriaLabel = ariaLabel === undefined ? resolveLabel : toResolver(ariaLabel);
  const resolveCopiedLabel = toResolver(copiedLabel);
  const resolveFailedLabel = toResolver(failedLabel);
  const button = doc.createElement('button');
  button.type = 'button';
  button.className = 'btn btn-secondary btn-sm inline-copy-btn';
  button.textContent = resolveLabel();
  button.setAttribute('aria-label', resolveAriaLabel());
  button.onclick = () => runCopyFeedback({
    button,
    text: value,
    doc,
    durationMs: 1500,
    onResult: (ok) => {
      button.textContent = ok ? resolveCopiedLabel() : resolveFailedLabel();
    },
    onReset: () => {
      button.textContent = resolveLabel();
      button.setAttribute('aria-label', resolveAriaLabel());
    },
  });
  return button;
}

export function bindCodeCopyButtons(root) {
  for (const button of root.querySelectorAll('.md-copy')) {
    const code = button.closest('.md-codeblock')?.querySelector('pre code');
    button.innerHTML = icon('copy', 14);
    button.disabled = !code;
    button.onclick = code ? () => copyWithFeedback(button, code.textContent || '', 14) : null;
  }
}
