import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function loadTestManifest(root = process.cwd()) {
  return JSON.parse(readFileSync(join(root, 'test', 'manifest.json'), 'utf8'));
}

export function findTestGroupConflicts({ separate = {}, aliases = {} }) {
  const seen = new Set(['unit', 'chromium', 'helpers']);
  const conflicts = [];
  for (const [section, groups] of [['separate', separate], ['aliases', aliases]]) {
    for (const group of Object.keys(groups)) {
      if (seen.has(group)) {
        conflicts.push(`duplicate test group in ${section}: ${group}`);
      } else {
        seen.add(group);
      }
    }
  }
  return conflicts;
}

export function testConcurrency(group) {
  if (group === 'unit') return 3;
  if (group === 'chromium') return 2;
  return 1;
}
