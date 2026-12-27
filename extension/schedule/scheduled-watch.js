import { hashText } from '../agent/snapshot/page-fingerprint.js';

const LOAD_TIMEOUT_MS = 30000;
const LOAD_POLL_MS = 500;

export function watchTextExpression(selector) {
  const text = selector
    ? `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? el.innerText : null; })()`
    : "(document.body ? document.body.innerText : '')";
  return `({ url: location.href, text: ${text} })`;
}

function keptWatchText(text, phrase) {
  const body = String(text ?? '');
  return phrase ? body.split('\n').filter((line) => line.includes(phrase)).join('\n') : body;
}

export function watchDigest(text, phrase) {
  return String(hashText(keptWatchText(text, phrase)));
}

function firstNumber(text) {
  const match = /-?\d+(?:\.\d+)?/.exec(text.replace(/(\d),(?=\d{3}(?!\d))/g, '$1'));
  return match ? Number(match[0]) : null;
}

export function evaluateWatchCondition(condition, kept) {
  if (!condition) return 'met';
  const text = String(kept ?? '');
  if (condition.kind === 'absent') return text.trim() === '' ? 'met' : 'unmet';
  const number = firstNumber(text);
  if (number === null) return 'undetermined';
  const met = condition.kind === 'lte' ? number <= condition.value : number >= condition.value;
  return met ? 'met' : 'unmet';
}

export function watchTimeoutError() {
  return Object.assign(new Error('감시할 페이지가 제때 열리지 않았습니다.'), { watchReason: 'timeout' });
}

async function waitForComplete(tabs, tabId, timeoutMs, pollMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const tab = await tabs.get(tabId);
    const isMarker = /^chrome-extension:\/\/[^/]+\/scheduled-watch-tab\.html(?:[?#]|$)/i.test(tab.url || '');
    if (tab.status === 'complete' && tab.url && tab.url !== 'about:blank' && !tab.pendingUrl && !isMarker) return tab;
    if (Date.now() >= deadline) throw watchTimeoutError();
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

export async function readWatchedSnapshot({
  url,
  phrase,
  selector,
  tabs,
  readText,
  createTab,
  onTabRemoved,
  timeoutMs = LOAD_TIMEOUT_MS,
  pollMs = LOAD_POLL_MS,
}) {
  const started = Date.now();
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(watchTimeoutError());
    }, timeoutMs);
  });
  timeout.catch(() => {});
  let createdTab = null;
  let removeCreatedTabPromise = null;
  const removeCreatedTab = () => {
    if (!createdTab) return Promise.resolve();
    removeCreatedTabPromise ??= (async () => {
      const removed = await tabs.remove(createdTab.id).then(() => true, () => false);
      if (removed) {
        try {
          await onTabRemoved?.(createdTab.id);
        } catch {}
      }
    })();
    return removeCreatedTabPromise;
  };
  const work = (async () => {
    const expectedUrl = new URL(url);
    const checkOrigin = (actualUrl) => {
      if (actualUrl.origin !== expectedUrl.origin || actualUrl.protocol !== expectedUrl.protocol) {
        throw Object.assign(new Error('감시 페이지가 등록한 사이트와 다른 주소로 이동했습니다.'), { watchReason: 'redirect' });
      }
    };
    createdTab = createTab ? await createTab(url) : await tabs.create({ url, active: false });
    if (controller.signal.aborted) {
      await removeCreatedTab();
      throw watchTimeoutError();
    }
    let loaded;
    try {
      loaded = await waitForComplete(tabs, createdTab.id, Math.max(0, timeoutMs - (Date.now() - started)), pollMs);
    } catch (error) {
      if (controller.signal.aborted) throw watchTimeoutError();
      throw error;
    }
    if (controller.signal.aborted) throw watchTimeoutError();
    checkOrigin(new URL(loaded.url));
    let snapshot;
    try {
      snapshot = await readText(createdTab.id, selector, { signal: controller.signal });
    } catch (error) {
      if (controller.signal.aborted) throw watchTimeoutError();
      throw error;
    }
    if (controller.signal.aborted) throw watchTimeoutError();
    let snapshotUrl;
    try {
      if (typeof snapshot?.url !== 'string') throw new TypeError();
      snapshotUrl = new URL(snapshot.url);
    } catch {
      throw Object.assign(new Error('감시할 페이지 본문을 읽지 못했습니다.'), { watchReason: 'unreadable' });
    }
    checkOrigin(snapshotUrl);
    const { text } = snapshot;
    if (selector && text === null) throw Object.assign(new Error('감시 영역 선택자와 맞는 요소가 없습니다.'), { watchReason: 'selector' });
    if (typeof text !== 'string') throw Object.assign(new Error('감시할 페이지 본문을 읽지 못했습니다.'), { watchReason: 'unreadable' });
    return { digest: watchDigest(text, phrase), kept: keptWatchText(text, phrase) };
  })();
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
    controller.abort();
    work.catch(() => {});
    await removeCreatedTab();
  }
}
