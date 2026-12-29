import { composePageTextSource, controlDisabled, INTERACTIVE_QUERY, labelHelpersSource, pageModalHelpersSource } from '../snapshot/dom-snapshot.js';
import { domRoots } from '../snapshot/dom-traversal.js';
import { maskingHelpersSource } from '../snapshot/snapshot-masking.js';
import { interactionScopeSource } from '../snapshot/interaction-scope.js';
import { ignoreErrorSource } from '../../shared/ignore-error.js';
import { clampInt, clipText, publicPageUrl, textHelpersSource } from '../page-tools.js';
import { storedSecretScrubber } from '../cdp/cdp-upload-utils.js';
import { elementShownSource, findRefSource, refOfSource, sanitizeRef } from './shared.js';
export function buildFindScript(query, storedSecretValues = []) {
  const needle = JSON.stringify(clipText(String(query || ''), 200));
  return `(() => {
    ${ignoreErrorSource()}
    ${labelHelpersSource(storedSecretValues)}
    const needle = ${needle}.replace(/\\s+/g, ' ').trim().toLowerCase();
    if (!needle) return { ok: false, reason: 'empty' };
    const SKIPPED_TEXT_PARENTS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'CANVAS', 'VIDEO', 'AUDIO', 'IFRAME']);
    function textHolderVisible(el) {
      const style = computedStyleOf(el);
      if (style && (hiddenStyle(style) || style.opacity === '0' || visibilityHidden(el))) return false;
      if (typeof el.checkVisibility !== 'function') return true;
      try { return el.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true }); } catch (e) { return true; }
    }
    function isToggleInput(el) {
      if (!el || String(el.tagName || '').toUpperCase() !== 'INPUT') return false;
      const type = String(attrOf(el, 'type') || el.type || '').toLowerCase();
      return type === 'checkbox' || type === 'radio';
    }
    function visibleLabelsOf(el) {
      if (!isToggleInput(el) || !el.labels) return [];
      let labels = [];
      try { labels = Array.from(el.labels); } catch (e) { return []; }
      return labels.filter((label) => {
        if (!label || label.nodeType !== 1 || insideClosedDetails(label)) return false;
        if (!textHolderVisible(label)) return false;
        const rect = ignoreError(() => elementRectOf(label), null);
        return Boolean(rect && hasLayoutBox(label, rect));
      });
    }
    function visibleLabelOf(el) {
      return visibleLabelsOf(el)[0] || null;
    }
    function toggleControlForLabelText(holder) {
      for (let node = holder; node; node = parentOrHost(node)) {
        if (String(node.tagName || '').toUpperCase() === 'LABEL') {
          const control = node.control || null;
          return isToggleInput(control) && visibleLabelOf(control) ? control : null;
        }
        if (ignoreError(() => typeof node.matches === 'function' && node.matches(${JSON.stringify(INTERACTIVE_QUERY)}), false)) return null;
      }
      return null;
    }
    function collectTextHolders(root, texts) {
      const doc = root.ownerDocument || document;
      if (!doc || typeof doc.createTreeWalker !== 'function') return;
      let walker = null;
      walker = ignoreError(() => doc.createTreeWalker(root, 4), null);
      while (walker) {
        const node = walker.nextNode();
        if (!node) break;
        const holder = node.parentElement || (node.parentNode && node.parentNode.host) || null;
        if (!holder || SKIPPED_TEXT_PARENTS.has(holder.tagName)) continue;
        if (isSensitiveValueControl(holder) || hasInheritedSensitiveAncestor(holder)) continue;
        if (String(node.data || '').length < needle.length) continue;
        if (insideClosedDetails(node)) continue;
        const rawText = String(node.data || '').replace(/\\s+/g, ' ');
        const text = String(holder.tagName || '').toUpperCase() === 'OPTION'
          ? maskSelectOptionLabel(redactSensitiveBodyText(rawText))
          : maskSensitivePlainText(redactSensitiveBodyText(rawText));
        const at = text.toLowerCase().indexOf(needle);
        if (at >= 0) { const from = Math.max(0, at - 20); const low = text.charCodeAt(from); const start = from > 0 && low >= 0xDC00 && low <= 0xDFFF ? from - 1 : from; texts.push({ holder, slot: node.assignedSlot || null, text: text.slice(start) }); }
      }
    }
    ${domRoots}
    function walk(root, acc, texts) {
      for (const scope of domRoots(root)) {
        const nodes = ignoreError(() => scope.querySelectorAll('a,area,button,input,textarea,select,summary,h1,h2,h3,h4,p,li,label,[role],[data-agy-ref]'), []);
        for (const el of nodes) acc.push(el);
        collectTextHolders(scope, texts);
      }
    }
    function clean(value) {
      return String(value || '').replace(/\\s+/g, ' ').trim();
    }
    function attrOf(el, name) {
      return (el && typeof el.getAttribute === 'function' && el.getAttribute(name)) || '';
    }
    function listable(el) {
      if (!ignoreError(() => el.matches(${JSON.stringify(INTERACTIVE_QUERY)}), false)) return false;
      const layoutEl = imageMapHostOf(el) || el;
      if (insideClosedDetails(layoutEl) || (layoutEl !== el && el.hasAttribute?.('hidden'))) return false;
      if (hasLayoutBox(layoutEl, elementRectOf(el))) return true;
      return Boolean(visibleLabelOf(el));
    }
    function isFileInput(el) {
      return Boolean(el && el.tagName === 'INPUT' && String(el.type || attrOf(el, 'type') || '').toLowerCase() === 'file');
    }
    function listableOrFileInput(el) {
      return listable(el) || (isFileInput(el) && !insideClosedDetails(el));
    }
    function computedNameOf(el, embeddedValues = true) {
      if (!listable(el) && !isFileInput(el)) return '';
      return ignoreError(() => accessibleName(el, attrOf(el, 'aria-label'), embeddedValues), '');
    }
    function isSensitive(el) {
      if (!el) return false;
      if (isSensitiveValueControl(el) || hasInheritedSensitiveAncestor(el)) return true;
      const flags = sensitiveValueFlags(el, computedNameOf(el, false));
      return isSensitiveValue(flags) || attrOf(el, 'type').toLowerCase() === 'password';
    }
    function safeContainerText(node, parentShown = true) {
      if (!node) return '';
      if (node.nodeType === 3) return parentShown ? node.textContent || '' : '';
      if (node.nodeType !== 1 || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/i.test(node.tagName || '') || isSensitiveValueControl(node)) return '';
      const style = computedStyleOf(node);
      if (style && (hiddenStyle(style) || style.opacity === '0')) return '';
      const shown = !visibilityHidden(node);
      if (node.tagName === 'BR') return shown ? '\\n' : '';
      if (node.tagName === 'OPTION') return shown ? maskSelectOptionLabel(redactSensitiveBodyText(clean(node.textContent || ''))) : '';
      if (shown && !node.childNodes && !node.shadowRoot) return node.textContent || node.innerText || '';
      const content = Array.from(visibleChildNodesOf(node) || [], (child) => safeContainerText(child, shown)).join('');
      return style && ['inline', 'contents', 'inline-block'].includes(style.display) ? content : ' ' + content + ' ';
    }
    function fieldsOf(el, { maskSensitive = false, includeValue = true } = {}) {
      if (!el) return [];
      const val = String(el.value || '');
      const base = [
        attrOf(el, 'aria-label'),
        attrOf(el, 'placeholder'),
        attrOf(el, 'title'),
        attrOf(el, 'alt'),
        computedNameOf(el),
      ];
      if (isFileInput(el)) base.push(attrOf(el, 'name'), el.id || attrOf(el, 'id'));
      if (isSensitive(el)) {
        if (!includeValue) return base;
        const rawText = clean(el.innerText || el.textContent || '');
        return [...base, maskSensitive ? maskSensitiveText(val || rawText) : (val || rawText)];
      }
      const isSelect = String(el.tagName || '').toUpperCase() === 'SELECT';
      const maskedValue = isSelect
        ? maskSelectValue(maskSensitivePlainText(redactSensitiveBodyText(val)))
        : maskSensitivePlainText(redactSensitiveBodyText(val));
      const maskedText = isSelect
        ? (el.options && el.options.length
          ? Array.from(el.options, (opt) => maskSelectOptionLabel(redactSensitiveBodyText(clean(opt.label || opt.text || opt.textContent || '')))).filter(Boolean).join(' ')
          : maskSelectOptionLabel(redactSensitiveBodyText(clean(el.textContent || el.innerText || ''))))
        : maskSensitivePlainText(redactSensitiveBodyText(clean(
          !el.childNodes && !el.shadowRoot
            ? (el.textContent || el.innerText || '')
            : safeContainerText(el),
        )));
      return [...base, maskedText, maskedValue];
    }
    function blobOf(el) {
      return fieldsOf(el, { includeValue: false }).join(' ').replace(/\\s+/g, ' ').toLowerCase();
    }
    const blockedBy = (${interactionScopeSource()})();
    function unblockedVisibleLabelOf(el) {
      const labels = visibleLabelsOf(el);
      return labels.find((label) => blockedBy(label) === '') || labels[0] || null;
    }
    ${refOfSource()}
    function parentOrHost(node) {
      if (node.parentElement) return node.parentElement;
      const root = node.getRootNode && node.getRootNode();
      return root && root.host ? root.host : null;
    }
    function insideVisibleLabelOf(candidate, toggle) {
      for (const label of visibleLabelsOf(toggle)) {
        for (let node = parentOrHost(candidate); node; node = parentOrHost(node)) {
          if (node === label) return true;
        }
      }
      return false;
    }
    function associatedFileInput(node) {
      for (let current = node; current; current = parentOrHost(current)) {
        if (String(current.tagName || '').toUpperCase() !== 'LABEL') continue;
        if (current.control) return isFileInput(current.control) ? current.control : null;
        const forId = attrOf(current, 'for') || attrOf(current, 'htmlFor') || current.htmlFor || '';
        let byId = null;
        if (forId) {
          const root = typeof current.getRootNode === 'function' ? ignoreError(() => current.getRootNode(), null) : null;
          if (root && typeof root.getElementById === 'function') byId = ignoreError(() => root.getElementById(forId), null);
          if (!byId && typeof document.getElementById === 'function') byId = ignoreError(() => document.getElementById(forId), null);
        }
        if (isFileInput(byId)) return byId;
        if (typeof current.querySelectorAll === 'function') {
          const inputs = ignoreError(() => Array.from(current.querySelectorAll('input')), []);
          const found = (inputs || []).find((candidate) => isFileInput(candidate));
          if (found) return found;
        }
        return null;
      }
      return null;
    }
    function closestControlOrSelf(el) {
      for (let node = el; node; node = parentOrHost(node)) {
        if (refOf(node) && !insideClosedDetails(node) && textHolderVisible(imageMapHostOf(node) || node)) return node;
      }
      for (let node = el; node; node = parentOrHost(node)) {
        if (listable(node)) return node;
      }
      return el;
    }
    const acc = [];
    const texts = [];
    walk(document, acc, texts);
    const matches = [];
    for (const el of acc) {
      const layoutEl = imageMapHostOf(el) || el;
      if (layoutEl !== el && el.hasAttribute?.('hidden')) continue;
      if (String(el.tagName || '').toUpperCase() === 'LABEL') {
        const control = el.control || null;
        if (isToggleInput(control) && visibleLabelOf(control)) continue;
      }
      if (!insideClosedDetails(el) && (textHolderVisible(layoutEl) || visibleLabelOf(el) || isFileInput(el)) && blobOf(el).includes(needle)) matches.push(el);
    }
    const matched = new Set(matches);
    const textMatched = new Set();
    const labels = new Map();
    for (const { holder, slot, text } of texts) {
      if (!textHolderVisible(holder)) continue;
      const slotted = slot ? closestControlOrSelf(slot) : null;
      const fileTarget = associatedFileInput(holder);
      let target = slotted && slotted !== slot ? slotted : (fileTarget || closestControlOrSelf(holder));
      if (!fileTarget && !listable(target)) {
        const proxy = toggleControlForLabelText(holder);
        if (proxy) target = proxy;
      }
      textMatched.add(target);
      if (matched.has(target)) continue;
      matched.add(target);
      matches.push(target);
      labels.set(target, text);
    }
    if (!matches.length) return { ok: false, reason: 'not_found' };
    const actionable = matches.filter((el) => listableOrFileInput(el));
    const scoped = actionable.length ? actionable : matches;
    function isExactMatch(el) {
      return [labels.get(el), ...fieldsOf(el, { includeValue: false })].some((field) => clean(field).toLowerCase() === needle);
    }
    const exact = scoped.filter(isExactMatch);
    const preferred = exact.length ? exact : scoped;
    const unlistedHiddenFiles = preferred.filter((node) => isFileInput(node) && !refOf(node) && blockedBy(node) === '');
    const withRef = preferred.filter((el) => refOf(el));
    let pool = unlistedHiddenFiles.length ? unlistedHiddenFiles : withRef.length ? withRef : preferred;
    const poolWithoutLabelToggles = pool.filter((el) => !isToggleInput(el) || !pool.some((other) => other !== el && listable(other) && (textMatched.has(other) || blobOf(other).includes(needle)) && insideVisibleLabelOf(other, el)));
    if (poolWithoutLabelToggles.length) pool = poolWithoutLabelToggles;
    const containers = new Set();
    for (const el of pool) {
      for (let node = parentOrHost(el); node && !containers.has(node); node = parentOrHost(node)) containers.add(node);
    }
    const leaves = pool.filter((el) => !containers.has(el));
    const el = leaves[0] || pool[0];
    const host = imageMapHostOf(el);
    const proxyLabel = !host && isToggleInput(el) && !hasLayoutBox(el, elementRectOf(el)) ? unblockedVisibleLabelOf(el) : null;
    ignoreError(() => { (host || proxyLabel || el).scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); });
    const interactive = listableOrFileInput(el);
    const blocked = interactive && (host ? (blockedBy(host) !== '' || blockedBy(el) === 'inert') : proxyLabel ? (blockedBy(proxyLabel) !== '' || blockedBy(el) === 'inert') : blockedBy(el) !== '');
    const listed = interactive && !blocked;
    if (listed) {
      el.setAttribute('data-agy-found', '1');
      if (isFileInput(el)) {
        for (const node of preferred) {
          if (isFileInput(node) && blockedBy(node) === '') node.setAttribute('data-agy-found', '1');
        }
      }
    }
    function isEditableValue(node) {
      if (!node || node.nodeType !== 1) return false;
      const tag = String(node.tagName || '').toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA') return true;
      if (node.isContentEditable) return true;
      return isEditableElement(node);
    }
    function resultFields(node) {
      const editable = isEditableValue(node);
      const fields = fieldsOf(node, { maskSensitive: true });
      const items = [];
      const push = (text, fieldValue) => {
        const cleaned = clean(text);
        if (cleaned) items.push({ text: cleaned, fieldValue: Boolean(fieldValue) });
      };
      push(labels.get(node), false);
      const sensitive = isSensitive(node);
      for (let index = 0; index < fields.length; index += 1) {
        const fromValue = editable && index === fields.length - 1;
        const fromOwnText = editable && !sensitive && index === fields.length - 2;
        push(fields[index], fromValue || fromOwnText);
      }
      return items;
    }
    const candidates = resultFields(el);
    const chosen = candidates.find((item) => item.text.toLowerCase().includes(needle)) || candidates[0];
    const label = chosen ? chosen.text : '';
    const valueMatched = candidates.some((item) => item.fieldValue && item.text.toLowerCase().includes(needle));
    const fieldValue = Boolean((chosen && chosen.fieldValue) || valueMatched);
    const result = { ok: true, listed, blocked, text: fieldValue ? label : clipText(label, 80) };
    if (fieldValue) result.fieldValue = true;
    return result;
  })()`;
}

