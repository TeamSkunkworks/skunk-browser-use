const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'summary',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

const isOpenDrawer = (element) => element.matches('.settings:not(.hidden)');

function focusableIn(root) {
  return [...root.querySelectorAll(FOCUSABLE_SELECTOR)].filter((element) => element.getClientRects().length > 0);
}

export function findOpenDrawer(root) {
  if (!root?.children) return null;
  return [...root.children].find(isOpenDrawer) ?? null;
}

export function syncBackgroundInert(drawer) {
  const app = drawer.parentElement;
  const anyOpen = Boolean(findOpenDrawer(app));
  for (const child of app.children) {
    child.inert = anyOpen && !isOpenDrawer(child);
  }
}

export function syncConfirmationPendingBanner(banners, pending) {
  for (const banner of banners) {
    if (!banner?.root) continue;
    if (!pending) {
      banner.root.classList.add('hidden');
      if (banner.text) banner.text.textContent = '';
      if (banner.button) banner.button.onclick = null;
      continue;
    }
    if (banner.text) banner.text.textContent = pending.text;
    banner.root.classList.remove('hidden');
    if (banner.button) banner.button.onclick = pending.onJump;
  }
}

export function focusFirstAvailable(...candidates) {
  for (const element of candidates) {
    if (!element?.isConnected || !element.getClientRects().length) continue;
    element.focus({ preventScroll: true });
    if (element.ownerDocument.activeElement === element) return;
  }
}

export function trapTabFocus(drawer, event) {
  if (event.key !== 'Tab') return;
  const items = focusableIn(drawer);
  const active = drawer.ownerDocument.activeElement;
  const index = items.indexOf(active);
  if (index === -1 && active?.matches('[tabindex="-1"]') && drawer.contains(active)) {
    const direction = event.shiftKey ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING;
    if (items.some((item) => active.compareDocumentPosition(item) & direction)) return;
  }
  const wrapBackward = event.shiftKey && index <= 0;
  const wrapForward = !event.shiftKey && (index === -1 || index === items.length - 1);
  if (!wrapBackward && !wrapForward) return;
  event.preventDefault();
  (wrapBackward ? items[items.length - 1] : items[0])?.focus();
}
