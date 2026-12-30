import { ancestorClippingHelpersSource, controlCheckedState, controlDisabled, customRolePagePrelude, iconAltTextOf, labelHelpersSource } from './dom-snapshot.js';
import { deepActiveElement } from './dom-traversal.js';
import { interactionScopeSource } from './interaction-scope.js';
import { captchaSignature } from '../captcha/captcha-detection.js';
import { SRCDOC_FRAME_LABEL } from './snapshot-frames.js';

const PAGE_CHANGE_CONTROL_LIMIT = 3000;
const PAGE_CHANGE_TEXT_SAMPLE = 180;
const PAGE_CHANGE_LABEL_LIMIT = 40;
const PAGE_CHANGE_TEXT_LIMIT = 80;

export function hashText(value, hash = 5381) {
  const text = String(value ?? '');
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
    typeof item.checked === 'boolean' ? (item.checked ? 1 : 0) : (item.checked || 0),
    item.pressed === true ? 'true' : item.pressed === false ? 'false' : (item.pressed || ''),
    item.selected ? 1 : 0,
    item.readonly ? 1 : 0,
    item.required ? 1 : 0,
    item.current || '',
    item.invalid || '',
    item.sort || '',
    shown,
    shown ? `${top},${left}` : '',
    label,
    text,
    value,
    JSON.stringify([item.ariaLabel || '', item.options || null, item.optionCount ?? null]),
    item.placeholder || '',
    item.alt || '',
    item.iconAlt || '',
    item.title || '',
  ].join('|');
}

export function pageChangeKey(parts) {
  const input = parts || {};
  const controls = Array.isArray(input.controls) ? input.controls : [];
  const limit = Math.min(controls.length, PAGE_CHANGE_CONTROL_LIMIT);
  let hash = 5381;
  for (let i = 0; i < limit; i += 1) {
    hash = hashText(`${controlKey(controls[i])};`, hash);
  }
  const bodyText = String(input.bodyText || '');
  const visibleText = String(input.visibleText || '');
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
    hashText(visibleText),
    hash,
    ...(input.thSortStates ? [hashText(String(input.thSortStates))] : []),
    ...(input.captchaState ? [hashText(String(input.captchaState))] : []),
  ].join('|');
}

function stateHas(state, name) {
  return String(state || '').split(',').includes(name);
}

function stateValue(state, name) {
  const prefix = `${name}=`;
  for (const part of String(state || '').split(',')) {
    if (part === name) return 'true';
    if (part.startsWith(prefix)) return part.slice(prefix.length);
  }
  return '';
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
    expanded: item.expanded || (stateHas(item.state, 'expanded') ? 'true' : stateHas(item.state, 'collapsed') ? 'false' : ''),
    disabled: Boolean(item.disabled) || stateHas(item.state, 'disabled'),
    checked: stateHas(item.state, 'mixed') ? 'mixed' : Boolean(item.checked) || stateHas(item.state, 'checked'),
    pressed: stateValue(item.state, 'pressed'),
    selected: stateHas(item.state, 'selected'),
    readonly: stateHas(item.state, 'readonly'),
    required: stateHas(item.state, 'required'),
    current: stateValue(item.state, 'current'),
    invalid: stateValue(item.state, 'invalid'),
    sort: stateValue(item.state, 'sort'),
    shown,
    top: rect.y != null ? rect.y : rect.top,
    left: rect.x != null ? rect.x : rect.left,
    label: item.placeholder || item.text || item.name || '',
    ariaLabel: item.ariaLabel || '',
    options: item.options,
    optionCount: item.optionCount,
    text: item.text || '',
    value: item.value || '',
    placeholder: item.placeholder || '',
    alt: item.alt || '',
    iconAlt: item.iconAlt || '',
    title: item.title || '',
  };
}

