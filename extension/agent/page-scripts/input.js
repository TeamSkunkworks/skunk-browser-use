import { controlDisabled, labelHelpersSource, SECRET_INPUT_ATTRIBUTE, secretFieldIdentity } from '../snapshot/dom-snapshot.js';
import { createInteractionScope } from '../snapshot/interaction-scope.js';
import { findRefSource, findUncoveredPointSource, frameOffsetSource, highlightSource, hitTestSource, sanitizeRef } from './shared.js';
export function buildFocusAndSelectScript(ref, append = false, preTypeToken = '') {
  const cleanRef = sanitizeRef(ref);
  const preTypeTokenJson = JSON.stringify(preTypeToken || '');
  return `(() => {
    ${findRefSource(cleanRef)}
    ${highlightSource('#6366f1', '0 0 10px rgba(99, 102, 241, 0.6)', 700)}
    ${secretFieldIdentity.toString()}
    ${controlDisabled.toString()}
    const el = findRef();
    if (!el) return { ok: false, reason: 'not_found' };
    if (el.readOnly || el.getAttribute?.('aria-readonly') === 'true' || controlDisabled(el)) return { ok: false, reason: 'not_editable' };
    const createInteractionScope = ${createInteractionScope.toString()};
    let blocked = createInteractionScope()(el);
    if (blocked) return { ok: false, reason: 'interaction_blocked', detail: blocked };
    highlight(el);
    ignoreError(() => { el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); });
    el.focus();
    blocked = createInteractionScope()(el);
    if (blocked) return { ok: false, reason: 'interaction_blocked', detail: blocked };
    if (el.readOnly || el.getAttribute?.('aria-readonly') === 'true' || controlDisabled(el)) return { ok: false, reason: 'not_editable' };
    if (el.getRootNode().activeElement !== el) return { ok: false, reason: 'not_focusable' };
    const previousValue = 'value' in el ? String(el.value || '') : (el.textContent || '');
    const previousEditorText = ${append === true} && el.isContentEditable ? el.innerText : undefined;
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      if (${append === true}) ignoreError(() => el.setSelectionRange(previousValue.length, previousValue.length));
      else if (typeof el.select === 'function') el.select();
    } else if (el.isContentEditable) {
      const r = el.ownerDocument.createRange();
      r.selectNodeContents(el);
      const s = el.ownerDocument.defaultView.getSelection();
      if (s) {
        s.removeAllRanges();
        s.addRange(r);
        if (${append === true}) s.collapseToEnd();
      }
    }
    const preTypeToken = ${preTypeTokenJson};
    if (preTypeToken) {
      const storeKey = Symbol.for('agy.preTypeEditables');
      const store = globalThis[storeKey] || (globalThis[storeKey] = new Map());
      if (store.size > 16) store.clear();
      const existing = new WeakSet();
      const recordExisting = (root) => {
        if (!root || typeof root.querySelectorAll !== 'function') return;
        for (const node of root.querySelectorAll(el.tagName)) existing.add(node);
        for (const node of root.querySelectorAll('*')) {
          if (node.shadowRoot) recordExisting(node.shadowRoot);
        }
        for (const frame of root.querySelectorAll('iframe, frame')) {
          ignoreError(() => frame.contentDocument && recordExisting(frame.contentDocument), null);
        }
      };
      recordExisting(document);
      store.set(preTypeToken, existing);
    }
    return { ok: true, previousValue, previousEditorText, tagName: el.tagName, inputType: el.tagName === 'INPUT' ? String(el.type || '').toLowerCase() : '', secretMarker: el.getAttribute(${JSON.stringify(SECRET_INPUT_ATTRIBUTE)}), secretIdentity: secretFieldIdentity(el), directValue: el.tagName === 'INPUT' && ['date', 'datetime-local', 'month', 'week', 'time', 'color', 'range'].includes(el.type), richText: el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA' && !!el.isContentEditable };
  })()`;
}

