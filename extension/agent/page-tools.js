import { ignoreError } from './ignore-error.js';

export function textDigest(text) {
  let hash = 2166136261;
  const src = String(text || '');
  for (let i = 0; i < src.length; i += 1) {
    hash ^= src.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function clampInt(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.round(number)));
}

export const ACTION_RESULT_CAP = 4000;

export function clipText(text, cap) {
  const value = String(text ?? '');
  if (value.length <= cap) return value;
  return value.slice(0, snapCut(value, 0, cap));
}

export function clipSnippet(text, cap) {
  const value = String(text ?? '');
  if (!value) return '';
  if (value.length <= cap) return value;
  const cut = snapCut(value, 0, Math.max(1, cap - 1));
  return `${value.slice(0, cut)}…`;
}

export function capText(text, cap, total, lowerBound = false) {
  const value = String(text ?? '');
  const length = total == null ? value.length : total;
  if (value.length <= cap && length <= cap) return value;
  const cut = snapCut(value, 0, Math.min(cap, value.length));
  return `${value.slice(0, cut)}\n[truncated: showing ${cut} of ${lowerBound ? 'at least ' : ''}${length} chars]`;
}

export function capTextWithin(text, cap, lowerBound = false) {
  const value = String(text ?? '');
  if (value.length <= cap) return value;
  const markerFor = (cut) => `\n[truncated: showing ${cut} of ${lowerBound ? 'at least ' : ''}${value.length} chars]`;
  let cut = snapCut(value, 0, Math.max(0, cap));
  let marker = markerFor(cut);
  while (cut > 0 && cut + marker.length > cap) {
    cut = snapCut(value, 0, Math.max(0, Math.min(cut - 1, cap - marker.length)));
    marker = markerFor(cut);
  }
  if (cut + marker.length <= cap) return `${value.slice(0, cut)}${marker}`;
  return cap > 0 ? '…' : '';
}

export function capTextOnce(text, cap) {
  const value = String(text ?? '');
  const marked = value.match(/^([\s\S]*)\n\[truncated: showing (\d+) of (at least )?(\d+) chars\]$/);
  if (marked && marked[1].length === Number(marked[2])) {
    if (Number(marked[2]) <= cap) return value;
    return capText(marked[1], cap, Number(marked[4]), Boolean(marked[3]));
  }
  return capText(value, cap);
}

export function pageTextCapInline(expr, cap = ACTION_RESULT_CAP) {
  return `(() => { ${textHelpersSource()} return capText(String(${expr} == null ? '' : ${expr}), ${Number(cap)}); })()`;
}

function isDomNode(value) {
  if (!value || typeof value !== 'object') return false;
  if (typeof Node === 'function' && value instanceof Node) return true;
  if (typeof value.nodeType === 'number' && value.nodeType >= 1 && value.nodeType <= 11) {
    return typeof value.nodeName === 'string' || typeof value.tagName === 'string' || 'textContent' in value;
  }
  return typeof value.tagName === 'string'
    && ('textContent' in value || 'innerText' in value || typeof value.getAttribute === 'function' || typeof value.querySelector === 'function');
}

function summarizeDomNode(node) {
  const tag = String(node.tagName || node.nodeName || '').toLowerCase();
  const attrId = typeof node.getAttribute === 'function' ? node.getAttribute('id') : null;
  const id = typeof attrId === 'string' && attrId ? attrId : (typeof node.id === 'string' ? node.id : '');
  const rawText = typeof node.innerText === 'string' && node.innerText.trim()
    ? node.innerText
    : String(node.textContent ?? '');
  const text = clipText(rawText.replace(/\s+/g, ' ').trim(), 200);
  return { tag, id, text };
}

export function serializePageValue(value) {
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'bigint') return String(value);
  const ancestors = [];
  const text = JSON.stringify(value, function (_key, current) {
    if (typeof current === 'bigint') return String(current);
    if (!current || typeof current !== 'object') return current;
    while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) {
      ancestors.pop();
    }
    if (ancestors.includes(current)) return '[Circular]';
    if (isDomNode(current)) return summarizeDomNode(current);
    if ((typeof NodeList === 'function' && current instanceof NodeList) || (typeof HTMLCollection === 'function' && current instanceof HTMLCollection)) {
      const list = Array.from(current);
      ancestors.push(current, list);
      return list;
    }
    ancestors.push(current);
    return current;
  });
  if (typeof text !== 'string') {
    throw new Error(`Unserializable value: ${typeof value}`);
  }
  return text;
}

