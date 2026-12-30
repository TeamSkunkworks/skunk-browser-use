import fs from 'node:fs';
import path from 'node:path';
import { isMainModule } from '../bridge/core/main-module.js';

const FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const SKIP_DIRS = new Set(['.git', 'node_modules']);

function scanFences(text) {
  let open = null;
  const visible = [];
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const match = line.match(FENCE);
    if (!match) {
      visible.push(open ? '' : line);
      continue;
    }
    const marker = match[2];
    const rest = match[3];
    if (!open && marker[0] === '`' && rest.includes('`')) {
      visible.push(line);
      continue;
    }
    const closes = open && marker[0] === open.char && marker.length >= open.length && /^\s*$/.test(rest);
    if (!open) open = { line: index + 1, char: marker[0], length: marker.length };
    else if (closes) open = null;
    visible.push('');
  }
  return { open, visible: visible.join('\n') };
}

function stripInlineCode(text) {
  return text.split(/(\n[ \t]*\n)/).map((block) => {
    const runs = [...block.matchAll(/`+/g)];
    if (runs.length < 2) return block;

    const nextByLength = new Map();
    const ends = [];
    for (let i = runs.length - 1; i >= 0; i--) {
      const { 0: ticks, index } = runs[i];
      let escapeStart = index;
      while (block[escapeStart - 1] === '\\') escapeStart--;
      const escaped = (index - escapeStart) % 2;
      const end = nextByLength.get(ticks.length - escaped);
      if (end !== undefined) ends[i] = { start: index + escaped, end };
      nextByLength.set(ticks.length, i);
    }

    let result = '';
    let offset = 0;
    for (let i = 0; i < runs.length; i++) {
      if (!ends[i]) continue;
      const { start, end } = ends[i];
      const stop = runs[end].index + runs[end][0].length;
      result += block.slice(offset, start) + block.slice(start, stop).replace(/[^\n]/g, ' ');
      offset = stop;
      i = end;
    }
    return result + block.slice(offset);
  }).join('');
}

function isEscapedPunctuation(text, cursor) {
  return text[cursor] === '\\' && /[!-/:-@\x5b-\x60{-~]/.test(text[cursor + 1] ?? '');
}

function angleDestinationEnd(text, start) {
  for (let cursor = start + 1; cursor < text.length; cursor++) {
    if (isEscapedPunctuation(text, cursor)) cursor++;
    else if (text[cursor] === '>') return cursor;
    else if (text[cursor] === '\n' || text[cursor] === '\r' || text[cursor] === '<') return -1;
  }
  return -1;
}

function* linkMatches(text) {
  const pattern = /!?\[([^\]]*)\]\(/g;
  const titlePattern = /(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')(?=\s*\))/y;
  let match;
  while ((match = pattern.exec(text))) {
    const start = pattern.lastIndex;
    let cursor = start;
    while (/\s/.test(text[cursor] ?? '')) cursor++;
    if (text[cursor] === '<') {
      const close = angleDestinationEnd(text, cursor);
      if (close === -1) continue;
      cursor = close + 1;
    }
    let depth = 1;
    for (; cursor < text.length; cursor++) {
      if (depth === 1 && /\s/.test(text[cursor - 1] ?? '') && (text[cursor] === '"' || text[cursor] === "'")) {
        titlePattern.lastIndex = cursor;
        const title = titlePattern.exec(text);
        if (title) {
          cursor += title[0].length - 1;
          continue;
        }
      }
      if (isEscapedPunctuation(text, cursor)) {
        cursor++;
        continue;
      }
      if (text[cursor] === '(') depth++;
      else if (text[cursor] === ')' && --depth === 0) break;
    }
    if (depth !== 0) continue;
    pattern.lastIndex = cursor + 1;
    yield { index: match.index, end: cursor + 1, label: match[1], raw: text.slice(start, cursor) };
  }
}

function linkLabels(text) {
  let result = '';
  let offset = 0;
  for (const match of linkMatches(text)) {
    result += text.slice(offset, match.index) + match.label;
    offset = match.end;
  }
  return result + text.slice(offset);
}

function headingAnchors(text, visible) {
  const source = text.split('\n');
  const lines = visible.split('\n');
  const anchors = new Set();
  const counts = new Map();
  for (let i = 0; i < lines.length; i++) {
    const atx = /^ {0,3}#{1,6}(?=[ \t]|$)/.exec(lines[i]);
    const setext = lines[i].trim() && /^ {0,3}(?:=+|-+)[ \t]*$/.test(lines[i + 1] ?? '');
    if (!atx && !setext) continue;
    const title = atx ? source[i].slice(atx[0].length).replace(/[ \t]+#+[ \t]*$/, '') : source[i];
    const base = linkLabels(title)
      .trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}_\s-]/gu, '').replace(/\s/g, '-');
    let count = counts.get(base) ?? 0;
    let anchor = count ? `${base}-${count}` : base;
    while (anchors.has(anchor)) anchor = `${base}-${++count}`;
    counts.set(base, count + 1);
    anchors.add(anchor);
  }
  return anchors;
}

function destination(raw) {
  const trimmed = raw.trim();
  const target = trimmed.startsWith('<')
    ? trimmed.slice(1, angleDestinationEnd(trimmed, 0))
    : trimmed.split(/\s+/)[0];
  return target.replace(/\\([!-/:-@\x5b-\x60{-~])/g, '$1');
}

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function labelOf(root, file) {
  return path.relative(root, file).split(path.sep).join('/') || file;
}

function fenceProblemsOf(scan, file) {
  return scan.open ? [`${file}:${scan.open.line}: unclosed code fence`] : [];
}

export function fenceProblems(text, file = 'markdown') {
  return fenceProblemsOf(scanFences(text), file);
}

function linkProblemsOf(scan, file, root, exists) {
  const label = labelOf(root, file);
  const problems = [];
  const visible = stripInlineCode(scan.visible);
  let anchors;
  for (const match of linkMatches(visible)) {
    const dest = destination(match.raw);
    if (!dest || dest === '#' || dest.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(dest)) continue;
    if (dest.startsWith('#')) {
      anchors ??= headingAnchors(scan.visible, visible);
      let anchor;
      try {
        anchor = decodeURIComponent(dest.slice(1));
      } catch {
        anchor = null;
      }
      if (!anchors.has(anchor)) problems.push(`${label}: broken link ${dest}`);
      continue;
    }
    let pathPart = dest.split('#')[0].split('?')[0];
    try {
      pathPart = decodeURIComponent(pathPart);
    } catch {
      problems.push(`${label}: broken link ${dest}`);
      continue;
    }
    if (!pathPart) continue;
    const target = path.resolve(path.dirname(file), pathPart);
    if (!isInside(root, target) || !exists(target)) problems.push(`${label}: broken link ${dest}`);
  }
  return problems;
}

export function linkProblems(text, file, root, exists) {
  return linkProblemsOf(scanFences(text), file, root, exists);
}

function walkMarkdown(dir, found) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walkMarkdown(path.join(dir, entry.name), found);
      continue;
    }
    if (entry.isFile() && entry.name.endsWith('.md')) found.push(path.join(dir, entry.name));
  }
  return found;
}

function existsInRepo(root, target) {
  if (!isInside(root, target)) return false;
  const rel = path.relative(root, target);
  if (rel === '') return true;
  let current = root;
  for (const part of rel.split(path.sep)) {
    let names;
    try {
      names = fs.readdirSync(current);
    } catch {
      return false;
    }
    if (!names.includes(part)) return false;
    current = path.join(current, part);
  }
  return true;
}

export function checkRepo(root) {
  const problems = [];
  for (const file of walkMarkdown(root, [])) {
    const text = fs.readFileSync(file, 'utf8');
    const scan = scanFences(text);
    const label = labelOf(root, file);
    problems.push(...fenceProblemsOf(scan, label), ...linkProblemsOf(scan, file, root, (target) => existsInRepo(root, target)));
  }
  return problems;
}

const USAGE = 'Usage: node scripts/check-docs.js [--help|-h]';

if (isMainModule(import.meta.url)) {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
  } else if (argv.length > 0) {
    console.error(`Unknown option: ${argv[0]}\n${USAGE}`);
    process.exitCode = 1;
  } else {
    const problems = checkRepo(process.cwd());
    for (const problem of problems) console.error(problem);
    if (problems.length > 0) process.exitCode = 1;
  }
}
