import fs from 'node:fs';
import path from 'node:path';
import { isMainModule } from '../bridge/core/main-module.js';
import { findTestGroupConflicts, loadTestManifest } from './test-manifest.js';

function ciTestGroups(root) {
  const workflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
  const groups = new Set();
  let blockIndent = null;

  for (const line of workflow.split(/\r?\n/u)) {
    if (/^\s*(?:#|$)/u.test(line)) continue;
    const indent = line.search(/\S/u);
    if (blockIndent !== null && indent <= blockIndent) blockIndent = null;

    let command;
    if (blockIndent !== null) {
      command = line.trimStart();
    } else {
      const field = line.startsWith('- ', indent) ? line.slice(indent + 2).trimStart() : line.slice(indent);
      if (!field.startsWith('run: ')) continue;
      command = field.slice(5).trimStart();
      if (/^[|>][-+]?(?:\s*#.*|\s*)$/u.test(command)) {
        blockIndent = line.length - field.length;
        continue;
      }
    }

    if (/^(?:npm\s+test|npm\s+run\s+test(?::coverage)?|node\s+(?:\.\/)?scripts\/test-coverage\.js)(?=$|[\s;&|<>])/u.test(command)) {
      groups.add('unit');
    } else {
      const invocation = /^(?:npm\s+run\s+test:|node\s+(?:\.\/)?scripts\/run-tests\.js\s+)([^\s;&|<>]+)/u.exec(command);
      if (invocation) groups.add(invocation[1]);
    }
  }

  return groups;
}

export function checkTestRegistry(root) {
  const manifest = loadTestManifest(root);
  const { unit, chromium, separate, aliases, helpers } = manifest;
  const actual = new Set(fs.readdirSync(path.join(root, 'test'), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => `test/${entry.name}`).sort());
  const primary = new Set();
  const executable = new Set();
  const problems = findTestGroupConflicts(manifest);
  const sections = [
    { label: 'unit', files: unit, isPrimary: true, isExecutable: true, isHelpers: false },
    { label: 'chromium', files: chromium, isPrimary: true, isExecutable: true, isHelpers: false },
    ...Object.entries(separate).map(([group, files]) => ({
      label: `separate.${group}`,
      files,
      isPrimary: false,
      isExecutable: true,
      isHelpers: false,
    })),
    ...Object.entries(aliases).map(([group, files]) => ({
      label: `aliases.${group}`,
      files,
      isPrimary: false,
      isExecutable: false,
      isHelpers: false,
    })),
    { label: 'helpers', files: helpers, isPrimary: true, isExecutable: false, isHelpers: true },
  ];

  for (const { label, files, isPrimary, isExecutable, isHelpers } of sections) {
    const seen = new Set();
    for (const file of files) {
      if (seen.has(file) || (isPrimary && primary.has(file))) {
        problems.push(`duplicate test file in ${label}: ${file}`);
      }
      if (!actual.has(file)) problems.push(`missing test file in ${label}: ${file}`);
      if (!isHelpers && helpers.includes(file)) problems.push(`helper scheduled in ${label}: ${file}`);
      seen.add(file);
      if (isPrimary) primary.add(file);
      if (isExecutable) executable.add(file);
    }
  }

  for (const file of actual) {
    if (!executable.has(file) && !helpers.includes(file)) problems.push(`unregistered test file: ${file}`);
  }
  const separateGroups = Object.keys(separate);
  if (unit.length > 0 || chromium.length > 0 || separateGroups.length > 0) {
    const invokedGroups = ciTestGroups(root);
    if (unit.length > 0 && !invokedGroups.has('unit')) problems.push('unit test group not invoked in CI');
    if (chromium.length > 0 && !invokedGroups.has('chromium')) problems.push('chromium test group not invoked in CI');
    for (const group of separateGroups) {
      if (!invokedGroups.has(group)) problems.push(`separate test group not invoked in CI: ${group}`);
    }
  }
  return problems;
}

const USAGE = 'Usage: node scripts/check-test-registry.js [--help|-h]';

if (isMainModule(import.meta.url)) {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
  } else if (argv.length > 0) {
    console.error(`Unknown option: ${argv[0]}\n${USAGE}`);
    process.exitCode = 1;
  } else {
    const problems = checkTestRegistry(process.cwd());
    for (const problem of problems) console.error(problem);
    if (problems.length > 0) process.exitCode = 1;
  }
}
