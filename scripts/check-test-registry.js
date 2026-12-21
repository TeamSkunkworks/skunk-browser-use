import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SHARED_HELPERS = new Set(['test/test-helpers.js']);

function extractTestFiles(command) {
  if (typeof command !== 'string') return [];
  const matches = command.match(/\btest\/[A-Za-z0-9._-]+\.js\b/g);
  return matches ? [...new Set(matches)] : [];
}

function stripComment(line) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trim();
    }
  }
  return line.trim();
}

function extractCiRunLines(ciText) {
  const runLines = [];
  let inRunBlock = false;
  let runKeyIndent = 0;

  for (const line of ciText.split(/\r?\n/)) {
    if (inRunBlock) {
      if (line.trim() === '') continue;
      const indent = line.match(/^\s*/)[0].length;
      if (indent > runKeyIndent) {
        const cleaned = stripComment(line);
        if (cleaned) runLines.push(cleaned);
        continue;
      }
      inRunBlock = false;
    }

    const match = line.match(/^(\s*(?:-\s+)?)run:\s*(.*)$/);
    if (!match) continue;

    const keyIndent = match[1].length;
    const rest = match[2].trim();
    if (/^[|>][+-]?\d*(?:\s+#.*)?$/.test(rest)) {
      inRunBlock = true;
      runKeyIndent = keyIndent;
      continue;
    }

    const cleaned = stripComment(rest);
    if (cleaned) runLines.push(cleaned);
  }

  return runLines;
}

function extractCiSeparateTests(ciRunLines) {
  const files = new Set();
  for (const line of ciRunLines) {
    if (!/\bnode\s+--test\b/.test(line)) continue;
    for (const file of extractTestFiles(line)) files.add(file);
  }
  return [...files];
}

export function parseTestGroups(packageJson, ciText = '') {
  const scripts = packageJson?.scripts ?? {};
  const unit = extractTestFiles(scripts.test);
  const chromium = extractTestFiles(scripts['test:chromium']);
  const separateScriptFiles = new Set();
  for (const [name, command] of Object.entries(scripts)) {
    if (name === 'test' || name === 'test:chromium' || !name.startsWith('test:')) continue;
    if (typeof command !== 'string' || !/\bnode\s+--test\b/.test(command)) continue;
    for (const file of extractTestFiles(command)) separateScriptFiles.add(file);
  }
  const ciRunLines = extractCiRunLines(ciText);
  const ciRunText = ciRunLines.join('\n');
  const ciSeparate = extractCiSeparateTests(ciRunLines);
  const separate = [...new Set([...separateScriptFiles, ...ciSeparate])];

  const runsInCi = (command) => new RegExp(`\\bnpm[ \\t]+${command}(?=[ \\t]*(?:[|&;<>]|\\d>|$))`, 'm').test(ciRunText);
  const ciRunsUnit = runsInCi('(?:test|run[ \\t]+test:coverage)');
  const ciRunsChromium = runsInCi('run[ \\t]+test:chromium');
  const ciExecuted = new Set(ciSeparate);
  if (ciRunsUnit) {
    for (const file of unit) ciExecuted.add(file);
  }
  if (ciRunsChromium) {
    for (const file of chromium) ciExecuted.add(file);
  }
  for (const [name, command] of Object.entries(scripts)) {
    if (name === 'test' || name === 'test:chromium' || !name.startsWith('test:')) continue;
    if (typeof command !== 'string' || !/\bnode\s+--test\b/.test(command)) continue;
    const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (runsInCi(`run[ \\t]+${escapedName}`)) {
      for (const file of extractTestFiles(command)) ciExecuted.add(file);
    }
  }

  return {
    unit,
    chromium,
    separate,
    ciRunsUnit,
    ciRunsChromium,
    ciExecuted,
  };
}

export function listTestFiles(root) {
  const testDir = path.join(root, 'test');
  if (!fs.existsSync(testDir)) return [];
  return fs
    .readdirSync(testDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => `test/${entry.name}`)
    .sort();
}

export function checkTestRegistry(root, options = {}) {
  const helpers = new Set(options.helpers ?? SHARED_HELPERS);
  const pkgPath = path.join(root, 'package.json');
  const ciPath = path.join(root, '.github', 'workflows', 'ci.yml');
  const packageJson = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const ciText = fs.existsSync(ciPath) ? fs.readFileSync(ciPath, 'utf8') : '';

  const groups = parseTestGroups(packageJson, ciText);
  const actualFiles = new Set(listTestFiles(root));
  const problems = [];

  if (groups.unit.length > 0 && !groups.ciRunsUnit) {
    problems.push('CI workflow does not run `npm test` or `npm run test:coverage` for unit tests');
  }
  if (groups.chromium.length > 0 && !groups.ciRunsChromium) {
    problems.push('CI workflow does not run `npm run test:chromium` for Chromium tests');
  }

  for (const file of actualFiles) {
    if (helpers.has(file)) continue;
    if (!groups.ciExecuted.has(file)) {
      problems.push(`unregistered test file without CI execution path: ${file}`);
    }
  }

  for (const [groupName, files] of [
    ['unit (scripts.test)', groups.unit],
    ['chromium (scripts.test:chromium)', groups.chromium],
    ['separate', groups.separate],
    ['helpers', [...helpers]],
  ]) {
    for (const file of files) {
      if (!actualFiles.has(file)) {
        problems.push(`missing test file referenced in ${groupName}: ${file}`);
      }
    }
  }

  return problems;
}

function isMain() {
  const entry = process.argv[1];
  return Boolean(entry) && path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
}

if (isMain()) {
  const problems = checkTestRegistry(process.cwd());
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) process.exitCode = 1;
}