export function buildInputFocusCheckScript(ref, returnElement = false) {
  return `(() => {
    ${findRefSource(sanitizeRef(ref))}
    const el = findRef();
    const changed = { ok: false, reason: 'input_focus_changed' };
    if (!el) return changed;
    ${returnElement ? 'let visibleFocus = el;' : ''}
    let node = el;
    while (node) {
      const root = node.getRootNode();
      if (root.activeElement !== node) return changed;
      const view = root.defaultView;
      if (view && view.parent !== view) {
        node = view.frameElement;
        if (!node) return ${returnElement ? 'visibleFocus' : '{ ok: false, checkFrameFocus: true }'};
      } else {
        node = root.host;
        ${returnElement ? "if (root.mode === 'closed' && node?.ownerDocument === el.ownerDocument) visibleFocus = node;" : ''}
      }
    }
    return { ok: true };
  })()`;
}

export function normalizeInputTextForTag(tagName, text) {
  if (tagName === 'INPUT') return text.replace(/(?:\r\n|\r|\n)+$/, '').replace(/\r\n|\r|\n/g, ' ');
  if (tagName === 'TEXTAREA') return text.replace(/\r\n|\r/g, '\n');
  return text;
}

function expectedStoredValueSource() {
  return `${normalizeInputTextForTag.toString()}
    function normalizeInputText(el, text) {
      return normalizeInputTextForTag(el.tagName, text);
    }
    function clipInputText(el, text) {
      const normalized = normalizeInputText(el, text);
      return el.maxLength >= 0 ? clipText(normalized, el.maxLength) : normalized;
    }
    function expectedStoredValue(el, text, typed = false) {
      if (!(el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') || el.type === 'file') return text;
      const clipped = typed ? clipInputText(el, text) : (el.maxLength >= 0 ? clipText(text, el.maxLength) : text);
      const probe = document.createElement(el.tagName.toLowerCase());
      if (el.tagName === 'INPUT') {
        probe.type = el.type;
        for (const name of ['min', 'max', 'step', 'multiple']) {
          if (el.hasAttribute(name)) probe.setAttribute(name, el.getAttribute(name));
        }
      }
      probe.value = clipped;
      return probe.value === '' && clipped !== '' ? null : probe.value;
    }
    function matchesStoredValue(el, text, value, typed = false) {
      const expected = expectedStoredValue(el, text, typed);
      return expected !== null && (value === expected || (typed && value === clipInputText(el, text)));
    }`;
}

function shownValueSource(secretInput) {
  return `${labelHelpersSource()}
    function shownValue(el, value) {
      if (${Boolean(secretInput)}) return value ? '(filled, ' + value.length + ' chars)' : '';
      const flags = sensitiveValueFlags(el, accessibleName(el, el.getAttribute('aria-label') || ''));
      return isSensitiveValue(flags) ? maskSensitiveText(value) : value;
    }`;
}

function setTextValueSource(secretMarker) {
  return `${shownValueSource(secretMarker)}
    ${expectedStoredValueSource()}
    ${controlDisabled.toString()}
    function setElementTextValue(el, text) {
      if (el.readOnly || el.getAttribute?.('aria-readonly') === 'true' || controlDisabled(el)) return false;
      if (!el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, composed: true, cancelable: true, data: text, inputType: text ? 'insertText' : 'deleteContentBackward' }))) return false;
      if (el.readOnly || el.getAttribute?.('aria-readonly') === 'true' || controlDisabled(el)) return false;
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
        text = el.maxLength >= 0 ? clipText(text, el.maxLength) : text;
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const desc = Object.getOwnPropertyDescriptor(proto, 'value');
        if (desc && desc.set) desc.set.call(el, text);
        else el.value = text;
      } else if (el.isContentEditable) {
        el.textContent = text;
      } else {
        return false;
      }
      if (secretMarker) {
        el.setAttribute(SECRET_INPUT_ATTRIBUTE, secretMarker);
        writtenValue = readValue();
      }
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: text, inputType: 'insertText' }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }
  `;
}

