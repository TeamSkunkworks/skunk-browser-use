import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createGhClient,
  evaluateMergeGate,
  jobCheckNames,
  matchGlob,
  matchesFilter,
  mergeCommand,
  normalizeJob,
  parseArgs,
  requiredChecks,
  runMerge,
  workflowContract,
} from '../scripts/merge-pr.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHA = '0123456789abcdef0123456789abcdef01234567';
const OTHER = 'fedcba9876543210fedcba9876543210fedcba98';
const FAILED_SHA = 'c6a652c4a50df8d7ebaf96f565ac90392ed12651';

function readRepo(name) {
  return fs.readFileSync(path.join(ROOT, name), 'utf8');
}

function contract() {
  return workflowContract(readRepo('.github/workflows/ci.yml'), readRepo('.github/workflows/docs.yml'));
}

function job(fields) {
  return {
    id: 1,
    name: 'docs',
    workflow: 'Docs',
    headSha: SHA,
    status: 'completed',
    conclusion: 'success',
    steps: 8,
    runAttempt: 1,
    startedAt: '2026-12-03T00:00:00Z',
    completedAt: '2026-12-03T00:01:00Z',
    billingNote: '',
    ...fields,
  };
}

function capture() {
  const lines = { log: [], error: [] };
  return {
    lines,
    io: {
      log: (message) => lines.log.push(message),
      error: (message) => lines.error.push(message),
    },
  };
}

function gateClient(overrides = {}) {
  const calls = [];
  let pulls = 0;
  const client = {
    pull: () => {
      pulls += 1;
      return { headSha: SHA, baseRef: 'main', draft: false, merged: false, state: 'open', mergeable: true };
    },
    files: () => [{ filename: 'README.md', previousFilename: null }],
    file: (filePath) => readRepo(filePath),
    jobs: () => [job({ name: 'docs', workflow: 'Docs' })],
    checkRunCount: () => 1,
    annotations: () => [],
    merge: (number, sha) => {
      calls.push({ number, sha });
    },
    ...overrides,
  };
  return { calls, pulls: () => pulls, client };
}

test('path filters match GitHub whole-path examples', () => {
  const cases = [
    ['*', 'README.md', true],
    ['*', 'docs/README.md', false],
    ['*.jsx?', 'page.js', true],
    ['*.jsx?', 'page.jsx', true],
    ['**', 'all/the/files.md', true],
    ['*.js', 'app.js', true],
    ['*.js', 'src/app.js', false],
    ['**.js', 'src/js/app.js', true],
    ['docs/*', 'docs/README.md', true],
    ['docs/*', 'docs/mona/octocat.txt', false],
    ['docs/**', 'docs/mona/octocat.txt', true],
    ['docs/**', 'docs', false],
    ['docs/**/*.md', 'docs/README.md', true],
    ['docs/**/*.md', 'docs/a/markdown/file.md', true],
    ['**/docs/**', 'docs/hello.md', true],
    ['**/docs/**', 'space/docs/plan/space.doc', true],
    ['**/README.md', 'README.md', true],
    ['**/README.md', 'js/README.md', true],
    ['**/*src/**', 'a/src/app.js', true],
    ['**/*src/**', 'my-src/code/js/app.js', true],
    ['**/*-post.md', 'my-post.md', true],
    ['**/*-post.md', 'path/their-post.md', true],
    ['**/migrate-*.sql', 'db/sept/migrate-v1.sql', true],
    ['bridge/**', 'bridge/agent/foo.js', true],
    ['bridge/**', 'bridge', false],
    ['eslint.config.js', 'eslint.config.js', true],
    ['eslint.config.js', 'eslint.config.js.bak', false],
    ['.github/workflows/ci.yml', '.github/workflows/ci.yml', true],
    ['.github/workflows/ci.yml', '.github/workflows/docs.yml', false],
  ];
  for (const [pattern, file, expected] of cases) {
    assert.equal(matchGlob(pattern, file), expected, `${pattern} ${file}`);
  }
  assert.equal(matchesFilter('hello.md', ['*.md', '!README.md']), true);
  assert.equal(matchesFilter('README.md', ['*.md', '!README.md']), false);
  assert.equal(matchesFilter('README.md', ['*.md', '!README.md', 'README*']), true);
  assert.equal(matchesFilter('README.doc', ['*.md', '!README.md', 'README*']), true);
  assert.equal(matchGlob('v[12].[0-9]+.[0-9]+', 'v1.10.1'), true);
  assert.equal(matchGlob('v[12].[0-9]+.[0-9]+', 'v3.1.0'), false);
});

