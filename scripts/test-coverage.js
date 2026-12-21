import { appendFileSync } from 'node:fs';
import { relative } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import packageJson from '../package.json' with { type: 'json' };
import { parseTestGroups } from './check-test-registry.js';

const metrics = ['Line', 'Branch', 'Function'];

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

const files = process.argv.slice(2);
const tests = run({
  files: files.length ? files : parseTestGroups(packageJson).unit,
  concurrency: 3,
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
  if (GITHUB_STEP_SUMMARY) {
    const rows = [
      '## Unit test coverage',
      '',
      '| File | Line | Branch | Function |',
      '| --- | ---: | ---: | ---: |',
      tableRow('**Overall**', totals),
      ...coveredFiles.map((file) => tableRow(`<code>${escapeCell(relative(workingDirectory, file.path))}</code>`, file)),
    ];
    appendFileSync(GITHUB_STEP_SUMMARY, `${rows.join('\n')}\n`);
  }
  if (GITHUB_OUTPUT && !process.exitCode) {
    const values = percentages(totals);
    appendFileSync(GITHUB_OUTPUT, metrics.map((metric, index) => `${metric.toLowerCase()}=${values[index]}\n`).join(''));
  }
}
