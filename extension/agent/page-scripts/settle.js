import { ignoreErrorSource } from '../ignore-error.js';

const SETTLE_REPEAT_LIMIT = 3;
function settleActivitySource() {
  return `const changes = new WeakMap();
    const inViewport = (node) => {
      const el = node && node.nodeType === 1 ? node : node && node.parentElement;
      if (!el || typeof el.getBoundingClientRect !== 'function') return false;
      const rect = el.getBoundingClientRect();
      const height = window.innerHeight || document.documentElement.clientHeight;
      const width = window.innerWidth || document.documentElement.clientWidth;
      return rect.bottom > 0 && rect.right > 0 && rect.top < height && rect.left < width;
    };
    const isActive = (records) => {
      const touched = new Map();
      for (const record of records) {
        touched.set(record.target, touched.get(record.target) || record.type === 'childList');
      }
      let active = false;
      touched.forEach((childList, node) => {
        const seen = (changes.get(node) || 0) + 1;
        changes.set(node, seen);
        if (seen <= ${SETTLE_REPEAT_LIMIT} && (childList || inViewport(node))) active = true;
      });
      return active;
    };`;
}

export function buildSettleScript(quietMs, timeoutMs) {
  const quiet = Number.isFinite(Number(quietMs)) ? Math.trunc(Number(quietMs)) : 350;
  const timeout = Number.isFinite(Number(timeoutMs)) ? Math.trunc(Number(timeoutMs)) : 2500;
  return `new Promise((resolve) => {
    ${ignoreErrorSource()}
    let timer;
    let deadline;
    const root = document.documentElement || document.body;
    ${settleActivitySource()}
    const armQuiet = () => {
      clearTimeout(timer);
      timer = setTimeout(() => finish('quiet'), ${quiet});
    };
    const obs = new MutationObserver((records) => {
      if (isActive(records)) armQuiet();
    });
    const onScroll = () => armQuiet();
    function finish(state) {
      clearTimeout(timer);
      clearTimeout(deadline);
      ignoreError(() => obs.disconnect());
      ignoreError(() => document.removeEventListener('scroll', onScroll, true));
      resolve(state);
    }
    if (root) obs.observe(root, { subtree: true, childList: true, attributes: true });
    document.addEventListener('scroll', onScroll, true);
    timer = setTimeout(() => finish('quiet'), ${quiet});
    deadline = setTimeout(() => finish('timeout'), ${timeout});
  })`;
}

function settleWatchStopSource() {
  return `(() => {
    const watch = window.__agySettleWatch;
    if (!watch) return false;
    watch.obs.disconnect();
    document.removeEventListener('scroll', watch.onScroll, true);
    delete window.__agySettleWatch;
    return true;
  })()`;
}

export function buildSettleWatchScript() {
  return `(() => {
    ${settleWatchStopSource()};
    const root = document.documentElement || document.body;
    ${settleActivitySource()}
    const watch = { at: performance.now(), obs: null, onScroll: null };
    watch.obs = new MutationObserver((records) => {
      if (isActive(records)) watch.at = performance.now();
    });
    watch.onScroll = () => { watch.at = performance.now(); };
    window.__agySettleWatch = watch;
    if (root) watch.obs.observe(root, { subtree: true, childList: true, attributes: true });
    document.addEventListener('scroll', watch.onScroll, true);
    return true;
  })()`;
}

export function buildSettleReadScript() {
  return `(() => {
    const watch = window.__agySettleWatch;
    return watch ? performance.now() - watch.at : -1;
  })()`;
}

export function buildSettleStopScript() {
  return settleWatchStopSource();
}
