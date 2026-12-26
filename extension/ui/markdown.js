import { NAMED_ENTITIES } from './markdown-entities.js';
import { t } from '../shared/i18n.js';

const MAX_BLOCK_DEPTH = 8;
const MAX_INLINE_DEPTH = 8;
const SAFE_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);
const ESCAPABLE = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;
const WORD_CHAR = /[\p{L}\p{N}]/u;

const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE = /^ {0,3}> ?(.*)$/;
const LIST_ITEM = /^( *)([-*+]|\d{1,9}[.)])(?:([ \t]+)(.*))?$/;
const TABLE_DELIM = /^ {0,3}\|?[ \t]*:?-+:?(?:[ \t]*\|[ \t]*:?-+:?)*[ \t]*(?:\|[ \t]*)?$/;

export function safeHref(raw) {
  try {
    const url = new URL(String(raw || '').trim());
    return SAFE_PROTOCOLS.has(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function isBlank(line) {
  return !line || !line.trim();
}

function indentOf(line) {
  return line.length - line.replace(/^ +/, '').length;
}

function expandTabs(line) {
  return line.replace(/^[ \t]+/, (lead) => lead.replace(/\t/g, '    '));
}

function matchFence(line) {
  const m = FENCE_OPEN.exec(line);
  if (!m) return null;
  const info = m[3].trim();
  if (m[2][0] === '`' && info.includes('`')) return null;
  return { indent: m[1].length, marker: m[2], lang: info.split(/\s+/)[0] || '' };
}

function isFenceClose(line, fence) {
  const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  return !!m && m[1][0] === fence.marker[0] && m[1].length >= fence.marker.length;
}

function matchListItem(line) {
  const m = LIST_ITEM.exec(line);
  if (!m) return null;
  const ordered = /\d/.test(m[2]);
  const spaces = m[3] ? m[3].length : 1;
  return {
    indent: m[1].length,
    ordered,
    start: ordered ? parseInt(m[2], 10) : 1,
    contentIndent: m[1].length + m[2].length + (spaces > 4 ? 1 : spaces),
    content: m[4] || '',
  };
}

function hasClosingBackticks(s, from, run) {
  for (let j = from; j < s.length; j++) {
    if (s[j] === '\\' && s[j + 1] === '`') {
      j++;
      continue;
    }
    if (s[j] !== '`') continue;
    let m = 1;
    while (s[j + m] === '`') m++;
    if (m === run) return true;
    j += m - 1;
  }
  return false;
}

function hasOddBackslashes(s, index) {
  let count = 0;
  for (let i = index - 1; i >= 0 && s[i] === '\\'; i--) count++;
  return count % 2 === 1;
}

function splitRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !hasOddBackslashes(s, s.length - 1)) s = s.slice(0, -1);
  const cells = [];
  let cell = '';
  let codeRun = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && s[i + 1] === '\\') {
      cell += '\\\\';
      i++;
    } else if (c === '\\' && s[i + 1] === '|') {
      cell += '|';
      i++;
    } else if (c === '\\' && s[i + 1] === '`' && !codeRun) {
      cell += '\\`';
      i++;
    } else if (c === '`') {
      let run = 1;
      while (s[i + run] === '`') run++;
      if (!codeRun) {
        if (hasClosingBackticks(s, i + run, run)) codeRun = run;
      } else if (run === codeRun) {
        codeRun = 0;
      }
      cell += '`'.repeat(run);
      i += run - 1;
    } else if (c === '|' && !codeRun) {
      cells.push(cell.trim());
      cell = '';
    } else {
      cell += c;
    }
  }
  cells.push(cell.trim());
  return cells;
}

function isTableStart(lines, i) {
  const header = lines[i];
  const delim = lines[i + 1];
  if (!header || !delim || !header.includes('|') || !TABLE_DELIM.test(delim)) return false;
  return splitRow(header).length === splitRow(delim).length;
}

function startsBlock(lines, i) {
  const line = lines[i];
  if (matchFence(line) || HEADING.test(line) || HR.test(line) || QUOTE.test(line)) return true;
  const item = matchListItem(line);
  if (item && item.indent <= 3 && item.content.trim() && (!item.ordered || item.start === 1)) return true;
  return isTableStart(lines, i);
}

