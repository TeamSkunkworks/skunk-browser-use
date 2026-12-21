import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function loadTestManifest(root = process.cwd()) {
  return JSON.parse(readFileSync(join(root, 'test', 'manifest.json'), 'utf8'));
}

export function testConcurrency(group) {
  if (group === 'unit') return 3;
  if (group === 'chromium') return 2;
  return 1;
}