export function textHelpersSource() {
  return [snapCut, clipText, capText, capTextWithin, isDomNode, summarizeDomNode, serializePageValue].map((fn) => fn.toString()).join('\n');
}

export function snapCut(text, start, index) {
  if (index >= text.length) return text.length;
  if (index <= start) return index;
  const prev = text.charCodeAt(index - 1);
  if (prev < 0xD800 || prev > 0xDBFF) return index;
  return index - 1;
}

function cutAt(text, start, budget) {
  if (text.length - start <= budget) return text.length;
  const window = text.slice(start, start + budget);
  const floor = Math.floor(budget * 0.4);
  const patterns = [/\n\n/g, /[.!?。]\s/g, /\n/g, /\s/g];
  for (const pattern of patterns) {
    let end = -1;
    pattern.lastIndex = 0;
    let match = pattern.exec(window);
    while (match) {
      const at = match.index + match[0].length;
      if (at >= floor) end = at;
      match = pattern.exec(window);
    }
    if (end > 0) return snapCut(text, start, start + end);
  }
  return snapCut(text, start, start + budget);
}

export function sliceRead(text, { cursor = '', maxLength = 8000 } = {}) {
  const full = String(text || '');
  const budget = clampInt(maxLength, 200, 20000, 8000);
  let start = 0;
  if (cursor) {
    const parsed = /^(\d+)\.([0-9a-f]{8})$/.exec(String(cursor).trim());
    if (!parsed) return { invalid: true };
    start = Number(parsed[1]);
    if (start < 0 || start > full.length) return { stale: true, length: full.length };
    if (textDigest(full.slice(0, start)) !== parsed[2]) return { stale: true, length: full.length };
  }
  const end = cutAt(full, start, budget);
  const atEnd = end >= full.length;
  const continuableTail = atEnd && start < full.length && /\s$/.test(full);
  const truncated = end < full.length || continuableTail;
  return {
    content: full.slice(start, end).replace(/\s+$/g, ''),
    offset: start,
    length: full.length,
    truncated,
    cursor: truncated ? `${end}.${textDigest(full.slice(0, end))}` : '',
  };
}

function fitCells(row, fits) {
  if (fits(row)) return row;
  const shownAt = (cap) => row.map((cell) => (cell.length <= cap ? cell : `${clipText(cell, cap)}…`));
  if (!fits(shownAt(0))) return null;
  let lo = 0;
  let hi = Math.max(...row.map((cell) => cell.length));
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (fits(shownAt(mid))) lo = mid;
    else hi = mid;
  }
  return shownAt(lo);
}

export function sliceTable(table, { maxRows, maxLength = 8000, format = 'tsv' } = {}) {
  const json = format === 'json';
  const headers = Array.isArray(table?.headers) ? table.headers : null;
  const rows = Array.isArray(table?.rows) ? table.rows : [];
  const budget = clampInt(maxLength, 200, 20000, 8000);
  const limit = maxRows == null ? Infinity : clampInt(maxRows, 1, 1000, Infinity);
  const encode = (headRow, list) => (json
    ? JSON.stringify({ headers: headRow, rows: list })
    : [headRow, ...list].filter(Boolean).map((row) => row.join('\t')).join('\n'));
  const first = rows[0] || null;
  const reserved = first ? [first.map((cell) => (cell ? '…' : ''))] : [];
  const minimal = encode(headers ? headers.map((cell) => (cell ? '…' : '')) : null, reserved).length;
  if (minimal > budget) return { tooWide: true, budget, minLength: minimal, total: rows.length };
  const head = headers ? fitCells(headers, (shown) => encode(shown, reserved).length <= budget) : null;
  let clipped = head !== headers;
  const picked = [];
  let end = 0;
  while (end < rows.length && picked.length < limit) {
    const whole = rows[end];
    if (encode(head, [...picked, whole]).length <= budget) {
      picked.push(whole);
      end += 1;
      continue;
    }
    if (picked.length) break;
    picked.push(fitCells(whole, (shown) => encode(head, [shown]).length <= budget));
    clipped = true;
    end += 1;
    break;
  }
  return {
    content: encode(head, picked),
    offset: 0,
    count: picked.length,
    total: rows.length,
    clipped,
    truncated: end < rows.length,
  };
}

