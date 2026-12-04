import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bootstrapMerge } from '../scripts/bootstrap-merge-pr.js';

import {
  createGhClient,
  evaluateMergeGate,
  jobCheckNames,
  matchGlob,
  matchesFilter,
  mergeCommand,
  mergeEntryPoint,
  normalizeJob,
  parseArgs,
  requiredChecks,
  runMerge,
  spawnTrustedChecker,
  workflowContract,
} from '../scripts/merge-pr.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHA = '0123456789abcdef0123456789abcdef01234567';
const OTHER = 'fedcba9876543210fedcba9876543210fedcba98';
const BASE = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const FAILED_SHA = 'c6a652c4a50df8d7ebaf96f565ac90392ed12651';

function readRepo(name) {
  return fs.readFileSync(path.join(ROOT, name), 'utf8');
}

function contract() {
  return workflowContract(readRepo('.github/workflows/ci.yml'), readRepo('.github/workflows/docs.yml'));
}

function workflowPathFor(workflow) {
  if (workflow === 'CI') return '.github/workflows/ci.yml';
  if (workflow === 'Docs') return '.github/workflows/docs.yml';
  return '';
}

function job(fields = {}) {
  const workflow = fields.workflow ?? 'Docs';
  return {
    id: 1,
    name: 'docs',
    workflow,
    workflowPath: fields.workflowPath ?? workflowPathFor(workflow),
    headSha: SHA,
    status: 'completed',
    conclusion: 'success',
    steps: 8,
    runId: 1,
    runAttempt: 1,
    runCreatedAt: '2026-12-03T00:00:00Z',
    startedAt: '2026-12-03T00:00:00Z',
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
      return { headSha: SHA, baseSha: BASE, baseRef: 'main', draft: false, merged: false, state: 'open', mergeable: true };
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
    { name: 'lint', workflow: 'CI', workflowPath: '.github/workflows/ci.yml' },
    { name: 'test (24)', workflow: 'CI', workflowPath: '.github/workflows/ci.yml' },
    { name: 'test-windows', workflow: 'CI', workflowPath: '.github/workflows/ci.yml' },
  ]);
  assert.deepStrictEqual(plan.docsChecks, [{ name: 'docs', workflow: 'Docs', workflowPath: '.github/workflows/docs.yml' }]);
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
  assert.equal(normalized.workflowPath, '');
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

test('a newer attempt blocks even when an older attempt succeeded', () => {
  const required = [{ name: 'docs', workflow: 'Docs' }];
  const older = job({
    runId: 7,
    runCreatedAt: '2026-12-03T00:00:00Z',
    runAttempt: 1,
    conclusion: 'success',
    steps: 8,
    completedAt: '2026-12-03T00:09:00Z',
    id: 1,
  });
  const newerZero = job({
    runId: 7,
    runCreatedAt: '2026-12-03T00:00:00Z',
    runAttempt: 2,
    conclusion: 'failure',
    steps: 0,
    completedAt: '2026-12-03T00:02:00Z',
    id: 2,
  });
  const newerPending = job({
    runId: 7,
    runCreatedAt: '2026-12-03T00:00:00Z',
    runAttempt: 2,
    status: 'queued',
    conclusion: null,
    steps: 0,
    completedAt: '',
    id: 3,
  });
  const newerSuccess = job({
    runId: 7,
    runCreatedAt: '2026-12-03T00:00:00Z',
    runAttempt: 3,
    conclusion: 'success',
    steps: 9,
    completedAt: '2026-12-03T00:01:00Z',
    id: 4,
  });
  assert.equal(evaluateMergeGate({
    headSha: SHA,
    currentHeadSha: SHA,
    required,
    jobs: [older, newerZero],
    checkRunCount: 2,
  }).blockers[0].code, 'zero-step');
  assert.equal(evaluateMergeGate({
    headSha: SHA,
    currentHeadSha: SHA,
    required,
    jobs: [older, newerPending],
    checkRunCount: 2,
  }).blockers[0].code, 'pending');
  assert.equal(evaluateMergeGate({
    headSha: SHA,
    currentHeadSha: SHA,
    required,
    jobs: [newerZero, newerSuccess],
    checkRunCount: 2,
  }).ok, true);
});

test('a queued older run does not hide a newer successful run', () => {
  const decision = evaluateMergeGate({
    headSha: SHA,
    currentHeadSha: SHA,
    required: [{ name: 'docs', workflow: 'Docs' }],
    jobs: [
      job({
        runId: 1,
        runCreatedAt: '2026-12-03T00:00:00Z',
        status: 'queued',
        conclusion: null,
        steps: 0,
        completedAt: '',
        id: 1,
      }),
      job({
        runId: 2,
        runCreatedAt: '2026-12-03T00:05:00Z',
        conclusion: 'success',
        steps: 8,
        completedAt: '2026-12-03T00:06:00Z',
        id: 2,
      }),
    ],
    checkRunCount: 2,
  });
  assert.equal(decision.ok, true);
});

test('run id breaks creation-time ties before attempt numbers', () => {
  const decision = evaluateMergeGate({
    headSha: SHA,
    currentHeadSha: SHA,
    required: [{ name: 'docs', workflow: 'Docs' }],
    jobs: [
      job({
        runId: 10,
        runAttempt: 7,
        runCreatedAt: '2026-12-03T00:00:00Z',
        conclusion: 'success',
      }),
      job({
        runId: 11,
        runAttempt: 1,
        runCreatedAt: '2026-12-03T00:00:00Z',
        conclusion: 'failure',
      }),
    ],
    checkRunCount: 2,
  });
  assert.equal(decision.blockers[0].code, 'failed');
});

