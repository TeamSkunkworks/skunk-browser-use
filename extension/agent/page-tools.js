import { ignoreError } from '../shared/ignore-error.js';
import { serializeTableRows } from '../shared/answer-tables.js';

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
export const JAVASCRIPT_RESULT_MIN = 200;
export const JAVASCRIPT_RESULT_MAX = 20000;
export const DIALOG_MESSAGE_CAP = 1000;

export function javascriptResultCap(maxLength) {
  if (maxLength == null || (typeof maxLength === 'string' && maxLength.trim() === '')) return ACTION_RESULT_CAP;
  return clampInt(maxLength, JAVASCRIPT_RESULT_MIN, JAVASCRIPT_RESULT_MAX, ACTION_RESULT_CAP);
}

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

export function clipAppendEllipsis(text, cap) {
  const value = String(text ?? '');
  if (value.length <= cap) return value;
  return `${value.slice(0, snapCut(value, 0, cap))}…`;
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
  const type = value.nodeType;
  return Number.isInteger(type) && type >= 1 && type <= 12
    && typeof value.nodeName === 'string' && typeof value.cloneNode === 'function';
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
  const span = full.slice(start, end);
  return {
    content: span.replace(/\s+$/g, ''),
    span,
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

export function sliceTable(table, { maxRows, maxLength = 8000, format = 'tsv', profile } = {}) {
  const json = format === 'json';
  const headers = Array.isArray(table?.headers) ? table.headers : null;
  const rows = Array.isArray(table?.rows) ? table.rows : [];
  const budget = clampInt(maxLength, 200, 20000, 8000);
  const limit = maxRows == null ? Infinity : clampInt(maxRows, 1, 1000, Infinity);
  const note = (count) => {
    if (!profile) return;
    profile.encodedRows = (profile.encodedRows || 0) + count;
  };
  const encode = (headRow, list) => {
    note(list.length);
    return json
      ? JSON.stringify({ headers: headRow, rows: list })
      : [headRow, ...list].filter(Boolean).map((row) => row.join('\t')).join('\n');
  };
  const first = rows[0] || null;
  const reserved = first ? [first.map((cell) => (cell ? '…' : ''))] : [];
  const minimal = encode(headers ? headers.map((cell) => (cell ? '…' : '')) : null, reserved).length;
  if (minimal > budget) return { tooWide: true, budget, minLength: minimal, total: rows.length };
  const head = headers ? fitCells(headers, (shown) => encode(shown, reserved).length <= budget) : null;
  let clipped = head !== headers;
  const picked = [];
  let end = 0;
  const jsonPrefix = json ? `{"headers":${JSON.stringify(head)},"rows":[` : '';
  let jsonRowsLen = 0;
  const tsvHead = !json && head ? head.join('\t') : null;
  let tsvLen = tsvHead == null ? 0 : tsvHead.length;
  let tsvPieces = tsvHead == null ? 0 : 1;
  while (end < rows.length && picked.length < limit) {
    const whole = rows[end];
    const pieceLen = json ? (JSON.stringify(whole) ?? 'null').length : (whole ? whole.join('\t').length : null);
    note(1);
    const nextLen = json
      ? jsonPrefix.length + jsonRowsLen + (picked.length ? 1 : 0) + pieceLen + 2
      : (pieceLen == null ? tsvLen : tsvLen + (tsvPieces ? 1 : 0) + pieceLen);
    if (nextLen <= budget) {
      if (json) jsonRowsLen += (picked.length ? 1 : 0) + pieceLen;
      else if (pieceLen != null) {
        tsvLen += (tsvPieces ? 1 : 0) + pieceLen;
        tsvPieces += 1;
      }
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

function unreadSearchNote(result) {
  if (!result || typeof result !== 'object') return '';
  const frames = Array.isArray(result.unreadFrames) ? result.unreadFrames.filter((label) => label) : [];
  const unchecked = Number(result.uncertainBlankCount);
  const detail = typeof result.detail === 'string' ? result.detail.trim() : '';
  const detailIsFrameNote = detail.includes('읽지 못한 프레임') || detail.includes('about:blank 프레임');
  if (!frames.length && !(unchecked > 0) && !detailIsFrameNote) return '';
  if (detailIsFrameNote) return detail;
  const notes = [];
  if (frames.length) {
    const shown = frames.slice(0, 5);
    const hidden = frames.length - shown.length;
    const labels = hidden > 0 ? `${shown.join(', ')} 외 ${hidden}개` : shown.join(', ');
    notes.push(`[읽지 못한 프레임: ${labels}]`);
  }
  if (unchecked > 0) notes.push(`[about:blank 프레임 ${unchecked}개 확인 못 함]`);
  return notes.join('\n');
}

export function formatSearchDetail(result, scrub = (value) => value) {
  const note = unreadSearchNote(result);
  if (!result?.searchable) {
    if (note) return note;
    return 'searchable=false. This page has no search box, search link, or search URL.';
  }
  const lines = ['searchable=true'];
  if (result.frame) lines.push(`frame sessionId=${result.frame.sessionId || '-'} frameId=${result.frame.frameId || '-'} url=${scrub(publicPageUrl(result.frame.url))}`);
  if (result.template) lines.push(`template (${result.templateFrom || 'url'}): ${scrub(result.template)}`);
  for (const field of result.fields || []) {
    lines.push(`field ref=${field.ref || '-'} hidden=${Boolean(field.hidden)} "${scrub(field.label || '')}"`);
  }
  for (const toggle of result.toggles || []) {
    lines.push(`toggle ref=${toggle.ref || '-'} "${scrub(toggle.text || '')}"`);
  }
  for (const link of result.links || []) {
    lines.push(`link ref=${link.ref || '-'} "${scrub(link.text || '')}" ${scrub(link.href || '')}`);
  }
  if (note) lines.push(note);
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
  return bare.replace(/^((?:[a-z][a-z\d+.-]*:)?\/\/)[^/]*@/i, '$1');
}

export function redactNetUrl(url, redact = (text) => text) {
  try {
    const parsed = new URL(url);
    switch (parsed.protocol) {
      case 'http:':
      case 'https:':
      case 'ws:':
      case 'wss:':
        return clipText(redact(`${parsed.origin}${parsed.pathname}`), 180);
      case 'data:': {
        const mediaType = /^([a-z\d!#$%&'*+.^_`|~-]+\/[a-z\d!#$%&'*+.^_`|~-]+)(?=,|;[^,]*,)/i.exec(parsed.pathname)?.[1];
        return clipText(redact(mediaType ? `data:${mediaType}` : 'data:'), 180);
      }
      case 'blob:':
        return parsed.origin === 'null' ? 'blob:' : clipText(redact(`blob:${parsed.origin}`), 180);
      default:
        return clipText(redact(parsed.protocol), 180);
    }
  } catch {
    const fallback = String(url || '');
    const scheme = /^[a-z][a-z\d+.-]*:/i.exec(fallback.replace(/^[\p{Cc}\s]+|[\t\n\r]/gu, ''))?.[0].toLowerCase();
    if (scheme) return clipText(redact(scheme), 180);
    return clipText(redact(fallback.split(/[?#]/)[0]), 180);
  }
}

export const MAX_PDF_BYTES = 50 * 1024 * 1024;
export const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024;

export const DOWNLOAD_MIME_TYPES = Object.freeze({
  csv: 'text/csv;charset=utf-8',
  tsv: 'text/tab-separated-values;charset=utf-8',
  json: 'application/json;charset=utf-8',
  md: 'text/markdown;charset=utf-8',
});

export function countPdfPages(pdf) {
  const binary = Array.isArray(pdf);
  if (!binary && typeof pdf !== 'string') return 1;
  const chunks = binary ? pdf : [pdf];
  let chunkIndex = 0;
  let chunk = chunks[0];
  let offset = 0;
  const read = () => {
    while (chunk && offset >= chunk.length) {
      chunk = chunks[++chunkIndex];
      offset = 0;
    }
    if (!chunk) return '';
    return binary ? String.fromCharCode(chunk[offset++]) : chunk.charAt(offset++);
  };
  const skipStream = () => {
    const marker = 'endstream';
    while (chunk) {
      const at = chunk.indexOf(binary ? 101 : 'e', offset);
      if (at < 0) {
        chunk = chunks[++chunkIndex];
        offset = 0;
        continue;
      }
      const startChunk = chunkIndex;
      offset = at + 1;
      let i = 1;
      while (i < marker.length && read() === marker[i]) i++;
      if (i === marker.length) return;
      chunkIndex = startChunk;
      chunk = chunks[startChunk];
      offset = at + 1;
    }
  };
  const whitespace = /[\s\0]/;
  const delimiter = /[\s\0()[\]<>/%]/;
  const dictionaries = [];
  let arrayDepth = 0;
  let previous = '';
  let total = 0;
  let leafCount = 0;
  let fallbackCount = 0;
  let char = read();
  while (char) {
    if (whitespace.test(char)) {
      char = read();
      continue;
    }
    if (char === '%') {
      do { char = read(); } while (char && char !== '\r' && char !== '\n');
      continue;
    }
    let token = char;
    let count = 0;
    char = read();
    if (token === '(') {
      let depth = 1;
      while (char && depth) {
        if (char === '\\') read();
        else if (char === '(') depth++;
        else if (char === ')') depth--;
        char = read();
      }
    } else if (token === '<' || token === '>') {
      if (char === token) {
        token += char;
        char = read();
      } else if (token === '<') {
        while (char && char !== '>') char = read();
        char = read();
      }
    } else if (token === '/' || !delimiter.test(token)) {
      let decimal = previous === '/Count' && token >= '0' && token <= '9';
      if (decimal) count = Number(token);
      while (char && !delimiter.test(char)) {
        if (token.length <= 7) token += char;
        if (decimal) {
          decimal = char >= '0' && char <= '9';
          if (decimal) count = count * 10 + Number(char);
        }
        char = read();
      }
      if (!decimal || !Number.isSafeInteger(count)) count = 0;
    }
    switch (token) {
      case 'stream':
        if (previous === '>>') {
          skipStream();
          char = read();
        }
        break;
      case '<<':
        dictionaries.push({ type: '', count: 0, arrayDepth });
        break;
      case '>>': {
        const dict = dictionaries.pop();
        if (dict?.type === '/Pages') total = Math.max(total, dict.count);
        if (dict?.type === '/Page') leafCount++;
        break;
      }
      case '[':
        arrayDepth++;
        break;
      case ']':
        arrayDepth--;
        break;
      default: {
        const dict = dictionaries.at(-1);
        if (dict && dict.arrayDepth === arrayDepth && previous === '/Type') dict.type = token;
        if (count > 0) {
          fallbackCount ||= count;
          if (dict && dict.arrayDepth === arrayDepth) dict.count = count;
        }
      }
    }
    previous = token;
  }
  return total || leafCount || fallbackCount || 1;
}

export function sanitizeDownloadFilename(filename, extension, targetTitle = '') {
  const ext = String(extension || '').replace(/^\./, '').toLowerCase();
  const invalid = /[/\\?%*:|"<>\p{Cc}]/gu;
  const trim = (text) => text.trimStart().replace(/[\s.]+$/, '');
  let name = trim(String(filename || '').replace(invalid, '_'));
  if (!name && targetTitle) {
    name = trim(clipText(String(targetTitle).replace(invalid, '').trim(), 60));
  }
  if (!name) {
    name = `page-${Date.now()}`;
  }
  if (/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$) *(?:\.|$)/i.test(name)) {
    name = `_${name}`;
  }
  if (ext && !name.toLowerCase().endsWith(`.${ext}`)) {
    name += `.${ext}`;
  }
  return name;
}

export function sanitizePdfFilename(filename, targetTitle = '') {
  return sanitizeDownloadFilename(filename, 'pdf', targetTitle);
}

export function parseExtractedTableBody(body, { format = 'tsv', hasHeaders = true, rowCount } = {}) {
  const text = String(body ?? '');
  if (format === 'json') {
    try {
      const parsed = JSON.parse(text);
      if (!parsed || !Array.isArray(parsed.rows)) return null;
      return {
        headers: hasHeaders && Array.isArray(parsed.headers) ? parsed.headers.map((c) => String(c ?? '')) : null,
        rows: parsed.rows.map((row) => (Array.isArray(row) ? row.map((c) => String(c ?? '')) : [])),
      };
    } catch {
      return null;
    }
  }
  if (format !== 'tsv') return null;
  if (!text && !hasHeaders && rowCount !== 1) return { headers: null, rows: [] };
  const lines = text.split('\n').map((line) => line.split('\t'));
  return {
    headers: hasHeaders ? (lines[0] || null) : null,
    rows: hasHeaders ? lines.slice(1) : lines,
  };
}

export function formatDownloadContent(source, data, format) {
  const fmt = String(format || '').trim().toLowerCase();
  if (!['csv', 'tsv', 'json', 'md'].includes(fmt)) return null;
  if (source === 'extract_table') {
    const rows = Array.isArray(data?.rows) ? data.rows : [];
    const headers = Array.isArray(data?.headers) ? data.headers : null;
    if (fmt === 'csv' || fmt === 'tsv') {
      return serializeTableRows([...(headers ? [headers] : []), ...rows], fmt === 'csv' ? ',' : '\t', { quoteEmptyRows: true });
    }
    if (fmt === 'json') {
      return JSON.stringify({ headers, rows }, null, 2);
    }
    const escapeMd = (cell) => String(cell ?? '').replace(/\r\n?/g, '\n').replace(/\n/g, ' ').replace(/\|/g, '\\|');
    const head = headers || (rows[0] ? rows[0].map(() => '') : null);
    if (!head) return '';
    const sep = head.map(() => '---');
    return [head, sep, ...rows].map((row) => `| ${row.map(escapeMd).join(' | ')} |`).join('\n');
  }
  if (source === 'read') {
    const text = String(data?.text ?? '').replace(/\s+$/g, '');
    if (fmt === 'csv' || fmt === 'tsv') {
      return serializeTableRows(text.split(/\r?\n/).map((line) => [line]), fmt === 'csv' ? ',' : '\t');
    }
    if (fmt === 'json') {
      return JSON.stringify({ source: 'read', text }, null, 2);
    }
    return text;
  }
  return null;
}

export function utf8ByteLength(text) {
  return new TextEncoder().encode(String(text ?? '')).byteLength;
}

export function saveBlobToFile(blob, filename) {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function'
    || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return false;
  try {
    const url = URL.createObjectURL(blob);
    if (!url) return false;
    setTimeout(() => {
      try { URL.revokeObjectURL(url); } catch {}
    }, 10000);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    try {
      link.click();
    } finally {
      link.remove();
    }
    return true;
  } catch {
    return false;
  }
}