test('workflow contract names the checks GitHub emits for this repo', () => {
  const plan = contract();
  assert.equal(matchesFilter('bridge/server.js', plan.ciPaths), true);
  assert.equal(matchesFilter('README.md', plan.ciPaths), false);
  assert.equal(matchesFilter('.github/workflows/ci.yml', plan.ciPaths), true);
  assert.equal(matchesFilter('.github/workflows/docs.yml', plan.ciPaths), false);
  assert.deepStrictEqual(plan.ciChecks, [
    { name: 'lint', workflow: 'CI' },
    { name: 'test (24)', workflow: 'CI' },
    { name: 'test-windows', workflow: 'CI' },
  ]);
  assert.deepStrictEqual(plan.docsChecks, [{ name: 'docs', workflow: 'Docs' }]);
});

test('matrix job names stay in axis order and unknown matrix forms fail closed', () => {
  const yaml = [
    'jobs:',
    '  build:',
    '    strategy:',
    '      matrix:',
    '        os: [ubuntu-latest, windows-latest]',
    '        node:',
    '          - 24',
    '',
  ].join('\n');
  assert.deepStrictEqual(jobCheckNames(yaml), ['build (ubuntu-latest, 24)', 'build (windows-latest, 24)']);
  assert.throws(() => jobCheckNames(yaml.replace('node:', 'include:')), /include\/exclude/);
});

test('diverged path filters refuse to choose required checks', () => {
  const ci = readRepo('.github/workflows/ci.yml');
  const docs = readRepo('.github/workflows/docs.yml').replace('bridge/**', 'other/**');
  assert.throws(() => workflowContract(ci, docs), /paths-ignore/);
});

test('required checks follow changed paths, including renames', () => {
  const plan = contract();
  assert.deepStrictEqual(requiredChecks(['README.md'], plan).checks.map((check) => check.name), ['docs']);
  assert.deepStrictEqual(requiredChecks(['bridge/server.js'], plan).checks.map((check) => check.name), ['lint', 'test (24)', 'test-windows']);
  assert.deepStrictEqual(requiredChecks(['package.json', 'CHANGELOG.md'], plan).checks.map((check) => check.name), ['lint', 'test (24)', 'test-windows', 'docs']);
  const renamed = requiredChecks([{ filename: 'bridge/README.md', previousFilename: 'README.md' }], plan);
  assert.deepStrictEqual(renamed.checks.map((check) => check.name), ['lint', 'test (24)', 'test-windows', 'docs']);
  assert.equal(requiredChecks([], plan).code, 'no-files');
  assert.equal(requiredChecks(['../secret'], plan).code, 'unclassifiable');
});

test('empty steps from the jobs API are a zero-step failure', () => {
  const normalized = normalizeJob({
    id: 141741403557,
    name: 'lint',
    workflow_name: 'CI',
    head_sha: FAILED_SHA,
    status: 'completed',
    conclusion: 'failure',
    steps: [],
    run_attempt: 1,
    started_at: '2026-11-30T09:06:47Z',
    completed_at: '2026-11-30T09:06:51Z',
  });
  assert.equal(normalized.steps, 0);
  assert.equal(normalized.workflow, 'CI');
  const decision = evaluateMergeGate({
    headSha: FAILED_SHA,
    currentHeadSha: FAILED_SHA,
    required: contract().ciChecks.concat(contract().docsChecks),
    jobs: ['lint', 'test (24)', 'test-windows'].map((name) => job({
      name,
      workflow: 'CI',
      headSha: FAILED_SHA,
      conclusion: 'failure',
      steps: 0,
      billingNote: '결제 실패 또는 지출 한도로 작업이 시작되지 않았습니다.',
    })).concat([job({
      name: 'docs',
      workflow: 'Docs',
      headSha: FAILED_SHA,
      conclusion: 'failure',
      steps: 0,
    })]),
    checkRunCount: 4,
  });
  assert.equal(decision.ok, false);
  assert.deepStrictEqual(decision.blockers.map((blocker) => blocker.code), ['zero-step', 'zero-step', 'zero-step', 'zero-step']);
  assert.match(decision.blockers[0].message, /단계를 실행하지 않고/);
  assert.match(decision.blockers[0].message, /결제 실패 또는 지출 한도/);
});

