import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const script = fileURLToPath(new URL('../scripts/measure-agy-session.js', import.meta.url));

for (const option of ['--timeout-ms', '--settle-ms']) {
  for (const value of ['abc', 'NaN', 'Infinity', '-Infinity', '-1', '1e309']) {
    test(`${option} rejects ${value} before starting a session`, () => {
      const result = spawnSync(process.execPath, [script, option, value], {
        encoding: 'utf8',
        timeout: 3000,
      });
      assert.ifError(result.error);
      assert.equal(result.signal, null);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.equal(result.stderr.trim(), `invalid option: ${option} ${value}`);
    });
  }
}
