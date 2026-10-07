/**
 * Pure helpers for reading long pages and describing search or site-tool results.
 * The cursor is "<offset>.<digest>". The digest covers the text already delivered,
 * so a page that only grows can continue and a page that rewrote that part is stale.
 */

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

function snapCut(text, start, index) {
  if (index >= text.length) return text.length;
  if (index <= start) return index;
  const prev = text.charCodeAt(index - 1);
  if (prev < 0xD800 || prev > 0xDBFF) return index;
  if (index - 1 > start) return index - 1;
  return Math.min(text.length, index + 1);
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

export function formatSearchDetail(result) {
  if (!result?.searchable) {
    return 'searchable=false. This page has no search box, search link, or search URL.';
  }
  const lines = ['searchable=true'];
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
    let schema = '';
    try {
      schema = tool.inputSchema ? ` schema=${JSON.stringify(tool.inputSchema).slice(0, 300)}` : '';
    } catch (_) {}
    lines.push(`tool ${tool.name}: ${tool.description || ''}${schema}`);
  }
  return lines.join('\n');
}
