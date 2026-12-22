import { appendFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { loadTestManifest, testConcurrency } from './test-manifest.js';

const metrics = ['Line', 'Branch', 'Function'];
const sourceRoots = ['bridge', 'extension', 'scripts'];
const excludedDirs = new Set(['node_modules', 'test']);
const excludedFiles = new Set(['scripts/test-coverage.js']);

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizePath(filePath) {
  return filePath.replaceAll('\\', '/');
}

function listSourceFiles(workingDirectory) {
  const found = [];
  function walk(dir) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!excludedDirs.has(entry.name)) walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.js')) {
        const rel = relative(workingDirectory, fullPath);
        if (!excludedFiles.has(normalizePath(rel))) found.push({ fullPath: resolve(fullPath), rel });
      }
    }
  }
  for (const root of sourceRoots) walk(join(workingDirectory, root));
  return found.sort((a, b) => compareStrings(normalizePath(a.rel), normalizePath(b.rel)));
}

function percentages(row) {
  return metrics.map((metric) => row[`covered${metric}Percent`].toFixed(2));
}

function tableRow(name, row) {
  return `| ${name} | ${percentages(row).map((value) => `${value}%`).join(' | ')} |`;
}

function escapeCell(text) {
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '|': '&#124;', '`': '&#96;', '\n': '&#10;', '\r': '&#13;' };
  return text.replace(/[&<>|`\n\r]/g, (char) => entities[char]);
}

const USAGE = 'Usage: node scripts/test-coverage.js [test-files...] [--help|-h]';
const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  console.log(USAGE);
  process.exit(0);
}
const unknownFlag = argv.find((arg) => arg.startsWith('-'));
if (unknownFlag) {
  console.error(`Unknown option: ${unknownFlag}\n${USAGE}`);
  process.exit(1);
}
const files = argv;
const tests = run({
  files: files.length ? files : loadTestManifest().unit,
  concurrency: testConcurrency('unit'),
  coverage: true,
  coverageIncludeGlobs: ['bridge/**/*.js', 'extension/**/*.js', 'scripts/**/*.js'],
  coverageExcludeGlobs: ['**/node_modules/**', '**/test/**', 'scripts/test-coverage.js'],
});

let coverage;
tests.on('test:coverage', ({ summary }) => {
  coverage = summary;
});
tests.on('test:summary', ({ success }) => {
  if (!success) process.exitCode = 1;
});

await pipeline(tests, new spec(), process.stdout, { end: false });

if (!coverage?.files.length) {
  console.error('No source coverage collected.');
  process.exitCode = 1;
} else {
  const { GITHUB_STEP_SUMMARY, GITHUB_OUTPUT } = process.env;
  const { totals, files: coveredFiles, workingDirectory } = coverage;
  const sortedCovered = [...coveredFiles]
    .map((file) => ({ file, rel: relative(workingDirectory, file.path) }))
    .sort((a, b) => compareStrings(normalizePath(a.rel), normalizePath(b.rel)));
  const coveredPaths = new Set(sortedCovered.map(({ file }) => resolve(file.path)));
  const uncoveredFiles = listSourceFiles(workingDirectory)
    .filter(({ fullPath }) => !coveredPaths.has(fullPath));
  if (GITHUB_STEP_SUMMARY) {
    const rows = [
      '## Unit test coverage',
      '',
      '| File | Line | Branch | Function |',
      '| --- | ---: | ---: | ---: |',
      tableRow('**Overall**', totals),
      ...sortedCovered.map(({ file, rel }) => tableRow(`<code>${escapeCell(rel)}</code>`, file)),
    ];
    if (uncoveredFiles.length > 0) {
      rows.push(
        '',
        `### Uncovered source files (${uncoveredFiles.length})`,
        '',
        '| File | Status |',
        '| --- | --- |',
        ...uncoveredFiles.map(({ rel }) => `| <code>${escapeCell(rel)}</code> | Not imported by unit tests |`),
      );
    }
    appendFileSync(GITHUB_STEP_SUMMARY, `${rows.join('\n')}\n`);
  }
  if (GITHUB_OUTPUT && !process.exitCode) {
    const values = percentages(totals);
    appendFileSync(GITHUB_OUTPUT, metrics.map((metric, index) => `${metric.toLowerCase()}=${values[index]}\n`).join(''));
  }
}
