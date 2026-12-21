import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkTestRegistry, parseTestGroups, SHARED_HELPERS } from '../scripts/check-test-registry.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT_PATH = path.join(ROOT, 'scripts', 'check-test-registry.js');

function createFixtureRepo({ scripts, ciYml, testFiles }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-registry-'));
  fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts }, null, 2));
  fs.writeFileSync(path.join(dir, '.github', 'workflows', 'ci.yml'), ciYml);
  for (const file of testFiles) {
    fs.writeFileSync(path.join(dir, file), 'export {};\n');
  }
  return dir;
}

const BASE_CI = [
  'jobs:',
  '  lint:',
  '    steps:',
  '      - run: node --test test/test-lint.js',
  '  test:',
  '    steps:',
  '      - run: npm test',
  '      - run: npm run test:chromium',
].join('\n');

test('npm commands only count as full CI suites without appended arguments', () => {
  const packageJson = { scripts: {
    test: 'node --test test/test-unit.js',
    'test:chromium': 'node --test test/test-browser.js',
    'test:extra': 'node --test test/test-extra.js',
  } };
  for (const [command, file] of [
    ['npm test', 'test/test-unit.js'],
    ['npm run test:coverage', 'test/test-unit.js'],
    ['npm run test:chromium', 'test/test-browser.js'],
    ['npm run test:extra', 'test/test-extra.js'],
  ]) {
    for (const suffix of ['', ' 2>&1 | tee unit.log', ' && echo done', '; echo done']) {
      assert.deepEqual([...parseTestGroups(packageJson, `run: ${command}${suffix}`).ciExecuted], [file]);
    }
    for (const suffix of [' -- test/test-other.js', ' test/test-other.js', '-other']) {
      assert.deepEqual([...parseTestGroups(packageJson, `run: ${command}${suffix}`).ciExecuted], []);
    }
  }
});

test('repository test files all have a CI execution path or helper exception', () => {
  assert.ok(SHARED_HELPERS.has('test/test-helpers.js'));
  assert.deepStrictEqual(checkTestRegistry(ROOT), []);
});

test('parseTestGroups distinguishes unit, chromium, and separate checks', () => {
  const groups = parseTestGroups(
    {
      scripts: {
        test: 'node --test test/test-unit.js test/test-lint.js',
        'test:chromium': 'node --test test/test-browser.js',
        'test:log': 'node --test test/test-log.js',
      },
    },
    BASE_CI
  );
  assert.deepStrictEqual(groups.unit, ['test/test-unit.js', 'test/test-lint.js']);
  assert.deepStrictEqual(groups.chromium, ['test/test-browser.js']);
  assert.deepStrictEqual(groups.separate, ['test/test-log.js', 'test/test-lint.js']);
  assert.equal(groups.ciRunsUnit, true);
  assert.equal(groups.ciRunsChromium, true);
  assert.equal(groups.ciExecuted.has('test/test-unit.js'), true);
  assert.equal(groups.ciExecuted.has('test/test-browser.js'), true);
  assert.equal(groups.ciExecuted.has('test/test-lint.js'), true);
  assert.equal(groups.ciExecuted.has('test/test-log.js'), false);
});

test('unregistered test file fails check and CLI prints missing filename', () => {
  const dir = createFixtureRepo({
    scripts: {
      test: 'node --test test/test-unit.js',
      'test:chromium': 'node --test test/test-browser.js',
    },
    ciYml: BASE_CI,
    testFiles: [
      'test/test-helpers.js',
      'test/test-unit.js',
      'test/test-browser.js',
      'test/test-lint.js',
      'test/test-unregistered.js',
    ],
  });
  try {
    const problems = checkTestRegistry(dir);
    assert.deepStrictEqual(problems, [
      'unregistered test file without CI execution path: test/test-unregistered.js',
    ]);

    const result = spawnSync(process.execPath, [SCRIPT_PATH], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /test\/test-unregistered\.js/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('registered unit, chromium, separate tests and shared helpers pass', () => {
  const dir = createFixtureRepo({
    scripts: {
      test: 'node --test test/test-unit.js test/test-regression.js',
      'test:chromium': 'node --test test/test-browser.js',
    },
    ciYml: BASE_CI,
    testFiles: [
      'test/test-helpers.js',
      'test/test-unit.js',
      'test/test-regression.js',
      'test/test-browser.js',
      'test/test-lint.js',
    ],
  });
  try {
    assert.deepStrictEqual(checkTestRegistry(dir), []);

    const result = spawnSync(process.execPath, [SCRIPT_PATH], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('test listed only in unexecuted separate script fails without CI execution path', () => {
  const dir = createFixtureRepo({
    scripts: {
      test: 'node --test test/test-unit.js',
      'test:chromium': 'node --test test/test-browser.js',
      'test:log': 'node --test test/test-log-only.js',
    },
    ciYml: BASE_CI,
    testFiles: [
      'test/test-helpers.js',
      'test/test-unit.js',
      'test/test-browser.js',
      'test/test-lint.js',
      'test/test-log-only.js',
    ],
  });
  try {
    assert.deepStrictEqual(checkTestRegistry(dir), [
      'unregistered test file without CI execution path: test/test-log-only.js',
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('missing test file referenced in package.json fails check', () => {
  const dir = createFixtureRepo({
    scripts: {
      test: 'node --test test/test-unit.js test/test-ghost.js',
      'test:chromium': 'node --test test/test-browser.js',
    },
    ciYml: BASE_CI,
    testFiles: [
      'test/test-helpers.js',
      'test/test-unit.js',
      'test/test-browser.js',
      'test/test-lint.js',
    ],
  });
  try {
    assert.deepStrictEqual(checkTestRegistry(dir), [
      'missing test file referenced in unit (scripts.test): test/test-ghost.js',
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('commented-out or non-run CI commands do not count as CI execution paths', () => {
  const commentedCi = [
    'jobs:',
    '  lint:',
    '    steps:',
    '      # - run: node --test test/test-lint.js',
    '      - name: Run npm test and npm run test:chromium in description only',
    '        run: echo "skipping"',
    '  test:',
    '    steps:',
    '      # run: npm test',
    '      - run: |',
    '          # npm test',
    '          # npm run test:chromium',
    '          echo "no tests"',
  ].join('\n');

  const dir = createFixtureRepo({
    scripts: {
      test: 'node --test test/test-unit.js',
      'test:chromium': 'node --test test/test-browser.js',
    },
    ciYml: commentedCi,
    testFiles: [
      'test/test-helpers.js',
      'test/test-unit.js',
      'test/test-browser.js',
      'test/test-lint.js',
    ],
  });
  try {
    const groups = parseTestGroups(
      {
        scripts: {
          test: 'node --test test/test-unit.js',
          'test:chromium': 'node --test test/test-browser.js',
        },
      },
      commentedCi
    );
    assert.equal(groups.ciRunsUnit, false);
    assert.equal(groups.ciRunsChromium, false);
    assert.equal(groups.ciExecuted.size, 0);

    assert.deepStrictEqual(checkTestRegistry(dir), [
      'CI workflow does not run `npm test` or `npm run test:coverage` for unit tests',
      'CI workflow does not run `npm run test:chromium` for Chromium tests',
      'unregistered test file without CI execution path: test/test-browser.js',
      'unregistered test file without CI execution path: test/test-lint.js',
      'unregistered test file without CI execution path: test/test-unit.js',
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
