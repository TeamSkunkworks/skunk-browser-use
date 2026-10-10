/**
 * Chrome CDP Controller
 * The debugger stays attached for one agent run and is detached when the run
 * ends, stops, or errors. It is not attached while the agent is idle.
 */
import { composeObservation, getSnapshotScript } from './dom-snapshot.js';
import { clampInt, formatSearchDetail, formatToolsDetail, sliceRead } from './page-tools.js';

function sanitizeRef(ref) {
  if (ref === null || ref === undefined) {
    throw new Error('Element ref cannot be null or undefined');
  }
  const str = String(ref).trim();
  if (!/^\d+$/.test(str)) {
    throw new Error(`Invalid element ref: ${ref}`);
  }
  const n = Number(str);
  if (n < 1) {
    throw new Error(`Invalid element ref: ${ref}`);
  }
  return n;
}

export function modifierBits(modifiers) {
  const names = Array.isArray(modifiers) ? modifiers : String(modifiers || '').split('+');
  let mod = 0;
  for (const name of names) {
    const bit = String(name || '').toLowerCase().trim();
    if (bit === 'alt') mod |= 1;
    else if (bit === 'ctrl' || bit === 'control') mod |= 2;
    else if (bit === 'meta' || bit === 'cmd' || bit === 'command') mod |= 4;
    else if (bit === 'shift') mod |= 8;
  }
  return mod;
}

