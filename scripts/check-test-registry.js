import fs from 'node:fs';
import path from 'node:path';
import { loadTestManifest } from './test-manifest.js';

export function checkTestRegistry(root) {
  const { unit, chromium, separate, aliases, helpers } = loadTestManifest(root);
  const actual = new Set(fs.readdirSync(path.join(root, 'test'), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => `test/${entry.name}`).sort());
  const primary = new Set();
  const executable = new Set();
  const problems = [];

  for (const [group, files] of Object.entries({ unit, chromium, ...separate, ...aliases, helpers })) {
    const seen = new Set();
    const isPrimary = group === 'unit' || group === 'chromium' || group === 'helpers';
    for (const file of files) {
      if (seen.has(file) || (isPrimary && primary.has(file))) {
        problems.push(`duplicate test file in ${group}: ${file}`);
      }
      if (!actual.has(file)) problems.push(`missing test file in ${group}: ${file}`);
      if (group !== 'helpers' && helpers.includes(file)) problems.push(`helper scheduled in ${group}: ${file}`);
      seen.add(file);
      if (isPrimary) primary.add(file);
      if (group !== 'helpers' && !Object.hasOwn(aliases, group)) executable.add(file);
    }
  }

  for (const file of actual) {
    if (!executable.has(file) && !helpers.includes(file)) problems.push(`unregistered test file: ${file}`);
  }
  return problems;
}

if (import.meta.main) {
  const problems = checkTestRegistry(process.cwd());
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) process.exitCode = 1;
}
