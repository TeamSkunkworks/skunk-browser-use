import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const script = fileURLToPath(new URL('../scripts/measure-agy-session.js', import.meta.url));

for (const option of ['--timeout-ms', '--settle-ms']) {
  for (const value of ['abc', 'NaN', 'Infinity', '-Infinity', '-1', '1e309', '', ' ', '2147483648', '3000000000', '1e308']) {
    test(`${option} rejects ${value} before starting a session`, () => {
      const result = spawnSync(process.execPath, [script, option, value], {
        encoding: 'utf8',
        timeout: 3000,
      });
      assert.ifError(result.error);
      assert.equal(result.signal, null);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /invalid option:/);
      assert.ok(result.stderr.includes(option));
    });
  }
  for (const value of ['0', '0.5', '2147483647']) {
    test(`${option} accepts ${value} and continues parsing`, () => {
      const result = spawnSync(process.execPath, [script, option, value, '--invalid', 'value'], {
        encoding: 'utf8',
        timeout: 3000,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /unknown option: --invalid/);
    });
  }
}
