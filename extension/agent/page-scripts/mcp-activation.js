function installEarlyActivationListeners() {
  if (globalThis.agyMcpEarlyGuardInstalled) return;
  globalThis.agyMcpEarlyGuardInstalled = true;
  for (const type of ['click', 'auxclick', 'dblclick', 'contextmenu', 'submit', 'keydown']) {
    window.addEventListener(type, (event) => globalThis.agyMcpActivation?.onEvent?.(event), true);
  }
  window.navigation?.addEventListener('navigate', (event) => globalThis.agyMcpActivation?.onNavigate?.(event), true);
}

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
  const state = {
    blocked: false,
    handled: new WeakSet(),
    stop: () => controller.abort(),
  };
  globalThis.agyMcpActivation = state;
  const block = (event) => {
    state.blocked = true;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const baseTarget = () => document.querySelector('base[target]')?.getAttribute('target');
  const getAttribute = Element.prototype.getAttribute;
  const cancelMouse = (event) => {
    if (!state.cancelMouseActivation) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    return true;
  };
  const click = (event) => {
    if (!allowedSource()) return block(event);
    const link = event.composedPath().find((node) => node instanceof Element && node.matches('a[href], area[href], a[*|href]'));
    if (!link) return;
    const href = link.getAttribute('href') ?? link.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
    const target = link.getAttribute('target') ?? baseTarget();
    if (href === null || !allowed(href) || !allowedTarget(target)
      || event.button === 1 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || link.hasAttribute('download')) block(event);
  };
  const submit = (event) => {
    const form = event.target;
    const submitter = event.submitter;
    if (!(form instanceof HTMLFormElement) || !allowedSource()) return block(event);
    const method = submitter?.getAttribute('formmethod') ?? getAttribute.call(form, 'method') ?? '';
    if (method.toLowerCase() === 'dialog') return;
    const target = submitter?.getAttribute('formtarget') ?? getAttribute.call(form, 'target') ?? baseTarget();
    const action = submitter?.getAttribute('formaction') ?? getAttribute.call(form, 'action');
    if (!allowed(action || location.href) || !allowedTarget(target)) block(event);
  };
  const keydown = (event) => {
    if (event.key === 'Enter' && !allowedSource()) block(event);
  };
  const navigate = (event) => {
    if (state.handled.has(event)) return;
    state.handled.add(event);
    if (!allowedSource() || !allowed(event.destination.url)) block(event);
  };
  state.onEvent = (event) => {
    if (state.handled.has(event)) return;
    state.handled.add(event);
    if (['click', 'auxclick', 'dblclick', 'contextmenu'].includes(event.type) && cancelMouse(event)) return;
    if (event.type === 'click' || event.type === 'auxclick') click(event);
    else if (event.type === 'submit') submit(event);
    else if (event.type === 'keydown') keydown(event);
  };
  state.onNavigate = navigate;
  for (const type of ['click', 'auxclick', 'dblclick', 'contextmenu', 'submit', 'keydown']) {
    window.addEventListener(type, state.onEvent, capture);
  }
  window.navigation.addEventListener('navigate', navigate, capture);
  for (const [type, check] of [['click', click], ['auxclick', click], ['submit', submit]]) {
    window.addEventListener(type, (event) => {
      if (!event.defaultPrevented) check(event);
    }, { signal: controller.signal });
  }
  return true;
}

export const EARLY_MCP_ACTIVATION_GUARD = `(${installEarlyActivationListeners})()`;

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