const CLOCK_TOKEN = /(?:(?:오전|오후)\s*)?\b\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:[ap]m|오전|오후))?(?![A-Za-z0-9])/gi;
const KOREAN_CLOCK_TOKEN = /(?:(?:오전|오후)\s*)?\b\d{1,2}\s*시(?![가-힣])(?:\s*\d{1,2}\s*분(?:\s*\d{1,2}\s*초)?)?/g;
const MERIDIEM_HOUR = /\b\d{1,2}\s*[ap]m\b/gi;
const CURRENCY_AMOUNT = '(?:\\d{1,3}(?:[.,]\\d{3})+|\\d+)(?:[.,]\\d+)?';
const CURRENCY_PREFIX = new RegExp(`(?:US\\$|[$€£¥₩￦]|\\b(?:USD|EUR|GBP|JPY|KRW|CNY)(?=\\s*\\d))\\s*${CURRENCY_AMOUNT}`, 'gi');
const CURRENCY_SUFFIX = new RegExp(`${CURRENCY_AMOUNT}\\s*(?:[$€£¥₩￦]|\\b(?:USD|EUR|GBP|JPY|KRW|CNY)\\b|원|달러|엔|유로)(?![가-힣A-Za-z])`, 'gi');
const NUMBER_TOKEN = /[+-]?\d+(?:[.,]\d+)*%?/g;
const PLURAL_TIME_UNIT = /(#\s*(?:second|minute|hour|day|week|month|year|sec|min|hr))s\b/gi;

function normalizeVolatileText(value) {
  return String(value ?? '')
    .replace(CLOCK_TOKEN, '#')
    .replace(KOREAN_CLOCK_TOKEN, '#')
    .replace(MERIDIEM_HOUR, '#')
    .replace(CURRENCY_PREFIX, '#')
    .replace(CURRENCY_SUFFIX, '#')
    .replace(NUMBER_TOKEN, '#')
    .replace(PLURAL_TIME_UNIT, '$1');
}

export function pageSignature(snapshot, { normalizeVolatile = false } = {}) {
  const elements = Array.isArray(snapshot?.interactiveElements) ? snapshot.interactiveElements : [];
  const rawVisibleText = String(snapshot?.visibleText || '');
  const rawOverflowNote = String(snapshot?.overflowNote || '');
  const visibleText = normalizeVolatile ? normalizeVolatileText(rawVisibleText) : rawVisibleText;
  const overflowNote = normalizeVolatile ? normalizeVolatileText(rawOverflowNote) : rawOverflowNote;
  return pageChangeKey({
    url: snapshot?.url || '',
    title: snapshot?.title || '',
    scrollTop: snapshot?.scrollTop,
    textSample: visibleText,
    controls: elements.map(controlFromObservation),
    bodyText: overflowNote ? `${visibleText}\n${overflowNote}` : visibleText,
    thSortStates: snapshot?.thSortStates || '',
    captchaState: captchaSignature(snapshot?.captchas),
  });
}

export function stallSignature(snapshot) {
  return pageSignature(snapshot, { normalizeVolatile: true });
}

const PAGE_FRAME_DEPTH_LIMIT = 4;
const PAGE_FRAME_LIMIT = 16;

export function getPageFingerprintScript({ externalFrames = false } = {}) {
  return `(() => {
  const externalFrames = ${JSON.stringify(externalFrames)};
  const PAGE_CHANGE_CONTROL_LIMIT = ${PAGE_CHANGE_CONTROL_LIMIT};
  const PAGE_CHANGE_TEXT_SAMPLE = ${PAGE_CHANGE_TEXT_SAMPLE};
  const PAGE_CHANGE_LABEL_LIMIT = ${PAGE_CHANGE_LABEL_LIMIT};
  const PAGE_CHANGE_TEXT_LIMIT = ${PAGE_CHANGE_TEXT_LIMIT};
  const PAGE_FRAME_DEPTH_LIMIT = ${PAGE_FRAME_DEPTH_LIMIT};
  const PAGE_FRAME_LIMIT = ${PAGE_FRAME_LIMIT};
  const hashText = ${hashText.toString()};
  const controlKey = ${controlKey.toString()};
  const pageChangeKey = ${pageChangeKey.toString()};
  const controlDisabled = ${controlDisabled.toString()};
  const controlCheckedState = ${controlCheckedState.toString()};
  ${labelHelpersSource()}
  const iconAltTextOf = ${iconAltTextOf.toString()};
  ${ancestorClippingHelpersSource()}
  const styles = new WeakMap();
  const styleOf = (el) => {
    if (!styles.has(el)) styles.set(el, el.ownerDocument.defaultView.getComputedStyle(el));
    return styles.get(el);
  };
  const { registerCollapsedPanels, ancestorClipOf, clipBoxOf, intersectClips } = createAncestorClipping(styleOf);
  function clippingKey(el, frame = false) {
    const ancestor = ancestorClipOf(el);
    const clip = frame ? intersectClips(ancestor, clipBoxOf(el, true, true)) : ancestor;
    return JSON.stringify([clip.left, clip.right, clip.top, clip.bottom, clip.collapsed]);
  }
  const blockedBy = (${interactionScopeSource()})();
  const CONTROL_SELECTOR = 'button,a,input,textarea,select,summary,th[aria-sort],[role],[tabindex],[onclick],[contenteditable],[data-agy-ref]'
    + (externalFrames ? ',meter,progress' : '');
  function fingerprintControlValue(el) {
    if (String(el.tagName || '').toUpperCase() === 'SELECT' && el.multiple && el.selectedOptions) {
      return JSON.stringify(Array.from(el.selectedOptions, (option) => option.value == null ? '' : String(option.value)));
    }
    return el.value == null ? '' : String(el.value);
  }
  ${customRolePagePrelude()}
  ${deepActiveElement}
  let framesLeft = PAGE_FRAME_LIMIT;
  let unreadableFrame = false;
  let controlsTruncated = false;
  let needsExternalFrames = false;
  const externalFrameUrls = [];
  let roleCandidateCount = 0;
  const identityKey = Symbol.for('agy.snapshotFingerprintIdentity');
  const identities = externalFrames
    ? (window[identityKey] ??= { ids: new WeakMap(), lastId: 0 })
    : null;
  function identity(node) {
    if (!node) return 0;
    let id = identities.ids.get(node);
    if (id === undefined) {
      id = ++identities.lastId;
      identities.ids.set(node, id);
    }
    return id;
  }
  function documentKey(doc, href, depth) {
    const scroller = doc.scrollingElement;
    let sample = '';
    let steps = 0;
    if (doc.body && doc.createTreeWalker) {
      const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node && sample.length < PAGE_CHANGE_TEXT_SAMPLE && steps < 40) {
        sample += node.nodeValue || '';
        steps += 1;
        node = walker.nextNode();
      }
    }
    const controls = [];
    let clipHash = 5381;
    let cacheKey = '';
    if (identities) {
      cacheKey = JSON.stringify([identity(doc), doc.defaultView?.performance?.timeOrigin, identity(deepActiveElement(doc))]);
    }
    const roots = [doc];
    const shadowTexts = [];
    let undefinedCustomElements = 0;
    for (let i = 0; i < roots.length; i += 1) {
      for (const host of roots[i].querySelectorAll('*')) {
        const state = customElementState(host);
        if (state === 'defined') roleCandidateCount += 1;
        else if (state === 'undefined') undefinedCustomElements += 1;
        if (host.shadowRoot) {
          roots.push(host.shadowRoot);
          shadowTexts.push(String(host.shadowRoot.textContent || ''));
        }
      }
    }
    const nodes = [];
    for (const root of roots) {
      registerCollapsedPanels(root);
      for (const el of root.querySelectorAll(CONTROL_SELECTOR)) {
        if (nodes.length >= PAGE_CHANGE_CONTROL_LIMIT) {
          controlsTruncated = true;
          break;
        }
        nodes.push(el);
      }
    }
    for (const el of nodes) {
      const r = el.getBoundingClientRect();
      const clipKey = [clippingKey(el), el.getAttribute('type'), el.getAttribute('formaction'), domMethod(el.form, 'getAttribute')?.call(el.form, 'action'), el.baseURI, el.form?.baseURI];
      if (identities) {
        clipKey.push(identity(el), el.getAttribute('aria-valuetext'), el.getAttribute('aria-valuenow'),
          el.getAttribute('aria-valuemin'), el.getAttribute('aria-valuemax'), el.min, el.max);
      }
      clipHash = hashText(JSON.stringify(clipKey), clipHash);
      clipHash = hashText(';', clipHash);
      const shown = r.width >= 1 && r.height >= 1 && !blockedBy(el);
      const tag = String(el.tagName || '').toLowerCase();
      const ariaLabel = el.getAttribute('aria-label') || '';
      const pressed = el.getAttribute('aria-pressed');
      controls.push({
        tag,
        role: el.getAttribute('role') || '',
        href: el.getAttribute('href') || '',
        expanded: el.getAttribute('aria-expanded') || '',
        disabled: controlDisabled(el),
        checked: controlCheckedState(el),
        pressed: ['true', 'false', 'mixed'].includes(pressed) ? pressed : '',
        selected: Boolean(el.selected) || el.getAttribute('aria-selected') === 'true',
        readonly: Boolean(el.readOnly) || el.getAttribute('aria-readonly') === 'true',
        required: Boolean(el.required) || el.getAttribute('aria-required') === 'true',
        current: el.getAttribute('aria-current') || '',
        invalid: el.getAttribute('aria-invalid') || '',
        sort: el.getAttribute('aria-sort') || '',
        shown,
        top: r.top,
        left: r.left,
        ariaLabel: el.getAttribute('aria-labelledby') ? accessibleName(el, ariaLabel, true) || ariaLabel : ariaLabel,
        value: fingerprintControlValue(el),
        options: tag === 'select' && el.options
          ? Array.from(el.options, (option) => [option.label || option.text || option.value || '', option.selected])
          : undefined,
        placeholder: el.getAttribute('placeholder') || '',
        alt: el.getAttribute('alt') || '',
        iconAlt: iconAltTextOf(el, ancestorClipOf),
        title: el.getAttribute('title') || '',
      });
    }
    const key = pageChangeKey({
      url: href,
      title: String(doc.title || ''),
      scrollTop: scroller ? Math.round(scroller.scrollTop) : 0,
      textSample: sample,
      controls,
      bodyText: (doc.body ? String(doc.body.textContent || '') : '') + shadowTexts.join(' '),
      visibleText: (doc.body ? String(doc.body.innerText || '') : '') + shadowTexts.join(' '),
    }) + '|' + clipHash;
    const frameKeys = [];
    for (const root of roots) {
      for (const frame of root.querySelectorAll('iframe, frame')) {
        if (!isFrameElement(frame)) continue;
        const r = frame.getBoundingClientRect();
        const shown = r.width >= 1 && r.height >= 1;
        const frameClip = clippingKey(frame, true);
        const inner = framesLeft > 0 && depth < PAGE_FRAME_DEPTH_LIMIT ? frameDocument(frame) : null;
        if (!inner) {
          if (externalFrames && framesLeft > 0 && depth < PAGE_FRAME_DEPTH_LIMIT) {
            framesLeft -= 1;
            needsExternalFrames = true;
            const frameUrl = frame.hasAttribute && frame.hasAttribute('srcdoc') ? ${JSON.stringify(SRCDOC_FRAME_LABEL)} : (frame.src || '');
            externalFrameUrls.push(frameUrl);
            frameKeys.push(JSON.stringify(['external', frameUrl, Math.round(r.top), Math.round(r.left), Math.round(r.width), Math.round(r.height), frameClip]));
          } else if (shown || externalFrames) unreadableFrame = true;
          continue;
        }
        framesLeft -= 1;
        frameKeys.push(\`[\${shown ? 1 : 0},\${Math.round(r.top)},\${Math.round(r.left)},\${frameClip}]\${documentKey(inner, String(inner.URL || ''), depth + 1)}\`);
      }
    }
    const baseKey = \`\${key}|u\${undefinedCustomElements}|\${cacheKey}\`;
    return frameKeys.length ? \`\${baseKey}{\${frameKeys.join('}{')}}\` : baseKey;
  }
  const key = documentKey(document, String(location.href || ''), 0);
  const fingerprint = unreadableFrame || (externalFrames && controlsTruncated) ? '' : \`\${document.visibilityState}|\${key}\`;
  return externalFrames ? { fingerprint, needsExternalFrames, roleCandidateCount, url: String(location.href || ''), externalFrameUrls } : fingerprint;
})()`;
}

export const PAGE_FINGERPRINT_SCRIPT = getPageFingerprintScript();