export function buildReadTextScript(ref, storedSecretValues = []) {
  if (ref) {
    const cleanRef = sanitizeRef(ref);
    return `(() => {
      ${labelHelpersSource(storedSecretValues)}
      ${findRefSource(cleanRef)}
      const el = findRef();
      if (!el || insideClosedDetails(el)) return { ok: false, reason: 'not_found' };
      const tag = String(el.tagName || '').toUpperCase();
      const flags = sensitiveValueFlags(el, accessibleName(el, el.getAttribute('aria-label') || ''));
      const sensitive = isSensitiveValue(flags) || hasInheritedSensitiveAncestor(el);
      const needsTraversal = tag === 'DETAILS' || Boolean(el.shadowRoot) || Array.from(el.querySelectorAll?.('*') || [])
        .some((node) => node.tagName === 'DETAILS' || node.shadowRoot || isSensitiveValueControl(node));
      function cellText(node, shown, style) {
        let text = '';
        collectText(node, shown, (part) => { text += part; }, (row) => { text += ' ' + row + ' '; }, style);
        return text.replace(/\\s+/g, ' ').trim();
      }
      function collectText(node, shown, append, appendRow, computedStyle, appendCell, flushCells) {
        if (node.nodeType === 3) {
          if (shown) append(node.textContent || '');
          return;
        }
        if (node.nodeType !== 1 || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/i.test(node.tagName || '')) return;
        if (node !== el && (/^(SELECT|DATALIST|OPTION|INPUT)$/i.test(node.tagName || '') || isSensitiveValueControl(node))) return;
        const style = computedStyle || getComputedStyle(node);
        if (hiddenStyle(style) || style.opacity === '0') return;
        const visible = style.visibility === 'visible';
        if (node.tagName === 'BR') {
          if (visible) append('\\n');
          return;
        }
        const children = visibleChildNodesOf(node);
        if (style.display === 'table-row' && style.visibility !== 'collapse') {
          const cells = [];
          const collectRowCells = (nodes) => {
            for (const child of nodes) {
              if (child.nodeType !== 1) continue;
              const childStyle = getComputedStyle(child);
              if (childStyle.display === 'table-cell') {
                cells.push(cellText(child, visible, childStyle));
              } else if (childStyle.display === 'contents' && !hiddenStyle(childStyle) && childStyle.opacity !== '0') {
                collectRowCells(visibleChildNodesOf(child));
              }
            }
          };
          collectRowCells(children);
          if (cells.length) {
            appendRow(cells.join('\\t'));
            return;
          }
        }
        const block = visible && !['inline', 'contents', 'inline-block', 'table-cell'].includes(style.display);
        if (block) {
          flushCells?.();
          append('\\n');
        }
        for (const child of children) {
          const childStyle = child.nodeType === 1 ? getComputedStyle(child) : undefined;
          if (appendCell && childStyle?.display === 'table-cell') {
            appendCell(cellText(child, visible, childStyle));
            continue;
          }
          collectText(child, visible, append, appendRow, childStyle, appendCell, flushCells);
        }
        if (block) {
          flushCells?.();
          append('\\n');
        }
      }
      function shadowAwareText() {
        const lines = [];
        let text = '';
        let cells = null;
        const flushCells = () => {
          if (!cells) return;
          lines.push(cells.join('\\t'));
          cells = null;
        };
        const flush = () => {
          for (const line of text.split('\\n')) {
            const normalized = line.replace(/[^\\S\\t]+/g, ' ').replace(/^ +| +$/g, '');
            if (normalized.trim()) {
              flushCells();
              lines.push(normalized);
            }
          }
          text = '';
        };
        const appendText = (part) => {
          if (cells && part.trim()) flushCells();
          text += part;
        };
        const appendRow = (row) => {
          flush();
          flushCells();
          lines.push(row);
        };
        const appendCell = (cell) => {
          flush();
          (cells ??= []).push(cell);
        };
        collectText(el, true, appendText, appendRow, undefined, appendCell, flushCells);
        flush();
        flushCells();
        return lines.join('\\n');
      }
      function selectText(selectEl, keepRaw = false) {
        if (!selectEl.selectedOptions) {
          const val = selectEl.value == null ? '' : String(selectEl.value);
          return keepRaw ? val : maskSelectValue(val);
        }
        return Array.from(selectEl.selectedOptions, (opt) => {
          const label = String(opt.label || opt.text || opt.textContent || '').trim();
          const val = opt.value == null ? '' : String(opt.value);
          if (keepRaw) {
            if (label && val && val !== label) return label + ' (value=' + val + ')';
            return label || val;
          }
          const maskedLabel = maskSelectOptionLabel(label);
          if (maskedLabel !== label) return maskedLabel;
          const maskedVal = maskSelectValue(val);
          if (label && val && val !== label) return label + ' (value=' + maskedVal + ')';
          return label || maskedVal;
        }).filter(Boolean).join(', ');
      }
      const nativeFieldValue = tag === 'INPUT' || tag === 'TEXTAREA';
      const fieldValue = nativeFieldValue || el.isContentEditable === true;
      const text = String(tag === 'SELECT'
        ? selectText(el, sensitive)
        : nativeFieldValue
          ? (el.value == null ? '' : el.value)
          : (needsTraversal
            ? shadowAwareText()
            : (typeof el.innerText === 'string' ? el.innerText : (el.textContent || ''))));
      if (sensitive) {
        return { ok: true, text: text ? ('(filled, ' + text.length + ' chars)') : '', source: 'ref ${cleanRef}', generatedMask: true, fieldValue: fieldValue };
      }
      const body = redactSensitiveBodyText(text);
      return { ok: true, text: maskSensitivePlainText(body), source: 'ref ${cleanRef}', fieldValue: fieldValue };
    })()`;
  }
  return `(() => {
    ${composePageTextSource({ storedSecretValues })}
    return { ok: true, text: composePageText(document), source: 'page' };
  })()`;
}

