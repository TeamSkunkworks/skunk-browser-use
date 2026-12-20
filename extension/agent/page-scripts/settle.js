import { ignoreErrorSource } from '../../shared/ignore-error.js';

const SETTLE_REPEAT_LIMIT = 3;
function settleObserverSource() {
  return `const changes = new WeakMap();
    const inViewport = (node) => {
      const el = node.nodeType === 1 ? node : node.parentElement || node.parentNode?.host;
      if (!el || typeof el.getBoundingClientRect !== 'function') return false;
      const rect = el.getBoundingClientRect();
      const doc = el.ownerDocument || document;
      const view = doc.defaultView || window;
      const height = view.innerHeight || doc.documentElement?.clientHeight;
      const width = view.innerWidth || doc.documentElement?.clientWidth;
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
    };
    const observe = (root, onActivity) => {
      const observedRoots = new WeakSet();
      const options = { subtree: true, childList: true, attributes: true, characterData: true };
      const scan = (node, revisit = false) => {
        let discovered = false;
        const visitHost = (host) => {
          visitRoot(host.shadowRoot);
          if (host.localName === 'iframe') visitRoot(host.contentDocument);
        };
        const visitRoot = (nestedRoot) => {
          if (!nestedRoot) return;
          if (!observedRoots.has(nestedRoot)) {
            observeRoot(nestedRoot);
            discovered = true;
          } else if (revisit && scan(nestedRoot, true)) {
            discovered = true;
          }
        };
        if (node.nodeType === 1) visitHost(node);
        for (const el of node.querySelectorAll('*')) visitHost(el);
        return discovered;
      };
      const obs = new MutationObserver((records) => {
        for (const record of records) {
          if (record.type !== 'childList') continue;
          for (const node of record.addedNodes) {
            if (node.nodeType === 1) scan(node);
          }
        }
        if (isActive(records)) onActivity();
      });
      function observeRoot(node) {
        if (observedRoots.has(node)) return;
        observedRoots.add(node);
        obs.observe(node, options);
        scan(node);
      }
      if (root) observeRoot(root);
      return {
        disconnect: () => obs.disconnect(),
        refresh: () => Boolean(root && scan(root, true)),
      };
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
    ${settleObserverSource()}
    const armQuiet = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (obs.refresh()) armQuiet();
        else finish('quiet');
      }, ${quiet});
    };
    const obs = observe(root, armQuiet);
    const onScroll = () => armQuiet();
    function finish(state) {
      clearTimeout(timer);
      clearTimeout(deadline);
      ignoreError(() => obs.disconnect());
      ignoreError(() => document.removeEventListener('scroll', onScroll, true));
      resolve(state);
    }
    document.addEventListener('scroll', onScroll, true);
    armQuiet();
    deadline = setTimeout(() => finish('timeout'), ${timeout});
  })`;
}

function settleWatchStopSource(token) {
  return `(() => {
    const watch = window.__agySettleWatch;
    if (!watch${token === undefined ? '' : ` || watch.token !== ${JSON.stringify(token)}`}) return false;
    watch.obs.disconnect();
    document.removeEventListener('scroll', watch.onScroll, true);
    delete window.__agySettleWatch;
    return true;
  })()`;
}

export function buildSettleWatchScript(token, deadline = Infinity) {
  return `(() => {
    if (Date.now() >= ${Number(deadline)}) return false;
    ${settleWatchStopSource()};
    const root = document.documentElement || document.body;
    ${settleObserverSource()}
    const watch = { at: performance.now(), obs: null, onScroll: null, token: ${JSON.stringify(token)} };
    watch.obs = observe(root, () => { watch.at = performance.now(); });
    watch.onScroll = () => { watch.at = performance.now(); };
    window.__agySettleWatch = watch;
    document.addEventListener('scroll', watch.onScroll, true);
    return true;
  })()`;
}

export function buildSettleReadScript(quietMs = Infinity, token) {
  return `(() => {
    const watch = window.__agySettleWatch;
    if (!watch${token === undefined ? '' : ` || watch.token !== ${JSON.stringify(token)}`}) return -1;
    const idle = performance.now() - watch.at;
    if (idle >= ${Number(quietMs)} && watch.obs.refresh()) {
      watch.at = performance.now();
      return 0;
    }
    return idle;
  })()`;
}

export function buildSettleStopScript(token) {
  return settleWatchStopSource(token);
}