export function buildCommitValueScript(ref, text, secretMarker = '') {
  const cleanRef = sanitizeRef(ref);
  const textJson = JSON.stringify(text ?? '');
  return `(async () => {
    ${findRefSource(cleanRef)}
    ${setTextValueSource(secretMarker)}
    const el = findRef();
    if (!el) return { ok: false, reason: 'not_found' };
    const text = ${textJson};
    const secretMarker = ${JSON.stringify(secretMarker)};
    let writtenValue;
    const readValue = () => ('value' in el ? el.value : (el.textContent || ''));
    const secretResult = (value) => writtenValue === undefined ? {} : { storedSecretValues: [writtenValue, value], secretIdentity: secretFieldIdentity(el) };
    const rejected = () => {
      const value = readValue();
      return { ok: false, reason: 'value_rejected', value: shownValue(el, value), ...secretResult(value) };
    };
    if (expectedStoredValue(el, text) === null) return rejected();
    if (!setElementTextValue(el, text)) {
      return { ok: false, reason: 'not_editable' };
    }
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 200);
      requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); resolve(); }));
    });
    const value = readValue();
    if (!matchesStoredValue(el, text, value)) return rejected();
    return { ok: true, value: ${secretMarker ? 'shownValue(el, value)' : 'value'}, ...secretResult(value) };
  })()`;
}