export function buildExtractTableScript(ref, options = {}) {
  const cleanRef = ref ? sanitizeRef(ref) : 0;
  const startRow = clampInt(options.start, 0, 1000000000, 0);
  const outputCap = clampInt(options.maxOutputCells, 1, 200000, 200000);
  const cellCap = clampInt(options.maxCellChars, 1, 20000, 20000);
  const rowCap = clampInt(options.maxRows, 1, 1000, 1000);
  const pageBudget = clampInt(options.maxLength, 200, 20000, 8000);
  const locateRef = ref
    ? `${findRefSource(cleanRef, { includeDomRoots: false })}
      const hit = findRef();
      if (!hit) return { ok: false, reason: 'not_found' };
      const el = hit.closest ? hit.closest(TABLE_SELECTOR) : null;
      if (!el) return { ok: false, reason: 'no_table' };
      const tableDoc = el.ownerDocument;`
    : 'const tableDoc = document;';
  const locate = ref
    ? `if (!tableEligible(el)) return { ok: false, reason: 'no_table' };
      for (let doc = tableDoc; doc.defaultView?.frameElement;) {
        const host = doc.defaultView.frameElement;
        doc = host.ownerDocument;
        const hostStyle = styleFor(doc);
        if (!reachableNode(doc, host, hostStyle) || hostStyle(host).visibility === 'hidden') {
          return { ok: false, reason: 'no_table' };
        }
        const modals = activeModalsIn(doc, hostStyle);
        if (modals.length && !modals.some((modal) => insideNode(host, modal))) {
          return { ok: false, reason: 'no_table' };
        }
      }
      const source = 'ref ${cleanRef}';`
    : `const el = collectTables(tableDoc).find(pickable) || null;
      if (!el) return { ok: false, reason: 'no_table', hasActiveModal: activeModals.length > 0 };
      const source = 'page';`;
  return `(() => {
    const TABLE_SELECTOR = 'table, [role=table], [role=grid], [role=treegrid]';
    const MAX_COLUMNS = 1000;
    const MAX_OUTPUT_CELLS = ${outputCap};
    const MAX_CELL_CHARS = ${cellCap};
    const START = ${startRow};
    const ROW_CAP = ${rowCap};
    const PAGE_BUDGET = ${pageBudget};
    const TABLE_CACHE_TTL_MS = 30000;
    const TABLE_CACHE_MAX_PLACEMENTS = 200000;
    ${pageModalHelpersSource({ includeTraversalHelpers: false })}
    ${textHelpersSource()}
    ${maskingHelpersSource(options.storedSecretValues || [])}
    const scrubCell = (${storedSecretScrubber.toString()})(storedSecretValues);
    ${locateRef}
    const styleOf = styleFor(tableDoc);
    const activeModals = activeModalsIn(tableDoc, styleOf);
    const isPresentational = (node) => ['presentation', 'none'].includes(node.getAttribute('role'));
    const isHiddenNode = (node) => hiddenStyle(styleOf(node)) || (typeof node.checkVisibility === 'function' && !node.checkVisibility());
    const tableEligible = (node) => {
      if (isPresentational(node) || isHiddenNode(node) || styleOf(node).visibility === 'hidden') return false;
      if (!reachableNode(tableDoc, node, styleOf)) return false;
      return activeModals.length === 0 || activeModals.some((modal) => insideNode(node, modal));
    };
    const isTableElement = (node) => node.tagName === 'TABLE' || /^(table|grid|treegrid)$/.test(node.getAttribute?.('role') || '');
    const collectTables = (root, out = []) => {
      if (!root || typeof root.querySelectorAll !== 'function') return out;
      if (root.shadowRoot) collectTables(root.shadowRoot, out);
      for (const node of root.querySelectorAll('*')) {
        if (typeof node.matches === 'function' ? node.matches(TABLE_SELECTOR) : isTableElement(node)) out.push(node);
        if (node.shadowRoot) collectTables(node.shadowRoot, out);
      }
      return out;
    };
    const containsEligibleTable = (node) => collectTables(node).some((child) => child !== node && tableEligible(child));
    const ownsHeader = (node) => typeof node.querySelectorAll === 'function'
      && Array.from(node.querySelectorAll('th, [role=columnheader]')).some((cell) => cell.closest && cell.closest(TABLE_SELECTOR) === node);
    const pickable = (node) => tableEligible(node) && !(containsEligibleTable(node) && !ownsHeader(node));
    ${locate}
    let cacheStore = null;
    let cacheHit = null;
    let cacheHeaderSnaps = null;
    let cacheBodySnaps = null;
    let cachePlacements = 0;
    const hasTableMutation = (records) => records.some((record) => (
      record.type !== 'attributes' || record.attributeName !== 'data-agy-ref'
    ));
    try {
      if (!storedSecretValues?.length && typeof window !== 'undefined' && typeof MutationObserver === 'function' && window && tableDoc.documentElement) {
        const cacheStoreKey = Symbol.for('agy.extractTableCache');
        cacheStore = window[cacheStoreKey] || (window[cacheStoreKey] = { byTable: new WeakMap() });
        cacheHeaderSnaps = [];
        cacheBodySnaps = [];
        const existingCache = cacheStore.byTable.get(el);
        if (existingCache && !existingCache.dirty && existingCache.doc === tableDoc
            && existingCache.cellCap === MAX_CELL_CHARS && !hasTableMutation(existingCache.observer.takeRecords())) cacheHit = existingCache;
      }
    } catch (e) { cacheStore = null; cacheHit = null; cacheHeaderSnaps = null; cacheBodySnaps = null; }
    const tableSensitive = isSensitiveValueControl(el) || hasInheritedSensitiveAncestor(el);
    let sensitiveControls;
    let filteredNodes;
    if (!tableSensitive) {
      for (const control of el.querySelectorAll?.('input, textarea, select, [contenteditable], [role], meter, progress') || []) {
        if (!isSensitiveValueControl(control)) continue;
        (sensitiveControls ??= []).push(control);
        filteredNodes ??= new WeakMap();
        filteredNodes.set(control, true);
        for (let node = control.parentElement; node && node !== el && !filteredNodes.has(node); node = node.parentElement) {
          filteredNodes.set(node, false);
        }
      }
    }
    function cellSource(node) {
      if (filteredNodes?.get(node)) return '';
      if (!filteredNodes?.has(node)) return node.innerText ?? node.textContent ?? '';
      const visible = !['hidden', 'collapse'].includes(styleOf(node).visibility);
      let text = '';
      for (const child of node.childNodes) {
        if (child.nodeType === 3) {
          if (visible) text += child.textContent;
          continue;
        }
        if (child.nodeType !== 1 || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/i.test(child.tagName)) continue;
        const style = styleOf(child);
        if (hiddenStyle(style)) continue;
        if (child.tagName === 'BR') {
          if (visible) text += ' ';
          continue;
        }
        const part = cellSource(child);
        const block = style.display !== 'contents' && !style.display.startsWith('inline');
        text += block ? ' ' + part + ' ' : part;
      }
      return text;
    }
    const insideFilteredControl = (node) => {
      if (filteredNodes) {
        for (let parent = node.parentElement; parent && parent !== el; parent = parent.parentElement) {
          if (filteredNodes.get(parent)) return true;
        }
      }
      return false;
    };
    let columnsBounded = false;
    const cellText = (node) => {
      if (tableSensitive || insideFilteredControl(node)) return { text: '', clipped: false };
      const source = scrubCell(stripPrivateUse(cellSource(node)), { fieldValue: true });
      const normalized = source.replace(/\\s+/g, ' ').trim();
      const text = maskSensitivePlainText(redactSensitiveBodyText(normalized));
      if (text.length <= MAX_CELL_CHARS) return { text, clipped: false };
      return { text: clipText(text, MAX_CELL_CHARS), clipped: true };
    };
    const isCell = (node) => node.tagName === 'TD' || node.tagName === 'TH' || /^(columnheader|rowheader|gridcell|cell)$/.test(node.getAttribute('role') || '');
    const isHeaderCell = (node) => node.tagName === 'TH' || node.getAttribute('role') === 'columnheader';
    const cellsOf = (row) => (row.tagName === 'TR' ? Array.from(row.cells) : Array.from(row.children).filter(isCell));
    const spanCount = (cell, prop, attr) => {
      const propValue = cell[prop];
      const ariaValue = cell.getAttribute(attr);
      const htmlValue = prop === 'rowSpan' ? cell.getAttribute('rowspan') : null;
      if (prop === 'rowSpan' && (propValue === 0 || ariaValue === '0' || htmlValue === '0')) return 0;
      return Math.max(1, Math.floor(Number(propValue) || Number(ariaValue) || Number(htmlValue) || 1));
    };
    const rowGroupOf = (row) => {
      const group = row.closest ? row.closest('thead, tbody, tfoot, [role=rowgroup]') : null;
      return group || row.parentElement || el;
    };
    const rowIndexOf = (row) => {
      const index = Number(row.getAttribute('aria-rowindex'));
      return Number.isInteger(index) && index >= 1 ? index : null;
    };
    const rowNodes = el.tagName === 'TABLE'
      ? Array.from(el.rows)
      : Array.from(el.querySelectorAll('[role=row]')).filter((row) => row.parentElement && row.parentElement.closest(TABLE_SELECTOR) === el);
    const domPosition = new Map(rowNodes.map((row, i) => [row, i + 1]));
    const visible = rowNodes.filter((row) => !isPresentational(row) && !isHiddenNode(row));
    const declared = Number(el.getAttribute('aria-rowcount'));
    const unknownTotal = Number.isInteger(declared) && declared === -1;
    const declaredRows = Number.isInteger(declared) && declared >= 1 ? declared : null;
    const columnCount = Number(el.getAttribute('aria-colcount'));
    const declaredColumns = Number.isInteger(columnCount) && (columnCount >= 1 || columnCount === -1) ? columnCount : null;
    let missingColumns = declaredColumns === -1;
    const indices = visible.map(rowIndexOf);
    let renderedOnly = unknownTotal || (declaredRows != null && declaredRows > rowNodes.length);
    visible.forEach((row, r) => {
      const index = indices[r];
      if (index == null) return;
      if (index !== r + 1 && index !== domPosition.get(row)) renderedOnly = true;
    });
    const cover = [];
    let width = 0;
    let hash = 2166136261;
    const mix = (value) => {
      const src = String(value ?? '');
      hash ^= 31;
      hash = Math.imul(hash, 16777619);
      for (let i = 0; i < src.length; i += 1) {
        hash ^= src.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
      }
    };
    const occupied = (col) => Boolean(cover[col] && cover[col].remaining > 0);
    const headerSnaps = [];
    const headerAria = [];
    const bodySnaps = [];
    let headerOpen = true;
    let bodyCount = 0;
    const evictCacheEntry = (entry) => {
      if (!entry) return;
      clearTimeout(entry.timer);
      entry.timer = null;
      entry.dirty = true;
      try { if (entry.observer) entry.observer.disconnect(); } catch (e) {}
      entry.observer = null;
      if (entry.headerSnaps) entry.headerSnaps.length = 0;
      if (entry.bodySnaps) entry.bodySnaps.length = 0;
      if (entry.headerAria) entry.headerAria.length = 0;
    };
    const dropCacheEntry = (entry) => {
      evictCacheEntry(entry);
      try {
        if (cacheStore && cacheStore.byTable.get(el) === entry) cacheStore.byTable.delete(el);
      } catch (e) {}
    };
    const armCacheExpiry = (entry) => {
      clearTimeout(entry.timer);
      entry.timer = setTimeout(() => dropCacheEntry(entry), TABLE_CACHE_TTL_MS);
      if (entry.timer && typeof entry.timer.unref === 'function') entry.timer.unref();
    };
    const renderedStyleKeyOf = () => {
      let key = 2166136261;
      const add = (value = '') => {
        key = Math.imul(key ^ 31, 16777619);
        for (let i = 0; i < value.length; i += 1) key = Math.imul(key ^ value.charCodeAt(i), 16777619);
      };
      const addStyle = (node, style) => {
        add(style.display);
        add(style.visibility);
        add(style.contentVisibility);
        add(style.textTransform);
        add(style.whiteSpaceCollapse);
        add(style.textWrapMode);
        add(style.webkitTextSecurity);
        add(style.content);
        if (style.contentVisibility === 'auto') add(node.checkVisibility?.({ contentVisibilityAuto: true }) ? 'shown' : 'skipped');
      };
      const addShadowStyles = (node) => {
        if (!node.shadowRoot) return;
        add('shadow');
        for (const child of node.shadowRoot.querySelectorAll('*')) {
          addStyle(child, styleOf(child));
          addShadowStyles(child);
        }
      };
      const ancestors = new Set();
      const addAncestors = (node) => {
        for (; node && !ancestors.has(node); node = parentNodeOf(node)) {
          ancestors.add(node);
          addStyle(node, styleOf(node));
        }
      };
      add(String(tableDoc.defaultView.innerWidth ?? ''));
      add(String(tableDoc.defaultView.innerHeight ?? ''));
      addAncestors(el);
      let nextVisible = 0;
      for (const row of rowNodes) {
        if (row !== visible[nextVisible]) {
          add('hidden-row');
          continue;
        }
        nextVisible += 1;
        add('row');
        addStyle(row, styleOf(row));
        addAncestors(parentNodeOf(row));
        const nativeRow = row.tagName === 'TR';
        for (const cell of nativeRow ? row.cells : row.children) {
          if (!nativeRow && !isCell(cell)) continue;
          const style = styleOf(cell);
          if (hiddenStyle(style)) {
            add('hidden-cell');
            continue;
          }
          addStyle(cell, style);
          addShadowStyles(cell);
          if (!cell.firstElementChild) continue;
          for (const child of cell.querySelectorAll('*')) {
            addStyle(child, styleOf(child));
            addShadowStyles(child);
          }
        }
      }
      return key;
    };
    const readRenderedStyleKey = () => {
      try { return renderedStyleKeyOf(); } catch (e) { return null; }
    };
    const rememberTableCache = (data) => {
      if (!cacheStore || !cacheHeaderSnaps || !cacheBodySnaps) return;
      if (data.renderedStyleKey == null || cachePlacements > TABLE_CACHE_MAX_PLACEMENTS) {
        dropCacheEntry(cacheStore.byTable.get(el));
        return;
      }
      const entry = data;
      try {
        const previous = cacheStore.byTable.get(el);
        if (previous && previous !== entry) dropCacheEntry(previous);
        const observer = new MutationObserver((records) => {
          if (hasTableMutation(records)) dropCacheEntry(entry);
        });
        entry.observer = observer;
        const observeOptions = { subtree: true, childList: true, attributes: true, characterData: true };
        observer.observe(tableDoc.documentElement, observeOptions);
        const rootNode = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
        if (rootNode && rootNode !== tableDoc) observer.observe(rootNode, observeOptions);
        for (const root of domRoots(el)) {
          if (root !== el) observer.observe(root, observeOptions);
        }
        cacheStore.byTable.set(el, entry);
        armCacheExpiry(entry);
      } catch (e) {
        dropCacheEntry(entry);
      }
    };
    const finishTable = (headerSnaps, bodySnaps, meta) => {
      const width = meta.width;
      const bodyCount = meta.bodyCount;
      const columnsBounded = meta.columnsBounded;
      const missingColumns = meta.missingColumns;
      const renderedOnly = meta.renderedOnly;
      const unknownTotal = meta.unknownTotal;
      const declaredRows = meta.declaredRows;
      const declaredColumns = meta.declaredColumns;
      const digest = meta.digest;
      let bounded = false;
      const entryText = (entry) => entry?.text || '';
      const rowLimit = Math.max(1, Math.floor(MAX_OUTPUT_CELLS / Math.max(width, 1)));
      let headerShown = Math.min(headerSnaps.length, rowLimit);
      let bodyBudget = rowLimit - headerShown;
      if (bodyCount > START && bodyBudget < 1 && headerShown > 0) {
        headerShown -= 1;
        bodyBudget = 1;
      }
      bodyBudget = Math.min(bodyBudget, ROW_CAP);
      if (headerSnaps.length > headerShown) {
        headerSnaps.length = headerShown;
        bounded = true;
      }
      if (bodySnaps.length > bodyBudget) bodySnaps.length = bodyBudget;
      const rowSize = (snap) => {
        let size = 0;
        for (let c = 0; c < width; c += 1) size += entryText(snap[c]).length + 1;
        return size;
      };
      if (bodySnaps.length > 0) {
        let used = headerSnaps.reduce((sum, snap) => sum + rowSize(snap), 0);
        let keepBody = 1;
        used += rowSize(bodySnaps[0].cells);
        for (let i = 1; i < bodySnaps.length; i += 1) {
          const size = rowSize(bodySnaps[i].cells);
          if (used + size > PAGE_BUDGET) break;
          used += size;
          keepBody += 1;
        }
        bodySnaps.length = keepBody;
      }
      const snapClipped = (snap) => snap.some((entry) => entry?.clipped);
      if (headerSnaps.some(snapClipped) || bodySnaps.some((snap) => snapClipped(snap.cells))) bounded = true;
      const textAt = (snap, c) => (snap[c] ? entryText(snap[c]) : '');
      const headers = headerShown > 0
        ? Array.from({ length: width }, (_, c) => {
          const seen = new Set();
          const parts = [];
          for (const snap of headerSnaps) {
            const entry = snap[c];
            if (!entry || seen.has(entry.id)) continue;
            seen.add(entry.id);
            const text = entryText(entry);
            if (text) parts.push(text);
          }
          return parts.join(' / ');
        })
        : null;
      const body = bodySnaps.map((snap) => Array.from({ length: width }, (_, c) => textAt(snap.cells, c)));
      const table = { headers, rows: body };
      if (bounded) table.bounded = true;
      if (columnsBounded) table.columnsBounded = true;
      if (declaredRows != null || meta.hasRowIndices || declaredColumns != null || missingColumns || unknownTotal) {
        table.coverage = { declaredRows, rowIndices: bodySnaps.map((snap) => snap.aria), renderedOnly: renderedOnly || missingColumns || Boolean(unknownTotal) };
        if (unknownTotal) table.coverage.unknownTotal = true;
        if (declaredColumns != null) table.coverage.declaredColumns = declaredColumns;
        if (missingColumns) table.coverage.missingColumns = true;
        if (missingColumns && (renderedOnly || unknownTotal)) table.coverage.missingRows = true;
      }
      return { ok: true, source, table, paging: { offset: START, total: bodyCount, digest } };
    };
    let renderedStyleKey = cacheHit ? readRenderedStyleKey() : undefined;
    if (cacheHit && (renderedStyleKey == null || cacheHit.renderedStyleKey !== renderedStyleKey
        || cacheHit.tableSensitive !== tableSensitive || cacheHit.sensitiveControls?.length !== sensitiveControls?.length
        || sensitiveControls?.some((node, i) => cacheHit.sensitiveControls[i] !== node))) cacheHit = null;
    if (cacheHit) {
      armCacheExpiry(cacheHit);
      const headersAll = cacheHit.headerSnaps;
      let headerWorking = headersAll.slice();
      let bodyWorking = [];
      let hitBodyCount = cacheHit.bodyCount;
      if (cacheHit.bodyCount === 0 && headersAll.length > 1) {
        hitBodyCount = headersAll.length - 1;
        headerWorking = headersAll.slice(0, 1);
        const demotedAria = cacheHit.headerAria.slice(1);
        for (let i = 1; i < headersAll.length; i += 1) {
          if (i - 1 < START || bodyWorking.length >= ROW_CAP) continue;
          bodyWorking.push({ cells: headersAll[i], aria: demotedAria[i - 1] });
        }
      } else {
        bodyWorking = cacheHit.bodySnaps.slice(START, START + ROW_CAP);
      }
      return finishTable(headerWorking, bodyWorking, {
        width: cacheHit.width,
        bodyCount: hitBodyCount,
        columnsBounded: cacheHit.columnsBounded,
        missingColumns: cacheHit.missingColumns,
        renderedOnly: cacheHit.renderedOnly,
        unknownTotal: cacheHit.unknownTotal,
        declaredRows: cacheHit.declaredRows,
        declaredColumns: cacheHit.declaredColumns,
        hasRowIndices: cacheHit.hasRowIndices,
        digest: cacheHit.digest,
      });
    }
    let groupEnd = 0;
    visible.forEach((row, r) => {
      if (r >= groupEnd) {
        const group = rowGroupOf(row);
        groupEnd = r + 1;
        while (groupEnd < visible.length && rowGroupOf(visible[groupEnd]) === group) groupEnd += 1;
      }
      const groupRemaining = Math.max(1, groupEnd - r);
      const cells = cellsOf(row).filter((cell) => !hiddenStyle(styleOf(cell)));
      const isHeader = cells.length > 0 && cells.every(isHeaderCell);
      const asHeader = headerOpen && isHeader;
      const bodyIndex = bodyCount;
      const startColumn = Number(row.getAttribute('aria-colindex'));
      let col = Number.isInteger(startColumn) && startColumn >= 1 ? startColumn - 1 : 0;
      for (const cell of cells) {
        const colIndex = Number(cell.getAttribute('aria-colindex'));
        if (Number.isInteger(colIndex) && colIndex > 0) {
          if (colIndex > MAX_COLUMNS) {
            columnsBounded = true;
            continue;
          }
          col = colIndex - 1;
        }
        while (occupied(col)) col += 1;
        if (col >= MAX_COLUMNS) {
          columnsBounded = true;
          continue;
        }
        let rawColSpan = spanCount(cell, 'colSpan', 'aria-colspan');
        let rawRowSpan = spanCount(cell, 'rowSpan', 'aria-rowspan');
        const colSpan = Math.min(rawColSpan, MAX_COLUMNS - col);
        const rowSpan = rawRowSpan === 0 ? groupRemaining : Math.min(rawRowSpan, groupRemaining);
        if (colSpan < rawColSpan) columnsBounded = true;
        if (colSpan < 1 || rowSpan < 1) continue;
        const entry = cellText(cell);
        entry.id = r + ':' + col;
        cachePlacements += 1;
        mix(entry.id);
        mix(rowSpan);
        mix(colSpan);
        mix(entry.text);
        for (let dc = 0; dc < colSpan; dc += 1) cover[col + dc] = { remaining: rowSpan, entry };
        if (col + colSpan > width) width = col + colSpan;
        col += colSpan;
      }
      if (cover.length > width) width = cover.length;
      const snap = [];
      let occupiedColumns = 0;
      for (let c = 0; c < cover.length; c += 1) {
        if (!occupied(c)) continue;
        if (c > occupiedColumns) missingColumns = true;
        occupiedColumns += 1;
        snap[c] = cover[c].entry;
      }
      for (let c = 0; c < cover.length; c += 1) {
        if (!cover[c]) continue;
        cover[c].remaining -= 1;
        if (cover[c].remaining <= 0) cover[c] = null;
      }
      mix(indices[r] == null ? '' : indices[r]);
      if (occupiedColumns === 0) return;
      if (asHeader) {
        headerSnaps.push(snap);
        headerAria.push(indices[r]);
        if (cacheHeaderSnaps) cacheHeaderSnaps.push(snap);
        return;
      }
      headerOpen = false;
      bodyCount += 1;
      if (cacheBodySnaps) cacheBodySnaps.push({ cells: snap, aria: indices[r] });
      if (bodyIndex < START || bodySnaps.length >= ROW_CAP) return;
      bodySnaps.push({ cells: snap, aria: indices[r] });
    });
    const bodyCountBeforeDemotion = bodyCount;
    const headerAriaBeforeDemotion = headerAria.slice();
    if (bodyCount === 0 && headerSnaps.length > 1) {
      const demoted = headerSnaps.splice(1);
      const demotedAria = headerAria.splice(1);
      bodyCount = demoted.length;
      for (let i = 0; i < demoted.length; i += 1) {
        if (i < START || bodySnaps.length >= ROW_CAP) continue;
        bodySnaps.push({ cells: demoted[i], aria: demotedAria[i] });
      }
    }
    mix(declaredRows == null ? '' : declaredRows);
    if (declaredColumns > width && !columnsBounded) missingColumns = true;
    mix(declaredColumns == null ? '' : declaredColumns);
    mix(missingColumns ? 1 : 0);
    mix(renderedOnly ? 1 : 0);
    mix(unknownTotal ? 1 : 0);
    mix(bodyCount);
    mix(width);
    const digest = (hash >>> 0).toString(16).padStart(8, '0');
    const hasRowIndices = indices.some((index) => index != null);
    if (cacheStore && renderedStyleKey === undefined && cachePlacements <= TABLE_CACHE_MAX_PLACEMENTS) {
      renderedStyleKey = readRenderedStyleKey();
    }
    rememberTableCache({
      doc: tableDoc,
      cellCap: MAX_CELL_CHARS,
      dirty: false,
      observer: null,
      timer: null,
      headerSnaps: cacheHeaderSnaps,
      headerAria: headerAriaBeforeDemotion,
      renderedStyleKey,
      tableSensitive,
      sensitiveControls,
      bodySnaps: cacheBodySnaps,
      bodyCount: bodyCountBeforeDemotion,
      width,
      columnsBounded,
      missingColumns,
      renderedOnly,
      unknownTotal,
      declaredRows,
      declaredColumns,
      hasRowIndices,
      digest,
    });
    return finishTable(headerSnaps, bodySnaps, {
      width,
      bodyCount,
      columnsBounded,
      missingColumns,
      renderedOnly,
      unknownTotal,
      declaredRows,
      declaredColumns,
      hasRowIndices,
      digest,
    });
  })()`;
}