test('missing, pending, cancelled, failed, unknown steps, and a changed HEAD stop the merge', () => {
  const required = [{ name: 'docs', workflow: 'Docs' }];
  const base = { headSha: SHA, currentHeadSha: SHA, required, checkRunCount: 1 };
  assert.equal(evaluateMergeGate({ ...base, jobs: [], checkRunCount: 0 }).blockers[0].code, 'no-checks');
  assert.equal(evaluateMergeGate({ ...base, jobs: [], checkRunCount: 2 }).blockers[0].code, 'unverified-steps');
  assert.equal(evaluateMergeGate({ ...base, jobs: [job({ name: 'lint', workflow: 'CI' })] }).blockers[0].code, 'missing');
  assert.equal(evaluateMergeGate({ ...base, jobs: [job({ status: 'in_progress', conclusion: null })] }).blockers[0].code, 'pending');
  assert.equal(evaluateMergeGate({ ...base, jobs: [job({ conclusion: 'cancelled', steps: 0 })] }).blockers[0].code, 'cancelled');
  assert.equal(evaluateMergeGate({ ...base, jobs: [job({ conclusion: 'failure', steps: 4 })] }).blockers[0].code, 'failed');
  assert.equal(evaluateMergeGate({ ...base, jobs: [job({ steps: null })] }).blockers[0].code, 'unverified-steps');
  assert.equal(evaluateMergeGate({ ...base, jobs: [job({ conclusion: 'success', steps: 0 })] }).blockers[0].code, 'zero-step');
  assert.equal(evaluateMergeGate({ ...base, currentHeadSha: OTHER, jobs: [job()] }).blockers[0].code, 'head-changed');
  assert.equal(evaluateMergeGate({ ...base, jobs: [job({ headSha: OTHER })], checkRunCount: 0 }).blockers[0].code, 'no-checks');
});

test('an in-progress or newer zero-step attempt blocks even when an older attempt succeeded', () => {
  const required = [{ name: 'docs', workflow: 'Docs' }];
  const older = job({ conclusion: 'success', steps: 8, completedAt: '2026-12-03T00:01:00Z', id: 1 });
  const newer = job({ conclusion: 'failure', steps: 0, completedAt: '2026-12-03T00:05:00Z', id: 2 });
  const running = job({ status: 'queued', conclusion: null, steps: 0, completedAt: '', id: 3 });
  assert.equal(evaluateMergeGate({
    headSha: SHA,
    currentHeadSha: SHA,
    required,
    jobs: [older, newer],
    checkRunCount: 2,
  }).blockers[0].code, 'zero-step');
  assert.equal(evaluateMergeGate({
    headSha: SHA,
    currentHeadSha: SHA,
    required,
    jobs: [older, running],
    checkRunCount: 2,
  }).blockers[0].code, 'pending');
  assert.equal(evaluateMergeGate({
    headSha: SHA,
    currentHeadSha: SHA,
    required,
    jobs: [newer, job({ conclusion: 'success', steps: 9, completedAt: '2026-12-03T00:06:00Z', id: 4 })],
    checkRunCount: 2,
  }).ok, true);
});

test('a success from another workflow does not satisfy the required check', () => {
  const decision = evaluateMergeGate({
    headSha: SHA,
    currentHeadSha: SHA,
    required: [{ name: 'docs', workflow: 'Docs' }],
    jobs: [job({ name: 'docs', workflow: 'Other', steps: 3 })],
    checkRunCount: 1,
  });
  assert.equal(decision.blockers[0].code, 'missing');
});

test('createGhClient reads a zero-step jobs payload for that HEAD', () => {
  const calls = [];
  const gh = (args) => {
    calls.push(args.join(' '));
    const url = args[args.length - 1];
    if (url.includes('/actions/runs?')) {
      return JSON.stringify({ total_count: 1, workflow_runs: [{ id: 9, head_sha: FAILED_SHA }] });
    }
    if (url.includes('/jobs?')) {
      return JSON.stringify({
        total_count: 1,
        jobs: [{
          id: 3,
          name: 'lint',
          workflow_name: 'CI',
          head_sha: FAILED_SHA,
          status: 'completed',
          conclusion: 'failure',
          steps: [],
          run_attempt: 1,
          started_at: '2026-11-30T09:06:47Z',
          completed_at: '2026-11-30T09:06:51Z',
        }],
      });
    }
    throw new Error(url);
  };
  const jobs = createGhClient('ImKunYoung/browser-use-extention', gh).jobs(FAILED_SHA);
  assert.equal(jobs[0].steps, 0);
  assert.equal(jobs[0].conclusion, 'failure');
  assert.ok(calls.some((call) => call.includes(`head_sha=${FAILED_SHA}`)));
  assert.ok(calls.some((call) => call.includes('filter=latest')));
});

test('merge command is squash with the verified HEAD and no bypass flags', () => {
  assert.deepStrictEqual(mergeCommand('owner/repo', 12, SHA), [
    'pr', 'merge', '12', '--repo', 'owner/repo', '--squash', '--match-head-commit', SHA,
  ]);
  assert.equal(mergeCommand('owner/repo', 12, SHA).includes('--admin'), false);
  assert.throws(() => parseArgs(['12', '--force']), /알 수 없는 옵션/);
  assert.throws(() => parseArgs(['12', '--admin']), /알 수 없는 옵션/);
  assert.equal(parseArgs(['#12', '--dry-run']).dryRun, true);
  assert.equal(parseArgs(['https://github.com/owner/repo/pull/12']).number, 12);
});