export function buildFormInputScript(ref, text, option, checked) {
  const cleanRef = sanitizeRef(ref);
  const textJson = JSON.stringify(text ?? '');
  const optionJson = JSON.stringify(option ?? null);
  const checkedJson = typeof checked === 'boolean' ? String(checked) : 'null';
  return `(() => {
    ${findRefSource(cleanRef)}
    ${labelHelpersSource()}
    ${controlDisabled.toString()}
    ${frameOffsetSource()}
    ${hitTestSource()}
    ${findUncoveredPointSource()}
    const el = findRef();
    if (!el) return { ok: false, reason: 'not_found' };
    const formToggleDoc = el.ownerDocument || document;
    let formToggleFrames = null;
    function formToggleAncestorsClear(x, y) {
      if (!formToggleFrames) formToggleFrames = ignoreError(() => frameOffsetOf(formToggleDoc).frames, []);
      let px = x;
      let py = y;
      for (const step of formToggleFrames) {
        px = step.x + px * step.scaleX;
        py = step.y + py * step.scaleY;
        const stepView = step.doc && step.doc.defaultView;
        if (stepView && typeof stepView.innerWidth === 'number' && typeof stepView.innerHeight === 'number' && (px < 0 || py < 0 || px >= stepView.innerWidth || py >= stepView.innerHeight)) return false;
        if (step.doc && typeof step.doc.elementFromPoint === 'function' && !hitOwns(deepFromPoint(step.doc, px, py), step.frame)) return false;
      }
      return true;
    }
    function formToggleLabelHit(x, y, label) {
      const hit = deepFromPoint(formToggleDoc, x, y);
      if (!hitOwns(hit, label)) return false;
      for (let node = hit; node && node !== label; node = node.assignedSlot || node.parentElement || node.getRootNode?.()?.host) {
        if (node === el) break;
        let interactive = false;
        try { interactive = Boolean(node.matches?.('a[href], area[href], audio[controls], button, details, embed, iframe, img[usemap], input, label, object[usemap], select, summary, textarea, video[controls]')); } catch { interactive = false; }
        if (interactive) return false;
      }
      return true;
    }
    function formToggleRectOf(node) {
      let rect;
      try { rect = node.getBoundingClientRect(); } catch { return null; }
      if (!rect) return null;
      const left = typeof rect.left === 'number' ? rect.left : rect.x;
      const top = typeof rect.top === 'number' ? rect.top : rect.y;
      const right = typeof rect.right === 'number' ? rect.right : (typeof rect.width === 'number' && typeof left === 'number' ? left + rect.width : undefined);
      const bottom = typeof rect.bottom === 'number' ? rect.bottom : (typeof rect.height === 'number' && typeof top === 'number' ? top + rect.height : undefined);
      if (typeof left !== 'number' || typeof top !== 'number' || typeof right !== 'number' || typeof bottom !== 'number') return null;
      return { left, top, right, bottom };
    }
    function formToggleBoxOperable(rect, testAt) {
      const box = {
        x: rect.left,
        y: rect.top,
        width: rect.right - rect.left,
        height: rect.bottom - rect.top,
      };
      const result = findUncoveredPoint(
        box,
        null,
        false,
        (pt) => ({
          ok: testAt(pt.x, pt.y) && formToggleAncestorsClear(pt.x, pt.y),
          outOfView: false,
        }),
        formToggleDoc.defaultView
      );
      return Boolean(result.point);
    }
    function formToggleOperable() {
      if (formToggleDoc.visibilityState === 'hidden') return true;
      if (typeof formToggleDoc.elementFromPoint !== 'function' || typeof el.getBoundingClientRect !== 'function') return true;
      const rect = formToggleRectOf(el);
      if (!rect) return true;
      if (formToggleBoxOperable(rect, (x, y) => hitOwns(deepFromPoint(formToggleDoc, x, y), el))) return true;
      const labels = [];
      try { for (const label of Array.from(el.labels || [])) { if (label && !labels.includes(label)) labels.push(label); } } catch { labels.length = 0; }
      try {
        const wrapped = typeof el.closest === 'function' ? el.closest('label') : null;
        if (wrapped && !labels.includes(wrapped)) labels.push(wrapped);
      } catch {}
      for (const label of labels) {
        if (!label || typeof label.getBoundingClientRect !== 'function') continue;
        const box = formToggleRectOf(label);
        if (!box) continue;
        if (formToggleBoxOperable(box, (x, y) => formToggleLabelHit(x, y, label))) return true;
      }
      return false;
    }
    const createInteractionScope = ${createInteractionScope.toString()};
    let blocked = createInteractionScope()(el);
    if (blocked) return { ok: false, reason: 'interaction_blocked', detail: blocked };
    const text = ${textJson};
    const option = ${optionJson};
    const checked = ${checkedJson};
    if (controlDisabled(el)) return { ok: false, reason: 'not_editable' };
    ignoreError(() => { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); });
    ignoreError(() => el.focus());
    blocked = createInteractionScope()(el);
    if (blocked) return { ok: false, reason: 'interaction_blocked', detail: blocked };
    const nextFrame = () => new Promise((resolve) => {
      const timer = setTimeout(resolve, 100);
      requestAnimationFrame(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (type === 'checkbox' || type === 'radio') {
      if (controlDisabled(el)) return { ok: false, reason: 'not_editable' };
      if (typeof checked !== 'boolean') return { ok: false, reason: 'needs_checked' };
      const checkToggle = () => {
        const current = findRef();
        if (!current || current.tagName !== el.tagName || (current.getAttribute('type') || '').toLowerCase() !== type || current.checked !== checked) {
          return { ok: false, reason: 'not_applied' };
        }
        return { ok: true, checked };
      };
      if (el.checked === checked) return checkToggle();
      if (!formToggleOperable()) return { ok: false, reason: 'covered' };
      el.click();
      return nextFrame().then(nextFrame).then(checkToggle);
    }
    if (el.tagName === 'SELECT') {
      if (controlDisabled(el)) return { ok: false, reason: 'not_editable' };
      const wants = Array.isArray(option) ? option : [String(option ?? text ?? '')];
      if (!wants.every((item) => typeof item === 'string')) return { ok: false, reason: 'invalid_option' };
      if (!el.multiple && wants.length !== 1) return { ok: false, reason: 'needs_multiple' };
      const opts = Array.from(el.options || []);
      const optionDisabled = (item) => item.disabled || Boolean(item.closest('optgroup')?.disabled);
      const displayedLabel = (item) => item.label || item.text;
      let fieldSensitive;
      const optionFieldSensitive = () => {
        if (fieldSensitive === undefined) {
          const flags = sensitiveValueFlags(el, accessibleName(el, el.getAttribute('aria-label') || ''));
          fieldSensitive = isSensitiveValue(flags) || hasInheritedSensitiveAncestor(el);
        }
        return fieldSensitive;
      };
      const maskedOptionPart = (raw, asLabel) => {
        const text = collapseObservationLineBreaks(asText(String(raw ?? '')));
        if (!text) return '';
        if (optionFieldSensitive()) return maskSensitiveText(text);
        return asLabel ? maskSelectOptionLabel(text) : maskSelectValue(text);
      };
      const optionCandidate = (item) => ({
        label: maskedOptionPart(displayedLabel(item), true),
        value: maskedOptionPart(item.value, false),
      });
      const reportedInput = (raw) => (optionFieldSensitive() ? maskedOptionPart(raw, false) : raw);
      const selected = new Set();
      for (const want of wants) {
        const valueMatches = opts.filter((item) => item.value === want);
        const labelMatches = opts.filter((item) => displayedLabel(item) === want);
        const matching = valueMatches.length
          ? valueMatches
          : labelMatches.length
            ? labelMatches
            : opts.filter((item) => item.text === want);
        if (!matching.length) {
          const query = want.trim().toLowerCase();
          const ranked = opts.map((item, index) => {
            const terms = [item.label, item.text, item.value].map((part) => String(part || '').toLowerCase());
            const rank = query && terms.some((part) => part.includes(query)) ? 0
              : query && terms.some((part) => part.startsWith(query[0])) ? 1 : 2;
            return { item, index, rank };
          }).filter(({ item, rank }) => rank < 2 && !optionDisabled(item)).sort((a, b) => a.rank - b.rank || a.index - b.index);
          return { ok: false, reason: 'option_not_found', detail: {
            input: reportedInput(want),
            candidates: ranked.slice(0, 8).map(({ item }) => optionCandidate(item)),
          } };
        }
        const enabled = matching.filter((item) => !optionDisabled(item));
        if (!enabled.length) {
          return { ok: false, reason: 'option_disabled', detail: { input: reportedInput(want), value: maskedOptionPart(matching[0].value, false) } };
        }
        if (enabled.length > 1) {
          return { ok: false, reason: 'option_ambiguous', detail: {
            input: reportedInput(want),
            candidates: enabled.slice(0, 8).map(optionCandidate),
          } };
        }
        selected.add(enabled[0]);
      }
      if (el.multiple) {
        for (const item of opts) item.selected = selected.has(item);
      } else {
        selected.values().next().value.selected = true;
      }
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      const selectedItems = Array.from(selected);
      return nextFrame().then(nextFrame).then(() => {
        if (el.isConnected === false) return { ok: false, reason: 'not_applied' };
        const current = el.selectedOptions
          ? Array.from(el.selectedOptions)
          : Array.from(el.options || []).filter((item) => item.selected);
        const applied = current.length === selected.size && (
          selectedItems.every((item) => item.isConnected !== false)
            ? current.every((item) => selected.has(item))
            : selectedItems.every((item) => current.some((cur) => cur.value === item.value && (cur.label === item.label || cur.text === item.text)))
        );
        if (!applied) return { ok: false, reason: 'not_applied' };
        return el.multiple
          ? { ok: true, detail: 'values=' + JSON.stringify(current.map((item) => maskedOptionPart(item.value, false))) }
          : { ok: true, value: maskedOptionPart(el.value, false) };
      });
    }
    if (el.isContentEditable || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      if (el.readOnly || el.getAttribute?.('aria-readonly') === 'true' || controlDisabled(el)) return { ok: false, reason: 'not_editable' };
      return { ok: true, editable: true };
    }
    return { ok: false, reason: 'not_editable' };
  })()`;
}