const NAMED_KEYS = {
  enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', vk: 9 },
  escape: { key: 'Escape', code: 'Escape', vk: 27 },
  esc: { key: 'Escape', code: 'Escape', vk: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  pageup: { key: 'PageUp', code: 'PageUp', vk: 33 },
  home: { key: 'Home', code: 'Home', vk: 36 },
  end: { key: 'End', code: 'End', vk: 35 },
  delete: { key: 'Delete', code: 'Delete', vk: 46 },
  del: { key: 'Delete', code: 'Delete', vk: 46 },
  space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
};

export function keyDescriptor(name, modifiers = 0) {
  const raw = String(name ?? '');
  const named = NAMED_KEYS[raw.toLowerCase().trim()] || (raw === ' ' ? NAMED_KEYS.space : null);
  const shortcut = (modifiers & (1 | 2 | 4)) !== 0;
  if (named) {
    return { key: named.key, code: named.code, windowsVirtualKeyCode: named.vk, text: shortcut ? undefined : named.text };
  }
  if (raw.length === 1) {
    const upper = raw.toUpperCase();
    let code = '';
    let vk = 0;
    if (/[a-z]/i.test(raw)) {
      code = `Key${upper}`;
      vk = upper.charCodeAt(0);
    } else if (/[0-9]/.test(raw)) {
      code = `Digit${raw}`;
      vk = raw.charCodeAt(0);
    }
    return { key: raw, code, windowsVirtualKeyCode: vk, text: shortcut ? undefined : raw };
  }
  return { key: raw, code: raw, windowsVirtualKeyCode: 0, text: undefined };
}

export async function dispatchKeyPress(send, name, modifiers = 0) {
  const { key, code, windowsVirtualKeyCode, text } = keyDescriptor(name, modifiers);
  const base = { key, code, windowsVirtualKeyCode, modifiers };
  await send({ ...base, type: text ? 'keyDown' : 'rawKeyDown', ...(text ? { text } : {}) });
  await send({ ...base, type: 'keyUp' });
}

function findRefSource(refLiteral) {
  return `
    const sel = '[data-agy-ref="${refLiteral}"]';
    function scanRoot(root) {
      if (!root || typeof root.querySelector !== 'function') return null;
      const direct = root.querySelector(sel);
      if (direct) return direct;
      const hosts = root.querySelectorAll('*');
      for (const node of hosts) {
        if (node.shadowRoot) {
          const inner = scanRoot(node.shadowRoot);
          if (inner) return inner;
        }
      }
      return null;
    }
    function findRef() {
      const direct = scanRoot(document);
      if (direct) return direct;
      const frames = document.querySelectorAll('iframe');
      for (const frame of frames) {
        try {
          const inner = frame.contentDocument && scanRoot(frame.contentDocument);
          if (inner) return inner;
        } catch (e) {}
      }
      return null;
    }
  `;
}

function highlightSource(outlineColor = '#8b5cf6', boxShadow = '0 0 10px rgba(139, 92, 246, 0.6)', durationMs = 600) {
  const boxCss = boxShadow ? `el.style.boxShadow = ${JSON.stringify(boxShadow)};` : '';
  const boxClear = boxShadow ? `el.style.boxShadow = '';` : '';
  return `
    function highlight(el) {
      if (!el) return;
      const origOutline = el.style.outline;
      el.style.outline = '3px solid ${outlineColor}';
      ${boxCss}
      setTimeout(() => {
        el.style.outline = origOutline;
        ${boxClear}
      }, ${durationMs});
    }
  `;
}

function elementShownSource(minSize = 1) {
  return `
    function shown(el) {
      if (!el || !el.getBoundingClientRect) return false;
      const rect = el.getBoundingClientRect();
      if ((rect.width || 0) < ${minSize} || (rect.height || 0) < ${minSize}) return false;
      try {
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
      } catch (e) {}
      return true;
    }
  `;
}

export function buildClickScript(ref) {
  const cleanRef = sanitizeRef(ref);
  return `(() => {
    ${findRefSource(cleanRef)}
    ${highlightSource('#8b5cf6', '0 0 10px rgba(139, 92, 246, 0.6)', 600)}
    const el = findRef();
    if (!el) throw new Error("Element with ref ${cleanRef} not found");
    highlight(el);
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    el.focus();
    const rect = el.getBoundingClientRect();
    return { ok: true, x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
  })()`;
}

/**
 * Re-find the element after the model responds and highlight it.
 * Returns viewport coordinates only when elementFromPoint lands on that element.
 */
export function buildResolveAndClickScript(ref, role, name) {
  const cleanRef = sanitizeRef(ref);
  return `(() => {
    ${findRefSource(cleanRef)}
    ${highlightSource('#8b5cf6', '0 0 12px rgba(139, 92, 246, 0.7)', 700)}
    let el = findRef();
    if (!el) return { ok: false, reason: 'not_found' };
    try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch (e) {}
    highlight(el);
    const rect = el.getBoundingClientRect();
    const localX = rect.x + rect.width / 2;
    const localY = rect.y + rect.height / 2;
    let x = localX;
    let y = localY;
    const frameEl = el.ownerDocument && el.ownerDocument.defaultView && el.ownerDocument.defaultView.frameElement;
    if (frameEl && frameEl.getBoundingClientRect) {
      const fr = frameEl.getBoundingClientRect();
      x += fr.x;
      y += fr.y;
    }
    function deepFromPoint(doc, px, py) {
      if (!doc || typeof doc.elementFromPoint !== 'function') return null;
      let node = doc.elementFromPoint(px, py);
      for (let i = 0; node && node.shadowRoot && typeof node.shadowRoot.elementFromPoint === 'function' && i < 8; i++) {
        const inner = node.shadowRoot.elementFromPoint(px, py);
        if (!inner || inner === node) break;
        node = inner;
      }
      return node;
    }
    function hitOwns(top, el) {
      if (!top || !el) return false;
      if (top === el) return true;
      if (typeof el.contains === 'function' && el.contains(top)) return true;
      let node = top;
      for (let i = 0; node && i < 24; i++) {
        if (node === el) return true;
        if (node.parentElement) {
          node = node.parentElement;
          continue;
        }
        const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
        if (root && root.host && root.host !== node) {
          node = root.host;
          continue;
        }
        break;
      }
      return false;
    }
    const inTopDocument = el.ownerDocument === document;
    const top = inTopDocument ? deepFromPoint(document, x, y) : deepFromPoint(el.ownerDocument, localX, localY);
    if ((inTopDocument || (el.ownerDocument && el.ownerDocument.elementFromPoint)) && !hitOwns(top, el)) {
      return { ok: false, reason: 'covered', x: Math.round(x), y: Math.round(y) };
    }
    try { el.focus(); } catch (e) {}
    return { ok: true, x: Math.round(x), y: Math.round(y) };
  })()`;
}

export function buildFocusAndSelectScript(ref) {
  const cleanRef = sanitizeRef(ref);
  return `(() => {
    ${findRefSource(cleanRef)}
    ${highlightSource('#6366f1', '0 0 10px rgba(99, 102, 241, 0.6)', 700)}
    const el = findRef();
    if (!el) return { ok: false, reason: 'not_found' };
    highlight(el);
    try { el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); } catch (e) {}
    el.focus();
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      if (typeof el.select === 'function') el.select();
    } else if (el.isContentEditable) {
      const r = document.createRange();
      r.selectNodeContents(el);
      const s = window.getSelection();
      if (s) {
        s.removeAllRanges();
        s.addRange(r);
      }
    }
    return { ok: true };
  })()`;
}

function setTextValueSource() {
  return `
    function setElementTextValue(el, text) {
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const desc = Object.getOwnPropertyDescriptor(proto, 'value');
        if (desc && desc.set) desc.set.call(el, text);
        else el.value = text;
      } else if (el.isContentEditable) {
        el.textContent = text;
      } else {
        return false;
      }
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }
  `;
}

export function buildCommitValueScript(ref, text) {
  const cleanRef = sanitizeRef(ref);
  const textJson = JSON.stringify(text ?? '');
  return `(() => {
    ${findRefSource(cleanRef)}
    ${setTextValueSource()}
    const el = findRef();
    if (!el) return { ok: false, reason: 'not_found' };
    const text = ${textJson};
    if (!setElementTextValue(el, text)) {
      return { ok: false, reason: 'not_editable' };
    }
    return { ok: true, value: 'value' in el ? el.value : (el.textContent || '') };
  })()`;
}

export function buildFormInputScript(ref, text, option, checked) {
  const cleanRef = sanitizeRef(ref);
  const textJson = JSON.stringify(text ?? '');
  const optionJson = JSON.stringify(option ?? '');
  const checkedJson = typeof checked === 'boolean' ? String(checked) : 'null';
  return `(() => {
    ${findRefSource(cleanRef)}
    ${setTextValueSource()}
    const el = findRef();
    if (!el) return { ok: false, reason: 'not_found' };
    const text = ${textJson};
    const option = ${optionJson};
    const checked = ${checkedJson};
    try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch (e) {}
    try { el.focus(); } catch (e) {}
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (type === 'checkbox' || type === 'radio') {
      if (typeof checked === 'boolean' && el.checked !== checked) {
        el.checked = checked;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return { ok: true, checked: !!el.checked };
    }
    if (el.tagName === 'SELECT') {
      const want = String(option || text || '');
      const opts = Array.from(el.options || []);
      const match = opts.find((item) => item.value === want || item.label === want || item.text === want);
      if (!match) return { ok: false, reason: 'option_not_found' };
      el.value = match.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, value: el.value };
    }
    if (!setElementTextValue(el, text)) {
      return { ok: false, reason: 'not_editable' };
    }
    return { ok: true, value: 'value' in el ? String(el.value).slice(0, 40) : '' };
  })()`;
}

export function buildFindScript(query) {
  const needle = JSON.stringify(String(query || '').slice(0, 200));
  return `(() => {
    const needle = ${needle}.trim().toLowerCase();
    if (!needle) return { ok: false, reason: 'empty' };
    function walk(root, acc) {
      if (!root || typeof root.querySelectorAll !== 'function') return;
      let nodes = [];
      try { nodes = Array.from(root.querySelectorAll('a,button,input,textarea,select,h1,h2,h3,h4,p,li,label,[role],[data-agy-ref]')); } catch (e) {}
      for (const el of nodes) acc.push(el);
      let hosts = [];
      try { hosts = Array.from(root.querySelectorAll('*')); } catch (e) {}
      for (const host of hosts) if (host.shadowRoot) walk(host.shadowRoot, acc);
    }
    function blobOf(el) {
      return (((el.getAttribute && el.getAttribute('aria-label')) || '') + ' ' + (el.innerText || el.textContent || el.value || '')).toLowerCase();
    }
    function refOf(el) {
      const raw = el.getAttribute && el.getAttribute('data-agy-ref');
      return raw && /^\\d+$/.test(String(raw)) ? Number(raw) : 0;
    }
    function inside(outer, inner) {
      let node = inner;
      const seen = new Set();
      while (node && node !== outer && !seen.has(node)) {
        seen.add(node);
        if (node.parentElement) {
          node = node.parentElement;
          continue;
        }
        const root = node.getRootNode && node.getRootNode();
        node = root && root.host && root.host !== node ? root.host : null;
      }
      return node === outer;
    }
    const acc = [];
    walk(document, acc);
    const matches = [];
    for (const el of acc) {
      if (blobOf(el).includes(needle)) matches.push(el);
    }
    if (!matches.length) return { ok: false, reason: 'not_found' };
    const withRef = matches.filter((el) => refOf(el));
    const pool = withRef.length ? withRef : matches;
    const leaves = pool.filter((el) => !pool.some((other) => other !== el && inside(el, other)));
    const el = leaves[0] || pool[0];
    try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch (e) {}
    const ref = refOf(el);
    return { ok: true, ref: ref || null, text: String(el.innerText || el.textContent || '').trim().slice(0, 80) };
  })()`;
}

export function buildProbePointScript(x, y) {
  const px = Math.round(Number(x) || 0);
  const py = Math.round(Number(y) || 0);
  return `(() => {
    const x = ${px};
    const y = ${py};
    const el = document.elementFromPoint(x, y);
    if (!el) return { ok: true, x, y, flags: {} };
    function flagsFor(node) {
      const tag = (node.tagName || '').toLowerCase();
      const type = ((node.getAttribute && node.getAttribute('type')) || '').toLowerCase();
      const href = (node.getAttribute && node.getAttribute('href')) || '';
      const text = String(node.innerText || node.textContent || node.value || '').trim().slice(0, 80);
      const aria = (node.getAttribute && node.getAttribute('aria-label')) || '';
      const label = (text + ' ' + aria).trim();
      const blob = (label + ' ' + ((node.getAttribute && node.getAttribute('name')) || '') + ' ' + (node.id || '')).toLowerCase();
      return {
        isSubmit: type === 'submit' || /^(submit|제출|제출하기)$/i.test(label),
        isDelete: /삭제|제거|휴지통|delete|remove|destroy|trash/i.test(blob),
        isDownload: (node.hasAttribute && node.hasAttribute('download')) || /^(download|다운로드)$/i.test(label),
        isFile: type === 'file',
        isEmailSend: /메일\\s*발송|이메일\\s*전송|send email|메일\\s*보내기/i.test(blob) || href.toLowerCase().startsWith('mailto:'),
        isPayment: /card|카드번호|cvv|cvc|보안코드/i.test(blob),
      };
    }
    let node = el;
    let flagged = null;
    for (let i = 0; node && i < 5; i++) {
      const flags = flagsFor(node);
      if (flags.isSubmit || flags.isDelete || flags.isDownload || flags.isFile || flags.isEmailSend || flags.isPayment) {
        flagged = node;
        break;
      }
      node = node.parentElement;
    }
    const target = flagged || el;
    return {
      ok: true,
      x, y,
      ref: target.getAttribute && target.getAttribute('data-agy-ref'),
      tag: (target.tagName || '').toLowerCase(),
      text: String(target.innerText || target.textContent || '').trim().slice(0, 80),
      href: (target.getAttribute && target.getAttribute('href')) || '',
      ariaLabel: (target.getAttribute && target.getAttribute('aria-label')) || '',
      type: (target.getAttribute && target.getAttribute('type')) || '',
      flags: flagsFor(target),
    };
  })()`;
}

export function buildBadgeScript(items) {
  const payload = JSON.stringify((items || []).slice(0, 80).map((item) => ({
    ref: item.ref,
    x: Math.round(item.rect?.x || 0),
    y: Math.round(item.rect?.y || 0),
  })));
  return `(() => {
    const old = document.getElementById('agy-ref-badges');
    if (old) old.remove();
    const root = document.createElement('div');
    root.id = 'agy-ref-badges';
    root.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
    const items = ${payload};
    for (const item of items) {
      const badge = document.createElement('div');
      badge.textContent = String(item.ref);
      badge.style.cssText = 'position:fixed;left:' + item.x + 'px;top:' + item.y + 'px;background:#6d28d9;color:#fff;font:700 11px sans-serif;padding:1px 4px;border-radius:8px;line-height:14px;';
      root.appendChild(badge);
    }
    (document.documentElement || document.body).appendChild(root);
    return true;
  })()`;
}

export function buildRemoveBadgeScript() {
  return `(() => { const old = document.getElementById('agy-ref-badges'); if (old) old.remove(); return true; })()`;
}

export function flattenFrameTree(frameTree) {
  const out = [];
  function walk(node) {
    if (!node?.frame) return;
    out.push(node.frame);
    for (const child of node.childFrames || []) walk(child);
  }
  walk(frameTree);
  return out;
}

export function networkIsQuiet({ inflight, lastEventAt, now, quietMs }) {
  if (inflight > 0) return false;
  return now - lastEventAt >= quietMs;
}

export function frameUrlKey(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch (_) {
    return String(url || '');
  }
}

export function frameListed(frameUrl, pageUrl, hints) {
  if (!frameUrl || !hints?.length) return false;
  const want = frameUrlKey(frameUrl);
  for (const hint of hints) {
    if (!hint || hint === 'cross-origin-frame') continue;
    if (hint === frameUrl) return true;
    try {
      const abs = new URL(hint, pageUrl || frameUrl).href;
      if (abs === frameUrl || frameUrlKey(abs) === want) return true;
    } catch (_) {}
    if (frameUrlKey(hint) === want) return true;
  }
  return false;
}

export function shouldReadChildFrame(frameUrl, pageUrl, blockedHints) {
  if (!frameUrl || frameUrl === 'about:blank') return false;
  let crossOrigin = true;
  try {
    crossOrigin = new URL(frameUrl).origin !== new URL(pageUrl).origin;
  } catch (_) {}
  if (crossOrigin) return true;
  return frameListed(frameUrl, pageUrl, blockedHints);
}

export function redactNetUrl(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`.slice(0, 180);
  } catch (_) {
    return String(url || '').split('?')[0].slice(0, 180);
  }
}

export function buildReadTextScript(ref) {
  if (ref) {
    const cleanRef = sanitizeRef(ref);
    return `(() => {
      ${findRefSource(cleanRef)}
      const el = findRef();
      if (!el) return { ok: false, reason: 'not_found' };
      const tag = String(el.tagName || '').toUpperCase();
      const type = String(el.getAttribute('type') || '').toLowerCase();
      const auto = String(el.getAttribute('autocomplete') || '').toLowerCase();
      const name = String(el.getAttribute('name') || '').toLowerCase();
      const id = String(el.id || '').toLowerCase();
      const isSensitive = type === 'password' || auto.includes('password') || auto.startsWith('cc-') || auto.includes('card') || /password|비밀번호/i.test(name + id) || /card|cardnumber|카드번호|cvv|cvc/i.test(name + id);
      if (isSensitive) {
        const val = el.value == null ? '' : String(el.value);
        return { ok: true, text: val ? ('(filled, ' + val.length + ' chars)') : '', source: 'ref ${cleanRef}' };
      }
      const text = (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT')
        ? (el.value == null ? '' : String(el.value))
        : (el.innerText || el.textContent || '');
      return { ok: true, text: String(text), source: 'ref ${cleanRef}' };
    })()`;
  }
  return `(() => {
    const root = document.querySelector('main, article, [role="main"]') || document.body;
    const text = root ? (root.innerText || root.textContent || '') : '';
    return { ok: true, text: String(text), source: root && root.tagName ? String(root.tagName).toLowerCase() : 'page' };
  })()`;
}

export function buildWaitProbeScript({ ref, text, url, state } = {}) {
  const cleanRef = ref ? String(sanitizeRef(ref)) : '';
  const payload = JSON.stringify({
    ref: cleanRef,
    text: String(text || '').slice(0, 200),
    url: String(url || '').slice(0, 300),
    state: state === 'hidden' ? 'hidden' : 'visible',
  });
  const finder = cleanRef ? findRefSource(cleanRef) : 'function findRef() { return null; }';
  return `(() => {
    const want = ${payload};
    ${finder}
    const href = String(location.href || '');
    if (want.url) {
      const matched = href.includes(want.url);
      return { matched, detail: matched ? ('url contains ' + want.url) : 'url waiting' };
    }
    function textOk() {
      if (!want.text) return true;
      const body = document.body ? (document.body.innerText || document.body.textContent || '') : '';
      return String(body).toLowerCase().includes(String(want.text).toLowerCase());
    }
    ${elementShownSource(1)}
    function refOk() {
      if (!want.ref) return true;
      return shown(findRef());
    }
    const present = textOk() && refOk();
    const matched = want.state === 'hidden' ? !present : present;
    return { matched, detail: matched ? want.state : 'waiting' };
  })()`;
}

export function buildFileInputScript(ref) {
  const cleanRef = sanitizeRef(ref);
  return `(() => {
    ${findRefSource(cleanRef)}
    function isFileInput(node) {
      if (!node || String(node.tagName || '').toUpperCase() !== 'INPUT') return false;
      const type = String((node.getAttribute && node.getAttribute('type')) || node.type || '').toLowerCase();
      return type === 'file';
    }
    function deepFiles(root, out) {
      if (!root) return;
      if (isFileInput(root) && out.indexOf(root) === -1) out.push(root);
      if (root.shadowRoot) deepFiles(root.shadowRoot, out);
      if (typeof root.querySelectorAll !== 'function') return;
      let inputs = [];
      try { inputs = Array.from(root.querySelectorAll('input')); } catch (e) { inputs = []; }
      for (const node of inputs) {
        if (isFileInput(node) && out.indexOf(node) === -1) out.push(node);
      }
      let hosts = [];
      try { hosts = Array.from(root.querySelectorAll('*')); } catch (e) { hosts = []; }
      for (const host of hosts) {
        if (host.shadowRoot) deepFiles(host.shadowRoot, out);
      }
    }
    function idOf(root, id) {
      if (!root || !id || typeof root.getElementById !== 'function') return null;
      try { return root.getElementById(id); } catch (e) { return null; }
    }
    function nextParent(node) {
      if (!node) return null;
      if (node.parentElement) return node.parentElement;
      const root = node.getRootNode && node.getRootNode();
      if (root && root.host && root.host !== node) return root.host;
      return null;
    }
    function fromControl(el) {
      if (!el) return null;
      if (isFileInput(el)) return el;
      if (el.control && isFileInput(el.control)) return el.control;
      const doc = el.ownerDocument || document;
      const root = (el.getRootNode && el.getRootNode()) || doc;
      const forId = el.htmlFor || (el.getAttribute && el.getAttribute('for')) || '';
      const viaFor = idOf(root, forId) || idOf(doc, forId);
      if (isFileInput(viaFor)) return viaFor;
      const controls = String((el.getAttribute && el.getAttribute('aria-controls')) || '').split(/\\s+/);
      for (const id of controls) {
        if (!id) continue;
        const node = idOf(root, id) || idOf(doc, id);
        if (isFileInput(node)) return node;
      }
      const inside = [];
      deepFiles(el, inside);
      if (inside.length === 1) return inside[0];
      const label = el.closest && el.closest('label');
      if (label && label !== el) {
        const viaLabel = fromControl(label);
        if (viaLabel) return viaLabel;
      }
      const seen = [];
      deepFiles(doc, seen);
      deepFiles(root, seen);
      for (const input of seen) {
        const labels = input.labels ? Array.from(input.labels) : [];
        if (labels.indexOf(el) !== -1) return input;
      }
      let parent = nextParent(el);
      for (let depth = 0; parent && depth < 5; depth += 1) {
        const found = [];
        deepFiles(parent, found);
        if (found.length === 1) return found[0];
        if (found.length > 1) return null;
        parent = nextParent(parent);
      }
      return null;
    }
    return fromControl(findRef());
  })()`;
}

export function buildFindSearchScript() {
  return `(() => {
    function clean(value) {
      return String(value || '').replace(/\\s+/g, ' ').trim();
    }
    ${elementShownSource(2)}
    function refOf(el) {
      const raw = el && el.getAttribute ? el.getAttribute('data-agy-ref') : '';
      return raw && /^\\d+$/.test(raw) ? Number(raw) : 0;
    }
    function labelOf(el) {
      const aria = el.getAttribute && el.getAttribute('aria-label');
      const placeholder = el.getAttribute && el.getAttribute('placeholder');
      const name = el.getAttribute && el.getAttribute('name');
      return clean(aria || placeholder || name || el.id || '').slice(0, 80);
    }
    function isField(el) {
      const tag = String(el.tagName || '').toUpperCase();
      if (tag !== 'INPUT' && tag !== 'TEXTAREA') return false;
      const type = ((el.getAttribute && el.getAttribute('type')) || '').toLowerCase();
      if (['hidden', 'password', 'checkbox', 'radio', 'file', 'submit', 'button'].includes(type)) return false;
      const role = ((el.getAttribute && el.getAttribute('role')) || '').toLowerCase();
      const blob = (type + ' ' + role + ' ' + labelOf(el) + ' ' + (el.id || '')).toLowerCase();
      if (type === 'search' || role === 'searchbox') return true;
      return /search|query|keyword|검색|찾기/.test(blob);
    }
    const fields = [];
    const toggles = [];
    const links = [];
    let template = '';
    let templateFrom = '';
    let nodes = [];
    try {
      nodes = Array.from(document.querySelectorAll('input, textarea, button, a[href], [role="searchbox"], [role="button"]'));
    } catch (e) {
      nodes = [];
    }
    for (const el of nodes) {
      const tag = String(el.tagName || '').toUpperCase();
      if (isField(el) && fields.length < 5) {
        const name = (el.getAttribute && el.getAttribute('name')) || 'q';
        fields.push({ ref: refOf(el), label: labelOf(el), hidden: !shown(el), name });
        if (!template && el.closest) {
          const form = el.closest('form');
          const method = form && form.getAttribute ? String(form.getAttribute('method') || 'get').toLowerCase() : '';
          if (form && method !== 'post') {
            try {
              const action = new URL((form.getAttribute && form.getAttribute('action')) || window.location.href, window.location.href);
              action.searchParams.set(name, '{query}');
              template = action.toString().replace(/%7Bquery%7D/ig, '{query}');
              templateFrom = 'form';
            } catch (e) {}
          }
        }
        continue;
      }
      const text = clean((el.innerText || el.textContent || labelOf(el))).slice(0, 60);
      const href = (el.getAttribute && el.getAttribute('href')) || '';
      if (tag === 'A' && href && /search|검색|찾기/i.test(text + ' ' + href) && links.length < 5) {
        links.push({ ref: refOf(el), text, href: String(href).slice(0, 180) });
        continue;
      }
      const role = el.getAttribute && el.getAttribute('role');
      if ((tag === 'BUTTON' || role === 'button') && /search|검색|찾기/i.test(text) && toggles.length < 5) {
        toggles.push({ ref: refOf(el), text });
      }
    }
    if (!template) {
      try {
        const current = new URL(window.location.href);
        const keys = ['q', 'query', 'search', 'keyword', 's', 'k'];
        const key = keys.find((name) => current.searchParams.has(name));
        if (key) {
          current.searchParams.set(key, '{query}');
          template = current.toString().replace(/%7Bquery%7D/ig, '{query}');
          templateFrom = 'address';
        }
      } catch (e) {}
    }
    return {
      ok: true,
      searchable: fields.length > 0 || links.length > 0 || Boolean(template),
      template,
      templateFrom,
      fields,
      toggles,
      links,
    };
  })()`;
}

export function buildSiteToolScript(mode, name, args) {
  const payload = JSON.stringify({
    mode: mode === 'call' ? 'call' : 'list',
    name: String(name || ''),
    args: args && typeof args === 'object' ? args : {},
  });
  return `(async () => {
    const request = ${payload};
    function contexts() {
      const found = [];
      try { if (document.modelContext) found.push({ api: 'document.modelContext', ctx: document.modelContext }); } catch (e) {}
      try { if (navigator.modelContext) found.push({ api: 'navigator.modelContext', ctx: navigator.modelContext }); } catch (e) {}
      return found;
    }
    async function toolsOf(entry) {
      const ctx = entry.ctx || {};
      try {
        if (typeof ctx.listTools === 'function') {
          const listed = await ctx.listTools();
          return { list: Array.isArray(listed) ? listed : [] };
        }
        if (Array.isArray(ctx.tools)) return { list: ctx.tools };
        return { list: [] };
      } catch (err) {
        return { error: String(err && err.message ? err.message : err) };
      }
    }
    const entries = contexts();
    if (!entries.length) return { ok: false, reason: 'no_site_tools' };
    if (request.mode === 'list') {
      const results = await Promise.all(
        entries.map(async (entry) => {
          const got = await toolsOf(entry);
          const tools = [];
          for (const tool of got.list || []) {
            if (!tool || !tool.name) continue;
            tools.push({
              name: String(tool.name),
              description: String(tool.description || '').slice(0, 240),
              inputSchema: tool.inputSchema || tool.parameters || null,
            });
          }
          return { entry, tools };
        })
      );
      for (const res of results) {
        if (res.tools.length) return { ok: true, api: res.entry.api, tools: res.tools };
      }
      return { ok: false, reason: 'no_site_tools' };
    }
    for (const entry of entries) {
      const got = await toolsOf(entry);
      const tool = (got.list || []).find((item) => item && item.name === request.name);
      if (!tool) continue;
      try {
        let value;
        if (typeof tool.execute === 'function') value = await tool.execute(request.args || {});
        else if (typeof entry.ctx.callTool === 'function') value = await entry.ctx.callTool(request.name, request.args || {});
        else if (typeof entry.ctx.executeTool === 'function') value = await entry.ctx.executeTool(request.name, request.args || {});
        else return { ok: false, reason: 'not_callable' };
        let text = '';
        try { text = typeof value === 'string' ? value : JSON.stringify(value); } catch (e) { text = String(value); }
        return { ok: true, detail: String(text == null ? '' : text).slice(0, 4000) };
      } catch (err) {
        return { ok: false, reason: String(err && err.message ? err.message : err).slice(0, 300) };
      }
    }
    return { ok: false, reason: 'tool_not_found' };
  })()`;
}

export function buildPageScript(code) {
  const source = JSON.stringify(String(code ?? ''));
  return `(async () => {
    try {
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
      const fn = new AsyncFunction(${source});
      const value = await fn();
      let text = '';
      if (typeof value === 'string') text = value;
      else {
        try { text = JSON.stringify(value); } catch (e) { text = String(value); }
      }
      if (text == null) text = '';
      return { ok: true, value: String(text).slice(0, 4000) };
    } catch (err) {
      return { ok: false, reason: String(err && err.message ? err.message : err).slice(0, 500) };
    }
  })()`;
}

export function buildReadValueScript(ref) {
  const cleanRef = sanitizeRef(ref);
  return `(() => {
    ${findRefSource(cleanRef)}
    const el = findRef();
    if (!el) return '';
    if ('value' in el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) return el.value || '';
    return el.textContent || '';
  })()`;
}

export function buildHoverScript(ref) {
  const cleanRef = sanitizeRef(ref);
  return `(() => {
    ${findRefSource(cleanRef)}
    ${highlightSource('#8b5cf6', '', 600)}
    const el = findRef();
    if (!el) return { ok: false, reason: 'not_found' };
    highlight(el);
    try { el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); } catch (e) {}
    const rect = el.getBoundingClientRect();
    const x = rect.x + rect.width / 2;
    const y = rect.y + rect.height / 2;
    el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: x, clientY: y }));
    el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true, clientX: x, clientY: y }));
    return { ok: true, x: Math.round(x), y: Math.round(y) };
  })()`;
}

export function buildScrollScript(deltaX, deltaY) {
  const x = Number.isFinite(Number(deltaX)) ? Math.trunc(Number(deltaX)) : 0;
  const y = Number.isFinite(Number(deltaY)) ? Math.trunc(Number(deltaY)) : 0;
  return `window.scrollBy({ top: ${y}, left: ${x}, behavior: 'smooth' })`;
}

export function buildSmartScrollScript(deltaX, deltaY) {
  const x = Number.isFinite(Number(deltaX)) ? Math.trunc(Number(deltaX)) : 0;
  const y = Number.isFinite(Number(deltaY)) ? Math.trunc(Number(deltaY)) : 0;
  return `(() => {
    const dx = ${x};
    const dy = ${y};
    const start = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2);
    let node = start;
    while (node && node !== document.body && node !== document.documentElement) {
      const style = window.getComputedStyle(node);
      const canY = (style.overflowY === 'auto' || style.overflowY === 'scroll') && node.scrollHeight > node.clientHeight + 4;
      const canX = (style.overflowX === 'auto' || style.overflowX === 'scroll') && node.scrollWidth > node.clientWidth + 4;
      if ((dy && canY) || (dx && canX)) {
        node.scrollBy({ top: dy, left: dx, behavior: 'auto' });
        return { ok: true, target: 'container' };
      }
      node = node.parentElement;
    }
    window.scrollBy({ top: dy, left: dx, behavior: 'auto' });
    return { ok: true, target: 'window' };
  })()`;
}

export function isAbsolutePath(file) {
  const value = String(file || '').trim();
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('/');
}

function normalizePathForCheck(p) {
  return String(p || '').replace(/\\/g, '/').toLowerCase().trim();
}

export function isUploadPathAllowed(filePath, { allowedContext = '', allowedDirs = [] } = {}) {
  const normFile = normalizePathForCheck(filePath);
  if (!normFile) return false;
  if (allowedContext) {
    const normContext = normalizePathForCheck(allowedContext);
    if (normContext.includes(normFile)) return true;
  }
  if (Array.isArray(allowedDirs)) {
    for (const dir of allowedDirs) {
      const normDir = normalizePathForCheck(dir).replace(/\/+$/, '');
      if (normDir && (normFile === normDir || normFile.startsWith(normDir + '/'))) {
        return true;
      }
    }
  }
  return false;
}

export const PAGE_FINGERPRINT_SCRIPT = `(() => {
  const href = String(location.href || '');
  const title = String(document.title || '');
  const scroller = document.scrollingElement;
  const top = scroller ? Math.round(scroller.scrollTop) : 0;
  let sample = '';
  let steps = 0;
  if (document.body && document.createTreeWalker) {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node && sample.length < 180 && steps < 40) {
      sample += node.nodeValue || '';
      steps += 1;
      node = walker.nextNode();
    }
  }
  let hash = 5381;
  const mix = (str) => {
    for (let i = 0; i < str.length; i += 1) {
      hash = ((hash << 5) + hash + str.charCodeAt(i)) | 0;
    }
  };
  let count = 0;
  const nodes = document.querySelectorAll('button,a,input,textarea,select,summary,[role],[tabindex],[onclick],[contenteditable],[data-agy-ref]');
  for (const el of nodes) {
    if (count >= 3000) break;
    count += 1;
    const r = el.getBoundingClientRect();
    const shown = r.width >= 1 && r.height >= 1 ? 1 : 0;
    const label = String(el.getAttribute('aria-label') || el.value || el.innerText || el.textContent || '').replace(/\\s+/g, ' ').slice(0, 40);
    mix(el.tagName + '|' + (el.getAttribute('role') || '') + '|' + (el.getAttribute('href') || '') + '|' + (el.getAttribute('aria-expanded') || '') + '|' + (el.disabled ? 1 : 0) + '|' + (el.checked ? 1 : 0) + '|' + shown + '|' + (shown ? Math.round(r.top) + ',' + Math.round(r.left) : '') + '|' + label + ';');
  }
  const bodyText = document.body ? String(document.body.textContent || '') : '';
  return href + '|' + title + '|' + top + '|' + sample.slice(0, 180) + '|' + count + '|' + bodyText.length + '|' + hash;
})()`;

export function buildScrollRefScript(ref, deltaX, deltaY) {
  const cleanRef = sanitizeRef(ref);
  const x = Number.isFinite(Number(deltaX)) ? Math.trunc(Number(deltaX)) : 0;
  const y = Number.isFinite(Number(deltaY)) ? Math.trunc(Number(deltaY)) : 0;
  return `(() => {
    ${findRefSource(cleanRef)}
    const el = findRef();
    if (!el) return { ok: false, reason: 'not_found' };
    const dx = ${x};
    const dy = ${y};
    let node = el;
    while (node && node !== document.documentElement) {
      const style = window.getComputedStyle(node);
      const canY = (style.overflowY === 'auto' || style.overflowY === 'scroll' || style.overflowY === 'overlay') && node.scrollHeight > node.clientHeight + 4;
      const canX = (style.overflowX === 'auto' || style.overflowX === 'scroll' || style.overflowX === 'overlay') && node.scrollWidth > node.clientWidth + 4;
      if ((dy && canY) || (dx && canX)) {
        node.scrollBy({ top: dy, left: dx, behavior: 'auto' });
        return { ok: true, target: 'ref' };
      }
      node = node.parentElement;
    }
    try { el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }); } catch (e) {}
    window.scrollBy({ top: dy, left: dx, behavior: 'auto' });
    return { ok: true, target: 'window' };
  })()`;
}

export function buildSettleScript(quietMs, timeoutMs) {
  const quiet = Number.isFinite(Number(quietMs)) ? Math.trunc(Number(quietMs)) : 350;
  const timeout = Number.isFinite(Number(timeoutMs)) ? Math.trunc(Number(timeoutMs)) : 2500;
  return `new Promise((resolve) => {
    let timer;
    const root = document.documentElement || document.body;
    const obs = new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(finish, ${quiet});
    });
    function finish() {
      try { obs.disconnect(); } catch (e) {}
      resolve('quiet');
    }
    if (root) obs.observe(root, { subtree: true, childList: true, attributes: true });
    timer = setTimeout(finish, ${quiet});
    setTimeout(() => {
      clearTimeout(timer);
      try { obs.disconnect(); } catch (e) {}
      resolve('timeout');
    }, ${timeout});
  })`;
}

export function summarizeAxTree(axResult) {
  return composeObservation([], axResult).lines;
}

export class CdpController {
  constructor() {
    this.session = null;
    this.commandTimeoutMs = 60000;
    this._boundEvent = null;
    this._boundDetach = null;
    this.resetSessionState();
  }

  resetSessionState() {
    this.pendingDialog = null;
    this.consoleLogs = [];
    this.networkLogs = [];
    this.downloads = [];
    this.childSessions = new Map();
    this.pendingRequests = new Set();
    this.inflight = 0;
    this.lastNetAt = 0;
    this.cachedFingerprint = '';
    this.cachedSnapshot = null;
    this._dialogWaiters = new Set();
  }

  pushConsole(level, text) {
    const line = String(text || '').slice(0, 500);
    this.consoleLogs.push({ level: String(level || 'log'), text: line });
    if (this.consoleLogs.length > 80) this.consoleLogs.shift();
  }

  pushNetwork(entry) {
    this.networkLogs.push({
      method: String(entry?.method || ''),
      url: String(entry?.url || ''),
      status: entry?.status ?? '',
    });
    if (this.networkLogs.length > 80) this.networkLogs.shift();
  }

  noteRequestStart(requestId) {
    if (!this.pendingRequests) this.pendingRequests = new Set();
    if (requestId) {
      if (this.pendingRequests.has(requestId)) return;
      this.pendingRequests.add(requestId);
    } else {
      this.pendingRequests.add(`anon:${this.pendingRequests.size}:${Date.now()}`);
    }
    this.inflight = this.pendingRequests.size;
    this.lastNetAt = Date.now();
  }

  noteRequestDone(requestId) {
    if (!this.pendingRequests) this.pendingRequests = new Set();
    if (requestId && this.pendingRequests.has(requestId)) this.pendingRequests.delete(requestId);
    this.inflight = this.pendingRequests.size;
    this.lastNetAt = Date.now();
  }

  consoleDetail() {
    const lines = this.consoleLogs.slice(-40).map((row) => `${row.level}: ${row.text}`);
    return lines.join('\n') || '(empty)';
  }

  networkDetail() {
    const lines = this.networkLogs.slice(-40).map((row) => [row.method, row.status, row.url].filter((part) => part !== '' && part != null).join(' '));
    return lines.join('\n') || '(empty)';
  }

  downloadDetail() {
    if (!this.downloads?.length) return '';
    return this.downloads.slice(-10).map((row) => [row.state, row.filename, row.url].filter(Boolean).join(' ')).join('\n');
  }

  frameUrlKey(url) {
    return frameUrlKey(url);
  }

  findChildSession(url) {
    if (!this.childSessions || !url) return null;
    const want = this.frameUrlKey(url);
    for (const child of this.childSessions.values()) {
      if (child.url === url || this.frameUrlKey(child.url) === want) return child;
    }
    return null;
  }

  async beginSession(tabId) {
    if (typeof chrome === 'undefined' || !chrome.debugger) {
      throw new Error('chrome.debugger API not available');
    }
    const token = (this.sessionEpoch = (this.sessionEpoch || 0) + 1);
    if (this.session?.tabId === tabId) {
      this.session.token = token;
      return token;
    }

    await this.endSession();
    const target = { tabId };
    try {
      await this.invokeDebugger(() => chrome.debugger.attach(target, '1.3'), 'attach');
    } catch (err) {
      const msg = String(err?.message || err);
      if (!/already/i.test(msg)) throw err;
    }
    this.session = { tabId, target, token };
    this.resetSessionState();

    if (chrome.debugger.onEvent?.addListener) {
      this._boundEvent = (source, method, params) => {
        if (!source || source.tabId !== tabId) return;
        if (method === 'Page.javascriptDialogOpening') {
          this.pendingDialog = params || { type: 'alert', message: '' };
          for (const waiter of this._dialogWaiters) {
            try { waiter(this.pendingDialog); } catch (_) {}
          }
          return;
        }
        if (method === 'Page.javascriptDialogClosed') {
          this.pendingDialog = null;
          this.cachedFingerprint = '';
          this.cachedSnapshot = null;
          return;
        }
        if (method === 'Runtime.consoleAPICalled') {
          const args = params?.args || [];
          const text = args.map((arg) => (arg?.value != null ? String(arg.value) : (arg?.description || ''))).join(' ');
          this.pushConsole(params?.type || 'log', text);
          return;
        }
        if (method === 'Runtime.exceptionThrown') {
          const details = params?.exceptionDetails || {};
          this.pushConsole('error', details.text || details.exception?.description || 'exception');
          return;
        }
        if (method === 'Console.messageAdded') {
          this.pushConsole(params?.message?.level || 'log', params?.message?.text || '');
          return;
        }
        if (method === 'Network.requestWillBeSent') {
          this.pushNetwork({
            method: params?.request?.method || 'GET',
            url: redactNetUrl(params?.request?.url || ''),
            status: '',
          });
          this.noteRequestStart(params?.requestId);
          return;
        }
        if (method === 'Network.responseReceived') {
          const url = redactNetUrl(params?.response?.url || '');
          const status = params?.response?.status || '';
          const last = [...this.networkLogs].reverse().find((row) => row.url === url && row.status === '');
          if (last) last.status = status;
          else this.pushNetwork({ method: '', url, status });
          return;
        }
        if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
          if (method === 'Network.loadingFailed') {
            this.pushNetwork({ method: 'ERR', url: '', status: params?.errorText || 'failed' });
          }
          this.noteRequestDone(params?.requestId);
          return;
        }
        if (method === 'Page.downloadWillBegin') {
          this.downloads.push({
            guid: params?.guid || '',
            filename: params?.suggestedFilename || 'download',
            url: redactNetUrl(params?.url || ''),
            state: 'inProgress',
          });
          if (this.downloads.length > 20) this.downloads.shift();
          return;
        }
        if (method === 'Page.downloadProgress') {
          const row = [...this.downloads].reverse().find((item) => item.guid === params?.guid);
          if (row) {
            row.state = params?.state || row.state;
            row.received = params?.receivedBytes;
            row.total = params?.totalBytes;
          }
          return;
        }
        if (method === 'Target.attachedToTarget') {
          const info = params?.targetInfo || {};
          const sessionId = params?.sessionId;
          if (!sessionId) return;
          if (info.type !== 'iframe' && info.type !== 'page') return;
          const known = this.childSessions.get(sessionId);
          if (known?.autoAttach) {
            if (info.url) known.url = info.url;
            return;
          }
          this.childSessions.set(sessionId, {
            sessionId,
            url: info.url || '',
            type: info.type,
            autoAttach: true,
          });
          const child = { tabId, sessionId };
          this.sendCommand(child, 'Runtime.enable').catch(() => {});
          this.sendCommand(child, 'Page.enable').catch(() => {});
          this.sendCommand(child, 'Target.setAutoAttach', {
            autoAttach: true,
            waitForDebuggerOnStart: false,
            flatten: true,
          }).catch(() => {});
          return;
        }
        if (method === 'Target.detachedFromTarget') {
          if (params?.sessionId) this.childSessions.delete(params.sessionId);
        }
      };
      chrome.debugger.onEvent.addListener(this._boundEvent);
    }
    if (chrome.debugger.onDetach?.addListener) {
      this._boundDetach = (source) => {
        if (!source || source.tabId !== tabId) return;
        this.noteExternalDetach(tabId);
      };
      chrome.debugger.onDetach.addListener(this._boundDetach);
    }

    await this.sendCommand(target, 'Page.enable').catch(() => {});
    await this.sendCommand(target, 'Runtime.enable').catch(() => {});
    await this.sendCommand(target, 'Console.enable').catch(() => {});
    await this.sendCommand(target, 'Network.enable').catch(() => {});
    await this.sendCommand(target, 'Accessibility.enable').catch(() => {});
    await this.sendCommand(target, 'Page.setDownloadBehavior', { behavior: 'allow', eventsEnabled: true }).catch(() => {});
    await this.sendCommand(target, 'Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    }).catch(() => {});
    return token;
  }

  forgetDebuggerListeners() {
    if (this._boundEvent && chrome.debugger?.onEvent?.removeListener) {
      try { chrome.debugger.onEvent.removeListener(this._boundEvent); } catch (_) {}
      this._boundEvent = null;
    }
    if (this._boundDetach && chrome.debugger?.onDetach?.removeListener) {
      try { chrome.debugger.onDetach.removeListener(this._boundDetach); } catch (_) {}
      this._boundDetach = null;
    }
  }

  clearAttachedSession() {
    this.session = null;
    this.resetSessionState();
  }

  noteExternalDetach(tabId) {
    if (!this.session || this.session.tabId !== tabId) return;
    this.forgetDebuggerListeners();
    this.clearAttachedSession();
  }

  async endSession(token) {
    if (token != null && this.session && this.session.token !== token) return;
    this.forgetDebuggerListeners();
    if (!this.session) return;
    const target = this.session.target;
    this.clearAttachedSession();
    try {
      await this.invokeDebugger(() => chrome.debugger.detach(target), 'detach');
    } catch (_) {}
  }

  /**
   * One-shot attach for callers that are not inside a run.
   */
  async withDebugger(tabId, fn) {
    if (typeof chrome === 'undefined' || !chrome.debugger) {
      throw new Error('chrome.debugger API not available');
    }
    const target = { tabId };
    await this.invokeDebugger(() => chrome.debugger.attach(target, '1.3'), 'attach');
    try {
      return await fn(target);
    } finally {
      try {
        await this.invokeDebugger(() => chrome.debugger.detach(target), 'detach');
      } catch (_) {}
    }
  }

  invokeDebugger(work, label) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`CDP 응답 시간 초과: ${label}`)), this.commandTimeoutMs);
      Promise.resolve()
        .then(work)
        .then((value) => {
          clearTimeout(timer);
          resolve(value);
        })
        .catch((err) => {
          clearTimeout(timer);
          reject(err);
        });
    });
  }

  async withSession(tabId, fn) {
    if (this.session?.tabId === tabId) {
      return fn(this.session.target);
    }
    return this.withDebugger(tabId, fn);
  }

  sendCommand(target, method, params = {}) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`CDP 응답 시간 초과: ${method}`));
      }, this.commandTimeoutMs);
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };
      try {
        chrome.debugger.sendCommand(target, method, params, (result) => {
          if (chrome.runtime.lastError) {
            finish(reject, new Error(chrome.runtime.lastError.message));
            return;
          }
          finish(resolve, result);
        });
      } catch (err) {
        finish(reject, err);
      }
    });
  }

  sendInputCommand(target, method, params = {}) {
    if (this.pendingDialog) {
      const err = new Error(`dialog opened: ${this.pendingDialog.type || 'alert'} "${this.pendingDialog.message || ''}"`);
      err.isDialogOpened = true;
      err.dialog = this.pendingDialog;
      return Promise.reject(err);
    }

    const commandPromise = this.sendCommand(target, method, params);
    commandPromise.catch(() => {});

    let onDialog = null;
    const dialogPromise = new Promise((_, reject) => {
      onDialog = (dialog) => {
        const err = new Error(`dialog opened: ${dialog?.type || 'alert'} "${dialog?.message || ''}"`);
        err.isDialogOpened = true;
        err.dialog = dialog;
        reject(err);
      };
      this._dialogWaiters.add(onDialog);
    });

    return Promise.race([commandPromise, dialogPromise]).finally(() => {
      if (onDialog) this._dialogWaiters.delete(onDialog);
    });
  }

  dialogOutcome(err, extra = {}) {
    if (!err?.isDialogOpened && !this.pendingDialog) return null;
    const dialog = this.pendingDialog || err?.dialog || { type: 'alert', message: '' };
    return {
      ok: true,
      dialog: true,
      detail: `dialog opened: ${dialog.type || 'alert'} "${dialog.message || ''}"`,
      ...extra,
    };
  }

  async evaluate(target, expression, { userGesture = false, contextId } = {}) {
    if (this.pendingDialog) {
      throw new Error(`Runtime.evaluate blocked: JavaScript dialog open (${this.pendingDialog.type || 'alert'})`);
    }
    const params = {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture,
    };
    if (contextId) params.contextId = contextId;
    const result = await this.sendCommand(target, 'Runtime.evaluate', params);
    if (result?.exceptionDetails) {
      throw new Error('CDP evaluation error: ' + JSON.stringify(result.exceptionDetails));
    }
    return result?.result?.value;
  }

  async captureJpeg(target, quality, maxLen) {
    if (this.pendingDialog) return '';
    let q = quality;
    let data = '';
    while (q >= 25) {
      const shot = await this.sendCommand(target, 'Page.captureScreenshot', {
        format: 'jpeg',
        quality: q,
        captureBeyondViewport: false,
      });
      data = shot?.data || '';
      if (!maxLen || data.length <= maxLen) return data;
      q -= 15;
    }
    return '';
  }

  async frameOffset(target, frameId) {
    try {
      const owner = await this.sendCommand(target, 'DOM.getFrameOwner', { frameId });
      if (!owner?.backendNodeId) return { x: 0, y: 0 };
      const box = await this.sendCommand(target, 'DOM.getBoxModel', { backendNodeId: owner.backendNodeId });
      const quad = box?.model?.content || box?.model?.border;
      if (!quad || quad.length < 2) return { x: 0, y: 0 };
      return { x: Math.round(quad[0]), y: Math.round(quad[1]) };
    } catch (_) {
      return { x: 0, y: 0 };
    }
  }

  async shiftFrameRefs(evalTarget, contextId, base) {
    const offset = Number(base) || 0;
    const script = `(() => {
      const base = ${offset};
      let max = base;
      function visit(root, seen) {
        if (!root || seen.has(root) || typeof root.querySelectorAll !== 'function') return;
        seen.add(root);
        let marked = [];
        try { marked = Array.from(root.querySelectorAll('[data-agy-ref]')); } catch (e) {}
        for (const el of marked) {
          const n = Number(el.getAttribute('data-agy-ref'));
          if (!n) continue;
          const next = n + base;
          if (next > max) max = next;
          el.setAttribute('data-agy-ref', String(next));
        }
        let hosts = [];
        try { hosts = Array.from(root.querySelectorAll('*')); } catch (e) {}
        for (const host of hosts) if (host && host.shadowRoot) visit(host.shadowRoot, seen);
        let frames = [];
        try { frames = Array.from(root.querySelectorAll('iframe')); } catch (e) {}
        for (const frame of frames) {
          try { if (frame && frame.contentDocument) visit(frame.contentDocument, seen); } catch (e) {}
        }
      }
      visit(document, new Set());
      return max;
    })()`;
    try {
      const max = await this.evaluate(evalTarget, script, { contextId });
      return Number(max) || offset;
    } catch (_) {
      return offset;
    }
  }

  absorbFrameElements(snapshot, inner, offset, meta) {
    for (const el of inner?.interactiveElements || []) {
      el.ref = (Number(el.ref) || 0) + (meta.base || 0);
      if (meta.frameId) el.frameId = meta.frameId;
      if (meta.sessionId) el.sessionId = meta.sessionId;
      if (el.rect) {
        el.rect = {
          ...el.rect,
          x: (el.rect.x || 0) + offset.x,
          y: (el.rect.y || 0) + offset.y,
          centerX: (el.rect.centerX || 0) + offset.x,
          centerY: (el.rect.centerY || 0) + offset.y,
        };
      }
      snapshot.interactiveElements.push(el);
    }
  }

  async collectChildFrames(target, snapshot) {
    const MAX_FRAMES = 8;
    let tree = null;
    try {
      tree = await this.sendCommand(target, 'Page.getFrameTree', {});
    } catch (_) {
      tree = null;
    }
    const frames = flattenFrameTree(tree?.frameTree).slice(1);
    const unread = [];
    const seenUrls = new Set();
    let readCount = 0;

    const readOne = async (evalTarget, contextId, frameId, sessionId, frameUrl) => {
      const inner = await this.evaluate(evalTarget, getSnapshotScript(), { contextId }) || {};
      const base = (snapshot.interactiveElements || []).reduce((max, el) => Math.max(max, el.ref || 0), 0);
      await this.shiftFrameRefs(evalTarget, contextId, base);
      const offset = frameId ? await this.frameOffset(target, frameId) : { x: 0, y: 0 };
      this.absorbFrameElements(snapshot, inner, offset, { base, frameId, sessionId });
      if (frameUrl) seenUrls.add(this.frameUrlKey(frameUrl));
      readCount += 1;
    };

    for (const frame of frames) {
      if (readCount >= MAX_FRAMES) break;
      const frameUrl = frame.url || '';
      if (!shouldReadChildFrame(frameUrl, snapshot.url, snapshot.crossOriginFrames)) continue;
      try {
        const world = await this.sendCommand(target, 'Page.createIsolatedWorld', {
          frameId: frame.id,
          worldName: 'agy-browser-use',
        });
        const contextId = world?.executionContextId;
        if (!contextId) throw new Error('no frame context');
        await readOne(target, contextId, frame.id, '', frameUrl);
      } catch (_) {
        const child = this.findChildSession(frameUrl);
        if (!child) {
          unread.push(frame.url || frame.id || 'frame');
          continue;
        }
        try {
          const childTarget = { tabId: target.tabId, sessionId: child.sessionId };
          await readOne(childTarget, undefined, frame.id, child.sessionId, frameUrl);
        } catch (_) {
          unread.push(frame.url || frame.id || 'frame');
        }
      }
    }

    if (this.childSessions) {
      for (const child of this.childSessions.values()) {
        if (readCount >= MAX_FRAMES) break;
        if (!shouldReadChildFrame(child.url, snapshot.url, snapshot.crossOriginFrames)) continue;
        if (seenUrls.has(this.frameUrlKey(child.url))) continue;
        try {
          const childTarget = { tabId: target.tabId, sessionId: child.sessionId };
          await readOne(childTarget, undefined, '', child.sessionId, child.url);
        } catch (_) {
          unread.push(child.url || 'frame');
        }
      }
    }

    if (readCount === 0) {
      const hinted = snapshot.crossOriginFrames || [];
      for (const hint of hinted) {
        if (!unread.includes(hint)) unread.push(hint);
      }
    }
    if (unread.length) {
      snapshot.unreadFrames = unread;
      snapshot.overflowNote = [snapshot.overflowNote, `읽지 못한 프레임: ${unread.join(', ')}`].filter(Boolean).join('\n');
    }
  }

  async attachUnmatchedAxNodes(target, ax, elements) {
    const nodes = (ax?.nodes || []).filter((node) => node?.backendDOMNodeId && !node.ignored);
    if (!nodes.length) return;
    const known = new Set(elements.map((el) => String(el.ariaLabel || el.text || el.placeholder || '').trim().toLowerCase()));
    const pending = [];
    for (const node of nodes) {
      const role = node.role?.value || '';
      const name = String(node.name?.value || '').trim();
      if (!name || known.has(name.toLowerCase())) continue;
      if (!['button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'menuitem', 'tab', 'switch'].includes(role)) continue;
      pending.push(node);
      if (pending.length >= 40) break;
    }
    let nextRef = elements.reduce((max, el) => Math.max(max, el.ref || 0), 0);
    for (let i = 0; i < pending.length; i += 8) {
      const chunk = pending.slice(i, i + 8);
      const described = await Promise.all(chunk.map(async (node, index) => {
        const ref = nextRef + i + index + 1;
        try {
          const resolved = await this.sendCommand(target, 'DOM.resolveNode', { backendNodeId: node.backendDOMNodeId });
          const objectId = resolved?.object?.objectId;
          if (!objectId) return null;
          const called = await this.sendCommand(target, 'Runtime.callFunctionOn', {
            objectId,
            functionDeclaration: `function(ref) {
              try { this.setAttribute('data-agy-ref', String(ref)); } catch (e) {}
              const rect = this.getBoundingClientRect();
              const type = (this.getAttribute('type') || '').toLowerCase();
              return {
                ref: Number(ref),
                tag: (this.tagName || '').toLowerCase(),
                type,
                text: String(this.innerText || this.value || '').trim().slice(0, 80),
                ariaLabel: this.getAttribute('aria-label') || '',
                href: this.getAttribute('href') || '',
                name: this.getAttribute('name') || '',
                id: this.id || '',
                placeholder: this.getAttribute('placeholder') || '',
                inViewport: rect.bottom > 0 && rect.top < window.innerHeight && rect.right > 0 && rect.left < window.innerWidth,
                rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
                flags: {},
              };
            }`,
            arguments: [{ value: String(ref) }],
            returnByValue: true,
          });
          try { await this.sendCommand(target, 'Runtime.releaseObject', { objectId }); } catch (_) {}
          const value = called?.result?.value;
          if (!value) return null;
          value.role = node.role?.value || value.tag;
          return value;
        } catch (_) {
          return null;
        }
      }));
      for (const item of described) {
        if (item) elements.push(item);
      }
    }
  }

  async dialogSnapshot(tabId, target) {
    let url = '';
    let title = '';
    if (typeof chrome !== 'undefined' && chrome.tabs?.get) {
      try {
        const tab = await chrome.tabs.get(tabId);
        if (tab?.url) url = tab.url;
        if (tab?.title) title = tab.title;
      } catch (_) {}
    }
    if ((!url || !title) && target) {
      try {
        const info = await Promise.race([
          this.sendCommand(target, 'Target.getTargetInfo', {}),
          new Promise((_, reject) => setTimeout(reject, 300)),
        ]);
        if (info?.targetInfo?.url && !url) url = info.targetInfo.url;
        if (info?.targetInfo?.title && !title) title = info.targetInfo.title;
      } catch (_) {}
    }
    url = url || this.cachedSnapshot?.url || '';
    title = title || this.cachedSnapshot?.title || '';
    const dialogType = this.pendingDialog?.type || 'alert';
    const dialogMessage = this.pendingDialog?.message || '';
    return {
      url,
      title,
      visibleText: `[JavaScript dialog open (${dialogType}): ${dialogMessage}]`,
      structureText: '',
      axSummary: '',
      interactiveElements: [],
      overflowNote: '',
      siteTools: [],
      isLoginWall: false,
      crossOriginFrames: [],
      timestamp: Date.now(),
      screenshot: '',
      blockingDialog: {
        type: dialogType,
        message: dialogMessage,
      },
      dialogMessage,
      dialogType,
      consoleLogs: this.consoleLogs.slice(-20),
      networkLogs: this.networkLogs.slice(-20),
      downloadText: this.downloadDetail(),
    };
  }

  async takeSnapshot(tabId, { vision = true } = {}) {
    return this.withSession(tabId, async (target) => {
      if (this.pendingDialog) {
        return this.dialogSnapshot(tabId, target);
      }

      let fingerprint = '';
      try {
        const pageFp = await this.evaluate(target, PAGE_FINGERPRINT_SCRIPT);
        const frameFp = [...(this.childSessions?.values() || [])].map((child) => child.url || '').sort().join(',');
        fingerprint = `${pageFp || ''}||${frameFp}`;
      } catch (_) {
        fingerprint = '';
      }
      if (fingerprint && fingerprint === this.cachedFingerprint && this.cachedSnapshot) {
        return {
          ...this.cachedSnapshot,
          consoleLogs: this.consoleLogs.slice(-20),
          networkLogs: this.networkLogs.slice(-20),
          downloadText: this.downloadDetail(),
          blockingDialog: null,
          dialogMessage: '',
          dialogType: '',
        };
      }

      const script = getSnapshotScript();
      const snapshot = await this.evaluate(target, script) || {};
      snapshot.interactiveElements = snapshot.interactiveElements || [];

      let ax = null;
      try {
        ax = await this.sendCommand(target, 'Accessibility.getFullAXTree', {});
      } catch (_) {
        ax = null;
      }

      try {
        await this.collectChildFrames(target, snapshot);
      } catch (_) {}

      if (ax) {
        try {
          await this.attachUnmatchedAxNodes(target, ax, snapshot.interactiveElements);
        } catch (_) {}
        const composed = composeObservation(snapshot.interactiveElements, ax);
        snapshot.axSummary = composed.lines || summarizeAxTree(ax);
        if (composed.readingText) {
          const reading = String(composed.readingText);
          const covered = reading.replace(/\s+/g, ' ');
          const extra = String(snapshot.visibleText || '')
            .split('\n')
            .filter((line) => line && !covered.includes(line.replace(/\s+/g, ' ').trim()))
            .join('\n');
          snapshot.visibleText = `${reading}\n${extra}`.trim().slice(0, 6000);
        }
      } else {
        snapshot.axSummary = snapshot.axSummary || '';
      }

      if (vision !== false) {
        try {
          const panel = await this.captureJpeg(target, 40, 250000);
          if (panel) snapshot.screenshot = panel;
        } catch (_) {}
      }

      snapshot.blockingDialog = null;
      snapshot.dialogMessage = '';
      snapshot.dialogType = '';
      snapshot.consoleLogs = this.consoleLogs.slice(-20);
      snapshot.networkLogs = this.networkLogs.slice(-20);
      snapshot.downloadText = this.downloadDetail();
      if (fingerprint) {
        this.cachedFingerprint = fingerprint;
        this.cachedSnapshot = snapshot;
      } else {
        this.cachedFingerprint = '';
        this.cachedSnapshot = null;
      }

      return snapshot;
    });
  }

  async scopeFor(target, { sessionId, frameId } = {}) {
    if (sessionId) return { target: { tabId: target.tabId, sessionId }, contextId: undefined, local: true };
    if (frameId) {
      const world = await this.sendCommand(target, 'Page.createIsolatedWorld', { frameId, worldName: 'agy-browser-use' });
      return { target, contextId: world?.executionContextId, local: false };
    }
    return { target, contextId: undefined, local: false };
  }

  async resolveRefPoint(target, { ref, role, name, frameId, sessionId }) {
    if (!ref) return { ok: false, reason: 'missing_ref' };
    const scoped = await this.scopeFor(target, { sessionId, frameId });
    const hit = await this.evaluate(
      scoped.target,
      buildResolveAndClickScript(ref, role, name),
      { userGesture: true, contextId: scoped.contextId },
    );
    if (!hit?.ok || typeof hit.x !== 'number') {
      return { ok: false, reason: hit?.reason || 'not_found' };
    }
    if (scoped.local) {
      return { ok: true, x: hit.x, y: hit.y, inputTarget: scoped.target };
    }
    const offset = frameId ? await this.frameOffset(target, frameId) : { x: 0, y: 0 };
    return { ok: true, x: hit.x + offset.x, y: hit.y + offset.y, inputTarget: target };
  }

  async dispatchClick(target, x, y, { button = 'left', clickCount = 1, modifiers } = {}) {
    const px = Math.round(Number(x) || 0);
    const py = Math.round(Number(y) || 0);
    const name = button === 'right' ? 'right' : button === 'middle' ? 'middle' : 'left';
    const buttons = name === 'right' ? 2 : name === 'middle' ? 4 : 1;
    const bits = modifierBits(modifiers);
    const fromX = px - 28;
    const fromY = py - 16;
    const clickExtra = { x: px, y: py, button: name, clickCount: Number(clickCount) || 1, modifiers: bits };
    try {
      for (let step = 1; step <= 4; step += 1) {
        await this.sendInputCommand(target, 'Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: Math.round(fromX + ((px - fromX) * step) / 4),
          y: Math.round(fromY + ((py - fromY) * step) / 4),
          modifiers: bits,
        });
      }
      if (name === 'left' && Number(clickCount) === 2) {
        await this.sendInputCommand(target, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: px, y: py, button: 'left', clickCount: 1, buttons: 1, modifiers: bits });
        await this.sendInputCommand(target, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: px, y: py, button: 'left', clickCount: 1, buttons: 0, modifiers: bits });
        await this.sendInputCommand(target, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: px, y: py, button: 'left', clickCount: 2, buttons: 1, modifiers: bits });
        await this.sendInputCommand(target, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: px, y: py, button: 'left', clickCount: 2, buttons: 0, modifiers: bits });
        return { ok: true, x: px, y: py, button: 'left', clickCount: 2, modifiers: bits };
      }
      await this.sendInputCommand(target, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: px, y: py, button: name, clickCount: 1, buttons, modifiers: bits });
      await this.sendInputCommand(target, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: px, y: py, button: name, clickCount: 1, buttons: 0, modifiers: bits });
      return { ok: true, x: px, y: py, button: name, clickCount: 1, modifiers: bits };
    } catch (err) {
      const outcome = this.dialogOutcome(err, clickExtra);
      if (outcome) return outcome;
      throw err;
    }
  }

  async dispatchDrag(target, x1, y1, x2, y2) {
    const steps = 8;
    const startX = Math.round(Number(x1) || 0);
    const startY = Math.round(Number(y1) || 0);
    const endX = Math.round(Number(x2) || 0);
    const endY = Math.round(Number(y2) || 0);
    try {
      await this.sendInputCommand(target, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: startX, y: startY });
      await this.sendInputCommand(target, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: startX, y: startY, button: 'left', clickCount: 1, buttons: 1 });
      for (let i = 1; i <= steps; i += 1) {
        const x = Math.round(startX + ((endX - startX) * i) / steps);
        const y = Math.round(startY + ((endY - startY) * i) / steps);
        await this.sendInputCommand(target, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 1 });
      }
      await this.sendInputCommand(target, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: endX, y: endY, button: 'left', clickCount: 1, buttons: 0 });
      return { ok: true, detail: `dragged to ${endX},${endY}` };
    } catch (err) {
      const outcome = this.dialogOutcome(err);
      if (outcome) return outcome;
      throw err;
    }
  }

  async click(tabId, { ref, role, name, frameId, sessionId, x, y, button, clickCount, modifiers }) {
    return this.withSession(tabId, async (target) => {
      if (!ref && x != null && y != null) {
        return this.dispatchClick(target, x, y, { button, clickCount, modifiers });
      }
      const point = await this.resolveRefPoint(target, { ref, role, name, frameId, sessionId });
      if (!point.ok) return point;
      return this.dispatchClick(point.inputTarget || target, point.x, point.y, { button, clickCount, modifiers });
    });
  }

  async doubleClick(tabId, params) {
    return this.click(tabId, { ...params, button: 'left', clickCount: 2 });
  }

  async rightClick(tabId, params) {
    return this.click(tabId, { ...params, button: 'right', clickCount: 1 });
  }

  async drag(tabId, params) {
    return this.withSession(tabId, async (target) => {
      let x1;
      let y1;
      let inputTarget = target;
      if (params.ref) {
        const start = await this.resolveRefPoint(target, params);
        if (!start.ok) return start;
        x1 = start.x;
        y1 = start.y;
        inputTarget = start.inputTarget || target;
      } else {
        x1 = Number(params.x);
        y1 = Number(params.y);
      }
      let x2;
      let y2;
      if (params.toRef) {
        const end = await this.resolveRefPoint(target, {
          ref: params.toRef,
          frameId: params.toFrameId,
          sessionId: params.toSessionId,
        });
        if (!end.ok) return end;
        if ((end.inputTarget?.sessionId || '') !== (inputTarget?.sessionId || '')) {
          return { ok: false, reason: 'cross_frame_drag' };
        }
        x2 = end.x;
        y2 = end.y;
      } else {
        x2 = Number(params.toX);
        y2 = Number(params.toY);
      }
      if (![x1, y1, x2, y2].every((value) => Number.isFinite(value))) {
        return { ok: false, reason: 'bad_point' };
      }
      return this.dispatchDrag(inputTarget, x1, y1, x2, y2);
    });
  }

  async upload(tabId, { ref, path, files, sessionId, frameId, allowedContext, allowedDirs } = {}) {
    const list = [];
    if (Array.isArray(files)) {
      for (const file of files) list.push(String(file || '').trim());
    }
    if (path) list.push(String(path).trim());
    const clean = list.filter(Boolean);
    if (!ref) return { ok: false, reason: 'missing_ref' };
    if (!clean.length) return { ok: false, reason: 'missing_path' };
    if (clean.some((file) => !isAbsolutePath(file))) return { ok: false, reason: 'absolute_path_required' };
    if (allowedContext !== undefined || (Array.isArray(allowedDirs) && allowedDirs.length)) {
      if (clean.some((file) => !isUploadPathAllowed(file, { allowedContext, allowedDirs }))) {
        return { ok: false, reason: 'path_not_allowed' };
      }
    }
    let expression;
    try {
      expression = buildFileInputScript(ref);
    } catch (_) {
      return { ok: false, reason: 'bad_ref' };
    }
    return this.withSession(tabId, async (target) => {
      let scoped;
      try {
        scoped = await this.scopeFor(target, { sessionId, frameId });
      } catch (_) {
        return { ok: false, reason: 'not_found' };
      }
      let objectId = '';
      try {
        await this.sendCommand(scoped.target, 'DOM.getDocument', { depth: 0, pierce: true }).catch(() => {});
        const evaluated = await this.sendCommand(scoped.target, 'Runtime.evaluate', {
          expression,
          returnByValue: false,
          awaitPromise: true,
          ...(scoped.contextId ? { contextId: scoped.contextId } : {}),
        });
        if (evaluated?.exceptionDetails) return { ok: false, reason: 'not_found' };
        objectId = evaluated?.result?.objectId || '';
        if (!objectId || evaluated?.result?.subtype === 'null') return { ok: false, reason: 'not_found' };
        const node = await this.sendCommand(scoped.target, 'DOM.requestNode', { objectId });
        if (!node?.nodeId) return { ok: false, reason: 'not_found' };
        try {
          await this.sendCommand(scoped.target, 'DOM.setFileInputFiles', { nodeId: node.nodeId, files: clean });
        } catch (_) {
          return { ok: false, reason: 'not_file_input' };
        }
        return { ok: true, detail: `uploaded ${clean.length} file(s)` };
      } catch (_) {
        return { ok: false, reason: 'not_found' };
      } finally {
        if (objectId) await this.sendCommand(scoped.target, 'Runtime.releaseObject', { objectId }).catch(() => {});
      }
    });
  }

  async clickAt(tabId, { x, y }) {
    return this.withSession(tabId, async (target) => this.dispatchClick(target, x, y));
  }

  async runPageScript(tabId, { code }) {
    return this.withSession(tabId, async (target) => {
      const source = String(code || '');
      if (!source.trim()) return { ok: false, reason: 'empty_code' };
      const result = await this.evaluate(target, buildPageScript(source), { userGesture: true });
      if (!result || result.ok === false) return { ok: false, reason: result?.reason || 'script_error' };
      return { ok: true, detail: String(result.value ?? '').slice(0, 4000) };
    });
  }

  async formInput(tabId, { ref, text, option, checked, frameId, sessionId }) {
    return this.withSession(tabId, async (target) => {
      if (!ref) return { ok: false, reason: 'missing_ref' };
      const scoped = await this.scopeFor(target, { sessionId, frameId });
      const result = await this.evaluate(scoped.target, buildFormInputScript(ref, text, option, checked), { userGesture: true, contextId: scoped.contextId });
      if (result?.ok) return { ok: true, detail: result.value != null ? `value=${result.value}` : `checked=${result.checked}` };
      return { ok: false, reason: result?.reason || 'not_editable' };
    });
  }

  async readText(tabId, { ref, cursor, maxLength } = {}) {
    return this.withSession(tabId, async (target) => {
      let expression;
      try {
        expression = buildReadTextScript(ref);
      } catch (_) {
        return { ok: false, reason: 'bad_ref' };
      }
      const raw = await this.evaluate(target, expression);
      if (!raw?.ok) return { ok: false, reason: raw?.reason || 'not_found' };
      const sliced = sliceRead(raw.text, { cursor, maxLength });
      if (sliced.invalid) return { ok: false, reason: 'invalid_cursor' };
      if (sliced.stale) {
        return { ok: true, detail: 'stale: the page changed the text already read. Call read again with no cursor.' };
      }
      const tail = sliced.truncated ? `cursor=${sliced.cursor}` : 'end';
      return {
        ok: true,
        detail: `source=${raw.source} offset=${sliced.offset} length=${sliced.length} ${tail}\n${sliced.content}`,
      };
    });
  }

  async waitFor(tabId, { ref, text, url, state, timeoutMs, frameId, sessionId, signal } = {}) {
    if (signal?.aborted) return { ok: false, reason: 'aborted' };
    const timeout = clampInt(timeoutMs, 200, 15000, 5000);
    if (!ref && !String(text || '').trim() && !String(url || '').trim()) {
      return { ok: false, reason: 'bad_wait' };
    }
    return this.withSession(tabId, async (target) => {
      let expression;
      try {
        expression = buildWaitProbeScript({ ref, text, url, state });
      } catch (_) {
        return { ok: false, reason: 'bad_ref' };
      }
      let scoped = { target, contextId: undefined };
      if (ref && (sessionId || frameId)) {
        try {
          scoped = await this.scopeFor(target, { sessionId, frameId });
        } catch (_) {
          return { ok: false, reason: 'not_found' };
        }
      }
      const started = Date.now();
      let onAbort;
      const aborted = new Promise((resolve) => {
        onAbort = () => resolve(null);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      try {
        while (true) {
          if (signal?.aborted) return { ok: false, reason: 'aborted' };
          const probe = await Promise.race([
            this.evaluate(scoped.target, expression, { contextId: scoped.contextId }),
            aborted,
          ]);
          if (signal?.aborted) return { ok: false, reason: 'aborted' };
          if (probe?.matched) return { ok: true, detail: probe.detail || 'matched' };
          const left = timeout - (Date.now() - started);
          if (left <= 0) return { ok: false, reason: 'timeout' };
          let timer;
          await Promise.race([
            new Promise((resolve) => { timer = setTimeout(resolve, Math.min(150, left)); }),
            aborted,
          ]);
          clearTimeout(timer);
        }
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
    });
  }

  async findSearch(tabId) {
    return this.withSession(tabId, async (target) => {
      const result = await this.evaluate(target, buildFindSearchScript());
      if (!result?.ok) return { ok: false, reason: result?.reason || 'search_failed' };
      return { ok: true, detail: formatSearchDetail(result) };
    });
  }

  async listSiteTools(tabId) {
    return this.withSession(tabId, async (target) => {
      const result = await this.evaluate(target, buildSiteToolScript('list', '', {}));
      if (!result?.ok) return { ok: false, reason: result?.reason || 'no_site_tools' };
      return { ok: true, detail: formatToolsDetail(result) };
    });
  }

  async callSiteTool(tabId, { tool, args } = {}) {
    if (!String(tool || '').trim()) return { ok: false, reason: 'missing_tool' };
    return this.withSession(tabId, async (target) => {
      const result = await this.evaluate(target, buildSiteToolScript('call', tool, args));
      if (!result?.ok) return { ok: false, reason: result?.reason || 'tool_not_found' };
      return { ok: true, detail: result.detail || 'called' };
    });
  }

  async find(tabId, { query }) {
    return this.withSession(tabId, async (target) => {
      const result = await this.evaluate(target, buildFindScript(query));
      if (!result?.ok) return { ok: false, reason: result?.reason || 'not_found' };
      const detail = result.ref ? `found ref ${result.ref} "${result.text || ''}"` : `found "${result.text || ''}"`;
      return { ok: true, detail, ref: result.ref };
    });
  }

  async type(tabId, { ref, text, press_enter, frameId, sessionId }) {
    return this.withSession(tabId, async (target) => {
      if (!ref) return { ok: false, reason: 'missing_ref' };
      const scoped = await this.scopeFor(target, { sessionId, frameId });
      const focused = await this.evaluate(scoped.target, buildFocusAndSelectScript(ref), { userGesture: true, contextId: scoped.contextId });
      if (focused && focused.ok === false) return focused;

      try {
        if (text === '') {
          const cleared = await this.evaluate(scoped.target, buildCommitValueScript(ref, ''), { userGesture: true, contextId: scoped.contextId });
          if (!cleared?.ok || cleared.value !== '') return { ok: false, reason: cleared?.reason || 'not_cleared' };
          let current = null;
          try {
            current = await this.evaluate(scoped.target, buildReadValueScript(ref), { contextId: scoped.contextId });
          } catch (_) {
            return { ok: false, reason: 'not_cleared' };
          }
          if (current !== '') return { ok: false, reason: 'not_cleared' };
        } else if (text) {
          await this.sendInputCommand(scoped.target, 'Input.insertText', { text });
          if (this.pendingDialog) {
            return this.dialogOutcome(null);
          }
          let current = '';
          try {
            current = await this.evaluate(scoped.target, buildReadValueScript(ref), { contextId: scoped.contextId });
          } catch (_) {}
          if (typeof current !== 'string' || !current.includes(text)) {
            await this.evaluate(scoped.target, buildCommitValueScript(ref, text), { userGesture: true, contextId: scoped.contextId });
          }
        }

        if (press_enter) {
          await dispatchKeyPress((params) => this.sendInputCommand(scoped.target, 'Input.dispatchKeyEvent', params), 'Enter');
        }
        return { ok: true };
      } catch (err) {
        const outcome = this.dialogOutcome(err);
        if (outcome) return outcome;
        throw err;
      }
    });
  }

  async scroll(tabId, { direction = 'down', amount = 300, ref, frameId, sessionId }) {
    return this.withSession(tabId, async (target) => {
      let deltaX = 0;
      let deltaY = 0;
      const distance = Number(amount) || 300;
      switch (String(direction || 'down').toLowerCase()) {
        case 'up':
          deltaY = -distance;
          break;
        case 'left':
          deltaX = -distance;
          break;
        case 'right':
          deltaX = distance;
          break;
        case 'down':
        default:
          deltaY = distance;
          break;
      }
      if (ref) {
        const scoped = await this.scopeFor(target, { sessionId, frameId });
        return this.evaluate(scoped.target, buildScrollRefScript(ref, deltaX, deltaY), { contextId: scoped.contextId });
      }
      return this.evaluate(target, buildSmartScrollScript(deltaX, deltaY));
    });
  }

  async pressKey(tabId, { key, modifiers }) {
    return this.withSession(tabId, async (target) => {
      try {
        await dispatchKeyPress((params) => this.sendInputCommand(target, 'Input.dispatchKeyEvent', params), key, modifierBits(modifiers));
        return { ok: true };
      } catch (err) {
        const outcome = this.dialogOutcome(err);
        if (outcome) return outcome;
        throw err;
      }
    });
  }

  async hover(tabId, { ref, frameId, sessionId }) {
    return this.withSession(tabId, async (target) => {
      if (!ref) return { ok: false, reason: 'missing_ref' };
      const scoped = await this.scopeFor(target, { sessionId, frameId });
      const hit = await this.evaluate(scoped.target, buildHoverScript(ref), { userGesture: true, contextId: scoped.contextId });
      if (hit?.ok && typeof hit.x === 'number') {
        const offset = !scoped.local && frameId ? await this.frameOffset(target, frameId) : { x: 0, y: 0 };
        try {
          await this.sendInputCommand(scoped.local ? scoped.target : target, 'Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: hit.x + offset.x,
            y: hit.y + offset.y,
          });
        } catch (err) {
          const outcome = this.dialogOutcome(err);
          if (outcome) return outcome;
          throw err;
        }
      }
      return hit?.ok ? hit : { ok: false, reason: hit?.reason || 'not_found' };
    });
  }

  async waitNetworkQuiet(timeoutMs, quietMs) {
    const started = Date.now();
    this.lastNetAt = this.lastNetAt || started;
    while (Date.now() - started < timeoutMs) {
      if (networkIsQuiet({ inflight: this.inflight, lastEventAt: this.lastNetAt, now: Date.now(), quietMs })) {
        return 'quiet';
      }
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    return 'timeout';
  }

  async waitForSettle(tabId, options = {}) {
    if (this.hasBlockingDialog()) return 'dialog';
    const timeoutMs = clampInt(options.timeoutMs, 50, 3000, 3000);
    const quietMs = clampInt(options.quietMs, 20, 1000, 200);
    return this.withSession(tabId, async (target) => {
      if (!this.inflight) this.lastNetAt = Date.now();
      try {
        await this.sendCommand(target, 'Network.enable').catch(() => {});
        await Promise.race([
          Promise.all([
            this.evaluate(target, buildSettleScript(quietMs, timeoutMs)).catch(() => 'skipped'),
            this.waitNetworkQuiet(timeoutMs, quietMs),
          ]),
          new Promise((resolve) => setTimeout(() => resolve('timeout'), timeoutMs)),
        ]);
        return 'quiet';
      } catch (_) {
        return 'skipped';
      }
    });
  }
  hasBlockingDialog() {
    return Boolean(this.pendingDialog);
  }


  async acknowledgeDialog(tabId, accept, promptText) {
    if (!this.session || this.session.tabId !== tabId) {
      return { ok: false, reason: !this.session ? 'no_session' : 'tab_mismatch' };
    }
    const dialog = this.pendingDialog;
    const params = { accept: accept !== false };
    if (dialog?.type === 'prompt' || promptText) params.promptText = String(promptText || '');
    try {
      await this.sendCommand(this.session.target, 'Page.handleJavaScriptDialog', params);
      this.pendingDialog = null;
      this.cachedFingerprint = '';
      this.cachedSnapshot = null;
      return { ok: true, detail: accept === false ? 'dismissed' : 'accepted' };
    } catch (err) {
      return { ok: false, reason: err?.message || 'dialog_failed' };
    }
  }
}