function parseBlocks(lines, depth) {
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) {
      i++;
      continue;
    }

    const fence = matchFence(line);
    if (fence) {
      const body = [];
      i++;
      while (i < lines.length && !isFenceClose(lines[i], fence)) {
        body.push(lines[i].replace(new RegExp(`^ {0,${fence.indent}}`), ''));
        i++;
      }
      i++;
      blocks.push({ type: 'code', lang: fence.lang, text: body.join('\n') });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ type: 'heading', level: heading[1].length, text: heading[2] || '' });
      i++;
      continue;
    }

    if (HR.test(line)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }

    if (depth < MAX_BLOCK_DEPTH && QUOTE.test(line)) {
      const body = [];
      while (i < lines.length) {
        const q = QUOTE.exec(lines[i]);
        if (q) body.push(q[1]);
        else if (!isBlank(lines[i]) && !isBlank(lines[i - 1]) && !startsBlock(lines, i)) body.push(lines[i]);
        else break;
        i++;
      }
      blocks.push({ type: 'blockquote', children: parseBlocks(body, depth + 1) });
      continue;
    }

    const first = matchListItem(line);
    if (depth < MAX_BLOCK_DEPTH && first && first.indent <= 3) {
      const list = { type: 'list', ordered: first.ordered, start: first.start, loose: false, items: [] };
      let item = first;
      while (item) {
        const body = [item.content];
        let sawBlank = false;
        let next = null;
        i++;
        while (i < lines.length) {
          const cur = lines[i];
          if (isBlank(cur)) {
            sawBlank = true;
            body.push('');
            i++;
            continue;
          }
          const ind = indentOf(cur);
          const nested = matchListItem(cur);
          if (ind >= item.contentIndent || (nested && ind > item.indent)) {
            body.push(cur.slice(Math.min(ind, item.contentIndent)));
            i++;
            continue;
          }
          if (nested && nested.ordered === list.ordered && ind <= 3) {
            next = nested;
            break;
          }
          if (!sawBlank && !startsBlock(lines, i)) {
            body.push(cur.trim());
            i++;
            continue;
          }
          break;
        }
        while (body.length && isBlank(body[body.length - 1])) body.pop();
        const children = parseBlocks(body, depth + 1);
        if (body.some(isBlank) && children.length > 1) list.loose = true;
        list.items.push(children);
        if (next && sawBlank) list.loose = true;
        item = next;
      }
      blocks.push(list);
      continue;
    }

    if (isTableStart(lines, i)) {
      const header = splitRow(line);
      const align = splitRow(lines[i + 1]).map((cell) => {
        const left = cell.startsWith(':');
        const right = cell.endsWith(':');
        if (left && right) return 'center';
        if (right) return 'right';
        if (left) return 'left';
        return null;
      });
      const rows = [];
      i += 2;
      while (i < lines.length && !isBlank(lines[i]) && lines[i].includes('|') && !startsBlock(lines, i)) {
        const cells = splitRow(lines[i]);
        rows.push(header.map((_, c) => cells[c] ?? ''));
        i++;
      }
      blocks.push({ type: 'table', header, align, rows });
      continue;
    }

    const para = [line.trim()];
    i++;
    while (i < lines.length && !isBlank(lines[i]) && !startsBlock(lines, i)) {
      para.push(lines[i].trim());
      i++;
    }
    blocks.push({ type: 'paragraph', text: para.join('\n') });
  }
  return blocks;
}

export function parseMarkdown(src) {
  const lines = String(src ?? '').replace(/\r\n?/g, '\n').split('\n').map(expandTabs);
  return parseBlocks(lines, 0);
}

function runLength(src, i, ch) {
  let n = 0;
  while (src[i + n] === ch) n++;
  return n;
}

function matchCodeSpan(src, i) {
  const n = runLength(src, i, '`');
  let j = i + n;
  while (j < src.length) {
    const k = src.indexOf('`', j);
    if (k < 0) return null;
    const m = runLength(src, k, '`');
    if (m === n) {
      let value = src.slice(i + n, k).replace(/\n/g, ' ');
      if (value.length > 2 && value.startsWith(' ') && value.endsWith(' ') && value.trim()) value = value.slice(1, -1);
      return { value, end: k + n };
    }
    j = k + m;
  }
  return null;
}

function skipCode(src, i) {
  const code = matchCodeSpan(src, i);
  return code ? code.end - 1 : i + runLength(src, i, '`') - 1;
}

function entityValue(all, name, decimal, hex) {
  if (name) return Object.hasOwn(NAMED_ENTITIES, name) ? NAMED_ENTITIES[name] : all;
  const point = decimal ? Number(decimal) : parseInt(hex, 16);
  return String.fromCodePoint(point === 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff) ? 0xfffd : point);
}