test('an older run that finishes later does not override the newer run', () => {
  const required = [{ name: 'docs', workflow: 'Docs' }];
  const olderFailure = job({
    runId: 1,
    runCreatedAt: '2026-12-03T00:00:00Z',
    conclusion: 'failure',
    steps: 4,
    completedAt: '2026-12-03T00:20:00Z',
    id: 1,
  });
  const newerSuccess = job({
    runId: 2,
    runCreatedAt: '2026-12-03T00:05:00Z',
    conclusion: 'success',
    steps: 8,
    completedAt: '2026-12-03T00:06:00Z',
    id: 2,
  });
  assert.equal(evaluateMergeGate({
    headSha: SHA,
    currentHeadSha: SHA,
    required,
    jobs: [olderFailure, newerSuccess],
    checkRunCount: 2,
  }).ok, true);
  const olderSuccess = job({
    runId: 1,
    runCreatedAt: '2026-12-03T00:00:00Z',
    conclusion: 'success',
    steps: 8,
    completedAt: '2026-12-03T00:20:00Z',
    id: 3,
  });
  const newerFailure = job({
    runId: 2,
    runCreatedAt: '2026-12-03T00:05:00Z',
    conclusion: 'failure',
    steps: 4,
    completedAt: '2026-12-03T00:06:00Z',
    id: 4,
  });
  assert.equal(evaluateMergeGate({
    headSha: SHA,
    currentHeadSha: SHA,
    required,
    jobs: [olderSuccess, newerFailure],
    checkRunCount: 2,
  }).blockers[0].code, 'failed');
});

test('a newer pending run blocks even when an older run succeeded', () => {
  const decision = evaluateMergeGate({
    headSha: SHA,
    currentHeadSha: SHA,
    required: [{ name: 'docs', workflow: 'Docs' }],
    jobs: [
      job({
        runId: 1,
        runCreatedAt: '2026-12-03T00:00:00Z',
        conclusion: 'success',
        steps: 8,
        completedAt: '2026-12-03T00:09:00Z',
        id: 1,
      }),
      job({
        runId: 2,
        runCreatedAt: '2026-12-03T00:05:00Z',
        status: 'in_progress',
        conclusion: null,
        steps: 1,
        completedAt: '',
        id: 2,
      }),
    ],
    checkRunCount: 2,
  });
  assert.equal(decision.blockers[0].code, 'pending');
});

test('a required check missing from the latest run is not satisfied by an older run', () => {
  const decision = evaluateMergeGate({
    headSha: SHA,
    currentHeadSha: SHA,
    required: [{ name: 'lint', workflow: 'CI' }, { name: 'test (24)', workflow: 'CI' }],
    jobs: [
      job({ name: 'lint', workflow: 'CI', runId: 1, runCreatedAt: '2026-12-03T00:00:00Z', conclusion: 'success', steps: 4, id: 1 }),
      job({ name: 'test (24)', workflow: 'CI', runId: 1, runCreatedAt: '2026-12-03T00:00:00Z', conclusion: 'success', steps: 4, id: 2 }),
      job({ name: 'lint', workflow: 'CI', runId: 2, runCreatedAt: '2026-12-03T00:05:00Z', conclusion: 'success', steps: 4, id: 3 }),
    ],
    checkRunCount: 3,
  });
  assert.equal(decision.ok, false);
  assert.deepStrictEqual(decision.blockers.map((blocker) => blocker.code), ['missing']);
});

