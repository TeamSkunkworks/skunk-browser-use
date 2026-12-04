function installActivationGuard(hosts) {
  const allowed = (value) => {
    try {
      const url = new URL(value, document.baseURI);
      return (url.protocol === 'https:' || url.protocol === 'http:')
        && !url.username && !url.password && hosts.includes(url.hostname);
    } catch {
      return false;
    }
  };
  const allowedSource = () => self.origin === location.origin && allowed(location.href);
  const allowedTarget = (target) => ['', '_self', '_top', '_parent'].includes(String(target ?? '').toLowerCase());
  if (!window.navigation) return false;
  globalThis.agyMcpActivation?.stop();
  const controller = new AbortController();
  const capture = { capture: true, signal: controller.signal };
  const state = { blocked: false, stop: () => controller.abort() };
  globalThis.agyMcpActivation = state;
  const block = (event) => {
    state.blocked = true;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const baseTarget = () => document.querySelector('base[target]')?.getAttribute('target');
  for (const type of ['click', 'auxclick', 'dblclick', 'contextmenu']) {
    window.addEventListener(type, (event) => {
      if (!state.cancelMouseActivation) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, capture);
  }
  const click = (event) => {
    if (!allowedSource()) return block(event);
    const link = event.composedPath().find((node) => node instanceof Element && node.matches('a[href], area[href], a[*|href]'));
    if (!link) return;
    const href = link.getAttribute('href') ?? link.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
    const target = link.getAttribute('target') ?? baseTarget();
    if (href === null || !allowed(href) || !allowedTarget(target)
      || event.button === 1 || event.ctrlKey || event.metaKey || event.shiftKey || link.hasAttribute('download')) block(event);
  };
  window.addEventListener('click', click, capture);
  window.addEventListener('auxclick', click, capture);
  const submit = (event) => {
    const form = event.target;
    const submitter = event.submitter;
    if (!(form instanceof HTMLFormElement) || !allowedSource()) return block(event);
    const method = submitter?.getAttribute('formmethod') ?? form.method;
    if (method.toLowerCase() === 'dialog') return;
    const target = submitter?.getAttribute('formtarget') ?? form.getAttribute('target') ?? baseTarget();
    const action = submitter?.getAttribute('formaction') ?? form.getAttribute('action');
    if (!allowed(action || location.href) || !allowedTarget(target)) block(event);
  };
  window.addEventListener('submit', submit, capture);
  for (const [type, check] of [['click', click], ['auxclick', click], ['submit', submit]]) {
    window.addEventListener(type, (event) => {
      if (!event.defaultPrevented) check(event);
    }, { signal: controller.signal });
  }
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !allowedSource()) block(event);
  }, capture);
  window.navigation.addEventListener('navigate', (event) => {
    if (!allowedSource() || !allowed(event.destination.url)) block(event);
  }, capture);
  return true;
}

export function buildMcpActivationGuard(hosts) {
  return `(${installActivationGuard})(${JSON.stringify(hosts)})`;
}

export const CANCEL_MCP_MOUSE_ACTIVATION = `(() => {
  const state = globalThis.agyMcpActivation;
  if (!state) return false;
  state.cancelMouseActivation = true;
  return true;
})()`;

export const STOP_MCP_ACTIVATION_GUARD = `(() => {
  const state = globalThis.agyMcpActivation;
  state?.stop();
  delete globalThis.agyMcpActivation;
  return state?.blocked === true;
})()`;
