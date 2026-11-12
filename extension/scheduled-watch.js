import { hashText } from './agent/page-fingerprint.js';

const LOAD_TIMEOUT_MS = 30000;
const LOAD_POLL_MS = 500;

export const WATCH_TEXT_EXPRESSION = "document.body ? document.body.innerText : ''";

export function watchDigest(text, phrase) {
  const body = String(text ?? '');
  const kept = phrase ? body.split('\n').filter((line) => line.includes(phrase)).join('\n') : body;
  return String(hashText(kept));
}

async function waitForComplete(tabs, tabId, timeoutMs, pollMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const tab = await tabs.get(tabId);
    if (tab.status === 'complete') return tab;
    if (Date.now() >= deadline) throw new Error('감시할 페이지가 제때 열리지 않았습니다.');
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

export async function readWatchedDigest({ url, phrase, tabs, readText, timeoutMs = LOAD_TIMEOUT_MS, pollMs = LOAD_POLL_MS }) {
  const tab = await tabs.create({ url, active: false });
  try {
    const loaded = await waitForComplete(tabs, tab.id, timeoutMs, pollMs);
    const loadedHost = new URL(loaded.url).hostname;
    if (loadedHost !== new URL(url).hostname) {
      console.warn('[ScheduledWatch] Skipped check, page moved to another host:', loadedHost);
      return null;
    }
    const text = await readText(tab.id);
    if (typeof text !== 'string') throw new Error('감시할 페이지 본문을 읽지 못했습니다.');
    return watchDigest(text, phrase);
  } finally {
    await tabs.remove(tab.id).catch(() => {});
  }
}
