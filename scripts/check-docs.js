import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const LINK = /!?\[[^\]]*\]\(([^)]+)\)/g;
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
  return text.replace(/(`+)(?:(?!\1).)*\1/g, '');
}

function destination(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith('<')) {
    const end = trimmed.indexOf('>');
    return end === -1 ? trimmed.slice(1) : trimmed.slice(1, end);
  }
  return trimmed.split(/\s+/)[0];
}

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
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
  for (const match of stripInlineCode(scan.visible).matchAll(LINK)) {
    const dest = destination(match[1]);
    if (!dest || dest.startsWith('#') || dest.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(dest)) continue;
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

export function existsInRepo(root, target) {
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

function isMain() {
  const entry = process.argv[1];
  return Boolean(entry) && path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
}

if (isMain()) {
  const problems = checkRepo(process.cwd());
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) process.exitCode = 1;
}