function clearSecretMarker(el) {
  const marker = el.getAttribute(SECRET_INPUT_ATTRIBUTE);
  if (marker !== null) el.removeAttribute(SECRET_INPUT_ATTRIBUTE);
  return marker;
}

export function buildReadValueScript(ref, clearSecretOnEmpty = false) {
  const cleanRef = sanitizeRef(ref);
  return `(() => {
    ${findRefSource(cleanRef)}
    const el = findRef();
    if (!el) return null;
    const value = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' ? el.value || '' : el.textContent || '';
    ${clearSecretOnEmpty ? `
    const SECRET_INPUT_ATTRIBUTE = ${JSON.stringify(SECRET_INPUT_ATTRIBUTE)};
    ${clearSecretMarker.toString()}
    return { value, clearedMarker: value === '' ? clearSecretMarker(el) : null };
    ` : 'return value;'}
  })()`;
}

export function buildSettledReadValueScript(ref) {
  const cleanRef = sanitizeRef(ref);
  return `(async () => {
    ${findRefSource(cleanRef)}
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 200);
      requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); resolve(); }));
    });
    const el = findRef();
    if (!el) return null;
    if ('value' in el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) return el.value || '';
    return el.textContent || '';
  })()`;
}

export function buildTypedTextCheckScript(ref, text, previousValue, typed = true, secretInput = false, replacePlain = false, secretMarker = '', expectedIdentity = null, expectedTag = '', preTypeToken = '') {
  const cleanRef = sanitizeRef(ref);
  const textJson = JSON.stringify(text ?? '');
  const previousJson = JSON.stringify(previousValue ?? '');
  const typedJson = typed ? 'true' : 'false';
  const expectedIdentityJson = JSON.stringify(expectedIdentity || null);
  const expectedTagJson = JSON.stringify(expectedTag || '');
  const preTypeTokenJson = JSON.stringify(preTypeToken || '');
  return `(() => {
    ${findRefSource(cleanRef)}
    ${shownValueSource(secretInput)}
    ${expectedStoredValueSource()}
    ${clearSecretMarker.toString()}
    function deepActiveElement(doc) {
      let active = doc?.activeElement || null;
      while (active) {
        if (active.shadowRoot?.activeElement) {
          active = active.shadowRoot.activeElement;
          continue;
        }
        if ((active.tagName === 'IFRAME' || active.tagName === 'FRAME') && active.contentDocument) {
          const inner = ignoreError(() => deepActiveElement(active.contentDocument), null);
          if (inner) return inner;
        }
        break;
      }
      return active;
    }
    const text = ${textJson};
    const typed = ${typedJson};
    const expectedIdentity = ${expectedIdentityJson};
    const expectedTag = ${expectedTagJson};
    const preTypeToken = ${preTypeTokenJson};
    const preTypeStore = preTypeToken ? globalThis[Symbol.for('agy.preTypeEditables')] : null;
    const preTypeNodes = preTypeStore ? (preTypeStore.get(preTypeToken) || null) : null;
    if (preTypeStore) preTypeStore.delete(preTypeToken);
    function evaluateTarget(el) {
      if (!el) return { applied: false, editable: false, value: '', shown: '', truncated: false };
      if (el.isContentEditable) {
        const normalize = (value) => value.replace(/\\r\\n?/g, '\\n').replace(/\\u00a0/g, ' ');
        const inner = el.innerText || '';
        const actualParts = normalize(inner).split(/(\\n+)/);
        const expectedParts = normalize(text).split(/(\\n+)/);
        const applied = actualParts.length === expectedParts.length && expectedParts.every((part, index) =>
          part === actualParts[index] ||
          (index % 2 === 1 && expectedParts[index - 1] !== '' && expectedParts[index + 1] !== '' && actualParts[index].length > part.length),
        );
        return { applied, editable: true, value: el.textContent || '', shown: shownValue(el, inner), truncated: false };
      }
      const value = String(('value' in el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') ? el.value : el.textContent) || '');
      const normalized = typed ? normalizeInputText(el, text) : text;
      const truncated = el.maxLength >= 0 && normalized.length > el.maxLength;
      const applied = matchesStoredValue(el, text, value, typed) && (!truncated || (value !== '' && value !== ${previousJson}));
      return { applied, editable: false, value, shown: shownValue(el, value), truncated };
    }
    function findReplacementByIdentity(root) {
      if (!root || !expectedIdentity || typeof root.querySelectorAll !== 'function') return null;
      const nodes = root.querySelectorAll(expectedIdentity.tag || '*');
      for (const node of nodes) {
        if (!node.hasAttribute('data-agy-ref') && matchesSecretFieldIdentity(node, expectedIdentity) && evaluateTarget(node).applied) return node;
      }
      const hosts = root.querySelectorAll('*');
      for (const node of hosts) {
        if (node.shadowRoot) {
          const inner = findReplacementByIdentity(node.shadowRoot);
          if (inner) return inner;
        }
      }
      const frames = root.querySelectorAll('iframe, frame');
      for (const frame of frames) {
        const inner = ignoreError(() => frame.contentDocument && findReplacementByIdentity(frame.contentDocument), null);
        if (inner) return inner;
      }
      return null;
    }
    function matchesReplacementHints(node) {
      if (!expectedIdentity) return true;
      if (expectedIdentity.ariaLabel && (node.getAttribute('aria-label') || '') !== expectedIdentity.ariaLabel) return false;
      if (expectedIdentity.placeholder && (node.getAttribute('placeholder') || '') !== expectedIdentity.placeholder) return false;
      if (expectedIdentity.type && (node.tagName === 'INPUT' ? String(node.type || '').toLowerCase() : '') !== expectedIdentity.type) return false;
      return true;
    }
    function collectNewEditables(root, newEditables) {
      if (!root || typeof root.querySelectorAll !== 'function' || newEditables.length > 1) return;
      const nodes = root.querySelectorAll(expectedTag);
      for (const node of nodes) {
        if (node.hasAttribute('data-agy-ref')) continue;
        if (preTypeNodes?.has(node)) continue;
        if (!(node.tagName === 'INPUT' || node.tagName === 'TEXTAREA' || node.isContentEditable)) continue;
        newEditables.push(node);
        if (newEditables.length > 1) return;
      }
      const hosts = root.querySelectorAll('*');
      for (const node of hosts) {
        if (node.shadowRoot) {
          collectNewEditables(node.shadowRoot, newEditables);
          if (newEditables.length > 1) return;
        }
      }
      const frames = root.querySelectorAll('iframe, frame');
      for (const frame of frames) {
        ignoreError(() => frame.contentDocument && collectNewEditables(frame.contentDocument, newEditables), null);
        if (newEditables.length > 1) return;
      }
    }
    function findUniqueReplacementByValue(root) {
      if (!expectedTag) return null;
      if (preTypeToken && !preTypeNodes) return null;
      const newEditables = [];
      collectNewEditables(root, newEditables);
      if (newEditables.length !== 1) return null;
      const candidate = newEditables[0];
      if (!matchesReplacementHints(candidate)) return null;
      return evaluateTarget(candidate).applied ? candidate : null;
    }
    const refEl = findRef();
    let el = refEl;
    if (!el) {
      const active = deepActiveElement(document);
      if (active && !active.hasAttribute('data-agy-ref') && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable) && evaluateTarget(active).applied) {
        el = active;
      } else {
        el = findReplacementByIdentity(document) ?? findUniqueReplacementByValue(document);
      }
    }
    if (!el) return { ok: false, applied: false, editable: false };
    const result = evaluateTarget(el);
    if (!refEl && result.applied) {
      el.setAttribute('data-agy-ref', ${JSON.stringify(cleanRef)});
    }
    const finish = (applied, value) => {
      if (${Boolean(secretMarker)} && value && (applied || (refEl && value !== ${previousJson}))) {
        el.setAttribute(${JSON.stringify(SECRET_INPUT_ATTRIBUTE)}, ${JSON.stringify(secretMarker)});
      }
      return {
        ...(${Boolean(secretInput)} && (refEl || applied) ? { storedSecretValues: [value], secretIdentity: secretFieldIdentity(el) } : {}),
        ...(applied && ${replacePlain} && value !== ${previousJson} ? { clearedMarker: clearSecretMarker(el) } : {}),
      };
    };
    if (result.editable) {
      return { ok: true, applied: result.applied, editable: true, ...finish(result.applied, result.value), ...(result.applied ? {} : { reason: 'value_rejected', value: result.shown }) };
    }
    return { ok: true, applied: result.applied, editable: false, ...finish(result.applied, result.value),
      ...(!result.applied ? { reason: 'value_rejected', value: result.shown } : result.truncated ? { detail: 'truncated by maxlength ' + el.maxLength + ': ' + JSON.stringify(result.shown) } : {}) };
  })()`;
}