test('runMerge refuses the zero-step PR shape and does not merge', () => {
  const { calls, client } = gateClient({
    files: () => [{ filename: 'bridge/server.js' }, { filename: 'README.md' }],
    jobs: () => contract().ciChecks.concat(contract().docsChecks).map((check, index) => job({
      ...check,
      id: index + 1,
      conclusion: 'failure',
      steps: 0,
    })),
    checkRunCount: () => 4,
    annotations: () => [{
      message: 'The job was not started because recent account payments have failed or your spending limit needs to be increased.',
    }],
  });
  const { lines, io } = capture();
  const result = runMerge(['1289'], { client, io });
  assert.equal(result.ok, false);
  assert.equal(result.merged, false);
  assert.deepStrictEqual(calls, []);
  assert.ok(result.blockers.every((blocker) => blocker.code === 'zero-step'));
  assert.match(lines.error.join('\n'), /결제 실패 또는 지출 한도/);
});

test('runMerge merges only after the same HEAD passes and stops if HEAD changes', () => {
  const passing = gateClient();
  const { lines, io } = capture();
  const merged = runMerge(['12'], { client: passing.client, io });
  assert.equal(merged.ok, true);
  assert.equal(merged.merged, true);
  assert.deepStrictEqual(passing.calls, [{ number: 12, sha: SHA }]);
  assert.match(lines.log.join('\n'), /squash 머지했습니다/);

  const dry = gateClient();
  const dryResult = runMerge(['12', '--dry-run'], { client: dry.client, io: capture().io });
  assert.equal(dryResult.ok, true);
  assert.equal(dryResult.merged, false);
  assert.deepStrictEqual(dry.calls, []);

  let seen = 0;
  const moved = gateClient({
    pull: () => {
      seen += 1;
      return {
        headSha: seen === 1 ? SHA : OTHER,
        baseRef: 'main',
        draft: false,
        merged: false,
        state: 'open',
        mergeable: true,
      };
    },
  });
  const movedResult = runMerge(['12'], { client: moved.client, io: capture().io });
  assert.equal(movedResult.blockers[0].code, 'head-changed');
  assert.deepStrictEqual(moved.calls, []);
});

test('draft, closed, non-main, conflict, and merge command failure do not report a merge', () => {
  for (const [fields, code] of [
    [{ draft: true }, 'draft'],
    [{ state: 'closed' }, 'closed'],
    [{ merged: true, state: 'closed' }, 'merged'],
    [{ baseRef: 'dev' }, 'base'],
    [{ mergeable: false }, 'conflict'],
  ]) {
    const { calls, client } = gateClient({
      pull: () => ({ headSha: SHA, baseRef: 'main', draft: false, merged: false, state: 'open', mergeable: true, ...fields }),
    });
    const result = runMerge(['12'], { client, io: capture().io });
    assert.equal(result.ok, false, code);
    assert.equal(result.merged, false, code);
    assert.ok(result.blockers.some((blocker) => blocker.code === code), code);
    assert.deepStrictEqual(calls, []);
  }
  const failing = gateClient({
    merge: () => {
      throw new Error('refusing');
    },
  });
  const failed = runMerge(['12'], { client: failing.client, io: capture().io });
  assert.equal(failed.blockers[0].code, 'merge-failed');
  assert.equal(failed.merged, false);
});

test('a PR that closes after the check is not merged', () => {
  let seen = 0;
  const { calls, client } = gateClient({
    pull: () => {
      seen += 1;
      return {
        headSha: SHA,
        baseRef: 'main',
        draft: false,
        merged: false,
        state: seen === 1 ? 'open' : 'closed',
        mergeable: true,
      };
    },
  });
  const result = runMerge(['12'], { client, io: capture().io });
  assert.equal(result.blockers[0].code, 'closed');
  assert.equal(result.merged, false);
  assert.deepStrictEqual(calls, []);
});

test('docs and package entry point name the merge command and the bypass limit', () => {
  const readme = readRepo('README.md');
  const contributing = readRepo('CONTRIBUTING.md');
  const docs = readRepo('.github/workflows/docs.yml');
  const pkg = JSON.parse(readRepo('package.json'));
  for (const text of [readme, contributing]) {
    assert.match(text, /npm run merge -- <PR번호>/);
    assert.match(text, /건너뛸 수 있습니다/);
  }
  assert.match(readme, /0단계/);
  assert.match(readme, /기다리지 않고/);
  assert.match(readme, /no checks reported/);
  assert.doesNotMatch(readme, /gh pr checks <PR번호> --watch/);
  assert.equal(pkg.scripts.merge, 'node scripts/merge-pr.js');
  assert.match(pkg.scripts.test, /test\/test-merge-pr\.js/);
  assert.match(docs, /test\/test-merge-pr\.js/);
});
