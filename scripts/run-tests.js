import { spawnSync } from 'node:child_process';
import { findTestGroupConflicts, loadTestManifest, testConcurrency } from './test-manifest.js';

const [, , group, ...flags] = process.argv;
const manifest = loadTestManifest();
const conflicts = findTestGroupConflicts(manifest);
if (conflicts.length > 0) {
  for (const conflict of conflicts) console.error(conflict);
  process.exitCode = 1;
} else {
  const { unit, chromium, separate, aliases } = manifest;
  const suites = { ...separate, ...aliases, unit, chromium };
  if (!Object.hasOwn(suites, group) || suites[group].length === 0) {
    console.error(`Unknown or empty test group: ${group}`);
    process.exitCode = 1;
  } else {
    const result = spawnSync(process.execPath, [
      '--test', `--test-concurrency=${testConcurrency(group)}`, ...flags, '--', ...suites[group],
    ], { stdio: 'inherit' });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  }
}
