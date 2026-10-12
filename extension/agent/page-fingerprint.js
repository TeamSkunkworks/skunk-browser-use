export const PAGE_CHANGE_CONTROL_LIMIT = 3000;
export const PAGE_CHANGE_TEXT_SAMPLE = 180;
export const PAGE_CHANGE_LABEL_LIMIT = 40;
export const PAGE_CHANGE_TEXT_LIMIT = 80;

export function hashText(value) {
  const text = String(value ?? '');
  let hash = 5381;
  for (let i = 0; i < text.length; i += 1) {
    hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
  }
  return hash;
}

export function controlKey(control) {
  const item = control || {};
  const shown = item.shown ? 1 : 0;
  const top = Number.isFinite(Number(item.top)) ? Math.round(Number(item.top)) : 0;
  const left = Number.isFinite(Number(item.left)) ? Math.round(Number(item.left)) : 0;
  const label = String(item.label || '').replace(/\s+/g, ' ').slice(0, PAGE_CHANGE_LABEL_LIMIT);
  const text = String(item.text || '').replace(/\s+/g, ' ').slice(0, PAGE_CHANGE_TEXT_LIMIT);
  const value = String(item.value || '');
  return [
    String(item.tag || '').toLowerCase(),
    item.role || '',
    item.href || '',
    item.expanded || '',
    item.disabled ? 1 : 0,
    item.checked ? 1 : 0,
    shown,
    shown ? `${top},${left}` : '',
    label,
    text,
    value,
  ].join('|');
}

export function pageChangeKey(parts) {
  const input = parts || {};
  const controls = Array.isArray(input.controls) ? input.controls : [];
  const limit = Math.min(controls.length, PAGE_CHANGE_CONTROL_LIMIT);
  let hash = 5381;
  for (let i = 0; i < limit; i += 1) {
    const key = `${controlKey(controls[i])};`;
    for (let c = 0; c < key.length; c += 1) {
      hash = ((hash << 5) + hash + key.charCodeAt(c)) | 0;
    }
  }
  const bodyText = String(input.bodyText || '');
  const sample = String(input.textSample || '').slice(0, PAGE_CHANGE_TEXT_SAMPLE);
  const scrollTop = Number.isFinite(Number(input.scrollTop)) ? Math.round(Number(input.scrollTop)) : 0;
  return [
    String(input.url || ''),
    String(input.title || ''),
    scrollTop,
    sample,
    limit,
    bodyText.length,
    hashText(bodyText),
    hash,
  ].join('|');
}

function stateHas(state, name) {
  return String(state || '').split(',').includes(name);
}

function controlFromObservation(el) {
  const item = el || {};
  const rect = item.rect || {};
  const width = Number(rect.width);
  const height = Number(rect.height);
  const inViewport = item.inViewport !== false;
  const shown = inViewport
    && (!Number.isFinite(width) || width >= 1)
    && (!Number.isFinite(height) || height >= 1);
  return {
    tag: String(item.tag || '').toLowerCase(),
    role: item.role || '',
    href: item.href || '',
    expanded: item.expanded || (stateHas(item.state, 'expanded') ? 'true' : ''),
    disabled: Boolean(item.disabled) || stateHas(item.state, 'disabled'),
    checked: Boolean(item.checked) || stateHas(item.state, 'checked'),
    shown,
    top: rect.y != null ? rect.y : rect.top,
    left: rect.x != null ? rect.x : rect.left,
    label: item.ariaLabel || item.placeholder || item.text || item.name || '',
    text: item.text || '',
    value: item.value || '',
  };
}

export function pageSignature(snapshot) {
  const elements = Array.isArray(snapshot?.interactiveElements) ? snapshot.interactiveElements : [];
  const visibleText = String(snapshot?.visibleText || '');
  const overflowNote = String(snapshot?.overflowNote || '');
  return pageChangeKey({
    url: snapshot?.url || '',
    title: snapshot?.title || '',
    scrollTop: snapshot?.scrollTop,
    textSample: visibleText,
    controls: elements.map(controlFromObservation),
    bodyText: overflowNote ? `${visibleText}\n${overflowNote}` : visibleText,
  });
}

export const PAGE_FINGERPRINT_SCRIPT = `(() => {
  const PAGE_CHANGE_CONTROL_LIMIT = ${PAGE_CHANGE_CONTROL_LIMIT};
  const PAGE_CHANGE_TEXT_SAMPLE = ${PAGE_CHANGE_TEXT_SAMPLE};
  const PAGE_CHANGE_LABEL_LIMIT = ${PAGE_CHANGE_LABEL_LIMIT};
  const PAGE_CHANGE_TEXT_LIMIT = ${PAGE_CHANGE_TEXT_LIMIT};
  const hashText = ${hashText.toString()};
  const controlKey = ${controlKey.toString()};
  const pageChangeKey = ${pageChangeKey.toString()};
  const href = String(location.href || '');
  const title = String(document.title || '');
  const scroller = document.scrollingElement;
  const top = scroller ? Math.round(scroller.scrollTop) : 0;
  let sample = '';
  let steps = 0;
  if (document.body && document.createTreeWalker) {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node && sample.length < PAGE_CHANGE_TEXT_SAMPLE && steps < 40) {
      sample += node.nodeValue || '';
      steps += 1;
      node = walker.nextNode();
    }
  }
  const controls = [];
  const nodes = document.querySelectorAll('button,a,input,textarea,select,summary,[role],[tabindex],[onclick],[contenteditable],[data-agy-ref]');
  for (const el of nodes) {
    if (controls.length >= PAGE_CHANGE_CONTROL_LIMIT) break;
    const r = el.getBoundingClientRect();
    const shown = r.width >= 1 && r.height >= 1;
    controls.push({
      tag: String(el.tagName || '').toLowerCase(),
      role: el.getAttribute('role') || '',
      href: el.getAttribute('href') || '',
      expanded: el.getAttribute('aria-expanded') || '',
      disabled: Boolean(el.disabled),
      checked: Boolean(el.checked),
      shown,
      top: r.top,
      left: r.left,
      label: String(el.getAttribute('aria-label') || el.value || el.innerText || el.textContent || ''),
      text: String(el.innerText || el.textContent || ''),
      value: el.value == null ? '' : String(el.value),
    });
  }
  const bodyText = document.body ? String(document.body.textContent || '') : '';
  return pageChangeKey({
    url: href,
    title,
    scrollTop: top,
    textSample: sample,
    controls,
    bodyText,
  });
})()`;