function decodeEntities(text, escapes = false) {
  return text.replace(/\\(.)|&(?:([A-Za-z][A-Za-z0-9]{1,31})|#([0-9]{1,7})|#[xX]([0-9a-fA-F]{1,6}));/g,
    (all, escaped, name, decimal, hex) => escaped !== undefined
      ? (escapes && ESCAPABLE.test(escaped) ? escaped : all)
      : entityValue(all, name, decimal, hex));
}

function skipEscape(src, j) {
  return src[j] === '\\' ? j + 2 : j + 1;
}

function skipEscapeOrCode(src, j) {
  return src[j] === '`' ? skipCode(src, j) + 1 : skipEscape(src, j);
}

function pairCloses(src, open, close, skip) {
  const closes = new Map();
  for (let p = src.length - 1; p >= 0; p--) {
    if (src[p] !== open) continue;
    let at = -1;
    let j = p + 1;
    while (j < src.length) {
      if (src[j] === open) {
        const inner = closes.get(j);
        if (inner < 0) break;
        j = inner + 1;
      } else if (src[j] === close) {
        at = j;
        break;
      } else {
        j = skip(src, j);
      }
    }
    closes.set(p, at);
  }
  return closes;
}

function matchLink(src, i, scan) {
  const j = scan.bracketClose(i);
  if (j < 0 || src[j + 1] !== '(') return null;
  const k = scan.parenClose(j + 1);
  if (k < 0) return null;
  const rawDest = src.slice(j + 2, k).trim();
  let dest;
  if (rawDest.startsWith('<')) {
    const end = rawDest.indexOf('>');
    if (end < 0) return null;
    dest = rawDest.slice(1, end);
  } else {
    dest = rawDest.split(/\s+/, 1)[0];
  }
  return { label: src.slice(i + 1, j), href: decodeEntities(dest, true), end: k + 1 };
}

function matchBareUrl(src, i) {
  if (i > 0 && /[\p{L}\p{N}/:@.]/u.test(src[i - 1])) return null;
  const m = /^(?:https?:\/\/|www\.)[^\s<>]+/i.exec(src.slice(i, i + 2048));
  if (!m) return null;
  let url = m[0];
  for (;;) {
    const entity = /&(?:[A-Za-z][A-Za-z0-9]{1,31}|#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6});$/.exec(url);
    if (entity) {
      url = url.slice(0, entity.index);
      continue;
    }
    const last = url[url.length - 1];
    if (/[.,;:!?'"*_~]/.test(last)) url = url.slice(0, -1);
    else if (last === ')' && (url.match(/\(/g) || []).length < (url.match(/\)/g) || []).length) url = url.slice(0, -1);
    else break;
  }
  const text = decodeEntities(url);
  const href = safeHref(/^www\./i.test(text) ? `https://${text}` : text);
  return href ? { text, href, end: i + url.length } : null;
}

function isCloserAt(src, j, ch, delimLength) {
  const closeRun = runLength(src, j, ch);
  if (closeRun < delimLength || (delimLength === 1 && closeRun > 1)) return false;
  const end = j + closeRun - delimLength;
  return !/\s/.test(src[end - 1]) && !(ch === '_' && WORD_CHAR.test(src[end + delimLength] || ''));
}

function closerFinder(src, ch, delimLength) {
  const memo = new Map();
  return (from) => {
    const path = [];
    let found = -1;
    let j = from;
    while (j < src.length) {
      if (memo.has(j)) {
        found = memo.get(j);
        break;
      }
      if (src[j] === ch && isCloserAt(src, j, ch, delimLength)) {
        found = j;
        break;
      }
      path.push(j);
      j = src[j] === ch ? j + runLength(src, j, ch) : skipEscapeOrCode(src, j);
    }
    for (const p of path) memo.set(p, found);
    return found;
  };
}

function createScanner(src) {
  const closers = new Map();
  let brackets = null;
  let parens = null;
  return {
    closerFrom(ch, delimLength, from) {
      const key = ch + delimLength;
      if (!closers.has(key)) closers.set(key, closerFinder(src, ch, delimLength));
      return closers.get(key)(from);
    },
    bracketClose(i) {
      if (!brackets) brackets = pairCloses(src, '[', ']', skipEscapeOrCode);
      return brackets.get(i);
    },
    parenClose(i) {
      if (!parens) parens = pairCloses(src, '(', ')', skipEscape);
      return parens.get(i);
    },
  };
}

function matchEmphasis(src, i, ctx, scan) {
  const ch = src[i];
  const run = runLength(src, i, ch);
  if (ch === '~' && run !== 2) return null;
  const delim = run >= 2 ? ch + ch : ch;
  const start = i + delim.length;
  if (!src[start] || /\s/.test(src[start])) return null;
  if (ch === '_' && i > 0 && WORD_CHAR.test(src[i - 1])) return null;

  const closer = scan.closerFrom(ch, delim.length, start + 1);
  if (closer < 0) return null;
  const end = closer + runLength(src, closer, ch) - delim.length;
  const type = ch === '~' ? 'del' : delim.length === 2 ? 'strong' : 'em';
  return { node: { type, children: parseInline(src.slice(start, end), ctx) }, end: end + delim.length };
}

function parseInline(src, ctx = { depth: 0, inLink: false }) {
  const out = [];
  let text = '';
  const flush = () => {
    if (text) out.push({ type: 'text', value: text });
    text = '';
  };
  const child = { depth: ctx.depth + 1, inLink: ctx.inLink };
  const nested = ctx.depth < MAX_INLINE_DEPTH;
  const scan = createScanner(src);

  let i = 0;
  while (i < src.length) {
    const ch = src[i];

    if (ch === '\\' && i + 1 < src.length && ESCAPABLE.test(src[i + 1])) {
      text += src[i + 1];
      i += 2;
      continue;
    }

    if (ch === '&') {
      const entity = /^&(?:([A-Za-z][A-Za-z0-9]{1,31})|#([0-9]{1,7})|#[xX]([0-9a-fA-F]{1,6}));/.exec(src.slice(i, i + 34));
      if (entity) {
        text += entityValue(...entity);
        i += entity[0].length;
        continue;
      }
    }

    if (ch === '\n') {
      text = text.replace(/[ \t]+$/, '');
      flush();
      out.push({ type: 'break' });
      i++;
      continue;
    }

    if (ch === '`') {
      const code = matchCodeSpan(src, i);
      if (code) {
        flush();
        out.push({ type: 'code', value: code.value });
        i = code.end;
      } else {
        const n = runLength(src, i, '`');
        text += src.slice(i, i + n);
        i += n;
      }
      continue;
    }

    if (nested && !ctx.inLink && (ch === '[' || (ch === '!' && src[i + 1] === '['))) {
      const image = ch === '!';
      const link = matchLink(src, image ? i + 1 : i, scan);
      if (link) {
        const href = safeHref(link.href);
        if (href) {
          flush();
          const label = image ? [{ type: 'text', value: decodeEntities(link.label, true) || href }] : parseInline(link.label, { depth: ctx.depth + 1, inLink: true });
          out.push({ type: 'link', href, children: label.length ? label : [{ type: 'text', value: href }] });
        } else {
          text += src.slice(i, link.end);
        }
        i = link.end;
        continue;
      }
    }

    if (!ctx.inLink && ch === '<') {
      const auto = /^<((?:https?|mailto):[^\s<>]+)>/i.exec(src.slice(i, i + 2048));
      const href = auto && safeHref(auto[1]);
      if (href) {
        flush();
        out.push({ type: 'link', href, children: [{ type: 'text', value: auto[1] }] });
        i += auto[0].length;
        continue;
      }
    }

    if (!ctx.inLink && (ch === 'h' || ch === 'H' || ch === 'w' || ch === 'W')) {
      const bare = matchBareUrl(src, i);
      if (bare) {
        flush();
        out.push({ type: 'link', href: bare.href, children: [{ type: 'text', value: bare.text }] });
        i = bare.end;
        continue;
      }
    }

    if (nested && (ch === '*' || ch === '_' || ch === '~')) {
      const emph = matchEmphasis(src, i, child, scan);
      if (emph) {
        flush();
        out.push(emph.node);
        i = emph.end;
      } else {
        const n = runLength(src, i, ch);
        text += src.slice(i, i + n);
        i += n;
      }
      continue;
    }

    text += ch;
    i++;
  }
  flush();
  return out;
}

function createEl(doc, tag, attrs) {
  const el = doc.createElement(tag);
  if (attrs) {
    for (const [name, value] of Object.entries(attrs)) {
      if (value !== null && value !== undefined) el.setAttribute(name, String(value));
    }
  }
  return el;
}

const INLINE_TAGS = { strong: 'strong', em: 'em', del: 'del' };

function appendInline(doc, parent, nodes) {
  for (const node of nodes) {
    if (node.type === 'text') {
      parent.appendChild(doc.createTextNode(node.value));
    } else if (node.type === 'break') {
      parent.appendChild(createEl(doc, 'br'));
    } else if (node.type === 'code') {
      const code = createEl(doc, 'code');
      code.appendChild(doc.createTextNode(node.value));
      parent.appendChild(code);
    } else if (node.type === 'link') {
      const a = createEl(doc, 'a', { href: node.href, target: '_blank', rel: 'noopener noreferrer' });
      appendInline(doc, a, node.children);
      parent.appendChild(a);
    } else if (INLINE_TAGS[node.type]) {
      const el = createEl(doc, INLINE_TAGS[node.type]);
      appendInline(doc, el, node.children);
      parent.appendChild(el);
    }
  }
}

function appendCodeBlock(doc, parent, block) {
  const lang = /^[\w#+.-]{1,32}$/.test(block.lang) ? block.lang : '';
  const wrap = createEl(doc, 'div', { class: 'md-codeblock' });
  const head = createEl(doc, 'div', { class: 'md-codeblock-head' });
  const label = createEl(doc, 'span', { class: 'md-codeblock-lang' });
  label.appendChild(doc.createTextNode(lang || 'code'));
  head.appendChild(label);
  const copyKey = 'markdown.copyCode';
  const copyLabel = t(copyKey);
  head.appendChild(createEl(doc, 'button', {
    type: 'button', class: 'md-copy', 'aria-label': copyLabel, title: copyLabel,
    'data-i18n-aria-label': copyKey, 'data-i18n-title': copyKey,
  }));
  const pre = createEl(doc, 'pre');
  const code = createEl(doc, 'code', lang ? { class: `language-${lang}` } : null);
  code.appendChild(doc.createTextNode(block.text));
  pre.appendChild(code);
  wrap.appendChild(head);
  wrap.appendChild(pre);
  parent.appendChild(wrap);
}

function appendTable(doc, parent, block) {
  const wrap = createEl(doc, 'div', { class: 'md-table-wrap' });
  const table = createEl(doc, 'table');
  const thead = createEl(doc, 'thead');
  const headRow = createEl(doc, 'tr');
  const cellAttrs = (c) => (block.align[c] ? { style: `text-align: ${block.align[c]}` } : null);
  const thAttrs = (c) => (block.align[c] ? { scope: 'col', style: `text-align: ${block.align[c]}` } : { scope: 'col' });
  block.header.forEach((cell, c) => {
    const th = createEl(doc, 'th', thAttrs(c));
    appendInline(doc, th, parseInline(cell));
    headRow.appendChild(th);
  });
  thead.appendChild(headRow);
  table.appendChild(thead);
  if (block.rows.length) {
    const tbody = createEl(doc, 'tbody');
    for (const row of block.rows) {
      const tr = createEl(doc, 'tr');
      row.forEach((cell, c) => {
        const td = createEl(doc, 'td', cellAttrs(c));
        appendInline(doc, td, parseInline(cell));
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
  }
  wrap.appendChild(table);
  parent.appendChild(wrap);
}

function appendBlocks(doc, parent, blocks, tight = false) {
  for (const block of blocks) {
    if (block.type === 'paragraph') {
      const target = tight ? parent : createEl(doc, 'p');
      appendInline(doc, target, parseInline(block.text));
      if (!tight) parent.appendChild(target);
    } else if (block.type === 'heading') {
      const h = createEl(doc, `h${block.level}`);
      appendInline(doc, h, parseInline(block.text));
      parent.appendChild(h);
    } else if (block.type === 'code') {
      appendCodeBlock(doc, parent, block);
    } else if (block.type === 'hr') {
      parent.appendChild(createEl(doc, 'hr'));
    } else if (block.type === 'blockquote') {
      const quote = createEl(doc, 'blockquote');
      appendBlocks(doc, quote, block.children);
      parent.appendChild(quote);
    } else if (block.type === 'list') {
      const list = createEl(doc, block.ordered ? 'ol' : 'ul', block.ordered && block.start !== 1 ? { start: block.start } : null);
      for (const item of block.items) {
        const li = createEl(doc, 'li');
        appendBlocks(doc, li, item, !block.loose);
        list.appendChild(li);
      }
      parent.appendChild(list);
    } else if (block.type === 'table') {
      appendTable(doc, parent, block);
    }
  }
}

export function renderMarkdown(src, doc = globalThis.document) {
  const fragment = doc.createDocumentFragment();
  appendBlocks(doc, fragment, parseMarkdown(src));
  return fragment;
}
