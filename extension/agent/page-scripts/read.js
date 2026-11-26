import { clearAgyRefs, composePageTextSource, INTERACTIVE_QUERY, labelHelpersSource, pageModalHelpersSource, stripPrivateUse } from '../dom-snapshot.js';
import { createInteractionScope } from '../interaction-scope.js';
import { ignoreErrorSource } from '../ignore-error.js';
import { ACTION_RESULT_CAP, clampInt, clipText, pageTextCapInline, textHelpersSource } from '../page-tools.js';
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
      if (typeof el.checkVisibility !== 'function') return true;
      try { return el.checkVisibility({ visibilityProperty: true, checkVisibilityCSS: true, checkOpacity: true }); } catch (e) { return true; }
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
        const text = maskSensitivePlainText(String(node.data || '').replace(/\\s+/g, ' '));
        const at = text.toLowerCase().indexOf(needle);
        if (at >= 0) { const from = Math.max(0, at - 20); const low = text.charCodeAt(from); const start = from > 0 && low >= 0xDC00 && low <= 0xDFFF ? from - 1 : from; texts.push({ holder, slot: node.assignedSlot || null, text: text.slice(start) }); }
      }
    }
    function walk(root, acc, texts) {
      if (!root || typeof root.querySelectorAll !== 'function') return;
      let nodes = [];
      nodes = ignoreError(() => Array.from(root.querySelectorAll('a,area,button,input,textarea,select,h1,h2,h3,h4,p,li,label,[role],[data-agy-ref]')), []);
      for (const el of nodes) acc.push(el);
      collectTextHolders(root, texts);
      let hosts = [];
      hosts = ignoreError(() => Array.from(root.querySelectorAll('*')), []);
      for (const host of hosts) if (host.shadowRoot) walk(host.shadowRoot, acc, texts);
    }
    function clean(value) {
      return String(value || '').replace(/\\s+/g, ' ').trim();
    }
    function attrOf(el, name) {
      return (el && typeof el.getAttribute === 'function' && el.getAttribute(name)) || '';
    }
    function listable(el) {
      if (!ignoreError(() => el.matches(${JSON.stringify(INTERACTIVE_QUERY)}), false)) return false;
      const box = elementRectOf(el);
      return box.width > 0 && box.height > 0;
    }
    function computedNameOf(el, embeddedValues = true) {
      if (!listable(el)) return '';
      return ignoreError(() => accessibleName(el, attrOf(el, 'aria-label'), embeddedValues), '');
    }
    function isSensitive(el) {
      if (!el) return false;
      if (isSensitiveValueControl(el) || hasInheritedSensitiveAncestor(el)) return true;
      const flags = sensitiveValueFlags(el, computedNameOf(el, false));
      return isSensitiveValue(flags) || attrOf(el, 'type').toLowerCase() === 'password';
    }
    const sensitiveDescendantCache = new WeakMap();
    function hasSensitiveDescendant(root) {
      if (!root || typeof root !== 'object') return false;
      if (sensitiveDescendantCache.has(root)) return sensitiveDescendantCache.get(root);
      let found = false;
      const stack = Array.from(childNodesOf(root) || []);
      while (stack.length) {
        const node = stack.pop();
        if (!node || node.nodeType !== 1) continue;
        if (isSensitiveValueControl(node)) {
          found = true;
          break;
        }
        for (const child of childNodesOf(node) || []) stack.push(child);
      }
      sensitiveDescendantCache.set(root, found);
      return found;
    }
    function safeContainerText(node) {
      if (!node) return '';
      if (node.nodeType === 3) return node.textContent || '';
      if (node.nodeType !== 1 || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/i.test(node.tagName || '') || isSensitiveValueControl(node)) return '';
      return Array.from(childNodesOf(node) || [], safeContainerText).join(' ');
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
      if (isSensitive(el)) {
        if (!includeValue) return base;
        const rawText = clean(el.innerText || el.textContent || '');
        return [...base, maskSensitive ? maskSensitiveText(val || rawText) : (val || rawText)];
      }
      if (hasSensitiveDescendant(el)) {
        const safeText = maskSensitivePlainText(clean(safeContainerText(el)));
        return [...base, safeText, val];
      }
      return [
        ...base,
        maskSensitivePlainText(el.innerText || ''),
        maskSensitivePlainText(el.textContent || ''),
        val,
      ];
    }
    function blobOf(el) {
      return fieldsOf(el, { includeValue: false }).join(' ').replace(/\\s+/g, ' ').toLowerCase();
    }
    const blockedBy = (${createInteractionScope.toString()})();
    ${refOfSource()}
    function parentOrHost(node) {
      if (node.parentElement) return node.parentElement;
      const root = node.getRootNode && node.getRootNode();
      return root && root.host ? root.host : null;
    }
    function closestControlOrSelf(el) {
      for (let node = el; node; node = parentOrHost(node)) {
        if (refOf(node)) return node;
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
      if (blobOf(el).includes(needle)) matches.push(el);
    }
    const matched = new Set(matches);
    const labels = new Map();
    for (const { holder, slot, text } of texts) {
      const slotted = slot ? closestControlOrSelf(slot) : null;
      const target = slotted && slotted !== slot ? slotted : closestControlOrSelf(holder);
      if (matched.has(target) || !textHolderVisible(holder)) continue;
      matched.add(target);
      matches.push(target);
      labels.set(target, text);
    }
    if (!matches.length) return { ok: false, reason: 'not_found' };
    const actionable = matches.filter((el) => listable(el));
    const scoped = actionable.length ? actionable : matches;
    function isExactMatch(el) {
      return [labels.get(el), ...fieldsOf(el, { includeValue: false })].some((field) => clean(field).toLowerCase() === needle);
    }
    const exact = scoped.filter(isExactMatch);
    const preferred = exact.length ? exact : scoped;
    const withRef = preferred.filter((el) => refOf(el));
    const pool = withRef.length ? withRef : preferred;
    const containers = new Set();
    for (const el of pool) {
      for (let node = parentOrHost(el); node && !containers.has(node); node = parentOrHost(node)) containers.add(node);
    }
    const leaves = pool.filter((el) => !containers.has(el));
    const el = leaves[0] || pool[0];
    const host = imageMapHostOf(el);
    ignoreError(() => { (host || el).scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); });
    const interactive = listable(el);
    const blocked = interactive && (host ? (blockedBy(host) !== '' || blockedBy(el) === 'inert') : blockedBy(el) !== '');
    const listed = interactive && !blocked;
    if (listed) el.setAttribute('data-agy-found', '1');
    const candidates = [
      labels.get(el),
      ...fieldsOf(el, { maskSensitive: true }),
    ].map(clean).filter(Boolean);
    const label = candidates.find((item) => item.toLowerCase().includes(needle)) || candidates[0] || '';
    return { ok: true, listed, blocked, text: clipText(label, 80) };
  })()`;
}

export function buildReadTextScript(ref, storedSecretValues = []) {
  if (ref) {
    const cleanRef = sanitizeRef(ref);
    return `(() => {
      ${labelHelpersSource(storedSecretValues)}
      ${findRefSource(cleanRef)}
      const el = findRef();
      if (!el) return { ok: false, reason: 'not_found' };
      const tag = String(el.tagName || '').toUpperCase();
      const flags = sensitiveValueFlags(el, accessibleName(el, el.getAttribute('aria-label') || ''));
      const sensitive = isSensitiveValue(flags) || hasInheritedSensitiveAncestor(el);
      const needsTraversal = Boolean(el.shadowRoot) || Array.from(el.querySelectorAll?.('*') || [])
        .some((node) => node.shadowRoot || isSensitiveValueControl(node));
      function shadowAwareText(node, parentShown = true) {
        if (node.nodeType === 3) return parentShown ? (node.textContent || '') : '';
        if (node.nodeType !== 1 || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/i.test(node.tagName || '')) return '';
        if (node !== el && (/^(SELECT|DATALIST|OPTION|INPUT)$/i.test(node.tagName || '') || isSensitiveValueControl(node))) return '';
        const style = getComputedStyle(node);
        if (style.display === 'none' || style.contentVisibility === 'hidden') return '';
        const shown = style.visibility === 'visible';
        if (node.tagName === 'BR') return shown ? '\\n' : '';
        const block = shown && !['inline', 'contents', 'inline-block'].includes(style.display);
        let children = node.childNodes;
        if (node.shadowRoot) {
          children = node.shadowRoot.childNodes;
        } else if (node.tagName === 'SLOT' && typeof node.assignedNodes === 'function') {
          const assigned = node.assignedNodes({ flatten: true });
          if (assigned.length) children = assigned;
        }
        if (node.tagName === 'DETAILS' && !node.open) {
          const summary = Array.from(node.children).find((child) => child.tagName === 'SUMMARY');
          children = summary ? [summary] : [];
        }
        return (block ? '\\n' : '') + Array.from(children, (child) => shadowAwareText(child, shown)).join('') + (block ? '\\n' : '');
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
      const text = String(tag === 'SELECT'
        ? selectText(el, sensitive)
        : (tag === 'INPUT' || tag === 'TEXTAREA')
          ? (el.value == null ? '' : el.value)
          : (needsTraversal
            ? shadowAwareText(el).split('\\n').map((line) => line.replace(/\\s+/g, ' ').trim()).filter(Boolean).join('\\n')
            : (el.innerText || el.textContent || '')));
      if (sensitive) {
        return { ok: true, text: text ? ('(filled, ' + text.length + ' chars)') : '', source: 'ref ${cleanRef}' };
      }
      const masked = (tag === 'INPUT' || tag === 'TEXTAREA') ? text : maskSensitivePlainText(text);
      return { ok: true, text: masked, source: 'ref ${cleanRef}' };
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
  const locate = ref
    ? `${findRefSource(cleanRef)}
      const hit = findRef();
      if (!hit) return { ok: false, reason: 'not_found' };
      const el = hit.closest ? hit.closest(TABLE_SELECTOR) : null;
      if (!el || !tableEligible(el)) return { ok: false, reason: 'no_table' };
      const source = 'ref ${cleanRef}';`
    : `const el = collectTables(document).find(pickable) || null;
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
    ${pageModalHelpersSource()}
    ${textHelpersSource()}
    ${stripPrivateUse.toString()}
    const styleOf = styleFor(document);
    const activeModals = activeModalsIn(document, styleOf);
    const isPresentational = (node) => ['presentation', 'none'].includes(node.getAttribute('role'));
    const isHiddenNode = (node) => hiddenStyle(styleOf(node)) || (typeof node.checkVisibility === 'function' && !node.checkVisibility());
    const tableEligible = (node) => {
      if (isPresentational(node) || isHiddenNode(node) || styleOf(node).visibility === 'hidden') return false;
      if (!reachableNode(document, node, styleOf)) return false;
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
    let bounded = false;
    let columnsBounded = false;
    const cellText = (node, rendered) => {
      const plain = node.textContent;
      const source = rendered
        ? (node.innerText || plain || '')
        : (plain != null ? plain : (node.innerText || ''));
      const text = stripPrivateUse(String(source)).replace(/\\s+/g, ' ').trim();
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
    const declaredRows = Number.isInteger(declared) && declared >= 1 ? declared : null;
    const indices = visible.map(rowIndexOf);
    let renderedOnly = declaredRows != null && declaredRows > rowNodes.length;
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
    const windowEnd = START + ROW_CAP;
    visible.forEach((row, r) => {
      const cells = cellsOf(row).filter((cell) => !hiddenStyle(styleOf(cell)));
      const isHeader = cells.length > 0 && cells.every(isHeaderCell);
      const asHeader = headerOpen && isHeader;
      const bodyIndex = bodyCount;
      const showSpan = (rowSpan) => asHeader || (bodyIndex < windowEnd && bodyIndex + rowSpan > START);
      let col = 0;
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
        if (rawRowSpan === 0) {
          const group = rowGroupOf(row);
          let end = r + 1;
          while (end < visible.length && rowGroupOf(visible[end]) === group) end += 1;
          rawRowSpan = Math.max(1, end - r);
        }
        const colSpan = Math.min(rawColSpan, MAX_COLUMNS - col);
        const rowSpan = Math.min(rawRowSpan, visible.length - r);
        if (colSpan < rawColSpan) columnsBounded = true;
        if (colSpan < 1 || rowSpan < 1) continue;
        const keyed = cellText(cell, false);
        const shown = showSpan(rawRowSpan) ? cellText(cell, true) : null;
        const entry = { id: r + ':' + col, text: shown ? shown.text : keyed.text, clipped: Boolean(shown && shown.clipped) };
        mix(entry.id);
        mix(keyed.text);
        for (let dc = 0; dc < colSpan; dc += 1) cover[col + dc] = { remaining: rowSpan, entry };
        if (col + colSpan > width) width = col + colSpan;
        col += colSpan;
      }
      if (cover.length > width) width = cover.length;
      const snap = [];
      let any = false;
      for (let c = 0; c < cover.length; c += 1) {
        if (!occupied(c)) continue;
        snap[c] = cover[c].entry;
        any = true;
      }
      for (let c = 0; c < cover.length; c += 1) {
        if (!cover[c]) continue;
        cover[c].remaining -= 1;
        if (cover[c].remaining <= 0) cover[c] = null;
      }
      mix(indices[r] == null ? '' : indices[r]);
      if (!any) return;
      if (asHeader) {
        headerSnaps.push(snap);
        headerAria.push(indices[r]);
        return;
      }
      headerOpen = false;
      bodyCount += 1;
      if (bodyIndex < START || bodySnaps.length >= ROW_CAP) return;
      bodySnaps.push({ cells: snap, aria: indices[r] });
    });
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
    mix(renderedOnly ? 1 : 0);
    mix(bodyCount);
    mix(width);
    const digest = (hash >>> 0).toString(16).padStart(8, '0');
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
      for (let c = 0; c < width; c += 1) size += ((snap[c] && snap[c].text) ? snap[c].text.length : 0) + 1;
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
    const snapClipped = (snap) => {
      for (let c = 0; c < snap.length; c += 1) if (snap[c] && snap[c].clipped) return true;
      return false;
    };
    if (headerSnaps.some(snapClipped) || bodySnaps.some((snap) => snapClipped(snap.cells))) bounded = true;
    const textAt = (snap, c) => (snap[c] ? snap[c].text : '');
    const headers = headerShown > 0
      ? Array.from({ length: width }, (_, c) => {
        const seen = new Set();
        const parts = [];
        for (const snap of headerSnaps) {
          const entry = snap[c];
          if (!entry || seen.has(entry.id)) continue;
          seen.add(entry.id);
          if (entry.text) parts.push(entry.text);
        }
        return parts.join(' / ');
      })
      : null;
    const body = bodySnaps.map((snap) => Array.from({ length: width }, (_, c) => textAt(snap.cells, c)));
    const table = { headers, rows: body };
    if (bounded) table.bounded = true;
    if (columnsBounded) table.columnsBounded = true;
    if (declaredRows != null || indices.some((index) => index != null)) {
      table.coverage = { declaredRows, rowIndices: bodySnaps.map((snap) => snap.aria), renderedOnly };
    }
    return { ok: true, source, table, paging: { offset: START, total: bodyCount, digest } };
  })()`;
}

export function buildWaitProbeScript({ ref, text, url, state } = {}) {
  const cleanRef = ref ? String(sanitizeRef(ref)) : '';
  const payload = JSON.stringify({
    ref: cleanRef,
    text: clipText(String(text || ''), 200),
    url: clipText(String(url || ''), 300),
    state: state === 'hidden' ? 'hidden' : 'visible',
  });
  const finder = cleanRef ? findRefSource(cleanRef) : 'function findRef() { return null; }';
  return `(() => {
    const want = ${payload};
    ${finder}
    if (want.url && !String(location.href || '').includes(want.url)) {
      return { matched: false, detail: 'url waiting' };
    }
    ${composePageTextSource()}
    function normalizeText(value) {
      return String(value || '').replace(/\\s+/g, ' ').toLowerCase();
    }
    function safeBodyText(root) {
      if (!root) return '';
      if (!root.childNodes || typeof getComputedStyle !== 'function') return '';
      function walk(node, parentShown = true) {
        if (node.nodeType === 3) return parentShown ? (node.textContent || '') : '';
        if (node.nodeType !== 1 || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/i.test(node.tagName || '')) return '';
        const style = getComputedStyle(node);
        if (style.display === 'none' || style.contentVisibility === 'hidden') return '';
        if (isSensitiveValueControl(node)) {
          if (isEditableElement(node)) return '';
          const actionsOf = (parent) => Array.from(parent.childNodes, (child) => {
            if (child.nodeType !== 1) return '';
            if (isActionControl(child) && !hasInheritedSensitiveAncestor(child)) return '\\n' + walk(child, style.visibility === 'visible');
            return actionsOf(child);
          }).join('');
          return actionsOf(node);
        }
        if (hasInheritedSensitiveAncestor(node)) return '';
        const shown = style.visibility === 'visible';
        if (node.tagName === 'BR') return shown ? '\\n' : '';
        const block = shown && !['inline', 'contents', 'inline-block'].includes(style.display);
        let children = node.childNodes;
        if (node.shadowRoot) {
          children = node.shadowRoot.childNodes;
        } else if (node.tagName === 'SLOT' && typeof node.assignedNodes === 'function') {
          const assigned = node.assignedNodes({ flatten: true });
          if (assigned.length) children = assigned;
        }
        if (node.tagName === 'DETAILS' && !node.open) {
          const summary = Array.from(node.children).find((child) => child.tagName === 'SUMMARY');
          children = summary ? [summary] : [];
        }
        return (block ? '\\n' : '') + Array.from(children, (child) => walk(child, shown)).join('') + (block ? '\\n' : '');
      }
      return walk(root);
    }
    function textOk() {
      if (!want.text) return true;
      const needle = normalizeText(want.text);
      let bodyText = '';
      try { bodyText = maskSensitivePlainText(safeBodyText(document.body)); } catch (e) { bodyText = ''; }
      if (normalizeText(bodyText).includes(needle)) return true;
      let composed = '';
      try { composed = composePageText(document); } catch (e) { composed = ''; }
      return normalizeText(composed).includes(needle);
    }
    ${elementShownSource(1)}
    function refOk() {
      if (!want.ref) return true;
      return shown(findRef());
    }
    const present = textOk() && refOk();
    const matched = want.state === 'hidden' ? !present : present;
    const detail = matched
      ? (want.url && !want.text && !want.ref ? 'url contains ' + want.url : want.state)
      : 'waiting';
    return { matched, present, urlMatched: true, detail };
  })()`;
}

export function buildFindSearchScript() {
  return `(() => {
    ${ignoreErrorSource()}
    ${labelHelpersSource()}
    function clean(value) {
      return String(value || '').replace(/\\s+/g, ' ').trim();
    }
    ${elementShownSource(2)}
    ${refOfSource()}
    function labelOf(el) {
      const aria = el.getAttribute && el.getAttribute('aria-label');
      const placeholder = el.getAttribute && el.getAttribute('placeholder');
      const name = el.getAttribute && el.getAttribute('name');
      return clipText(clean(accessibleName(el, aria, true) || placeholder || name || el.id || ''), 80);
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
    const SEARCH_SELECTOR = 'input, textarea, button, a[href], [role="searchbox"], [role="button"]';
    function collectNodes(root, out) {
      try {
        out.push(...Array.from(root.querySelectorAll(SEARCH_SELECTOR)));
      } catch (e) {}
      let hosts = [];
      try {
        hosts = Array.from(root.querySelectorAll('*'));
      } catch (e) {}
      for (const host of hosts) {
        if (host.shadowRoot) collectNodes(host.shadowRoot, out);
      }
      return out;
    }
    const nodes = collectNodes(document, []);
    for (const el of nodes) {
      const tag = String(el.tagName || '').toUpperCase();
      if (isField(el) && fields.length < 5) {
        const name = (el.getAttribute && el.getAttribute('name')) || 'q';
        fields.push({ ref: refOf(el), label: labelOf(el), hidden: !shown(el), name });
        if (!template && el.closest) {
          const form = el.closest('form');
          const method = form && form.getAttribute ? String(form.getAttribute('method') || 'get').toLowerCase() : '';
          if (form && method !== 'post') {
            const formTemplate = ignoreError(() => {
              const action = new URL((form.getAttribute && form.getAttribute('action')) || window.location.href, window.location.href);
              action.searchParams.set(name, '{query}');
              return action.toString().replace(/%7Bquery%7D/ig, '{query}');
            }, null);
            if (formTemplate) {
              template = formTemplate;
              templateFrom = 'form';
            }
          }
        }
        continue;
      }
      const text = clipText(clean((el.innerText || el.textContent || labelOf(el))), 60);
      const href = (el.getAttribute && el.getAttribute('href')) || '';
      if (tag === 'A' && href && /search|검색|찾기/i.test(text + ' ' + href) && links.length < 5) {
        links.push({ ref: refOf(el), text, href: clipText(String(href), 180) });
        continue;
      }
      const role = el.getAttribute && el.getAttribute('role');
      if ((tag === 'BUTTON' || role === 'button') && /search|검색|찾기/i.test(text) && toggles.length < 5) {
        toggles.push({ ref: refOf(el), text });
      }
    }
    if (!template) {
      const addressTemplate = ignoreError(() => {
        const current = new URL(window.location.href);
        const keys = ['q', 'query', 'search', 'keyword', 's', 'k'];
        const key = keys.find((name) => current.searchParams.has(name));
        if (!key) return null;
        current.searchParams.set(key, '{query}');
        return current.toString().replace(/%7Bquery%7D/ig, '{query}');
      }, null);
      if (addressTemplate) {
        template = addressTemplate;
        templateFrom = 'address';
      }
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
    ${ignoreErrorSource()}
    ${textHelpersSource()}
    const request = ${payload};
    function contexts() {
      const found = [];
      ignoreError(() => { if (document.modelContext) found.push({ api: 'document.modelContext', ctx: document.modelContext }); });
      ignoreError(() => { if (navigator.modelContext) found.push({ api: 'navigator.modelContext', ctx: navigator.modelContext }); });
      return found;
    }
    async function toolsOf(entry) {
      const ctx = entry.ctx || {};
      try {
        if (typeof ctx.getTools === 'function') {
          const listed = await ctx.getTools();
          return { list: Array.isArray(listed) ? listed : [], registered: true };
        }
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
              description: clipText(String(tool.description || ''), 240),
              inputSchema: tool.inputSchema || tool.parameters || null,
            });
          }
          return { entry, tools, error: got.error };
        })
      );
      for (const res of results) {
        if (res.tools.length) return { ok: true, api: res.entry.api, tools: res.tools };
      }
      return { ok: false, reason: results.find((res) => res.error)?.error || 'no_site_tools' };
    }
    let lookupError = '';
    for (const entry of entries) {
      const got = await toolsOf(entry);
      if (got.error) {
        lookupError ||= got.error;
        continue;
      }
      const tool = (got.list || []).find((item) => item && item.name === request.name);
      if (!tool) continue;
      try {
        let value;
        if (got.registered && typeof entry.ctx.executeTool === 'function') value = await entry.ctx.executeTool(tool, request.args || {});
        else if (typeof tool.execute === 'function') value = await tool.execute(request.args || {});
        else if (typeof entry.ctx.callTool === 'function') value = await entry.ctx.callTool(request.name, request.args || {});
        else if (typeof entry.ctx.executeTool === 'function') value = await entry.ctx.executeTool(request.name, request.args || {});
        else return { ok: false, reason: 'not_callable' };
        const text = serializePageValue(value);
        return { ok: true, detail: ${pageTextCapInline('text', ACTION_RESULT_CAP)} };
      } catch (err) {
        return { ok: false, reason: clipText(String(err && err.message ? err.message : err), 300) };
      }
    }
    return { ok: false, reason: lookupError || 'tool_not_found' };
  })()`;
}

export function buildPageScript(code) {
  const source = JSON.stringify(String(code ?? ''));
  return `(async () => {
    ${textHelpersSource()}
    try {
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
      const fn = new AsyncFunction(${source});
      const value = await fn();
      const text = serializePageValue(value);
      return { ok: true, value: ${pageTextCapInline('text', ACTION_RESULT_CAP)} };
    } catch (err) {
      return { ok: false, reason: clipText(String(err && err.message ? err.message : err), 500) };
    }
  })()`;
}

export function buildClearRefsScript() {
  return `(() => {
    const clearAgyRefs = ${clearAgyRefs.toString()};
    clearAgyRefs(document, new Set());
  })()`;
}