export function buildFindSearchScript(storedSecretValues = []) {
  return `(() => {
    ${ignoreErrorSource()}
    ${labelHelpersSource(storedSecretValues)}
    ${publicPageUrl.toString()}
    const scrubLiteral = (${storedSecretScrubber.toString()})(storedSecretValues);
    const scrub = (value) => scrubLiteral(value, { fieldValue: true });
    ${controlDisabled.toString()}
    ${domRoots}
    function clean(value) {
      return String(value || '').replace(/\\s+/g, ' ').trim();
    }
    function safeText(value) {
      return clean(maskSensitivePlainText(redactSensitiveBodyText(scrub(String(value || '')))));
    }
    ${elementShownSource(2)}
    ${refOfSource()}
    function searchCandidateShown(el) {
      if (!shown(el)) return false;
      for (let node = el; node; node = parentNodeOf(node)) {
        if (computedStyleOf(node)?.opacity === '0') return false;
      }
      return true;
    }
    function labelOf(el, fallback = '') {
      const aria = el.getAttribute && el.getAttribute('aria-label');
      const placeholder = el.getAttribute && el.getAttribute('placeholder');
      const name = el.getAttribute && el.getAttribute('name');
      return clipText(safeText(accessibleName(el, aria, true) || fallback || placeholder || name || el.id || ''), 80);
    }
    function isField(el) {
      const tag = String(el.tagName || '').toUpperCase();
      const role = ((el.getAttribute && el.getAttribute('role')) || '').toLowerCase();
      if (controlDisabled(el) ||
          el.readOnly || el.getAttribute('aria-readonly') === 'true') return false;
      if (tag !== 'INPUT' && tag !== 'TEXTAREA') return role === 'searchbox' && el.isContentEditable;
      const type = (el.type || el.getAttribute('type') || 'text').toLowerCase();
      if (tag === 'INPUT' && !['text', 'search', 'url', 'tel', 'email', 'number'].includes(type)) return false;
      const blob = (type + ' ' + role + ' ' + labelOf(el) + ' ' + (el.id || '')).toLowerCase();
      if (type === 'search' || role === 'searchbox') return true;
      return /search|query|keyword|검색|찾기/.test(blob);
    }
    function controlType(control) {
      return String((control.getAttribute && control.getAttribute('type')) || control.type || '').toLowerCase();
    }
    function submissionMethod(source) {
      const reflected = source && typeof source.method === 'string' ? source.method : '';
      const raw = String(reflected || (source && source.getAttribute && source.getAttribute('method')) || 'get').trim().toLowerCase();
      if (raw === 'post' || raw === 'dialog') return raw;
      return 'get';
    }
    function isSubmitter(control) {
      const tag = String(control.tagName || '').toUpperCase();
      if (tag === 'BUTTON') {
        const type = String(control.type || '').trim().toLowerCase();
        return type === '' || type === 'submit';
      }
      const type = controlType(control);
      return tag === 'INPUT' && (type === 'submit' || type === 'image');
    }
    function submitterChangesRequest(control) {
      if (!isSubmitter(control)) return false;
      if (control.disabled || control.matches?.(':disabled')) return false;
      const tag = String(control.tagName || '').toUpperCase();
      if (tag === 'INPUT' && controlType(control) === 'image') return true;
      const name = control.getAttribute ? control.getAttribute('name') : control.name;
      if (name != null && String(name) !== '') return true;
      if (control.getAttribute && control.getAttribute('formaction') != null) return true;
      const formMethod = control.getAttribute && control.getAttribute('formmethod');
      return formMethod != null && submissionMethod({ method: formMethod }) !== 'get';
    }
    function imageSubmitters(form) {
      const owned = [];
      const seen = new Set();
      const add = (control) => {
        if (!control || seen.has(control) || controlType(control) !== 'image') return;
        if (control.form && control.form !== form) return;
        seen.add(control);
        owned.push(control);
      };
      if (form.querySelectorAll) {
        for (const control of form.querySelectorAll('input')) add(control);
      }
      if (form.id && document.querySelectorAll && window.CSS && CSS.escape) {
        const selector = 'input[form="' + CSS.escape(form.id) + '"]';
        for (const control of document.querySelectorAll(selector)) add(control);
      }
      return owned;
    }
    function controlChangesRequest(control, field) {
      if (!control || control === field) return false;
      const type = controlType(control);
      if (type === 'password' || type === 'file') return true;
      if (control.disabled || control.matches?.(':disabled')) return false;
      if (submitterChangesRequest(control)) return true;
      const tag = String(control.tagName || '').toUpperCase();
      if (tag === 'BUTTON' || (tag === 'INPUT' && (type === 'submit' || type === 'button' || type === 'reset' || type === 'image'))) return false;
      if (tag === 'FIELDSET' || tag === 'OBJECT' || tag === 'OUTPUT') return false;
      const controlName = control.getAttribute ? control.getAttribute('name') : control.name;
      if (controlName == null || String(controlName) === '') return false;
      if (tag === 'INPUT' && (type === 'checkbox' || type === 'radio')) return Boolean(control.checked);
      return true;
    }
    function searchUrlTemplate(url, key) {
      url.hash = '';
      url.username = '';
      url.password = '';
      url.search = '';
      const query = new URLSearchParams([[key, '']]).toString() + '{query}';
      return scrub(redactSensitiveBodyText(url.toString()) + '?' + query);
    }
    function searchFormTemplate(form, field) {
      if (!form || !form.getAttribute) return null;
      if (submissionMethod(form) !== 'get') return null;
      const fieldName = field.getAttribute && field.getAttribute('name');
      if (!fieldName) return null;
      const directionName = field.getAttribute && field.getAttribute('dirname');
      if (directionName != null) return null;
      const formElementsDescriptor = typeof HTMLFormElement !== 'undefined'
        ? Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, 'elements')
        : null;
      const elements = formElementsDescriptor && formElementsDescriptor.get
        ? formElementsDescriptor.get.call(form)
        : form.elements;
      const controls = elements ? Array.from(elements) : [];
      if (controls.some((control) => controlChangesRequest(control, field))) return null;
      if (imageSubmitters(form).some((control) => control !== field && submitterChangesRequest(control))) return null;
      const reflected = typeof form.action === 'string' ? form.action : '';
      const raw = String(form.getAttribute('action') || '');
      const base = document.baseURI || window.location.href;
      const action = reflected ? new URL(reflected) : (raw ? new URL(raw, base) : new URL(window.location.href));
      if (action.protocol !== 'http:' && action.protocol !== 'https:') return null;
      return searchUrlTemplate(action, fieldName);
    }
    const fields = [];
    const toggles = [];
    const links = [];
    let template = '';
    let templateFrom = '';
    const SEARCH_SELECTOR = 'input, textarea, button, a[href], [role="searchbox"], [role="button"]';
    const nodes = [];
    for (const root of domRoots(document)) {
      for (const node of ignoreError(() => root.querySelectorAll(SEARCH_SELECTOR), [])) nodes.push(node);
    }
    for (const el of nodes) {
      const tag = String(el.tagName || '').toUpperCase();
      if (fields.length < 5 && searchCandidateShown(el) && isField(el)) {
        const name = safeText((el.getAttribute && el.getAttribute('name')) || 'q');
        fields.push({ ref: refOf(el), label: labelOf(el), hidden: false, name });
        if (!template && (tag === 'INPUT' || tag === 'TEXTAREA')) {
          const ownerForm = 'form' in el ? el.form : (el.closest ? el.closest('form') : null);
          const formTemplate = ignoreError(() => searchFormTemplate(ownerForm, el), null);
          if (formTemplate) {
            template = formTemplate;
            templateFrom = 'form';
          }
        }
        continue;
      }
      const text = clipText(safeText((typeof el.innerText === 'string' ? el.innerText : el.textContent) || labelOf(el)), 60);
      const href = (el.getAttribute && el.getAttribute('href')) || '';
      if (tag === 'A' && href && links.length < 5 && /search|검색|찾기/i.test(text + ' ' + href) && searchCandidateShown(el)) {
        links.push({ ref: refOf(el), text, href: clipText(redactSensitiveBodyText(scrub(publicPageUrl(href))), 180) });
        continue;
      }
      const role = el.getAttribute && el.getAttribute('role');
      const type = tag === 'INPUT' ? (el.type || el.getAttribute('type') || '').toLowerCase() : '';
      const inputButton = type === 'button' || type === 'submit';
      if (toggles.length < 5 && (tag === 'BUTTON' || role === 'button' || inputButton) && searchCandidateShown(el) &&
          !controlDisabled(el) &&
          el.getAttribute('aria-expanded') !== 'true') {
        const label = labelOf(el, inputButton ? clean(el.value ?? el.getAttribute('value')) : '');
        if (/search|검색|찾기/i.test(label || text)) toggles.push({ ref: refOf(el), text: label || text });
      }
    }
    if (!template) {
      const addressTemplate = ignoreError(() => {
        const current = new URL(window.location.href);
        const keys = ['q', 'query', 'search', 'keyword', 's', 'k'];
        const key = keys.find((name) => current.searchParams.has(name));
        return key ? searchUrlTemplate(current, key) : null;
      }, null);
      if (addressTemplate) {
        template = addressTemplate;
        templateFrom = 'address';
      }
    }
    return {
      ok: true,
      searchable: fields.length > 0 || toggles.length > 0 || links.length > 0 || Boolean(template),
      template,
      templateFrom,
      fields,
      toggles: fields.length ? [] : toggles,
      links,
    };
  })()`;
}