test('each workflow keeps its own latest run', () => {
  const decision = evaluateMergeGate({
    headSha: SHA,
    currentHeadSha: SHA,
    required: [
      { name: 'lint', workflow: 'CI' },
      { name: 'docs', workflow: 'Docs' },
    ],
    jobs: [
      job({
        name: 'docs',
        workflow: 'Docs',
        runId: 1,
        runCreatedAt: '2026-12-03T00:00:00Z',
        status: 'queued',
        conclusion: null,
        steps: 0,
        completedAt: '',
        id: 1,
      }),
      job({
        name: 'docs',
        workflow: 'Docs',
        runId: 2,
        runCreatedAt: '2026-12-03T00:02:00Z',
        conclusion: 'success',
        steps: 8,
        id: 2,
      }),
      job({
        name: 'lint',
        workflow: 'CI',
        runId: 3,
        runCreatedAt: '2026-12-03T00:04:00Z',
        conclusion: 'success',
        steps: 8,
        id: 3,
      }),
    ],
    checkRunCount: 3,
  });
  assert.equal(decision.ok, true);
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

test('a same-named workflow file does not satisfy the trusted workflow', () => {
  const bypassDocs = job({
    name: 'docs',
    workflow: 'Docs',
    workflowPath: '.github/workflows/bypass.yml',
    runId: 9,
    runCreatedAt: '2026-12-03T00:10:00Z',
    conclusion: 'success',
    steps: 1,
    id: 9,
  });
  const onlyBypass = evaluateMergeGate({
    headSha: SHA,
    currentHeadSha: SHA,
    required: [{ name: 'docs', workflow: 'Docs' }],
    jobs: [bypassDocs],
    checkRunCount: 1,
  });
  assert.equal(onlyBypass.ok, false);
  assert.equal(onlyBypass.blockers[0].code, 'missing');

  const trustedFailed = evaluateMergeGate({
    headSha: SHA,
    currentHeadSha: SHA,
    required: [{ name: 'docs', workflow: 'Docs', workflowPath: '.github/workflows/docs.yml' }],
    jobs: [
      job({
        name: 'docs',
        workflow: 'Docs',
        runId: 1,
        runCreatedAt: '2026-12-03T00:00:00Z',
        conclusion: 'failure',
        steps: 4,
        id: 1,
      }),
      bypassDocs,
    ],
    checkRunCount: 2,
  });
  assert.equal(trustedFailed.ok, false);
  assert.equal(trustedFailed.blockers[0].code, 'failed');

  const trustedPassed = evaluateMergeGate({
    headSha: SHA,
    currentHeadSha: SHA,
    required: [{ name: 'lint', workflow: 'CI' }],
    jobs: [
      job({
        name: 'lint',
        workflow: 'CI',
        runId: 2,
        runCreatedAt: '2026-12-03T00:01:00Z',
        conclusion: 'success',
        steps: 8,
        id: 2,
      }),
      job({
        name: 'lint',
        workflow: 'CI',
        workflowPath: '.github/workflows/bypass.yml',
        runId: 8,
        runCreatedAt: '2026-12-03T00:10:00Z',
        conclusion: 'success',
        steps: 1,
        id: 8,
      }),
    ],
    checkRunCount: 2,
  });
  assert.equal(trustedPassed.ok, true);
});

test('createGhClient reads a zero-step jobs payload for that HEAD', () => {
  const calls = [];
  const gh = (args) => {
    calls.push(args.join(' '));
    const url = args[args.length - 1];
    if (url.includes('/actions/runs?')) {
      return JSON.stringify({ total_count: 1, workflow_runs: [{ id: 9, path: '.github/workflows/ci.yml', head_sha: FAILED_SHA, created_at: '2026-11-30T09:06:40Z', run_attempt: 1 }] });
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
  assert.equal(jobs[0].runId, 9);
  assert.equal(jobs[0].runCreatedAt, '2026-11-30T09:06:40Z');
  assert.equal(jobs[0].runAttempt, 1);
  assert.equal(jobs[0].workflowPath, '.github/workflows/ci.yml');
  assert.ok(calls.some((call) => call.includes(`head_sha=${FAILED_SHA}`)));
  assert.ok(calls.some((call) => call.includes('filter=latest')));
});

test('createGhClient keeps each run creation time on its jobs', () => {
  const gh = (args) => {
    const url = args[args.length - 1];
    if (url.includes('/actions/runs?')) {
      return JSON.stringify({
        total_count: 2,
        workflow_runs: [
          { id: 1, path: '.github/workflows/docs.yml', head_sha: SHA, created_at: '2026-12-03T00:00:00Z', run_attempt: 1 },
          { id: 2, path: '.github/workflows/docs.yml', head_sha: SHA, created_at: '2026-12-03T00:05:00Z', run_attempt: 3 },
        ],
      });
    }
    if (url.includes('/runs/1/jobs')) {
      return JSON.stringify({
        total_count: 1,
        jobs: [{
          id: 11,
          name: 'docs',
          workflow_name: 'Docs',
          head_sha: SHA,
          status: 'queued',
          conclusion: null,
          steps: [],
          run_attempt: 1,
          started_at: null,
          completed_at: null,
        }],
      });
    }
    if (url.includes('/runs/2/jobs')) {
      return JSON.stringify({
        total_count: 1,
        jobs: [{
          id: 22,
          name: 'docs',
          workflow_name: 'Docs',
          head_sha: SHA,
          status: 'completed',
          conclusion: 'success',
          steps: [{ name: 'check' }],
          run_attempt: 3,
          started_at: '2026-12-03T00:05:01Z',
          completed_at: '2026-12-03T00:06:00Z',
        }],
      });
    }
    throw new Error(url);
  };
  const jobs = createGhClient('owner/repo', gh).jobs(SHA);
  assert.deepStrictEqual(jobs.map((item) => ({
    runId: item.runId,
    runCreatedAt: item.runCreatedAt,
    runAttempt: item.runAttempt,
    steps: item.steps,
  })), [
    { runId: 1, runCreatedAt: '2026-12-03T00:00:00Z', runAttempt: 1, steps: 0 },
    { runId: 2, runCreatedAt: '2026-12-03T00:05:00Z', runAttempt: 3, steps: 1 },
  ]);
});

test('createGhClient refuses a workflow run it cannot order', () => {
  const gh = (args) => {
    const url = args[args.length - 1];
    if (url.includes('/actions/runs?')) {
      return JSON.stringify({ total_count: 1, workflow_runs: [{ id: 9, head_sha: SHA, run_attempt: 1 }] });
    }
    throw new Error(url);
  };
  assert.throws(() => createGhClient('owner/repo', gh).jobs(SHA), /실행 시각/);
  const missingAttempt = (args) => {
    const url = args[args.length - 1];
    if (url.includes('/actions/runs?')) {
      return JSON.stringify({ total_count: 1, workflow_runs: [{ id: 9, head_sha: SHA, created_at: '2026-12-03T00:00:00Z' }] });
    }
    throw new Error(url);
  };
  assert.throws(() => createGhClient('owner/repo', missingAttempt).jobs(SHA), /실행 횟수/);
});

test('createGhClient binds jobs to the workflow file, not the display name', () => {
  const gh = (args) => {
    const url = args[args.length - 1];
    if (url.includes('/actions/runs?')) {
      return JSON.stringify({
        total_count: 2,
        workflow_runs: [
          { id: 1, name: 'Docs', path: '.github/workflows/docs.yml', head_sha: SHA, created_at: '2026-12-03T00:00:00Z', run_attempt: 1, workflow_id: 10 },
          { id: 2, name: 'Docs', path: '.github/workflows/bypass.yml', head_sha: SHA, created_at: '2026-12-03T00:10:00Z', run_attempt: 1, workflow_id: 99 },
        ],
      });
    }
    if (url.includes('/runs/1/jobs')) {
      return JSON.stringify({
        total_count: 1,
        jobs: [{
          id: 11,
          name: 'docs',
          workflow_name: 'Docs',
          head_sha: SHA,
          status: 'completed',
          conclusion: 'failure',
          steps: [{ name: 'check' }],
          run_attempt: 1,
        }],
      });
    }
    if (url.includes('/runs/2/jobs')) {
      return JSON.stringify({
        total_count: 1,
        jobs: [{
          id: 22,
          name: 'docs',
          workflow_name: 'Docs',
          head_sha: SHA,
          status: 'completed',
          conclusion: 'success',
          steps: [{ name: 'noop' }],
          run_attempt: 1,
        }],
      });
    }
    throw new Error(url);
  };
  const jobs = createGhClient('owner/repo', gh).jobs(SHA);
  assert.equal(jobs.find((item) => item.id === 22).workflowPath, '.github/workflows/bypass.yml');
  const decision = evaluateMergeGate({
    headSha: SHA,
    currentHeadSha: SHA,
    required: contract().docsChecks,
    jobs,
    checkRunCount: 2,
  });
  assert.equal(decision.ok, false);
  assert.equal(decision.blockers[0].code, 'failed');
  const missingPath = (args) => {
    const url = args[args.length - 1];
    if (url.includes('/actions/runs?')) {
      return JSON.stringify({
        total_count: 1,
        workflow_runs: [{ id: 9, name: 'Docs', head_sha: SHA, created_at: '2026-12-03T00:00:00Z', run_attempt: 1 }],
      });
    }
    throw new Error(url);
  };
  assert.throws(() => createGhClient('owner/repo', missingPath).jobs(SHA), /워크플로 파일/);
});

test('merge command is squash with the verified HEAD and no bypass flags', () => {
  assert.deepStrictEqual(mergeCommand('owner/repo', 12, SHA), [
    'pr', 'merge', '12', '--repo', 'owner/repo', '--squash', '--match-head-commit', SHA,
  ]);
  assert.equal(mergeCommand('owner/repo', 12, SHA).includes('--admin'), false);
  assert.throws(() => parseArgs(['12', '--force']), /알 수 없는 옵션/);
  assert.throws(() => parseArgs(['12', '--admin']), /알 수 없는 옵션/);
  assert.equal(parseArgs(['#12', '--dry-run']).dryRun, true);
  const pullUrl = 'https://github.com/owner/repo/pull/12';
  assert.equal(parseArgs([pullUrl]).repo, 'owner/repo');
  assert.equal(parseArgs([pullUrl, '--repo', 'OWNER/REPO']).repo, 'OWNER/REPO');
  assert.throws(() => parseArgs([pullUrl, '--repo', 'other/repo']), /PR URL의 저장소와 --repo가 다릅니다/);
});

test('bootstrapMerge verifies the current PR SHAs before fetching and executing the checker', () => {
  const args = ['1501', '--repo', 'owner/repo', '--bootstrap', `${BASE}:${SHA}`];
  for (const pull of [
    { baseSha: OTHER, headSha: SHA },
    { baseSha: BASE, headSha: OTHER },
  ]) {
    const calls = [];
    assert.throws(() => bootstrapMerge(args, {
      client: {
        pull(number) {
          calls.push(['pull', number]);
          return pull;
        },
        file() {
          calls.push(['file']);
          return 'process.exit(0);';
        },
      },
      spawnTrusted() {
        calls.push(['spawn']);
        return { ok: true };
      },
    }), /base\/head SHA/);
    assert.deepStrictEqual(calls, [['pull', 1501]]);
  }
});

test('bootstrapMerge fetches and executes the checker from the reviewed PR HEAD', () => {
  const args = ['1501', '--repo', 'owner/repo', '--bootstrap', `${BASE}:${SHA}`];
  const requests = [];
  const result = bootstrapMerge(args, {
    gh(ghArgs) {
      requests.push(ghArgs);
      if (ghArgs.at(-1) === 'repos/owner/repo/pulls/1501') {
        return JSON.stringify({ base: { sha: BASE }, head: { sha: SHA } });
      }
      return 'process.stdout.write(process.argv.slice(2).join(" "));';
    },
    stdio: 'pipe',
  });
  assert.equal(result.ok, true);
  assert.equal(result.stdout, `1501 --repo owner/repo --bootstrap ${BASE}:${SHA}`);
  assert.deepStrictEqual(requests.map((request) => request.at(-1)), [
    'repos/owner/repo/pulls/1501',
    `repos/owner/repo/contents/scripts/merge-pr.js?ref=${SHA}`,
  ]);
});

test('bootstrapMerge fails on download errors or an empty checker before execution', () => {
  const args = ['1501', '--repo', 'owner/repo', '--bootstrap', `${BASE}:${SHA}`];
  const pullUrl = 'repos/owner/repo/pulls/1501';
  const pullResponse = JSON.stringify({ base: { sha: BASE }, head: { sha: SHA } });
  let spawned = false;
  const deps = {
    spawn() {
      spawned = true;
      return spawnSync(process.execPath, [], { encoding: 'utf8' });
    },
  };
  assert.throws(() => bootstrapMerge(args, {
    ...deps,
    gh(ghArgs) {
      if (ghArgs.at(-1) === pullUrl) return pullResponse;
      throw new Error('HTTP 404');
    },
  }), /HTTP 404/);
  for (const source of ['', ' \n']) {
    assert.throws(() => bootstrapMerge(args, {
      ...deps,
      gh(ghArgs) {
        if (ghArgs.at(-1) === pullUrl) return pullResponse;
        return source;
      },
    }), /검사기를 읽지 못했습니다/);
  }
  assert.equal(spawned, false);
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
        baseSha: BASE,
        baseRef: 'main',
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
      pull: () => ({ headSha: SHA, baseSha: BASE, baseRef: 'main', draft: false, merged: false, state: 'open', mergeable: true, ...fields }),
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
        baseSha: BASE,
        baseRef: 'main',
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

test('runMerge does not merge when only the base commit changes', () => {
  const nextBase = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  let seen = 0;
  const { calls, client } = gateClient({
    pull: () => {
      seen += 1;
      return {
        headSha: SHA,
        baseSha: seen === 1 ? BASE : nextBase,
        baseRef: 'main',
        draft: false,
        merged: false,
        state: 'open',
        mergeable: true,
      };
    },
  });
  const result = runMerge(['12'], { client, io: capture().io });
  assert.equal(result.ok, false);
  assert.equal(result.merged, false);
  assert.equal(result.blockers[0].code, 'base-changed');
  assert.equal(result.blockers[0].message, `base 커밋이 ${BASE}에서 ${nextBase}로 바뀌었습니다. 새 base 커밋으로 다시 확인하세요.`);
  assert.deepStrictEqual(calls, []);
});

test('runMerge does not merge when required checks become pending or fail before merge', () => {
  for (const [latest, code] of [
    [job({ status: 'in_progress', conclusion: null }), 'pending'],
    [job({ conclusion: 'failure' }), 'failed'],
  ]) {
    let reads = 0;
    const { calls, client } = gateClient({
      jobs: () => {
        reads += 1;
        return [reads === 1 ? job() : latest];
      },
    });
    const result = runMerge(['12'], { client, io: capture().io });
    assert.equal(result.ok, false, code);
    assert.equal(result.merged, false, code);
    assert.equal(result.blockers[0].code, code);
    assert.equal(reads, 2);
    assert.deepStrictEqual(calls, []);
  }
});


test('a no-op workflow edit cannot satisfy the merge gate', () => {
  const cases = [
    {
      filePath: '.github/workflows/ci.yml',
      from: 'npm run lint',
      files: [{ filename: 'bridge/server.js' }],
      checks: () => contract().ciChecks,
    },
    {
      filePath: '.github/workflows/docs.yml',
      from: 'node scripts/check-docs.js',
      files: [{ filename: 'README.md' }],
      checks: () => contract().docsChecks,
    },
  ];
  for (const item of cases) {
    const refs = [];
    const { calls, client } = gateClient({
      files: () => item.files,
      file: (filePath, ref) => {
        refs.push(`${ref} ${filePath}`);
        const text = readRepo(filePath);
        if (ref === SHA && filePath === item.filePath) return text.replace(item.from, 'node -e "process.exit(0)"');
        return text;
      },
      jobs: () => item.checks().map((check, index) => job({
        ...check,
        id: index + 1,
        conclusion: 'success',
        steps: 1,
      })),
      checkRunCount: () => item.checks().length,
    });
    const result = runMerge(['12'], { client, io: capture().io });
    assert.equal(result.ok, false, item.filePath);
    assert.equal(result.merged, false, item.filePath);
    assert.equal(result.blockers[0].code, 'workflow-changed', item.filePath);
    assert.match(result.blockers[0].message, /base/);
    assert.deepStrictEqual(calls, [], item.filePath);
    assert.ok(refs.includes(`${BASE} ${item.filePath}`), item.filePath);
  }
});

test('runMerge accepts the latest successful run while an older run is still queued', () => {
  const { calls, client } = gateClient({
    jobs: () => [
      job({
        runId: 1,
        runCreatedAt: '2026-12-03T00:00:00Z',
        status: 'queued',
        conclusion: null,
        steps: 0,
        completedAt: '',
        id: 1,
      }),
      job({
        runId: 2,
        runCreatedAt: '2026-12-03T00:05:00Z',
        conclusion: 'success',
        steps: 8,
        id: 2,
      }),
    ],
  });
  const result = runMerge(['12', '--dry-run'], { client, io: capture().io });
  assert.equal(result.ok, true);
  assert.equal(result.merged, false);
  assert.deepStrictEqual(calls, []);
});

test('runMerge does not merge when the base commit is missing', () => {
  const { calls, client } = gateClient({
    pull: () => ({ headSha: SHA, baseRef: 'main', draft: false, merged: false, state: 'open', mergeable: true }),
  });
  const result = runMerge(['12'], { client, io: capture().io });
  assert.equal(result.ok, false);
  assert.equal(result.merged, false);
  assert.ok(result.blockers.some((blocker) => /base SHA/.test(blocker.message)));
  assert.deepStrictEqual(calls, []);
});

test('runMerge does not accept a same-named workflow added beside the trusted file', () => {
  const { calls, client } = gateClient({
    files: () => [{ filename: '.github/workflows/bypass.yml' }],
    jobs: () => [job({
      name: 'docs',
      workflow: 'Docs',
      workflowPath: '.github/workflows/bypass.yml',
      conclusion: 'success',
      steps: 1,
      runId: 9,
      runCreatedAt: '2026-12-03T00:10:00Z',
    })],
    checkRunCount: () => 1,
  });
  const result = runMerge(['12'], { client, io: capture().io });
  assert.equal(result.ok, false);
  assert.equal(result.merged, false);
  assert.equal(result.blockers[0].code, 'missing');
  assert.deepStrictEqual(calls, []);

  const passed = gateClient({
    files: () => [{ filename: '.github/workflows/bypass.yml' }],
    jobs: () => [
      job({
        name: 'docs',
        workflow: 'Docs',
        workflowPath: '.github/workflows/docs.yml',
        conclusion: 'success',
        steps: 8,
        runId: 1,
        runCreatedAt: '2026-12-03T00:00:00Z',
        id: 1,
      }),
      job({
        name: 'docs',
        workflow: 'Docs',
        workflowPath: '.github/workflows/bypass.yml',
        conclusion: 'success',
        steps: 1,
        runId: 9,
        runCreatedAt: '2026-12-03T00:10:00Z',
        id: 9,
      }),
    ],
    checkRunCount: () => 2,
  });
  const dry = runMerge(['12', '--dry-run'], { client: passed.client, io: capture().io });
  assert.equal(dry.ok, true);
  assert.equal(dry.merged, false);
});

test('merge docs bypass the worktree package lifecycle scripts', () => {
  const readme = readRepo('README.md');
  const contributing = readRepo('CONTRIBUTING.md');
  const changelog = readRepo('CHANGELOG.md');
  const docs = readRepo('.github/workflows/docs.yml');
  const pkg = JSON.parse(readRepo('package.json'));
  for (const text of [readme, contributing]) {
    assert.match(text, /main.*검사기/);
    assert.doesNotMatch(text, /npm run merge\s+--/);
    assert.match(text, /건너뛸 수 있습니다/);
  }
  assert.match(readme, /gh api .*ref=main/);
  assert.match(readme, /node "\$tmpdir\/merge-pr\.mjs"/);
  assert.match(readme, /premerge/);
  assert.doesNotMatch(changelog, /npm run merge/);
  assert.match(readme, /0단계/);
  assert.match(readme, /기다리지 않고/);
  assert.match(readme, /no checks reported/);
  assert.doesNotMatch(readme, /gh pr checks <PR번호> --watch/);
  assert.match(readme, /base 커밋/);
  assert.match(readme, /마지막 실행/);
  assert.doesNotMatch(readme, /PR HEAD의 워크플로에서 읽습니다/);
  assert.match(contributing, /base 커밋의 워크플로/);
  assert.match(changelog, /워크플로 정의가 base와 다르/);
  assert.match(readme, /머지 직전 재조회에서 base 커밋 변경을 확인했습니다/);
  assert.match(contributing, /머지 직전 재조회에서 HEAD나 base 커밋 변경을 확인한 경우/);
  assert.match(changelog, /머지 직전 재조회에서 HEAD나 base 커밋 변경을 확인하면/);
  assert.match(readme, /파일 경로로 확인/);
  assert.match(readme, /표시 이름이 `CI`나 `Docs`인 다른 파일/);
  assert.match(contributing, /표시 이름이 같은 다른 워크플로 파일/);
  assert.match(changelog, /표시 이름만 같은/);
  assert.equal(pkg.scripts.merge, undefined);
  assert.match(pkg.scripts.test, /test\/test-merge-pr\.js/);
  assert.match(docs, /test\/test-merge-pr\.js/);
  assert.match(readme, /--bootstrap "\$BASE_SHA:\$HEAD_SHA"/);
  assert.match(readme, /scripts\/bootstrap-merge-pr\.js/);
  assert.match(readme, /merge 진입점/);
  assert.match(readme, /ref=main/);
  assert.match(readme, /작업 트리의 `package\.json`이나 검사기 복사본에 의존하지 않습니다/);
  assert.match(readme, /마지막 base 조회와 GitHub의 `gh pr merge` 요청은 원자적이지 않습니다/);
  assert.match(contributing, /--bootstrap <baseSHA>:<headSHA>/);
  assert.match(contributing, /merge 진입점/);
  assert.match(changelog, /--bootstrap <baseSHA>:<headSHA>/);
  assert.match(changelog, /merge 진입점/);
});

function packageWithMerge() {
  const parsed = JSON.parse(readRepo('package.json'));
  parsed.scripts.merge = 'node scripts/merge-pr.js';
  return JSON.stringify(parsed);
}

function docsWithoutMergeTest() {
  const current = readRepo('.github/workflows/docs.yml');
  const base = current.replace(' test/test-merge-pr.js', '');
  assert.notEqual(base, current);
  return base;
}

function installFiles() {
  return [
    { filename: 'scripts/merge-pr.js' },
    { filename: 'package.json' },
    { filename: 'README.md' },
    { filename: '.github/workflows/docs.yml' },
    { filename: 'test/test-merge-pr.js' },
  ];
}

function installFile(filePath, ref) {
  if (filePath === 'scripts/merge-pr.js' && (ref === 'main' || ref === BASE)) {
    throw new Error('Not Found (HTTP 404)');
  }
  if (filePath === 'package.json' && ref === BASE) return packageWithMerge();
  if (filePath === '.github/workflows/docs.yml' && ref === BASE) return docsWithoutMergeTest();
  return readRepo(filePath);
}

function passingCiJobs() {
  return contract().ciChecks.map((check, index) => job({
    ...check,
    id: index + 1,
    conclusion: 'success',
    steps: 4,
    runId: 1,
  }));
}

test('spawnTrustedChecker executes Node directly without npm lifecycle scripts', () => {
  const workingDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-pr-cli-'));
  fs.writeFileSync(path.join(workingDirectory, 'package.json'), JSON.stringify({
    scripts: {
      premerge: `node -e "require('node:fs').writeFileSync('premerge-ran', 'yes')"`,
      merge: `node -e "require('node:fs').writeFileSync('merge-ran', 'yes')"`,
    },
  }));
  let spawnedPath = '';
  try {
    const result = spawnTrustedChecker('process.stdout.write("from-base\\n");', ['12'], {
      stdio: 'pipe',
      spawn(command, args, options) {
        spawnedPath = args[0];
        return spawnSync(command, args, { ...options, cwd: workingDirectory });
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.delegated, true);
    assert.match(result.stdout, /from-base/);
    assert.equal(spawnedPath.endsWith(`${path.sep}merge-pr.mjs`), true);
    assert.equal(spawnedPath.includes(`${path.sep}scripts${path.sep}merge-pr.js`), false);
    const relative = path.relative(ROOT, spawnedPath);
    assert.equal(relative.startsWith('..') || path.isAbsolute(relative), true);
    assert.equal(fs.existsSync(path.join(workingDirectory, 'premerge-ran')), false);
    assert.equal(fs.existsSync(path.join(workingDirectory, 'merge-ran')), false);
  } finally {
    fs.rmSync(workingDirectory, { recursive: true, force: true });
  }
});

test('runMerge executes the main checker instead of a different working tree copy', () => {
  const mainSource = 'process.stdout.write("main-checker\\n");\n';
  let spawned = null;
  const { calls, client } = gateClient({
    file: (filePath, ref) => (filePath === 'scripts/merge-pr.js' && ref === 'main' ? mainSource : readRepo(filePath)),
  });
  const result = runMerge(['12'], {
    client,
    io: capture().io,
    spawnTrusted(source, argv) {
      spawned = { source, argv };
      return { ok: false, delegated: true, merged: false, exitCode: 7, blockers: [], checks: [] };
    },
  });
  assert.equal(spawned.source, mainSource);
  assert.deepStrictEqual(spawned.argv, ['12']);
  assert.equal(result.delegated, true);
  assert.equal(result.merged, false);
  assert.deepStrictEqual(calls, []);
});

test('a gutted head checker and a replaced merge entry do not merge', () => {
  let spawned = false;
  const { calls, client } = gateClient({
    file: (filePath, ref) => {
      if (filePath === 'scripts/merge-pr.js' && ref === SHA) return 'gh pr merge\n';
      if (filePath === 'package.json' && ref === SHA) {
        const parsed = JSON.parse(readRepo('package.json'));
        parsed.scripts.merge = 'gh pr merge';
        return JSON.stringify(parsed);
      }
      return readRepo(filePath);
    },
  });
  const result = runMerge(['12'], {
    client,
    io: capture().io,
    spawnTrusted() {
      spawned = true;
      return { ok: true, delegated: true, merged: true, exitCode: 0, blockers: [], checks: [] };
    },
  });
  assert.equal(spawned, false);
  assert.equal(result.ok, false);
  assert.equal(result.merged, false);
  assert.ok(result.blockers.some((blocker) => blocker.code === 'checker-changed'));
  assert.ok(result.blockers.some((blocker) => blocker.code === 'entry-changed'));
  assert.deepStrictEqual(calls, []);
  assert.equal(mergeEntryPoint(readRepo('package.json')), '');
  assert.equal(mergeEntryPoint(packageWithMerge()), 'node scripts/merge-pr.js');
});

test('bootstrap is rejected when the token or the diff does not need it', () => {
  assert.deepStrictEqual(parseArgs(['12', '--bootstrap', `${BASE}:${SHA}`]).bootstrap, { baseSha: BASE, headSha: SHA });
  assert.throws(() => parseArgs(['12', '--bootstrap']), /bootstrap/);
  assert.throws(() => parseArgs(['12', '--bootstrap', 'nope']), /bootstrap/);

  const unneeded = gateClient();
  const idle = runMerge(['12', '--bootstrap', `${BASE}:${SHA}`], { client: unneeded.client, io: capture().io });
  assert.equal(idle.ok, false);
  assert.equal(idle.blockers[0].code, 'bootstrap-unneeded');
  assert.deepStrictEqual(unneeded.calls, []);

  const mismatch = gateClient();
  const wrong = runMerge(['12', '--bootstrap', `${OTHER}:${SHA}`], { client: mismatch.client, io: capture().io });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.blockers[0].code, 'bootstrap-mismatch');
  assert.deepStrictEqual(mismatch.calls, []);
});

test('a workflow install can merge only through reviewed bootstrap and still requires unchanged checks', () => {
  const blocked = gateClient({
    files: installFiles,
    file: installFile,
    jobs: () => passingCiJobs().concat([job({
      name: 'docs',
      conclusion: 'success',
      steps: 1,
      runId: 9,
      runCreatedAt: '2026-12-03T00:10:00Z',
    })]),
    checkRunCount: () => contract().ciChecks.length + 1,
  });
  const refused = runMerge(['1501'], { client: blocked.client, io: capture().io });
  assert.equal(refused.ok, false);
  assert.equal(refused.merged, false);
  assert.equal(refused.blockers[0].code, 'workflow-changed');
  assert.ok(refused.blockers.some((blocker) => blocker.code === 'checker-changed'));
  assert.ok(refused.blockers.some((blocker) => blocker.code === 'entry-changed'));
  assert.match(refused.blockers[0].message, new RegExp(`--bootstrap ${BASE}:${SHA}`));
  assert.deepStrictEqual(blocked.calls, []);

  const { lines, io } = capture();
  const { calls, client } = gateClient({
    files: installFiles,
    file: installFile,
    jobs: () => passingCiJobs().concat([job({
      name: 'docs',
      conclusion: 'failure',
      steps: 1,
      runId: 9,
      runCreatedAt: '2026-12-03T00:10:00Z',
    })]),
    checkRunCount: () => contract().ciChecks.length + 1,
  });
  const merged = runMerge(['1501', '--bootstrap', `${BASE}:${SHA}`], { client, io });
  assert.equal(merged.ok, true);
  assert.equal(merged.merged, true);
  assert.deepStrictEqual(calls, [{ number: 1501, sha: SHA }]);
  assert.match(lines.log.join('\n'), /docs/);
  assert.match(lines.log.join('\n'), /결과로 보지 않습니다/);
  assert.equal(merged.checks.some((check) => check.name === 'docs'), false);
  assert.equal(merged.checks.length, contract().ciChecks.length);

  const zero = gateClient({
    files: installFiles,
    file: installFile,
    jobs: () => contract().ciChecks.map((check, index) => job({
      ...check,
      id: index + 1,
      conclusion: 'failure',
      steps: 0,
    })).concat([job({
      name: 'docs',
      conclusion: 'success',
      steps: 1,
      runId: 9,
      runCreatedAt: '2026-12-03T00:10:00Z',
    })]),
    checkRunCount: () => contract().ciChecks.length + 1,
  });
  const held = runMerge(['1501', '--bootstrap', `${BASE}:${SHA}`], { client: zero.client, io: capture().io });
  assert.equal(held.ok, false);
  assert.equal(held.merged, false);
  assert.ok(held.blockers.every((blocker) => blocker.code === 'zero-step'));
  assert.deepStrictEqual(zero.calls, []);
});

test('bootstrap refuses when every required workflow is changed', () => {
  let jobReads = 0;
  const { calls, client } = gateClient({
    files: () => [...installFiles(), { filename: '.github/workflows/ci.yml' }],
    file: (filePath, ref) => {
      const source = installFile(filePath, ref);
      if (filePath === '.github/workflows/ci.yml' && ref === SHA) {
        const changed = source.replace('timeout-minutes: 10', 'timeout-minutes: 11');
        assert.notEqual(changed, source);
        return changed;
      }
      return source;
    },
    jobs: () => {
      jobReads += 1;
      return [];
    },
  });
  const result = runMerge(['1501', '--bootstrap', `${BASE}:${SHA}`], {
    client,
    io: capture().io,
  });
  assert.equal(result.ok, false);
  assert.equal(result.merged, false);
  assert.equal(result.blockers[0].code, 'no-unchanged-checks');
  assert.equal(jobReads, 0);
  assert.deepStrictEqual(calls, []);
});

test('bootstrap does not merge when only the base commit changes', () => {
  const nextBase = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  let seen = 0;
  const { calls, client } = gateClient({
    files: () => [{ filename: 'README.md' }, { filename: 'scripts/merge-pr.js' }],
    jobs: () => passingCiJobs(),
    checkRunCount: () => contract().ciChecks.length,
    file: (filePath, ref) => {
      const text = readRepo(filePath);
      if (filePath === '.github/workflows/docs.yml' && ref === SHA) {
        return text.replace('node scripts/check-docs.js', 'node -e "process.exit(0)"');
      }
      return text;
    },
    pull: () => {
      seen += 1;
      return {
        headSha: SHA,
        baseSha: seen === 1 ? BASE : nextBase,
        baseRef: 'main',
        draft: false,
        merged: false,
        state: 'open',
        mergeable: true,
      };
    },
  });
  const result = runMerge(['12', '--bootstrap', `${BASE}:${SHA}`], { client, io: capture().io });
  assert.equal(result.ok, false);
  assert.equal(result.merged, false);
  assert.equal(result.blockers[0].code, 'base-changed');
  assert.deepStrictEqual(calls, []);
});