export function formatSearchDetail(result) {
  if (!result?.searchable) {
    return 'searchable=false. This page has no search box, search link, or search URL.';
  }
  const lines = ['searchable=true'];
  if (result.frame) lines.push(`frame sessionId=${result.frame.sessionId || '-'} frameId=${result.frame.frameId || '-'} url=${publicPageUrl(result.frame.url)}`);
  if (result.template) lines.push(`template (${result.templateFrom || 'url'}): ${result.template}`);
  for (const field of result.fields || []) {
    lines.push(`field ref=${field.ref || '-'} hidden=${Boolean(field.hidden)} "${field.label || ''}"`);
  }
  for (const toggle of result.toggles || []) {
    lines.push(`toggle ref=${toggle.ref || '-'} "${toggle.text || ''}"`);
  }
  for (const link of result.links || []) {
    lines.push(`link ref=${link.ref || '-'} "${link.text || ''}" ${link.href || ''}`);
  }
  return lines.join('\n');
}

export function formatToolsDetail(result) {
  const lines = [`api=${result?.api || 'modelContext'}`];
  for (const tool of result?.tools || []) {
    const schema = ignoreError(() => (tool.inputSchema ? ` schema=${JSON.stringify(tool.inputSchema).slice(0, 300)}` : ''), '');
    lines.push(`tool ${tool.name}: ${tool.description || ''}${schema}`);
  }
  return lines.join('\n');
}

export function publicPageUrl(url) {
  const bare = String(url ?? '').split(/[?#]/)[0];
  return bare.replace(/^([a-z][a-z\d+.-]*:\/\/)[^/]*@/i, '$1');
}

export const MAX_PDF_BYTES = 50 * 1024 * 1024;

export function countPdfPages(pdfString) {
  if (typeof pdfString !== 'string') return 1;
  const pagesDictRegex = /<<[^>]*\/Type\s*\/Pages[^>]*>>/gs;
  let match;
  while ((match = pagesDictRegex.exec(pdfString)) !== null) {
    const dict = match[0];
    const countMatch = dict.match(/\/Count\s+(\d+)/);
    if (countMatch) {
      const parsed = parseInt(countMatch[1], 10);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  const pageMatches = pdfString.match(/\/Type\s*\/Page\b/g);
  if (pageMatches && pageMatches.length > 0) {
    return pageMatches.length;
  }
  const anyCount = pdfString.match(/\/Count\s+(\d+)/);
  if (anyCount) {
    const parsed = parseInt(anyCount[1], 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 1;
}

export function sanitizePdfFilename(filename, targetTitle = '') {
  let name = String(filename || '').trim();
  if (name) {
    name = name.replace(/[/\\?%*:|"<>]/g, '_').trim();
  }
  if (!name && targetTitle) {
    const cleanTitle = String(targetTitle).replace(/[/\\?%*:|"<>]/g, '').trim().slice(0, 60);
    if (cleanTitle) {
      name = cleanTitle;
    }
  }
  if (!name) {
    name = `page-${Date.now()}`;
  }
  if (!/\.pdf$/i.test(name)) {
    name += '.pdf';
  }
  return name;
}

export function decodeBase64Pdf(base64) {
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(base64, 'base64');
    return {
      byteLength: buf.length,
      binaryString: buf.toString('latin1'),
      createBlob: () => (typeof Blob !== 'undefined' ? new Blob([buf], { type: 'application/pdf' }) : buf),
    };
  }
  const binaryString = atob(base64);
  const len = binaryString.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return {
    byteLength: len,
    binaryString,
    createBlob: () => (typeof Blob !== 'undefined' ? new Blob([bytes], { type: 'application/pdf' }) : bytes),
  };
}

export function saveBlobToFile(blob, filename) {
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const url = typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' ? URL.createObjectURL(blob) : '';
    if (url) {
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => {
        try { URL.revokeObjectURL(url); } catch (_) {}
      }, 10000);
      return true;
    }
  }
  return false;
}
