import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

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
  workflowContract,
} from '../scripts/merge-pr.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const SHA = '0123456789abcdef0123456789abcdef01234567';
const OTHER = 'fedcba9876543210fedcba9876543210fedcba98';
const BASE = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const FAILED_SHA = 'c6a652c4a50df8d7ebaf96f565ac90392ed12651';
const SUCCESSFUL_STEP = { name: 'check', started_at: '2026-12-03T00:01:00Z', conclusion: 'success' };

function readRepo(name) {
  return fs.readFileSync(path.join(ROOT, name), 'utf8');
}

function contract() {
  return workflowContract(readRepo('.github/workflows/ci.yml'));
}

function workflowPathFor(workflow) {
  if (workflow === 'CI') return '.github/workflows/ci.yml';
  return '';
}

function job(fields = {}) {
  const workflow = fields.workflow ?? 'CI';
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

function passingJobs(names, offset = 0) {
  return names.map((name, index) => job({
    name,
    workflow: 'CI',
    id: offset + index + 1,
    conclusion: 'success',
    steps: 4,
    runId: 1,
  }));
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
  const docsChecks = contract().alwaysChecks.concat(contract().docsChecks);
  const client = {
    pull: () => {
      pulls += 1;
      return { headSha: SHA, baseSha: BASE, baseRef: 'main', draft: false, merged: false, state: 'open', mergeable: true };
    },
    files: () => [{ filename: 'README.md', previousFilename: null }],
    gateChanges: () => [],
    file: (filePath) => readRepo(filePath),
    jobs: () => passingJobs(docsChecks.map((check) => check.name)),
    checkRunCount: () => docsChecks.length,
    annotations: () => [],
    merge: (number, sha) => {
      calls.push({ number, sha });
    },
    mergeOutcome: () => ({ state: 'MERGED', headRefOid: calls.at(-1)?.sha, mergeQueueEntry: null }),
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
  assert.deepStrictEqual(plan.alwaysChecks, [
    { name: 'changes', workflow: 'CI', workflowPath: '.github/workflows/ci.yml' },
    { name: 'security', workflow: 'CI', workflowPath: '.github/workflows/ci.yml' },
  ]);
  assert.deepStrictEqual(plan.ciChecks, [
    { name: 'lint', workflow: 'CI', workflowPath: '.github/workflows/ci.yml' },
    { name: 'test (24)', workflow: 'CI', workflowPath: '.github/workflows/ci.yml' },
    { name: 'test-windows', workflow: 'CI', workflowPath: '.github/workflows/ci.yml' },
    { name: 'chromium-125', workflow: 'CI', workflowPath: '.github/workflows/ci.yml' },
  ]);
  assert.deepStrictEqual(plan.docsChecks, [{ name: 'docs', workflow: 'CI', workflowPath: '.github/workflows/ci.yml' }]);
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

test('quoted workflow scalars preserve content and discard trailing comments', () => {
  const ci = readRepo('.github/workflows/ci.yml')
    .replace('name: CI', "name: 'CI' # main workflow 'label'")
    .replace('  lint:', '  lint:\n    name: "Lint # check" # lint job')
    .replace("if: needs.changes.outputs.code == 'true'", "if: \"needs.changes.outputs.code == 'true'\" # code only");
  assert.ok(jobCheckNames(ci).includes('Lint # check'));
  assert.ok(workflowContract(ci).ciChecks.some((check) => check.name === 'Lint # check' && check.workflow === 'CI'));

  const singleEscaped = readRepo('.github/workflows/ci.yml')
    .replace('  lint:', "  lint:\n    name: 'Lint''s check' # single quote escape");
  assert.ok(jobCheckNames(singleEscaped).includes("Lint's check"));

  const doubleEscaped = readRepo('.github/workflows/ci.yml')
    .replace('  lint:', '  lint:\n    name: "Lint \\"quoted\\" \\\\ check" # double quote escape');
  assert.ok(jobCheckNames(doubleEscaped).includes('Lint "quoted" \\ check'));

  const matrixYaml = [
    'name: CI',
    'jobs:',
    '  build:',
    '    strategy:',
    '      matrix:',
    '        label:',
    '          - "node #24" # comment',
    '',
  ].join('\n');
  assert.deepStrictEqual(jobCheckNames(matrixYaml), ['build (node #24)']);

  const flowMatrixYaml = [
    'name: CI',
    'jobs:',
    '  build:',
    '    strategy:',
    '      matrix:',
    '        label: ["node #24", \'node #25, lts\'] # comment',
    '',
  ].join('\n');
  assert.deepStrictEqual(jobCheckNames(flowMatrixYaml), ['build (node #24)', 'build (node #25, lts)']);
});

test('malformed quoted scalars and unsupported double-quote escapes fail closed', () => {
  const ci = readRepo('.github/workflows/ci.yml');
  assert.throws(
    () => jobCheckNames(ci.replace('  lint:', "  lint:\n    name: 'CI' extra")),
    /따옴표 값 뒤에 읽을 수 없는 내용/,
  );
  assert.throws(
    () => jobCheckNames(ci.replace('  lint:', '  lint:\n    name: "Lint\\ncheck"')),
    /지원하지 않는 이중 따옴표 이스케이프/,
  );
  assert.throws(
    () => jobCheckNames(ci.replace('  lint:', '  lint:\n    name: "Lint\\tcheck"')),
    /지원하지 않는 이중 따옴표 이스케이프/,
  );
  assert.throws(
    () => jobCheckNames(ci.replace('  lint:', '  lint:\n    name: "Lint\\u0020check"')),
    /지원하지 않는 이중 따옴표 이스케이프/,
  );
  assert.throws(
    () => jobCheckNames([
      'name: CI',
      'jobs:',
      '  build:',
      '    strategy:',
      '      matrix:',
      '        label: ["node #24"] extra',
      '',
    ].join('\n')),
    /matrix label 값을 읽지 못했습니다/,
  );
});

test('invalid changes path filter or job condition refuses to choose required checks', () => {
  const ci = readRepo('.github/workflows/ci.yml');
  assert.throws(() => workflowContract(ci.replace('case "$file" in', 'case "$other" in')), /경로 필터/);
  assert.throws(
    () => workflowContract(ci.replace("if: needs.changes.outputs.docs == 'true'", "if: always()")),
    /조건식/,
  );
  assert.throws(
    () => workflowContract(ci.replace(
      "if: ${{ !cancelled() && (github.event_name != 'pull_request' || needs.changes.outputs.code == 'true') }}",
      "if: !cancelled() && (github.event_name != 'pull_request' || needs.changes.outputs.code == 'true')",
    )),
    /chromium-125 작업의 조건식/,
  );
  assert.throws(
    () => workflowContract(ci.replace("github.actor != 'dependabot[bot]'", "github.actor == 'dependabot[bot]'")),
    /coverage-comment 작업의 조건식/,
  );
});

test('required checks follow changed paths, including renames', () => {
  const plan = contract();
  assert.deepStrictEqual(requiredChecks(['README.md'], plan).checks.map((check) => check.name), ['changes', 'security', 'docs']);
  assert.deepStrictEqual(requiredChecks(['bridge/server.js'], plan).checks.map((check) => check.name), ['changes', 'security', 'lint', 'test (24)', 'test-windows', 'chromium-125']);
  assert.deepStrictEqual(requiredChecks(['package.json', 'CHANGELOG.md'], plan).checks.map((check) => check.name), ['changes', 'security', 'lint', 'test (24)', 'test-windows', 'chromium-125', 'docs']);
  const renamed = requiredChecks([{ filename: 'bridge/README.md', previousFilename: 'README.md' }], plan);
  assert.deepStrictEqual(renamed.checks.map((check) => check.name), ['changes', 'security', 'lint', 'test (24)', 'test-windows', 'chromium-125', 'docs']);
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
    required: contract().alwaysChecks.concat(contract().ciChecks, contract().docsChecks),
    jobs: ['changes', 'security', 'lint', 'test (24)', 'test-windows', 'chromium-125', 'docs'].map((name) => job({
      name,
      workflow: 'CI',
      headSha: FAILED_SHA,
      conclusion: 'failure',
      steps: 0,
      billingNote: '결제 실패 또는 지출 한도로 작업이 시작되지 않았습니다.',
    })),
    checkRunCount: 7,
  });
  assert.equal(decision.ok, false);
  assert.deepStrictEqual(decision.blockers.map((blocker) => blocker.code), ['zero-step', 'zero-step', 'zero-step', 'zero-step', 'zero-step', 'zero-step', 'zero-step']);
  assert.match(decision.blockers[0].message, /성공한 단계 없이/);
  assert.match(decision.blockers[0].message, /결제 실패 또는 지출 한도/);
});

test('completed successful jobs require at least one step that started and succeeded', () => {
  const run = { path: '.github/workflows/ci.yml' };
  const skipped = { name: 'conditional', started_at: null, conclusion: 'skipped' };
  for (const [label, steps, code] of [
    ['missing steps', undefined, 'unverified-steps'],
    ['all skipped', [skipped, skipped], 'zero-step'],
    ['success without a start', [{ ...SUCCESSFUL_STEP, started_at: null }], 'zero-step'],
    ['success with an invalid start', [{ ...SUCCESSFUL_STEP, started_at: 'invalid' }], 'zero-step'],
    ['started without success', [{ ...SUCCESSFUL_STEP, conclusion: 'failure' }], 'zero-step'],
    ['started but skipped', [{ ...skipped, started_at: SUCCESSFUL_STEP.started_at }], 'zero-step'],
    ['skipped alongside success', [skipped, SUCCESSFUL_STEP], undefined],
  ]) {
    const normalized = normalizeJob({ name: 'docs', head_sha: SHA, status: 'completed', conclusion: 'success', steps }, run);
    const result = evaluateMergeGate({ headSha: SHA, required: contract().docsChecks, jobs: [normalized], checkRunCount: 1 });
    assert.equal(result.ok, code === undefined, label);
    assert.equal(result.blockers[0]?.code, code, label);
  }
});

test('missing, pending, cancelled, failed, unknown steps, and a changed HEAD stop the merge', () => {
  const required = [{ name: 'docs', workflow: 'CI' }];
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
  const required = [{ name: 'docs', workflow: 'CI' }];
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
    required: [{ name: 'docs', workflow: 'CI' }],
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
    required: [{ name: 'docs', workflow: 'CI' }],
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
  const required = [{ name: 'docs', workflow: 'CI' }];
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
    required: [{ name: 'docs', workflow: 'CI' }],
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
      { name: 'lint', workflow: 'CI', workflowPath: '.github/workflows/ci.yml' },
      { name: 'docs', workflow: 'Docs', workflowPath: '.github/workflows/docs.yml' },
    ],
    jobs: [
      job({
        name: 'docs',
        workflow: 'Docs',
        workflowPath: '.github/workflows/docs.yml',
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
        workflowPath: '.github/workflows/docs.yml',
        runId: 2,
        runCreatedAt: '2026-12-03T00:02:00Z',
        conclusion: 'success',
        steps: 8,
        id: 2,
      }),
      job({
        name: 'lint',
        workflow: 'CI',
        workflowPath: '.github/workflows/ci.yml',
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
    required: [{ name: 'docs', workflow: 'CI' }],
    jobs: [job({ name: 'docs', workflow: 'Other', steps: 3 })],
    checkRunCount: 1,
  });
  assert.equal(decision.blockers[0].code, 'missing');
});

test('a same-named workflow file does not satisfy the trusted workflow', () => {
  const bypassDocs = job({
    name: 'docs',
    workflow: 'CI',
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
    required: [{ name: 'docs', workflow: 'CI' }],
    jobs: [bypassDocs],
    checkRunCount: 1,
  });
  assert.equal(onlyBypass.ok, false);
  assert.equal(onlyBypass.blockers[0].code, 'missing');

  const trustedFailed = evaluateMergeGate({
    headSha: SHA,
    currentHeadSha: SHA,
    required: [{ name: 'docs', workflow: 'CI', workflowPath: '.github/workflows/ci.yml' }],
    jobs: [
      job({
        name: 'docs',
        workflow: 'CI',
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
          steps: [SUCCESSFUL_STEP],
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
          { id: 1, name: 'CI', path: '.github/workflows/ci.yml', head_sha: SHA, created_at: '2026-12-03T00:00:00Z', run_attempt: 1, workflow_id: 10 },
          { id: 2, name: 'CI', path: '.github/workflows/bypass.yml', head_sha: SHA, created_at: '2026-12-03T00:10:00Z', run_attempt: 1, workflow_id: 99 },
        ],
      });
    }
    if (url.includes('/runs/1/jobs')) {
      return JSON.stringify({
        total_count: 1,
        jobs: [{
          id: 11,
          name: 'docs',
          workflow_name: 'CI',
          head_sha: SHA,
          status: 'completed',
          conclusion: 'failure',
          steps: [SUCCESSFUL_STEP, { ...SUCCESSFUL_STEP, name: 'failed check', conclusion: 'failure' }],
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
          workflow_name: 'CI',
          head_sha: SHA,
          status: 'completed',
          conclusion: 'success',
          steps: [SUCCESSFUL_STEP],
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
        workflow_runs: [{ id: 9, name: 'CI', head_sha: SHA, created_at: '2026-12-03T00:00:00Z', run_attempt: 1 }],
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

test('bootstrap rejects either stale SHA before reading PR files', () => {
  for (const token of [`${OTHER}:${SHA}`, `${BASE}:${OTHER}`]) {
    const refs = [];
    const { calls, client } = gateClient({
      file(filePath, ref) {
        refs.push(ref);
        return readRepo(filePath);
      },
    });
    const result = runMerge(['1501', '--bootstrap', token], { client, io: capture().io });
    assert.equal(result.blockers[0].code, 'bootstrap-mismatch');
    assert.deepEqual(refs, ['main']);
    assert.deepEqual(calls, []);
  }
});

test('a matching bootstrap token cannot install a missing main or base checker', () => {
  for (const missingRef of ['main', BASE]) {
    for (const source of [null, '', ' \n']) {
      for (const flags of [[], ['--bootstrap', `${BASE}:${SHA}`]]) {
        const refs = [];
        const { calls, client } = gateClient({
          file(filePath, ref) {
            refs.push(ref);
            if (ref !== missingRef) return readRepo(filePath);
            if (source === null) throw new Error('HTTP 404');
            return source;
          },
        });
        const result = runMerge(['1501', ...flags], { client, io: capture().io });
        assert.equal(result.blockers[0].code, 'checker-missing');
        assert.match(result.blockers[0].message, /최초 설치 절차/);
        assert.deepEqual(refs, missingRef === 'main' ? ['main'] : ['main', BASE]);
        assert.deepEqual(calls, []);
      }
    }
  }
});

test('runMerge refuses the zero-step PR shape and does not merge', () => {
  const allChecks = contract().alwaysChecks.concat(contract().ciChecks, contract().docsChecks);
  const { calls, client } = gateClient({
    files: () => [{ filename: 'bridge/server.js' }, { filename: 'README.md' }],
    jobs: () => allChecks.map((check, index) => job({
      ...check,
      id: index + 1,
      conclusion: 'failure',
      steps: 0,
    })),
    checkRunCount: () => allChecks.length,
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
  assert.match(lines.log.join('\n'), /머지가 완료됐습니다/);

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

test('runMerge reports completion only when GitHub confirms the verified HEAD was merged', () => {
  for (const [response, code] of [
    [{ state: 'MERGED', headRefOid: SHA, mergeQueueEntry: null }, null],
    [{ state: 'OPEN', headRefOid: SHA, mergeQueueEntry: { id: 'entry' } }, 'merge-queued'],
    [{ state: 'OPEN', headRefOid: SHA, mergeQueueEntry: null }, 'merge-unconfirmed'],
    [{ state: 'CLOSED', headRefOid: SHA, mergeQueueEntry: null }, 'merge-unconfirmed'],
    [{ state: 'MERGED', headRefOid: OTHER }, 'merge-unconfirmed'],
    [{ state: 'OPEN', headRefOid: OTHER, mergeQueueEntry: { id: 'entry' } }, 'merge-unconfirmed'],
    [null, 'merge-status-unverified'],
    [new Error('API unavailable'), 'merge-status-unverified'],
  ]) {
    const { calls, client } = gateClient();
    const ghClient = createGhClient('owner/repo', (args) => {
      assert.deepEqual(calls, [{ number: 12, sha: SHA }]);
      assert.deepEqual(args.slice(-6), ['-f', 'owner=owner', '-f', 'name=repo', '-F', 'number=12']);
      if (response instanceof Error) throw response;
      return JSON.stringify({ data: { repository: { pullRequest: response } } });
    });
    const { lines, io } = capture();
    const result = runMerge(['12'], { client: { ...client, mergeOutcome: ghClient.mergeOutcome }, io });
    assert.deepEqual(calls, [{ number: 12, sha: SHA }]);
    assert.equal(result.ok, code === null);
    assert.equal(result.merged, code === null);
    assert.equal(result.exitCode, code === null ? 0 : 1);
    assert.equal(result.blockers[0]?.code ?? null, code);
    assert.equal(/머지가 완료됐습니다/.test(lines.log.join('\n')), code === null);
    if (code === 'merge-queued') assert.match(lines.error.join('\n'), /merge queue에 있습니다/);
  }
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
  const docsNames = contract().alwaysChecks.concat(contract().docsChecks).map((check) => check.name);
  for (const [latest, code] of [
    [job({ name: 'docs', status: 'in_progress', conclusion: null }), 'pending'],
    [job({ name: 'docs', conclusion: 'failure' }), 'failed'],
  ]) {
    let reads = 0;
    const { calls, client } = gateClient({
      jobs: () => {
        reads += 1;
        const base = passingJobs(docsNames);
        if (reads === 1) return base;
        return base.map((item) => (item.name === 'docs' ? latest : item));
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

test('final job lookup rejects a same-HEAD rerun even if it still returns the previous success', () => {
  let reads = 0;
  const names = contract().alwaysChecks.concat(contract().docsChecks).map((check) => check.name);
  const previous = passingJobs(names);
  const { calls, client } = gateClient({
    jobs: () => ++reads === 1
      ? previous
      : [...previous, ...names.map((name, index) => job({
        id: 20 + index,
        name,
        runAttempt: 2,
        status: name === 'docs' ? 'queued' : 'completed',
        conclusion: name === 'docs' ? null : 'success',
        steps: name === 'docs' ? 0 : 4,
      }))],
    checkRunCount: () => previous.length * (reads > 1 ? 2 : 1),
  });
  const result = runMerge(['12'], { client, io: capture().io });
  assert.equal(result.blockers[0].code, 'pending');
  assert.deepEqual(calls, []);
});

test('runMerge requires jobs from the latest required workflow execution on both lookups', () => {
  const ciRun = { id: 1, path: '.github/workflows/ci.yml', head_sha: SHA, created_at: '2026-12-03T00:00:00Z', run_attempt: 1 };
  const newer = { ...ciRun, id: 2, created_at: '2026-12-03T00:05:00Z' };
  const docsNames = contract().alwaysChecks.concat(contract().docsChecks).map((check) => check.name);
  const successJobs = docsNames.map((name, index) => ({
    id: 11 + index,
    name,
    head_sha: SHA,
    status: 'completed',
    conclusion: 'success',
    steps: [SUCCESSFUL_STEP],
    run_attempt: 1,
  }));
  const empty = { total_count: 0, jobs: [] };
  const cases = [
    { name: 'empty latest run on first lookup', runs: [newer, ciRun], blockedAt: 1 },
    { name: 'empty latest run on final lookup', runs: [ciRun, newer], blockedAt: 2 },
    { name: 'rerun returns only the previous attempt', runs: [{ ...ciRun, run_attempt: 2 }], blockedAt: 2 },
    { name: 'latest run returns jobs for a different HEAD', runs: [ciRun, newer], blockedAt: 2, latestJobs: successJobs.map((item) => ({ ...item, head_sha: OTHER })) },
    { name: 'empty older run', runs: [newer, { ...ciRun, id: 3 }], latestJobs: successJobs },
    { name: 'empty unrelated workflow', runs: [ciRun, { ...newer, path: '.github/workflows/other.yml' }] },
  ];
  for (const { name, runs, blockedAt, latestJobs = [] } of cases) {
    let reads = 0;
    const ghClient = createGhClient('owner/repo', (args) => {
      const url = args.at(-1);
      if (url.includes('/actions/runs?')) {
        reads += 1;
        const workflowRuns = reads === 1 && blockedAt === 2 ? [ciRun] : runs;
        return JSON.stringify({ total_count: workflowRuns.length, workflow_runs: workflowRuns });
      }
      if (url.includes('/runs/1/jobs?')) return JSON.stringify({ total_count: successJobs.length, jobs: successJobs });
      if (url.includes('/runs/2/jobs?')) return JSON.stringify({ total_count: latestJobs.length, jobs: latestJobs });
      if (url.includes('/runs/3/jobs?')) return JSON.stringify(empty);
      throw new Error(url);
    });
    const { calls, client } = gateClient({ jobs: ghClient.jobs });
    const result = runMerge(['12'], { client, io: capture().io });
    assert.equal(reads, blockedAt ?? 2, name);
    assert.equal(result.merged, !blockedAt, name);
    if (blockedAt) {
      assert.equal(result.blockers[0].code, 'fetch-failed', name);
      assert.match(result.blockers[0].message, /ci\.yml의 최신 실행/, name);
    }
    assert.deepEqual(calls, blockedAt ? [] : [{ number: 12, sha: SHA }], name);
  }
});


test('a no-op workflow edit cannot satisfy the merge gate', () => {
  const cases = [
    {
      filePath: '.github/workflows/ci.yml',
      from: 'npm run lint',
      files: [{ filename: 'bridge/server.js' }],
      checks: () => contract().alwaysChecks.concat(contract().ciChecks),
    },
    {
      filePath: '.github/workflows/ci.yml',
      from: 'node scripts/check-docs.js',
      files: [{ filename: 'README.md' }],
      checks: () => contract().alwaysChecks.concat(contract().docsChecks),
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
    assert.equal(result.ok, false, item.from);
    assert.equal(result.merged, false, item.from);
    assert.equal(result.blockers[0].code, 'workflow-changed', item.from);
    assert.match(result.blockers[0].message, /base/);
    assert.deepStrictEqual(calls, [], item.from);
    assert.ok(refs.includes(`${BASE} ${item.filePath}`), item.from);
  }
});

test('runMerge accepts the latest successful run while an older run is still queued', () => {
  const docsNames = contract().alwaysChecks.concat(contract().docsChecks).map((check) => check.name);
  const { calls, client } = gateClient({
    jobs: () => [
      job({
        name: 'docs',
        runId: 1,
        runCreatedAt: '2026-12-03T00:00:00Z',
        status: 'queued',
        conclusion: null,
        steps: 0,
        completedAt: '',
        id: 1,
      }),
      ...docsNames.map((name, index) => job({
        name,
        runId: 2,
        runCreatedAt: '2026-12-03T00:05:00Z',
        conclusion: 'success',
        steps: 8,
        id: 2 + index,
      })),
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
  const docsNames = contract().alwaysChecks.concat(contract().docsChecks).map((check) => check.name);
  const { calls, client } = gateClient({
    files: () => [{ filename: '.github/workflows/bypass.yml' }],
    jobs: () => docsNames.map((name, index) => job({
      name,
      workflow: 'CI',
      workflowPath: '.github/workflows/bypass.yml',
      conclusion: 'success',
      steps: 1,
      id: 10 + index,
      runId: 9,
      runCreatedAt: '2026-12-03T00:10:00Z',
    })),
    checkRunCount: () => docsNames.length,
  });
  const result = runMerge(['12'], { client, io: capture().io });
  assert.equal(result.ok, false);
  assert.equal(result.merged, false);
  assert.equal(result.blockers[0].code, 'missing');
  assert.deepStrictEqual(calls, []);

  const passed = gateClient({
    files: () => [{ filename: '.github/workflows/bypass.yml' }],
    jobs: () => [
      ...passingJobs(docsNames),
      ...docsNames.map((name, index) => job({
        name,
        workflow: 'CI',
        workflowPath: '.github/workflows/bypass.yml',
        conclusion: 'success',
        steps: 1,
        runId: 9,
        runCreatedAt: '2026-12-03T00:10:00Z',
        id: 20 + index,
      })),
    ],
    checkRunCount: () => docsNames.length * 2,
  });
  const dry = runMerge(['12', '--dry-run'], { client: passed.client, io: capture().io });
  assert.equal(dry.ok, true);
  assert.equal(dry.merged, false);
});

test('merge docs bypass the worktree package lifecycle scripts', () => {
  const readme = readRepo('README.md');
  const contributing = readRepo('CONTRIBUTING.md');
  const changelog = readRepo('CHANGELOG.md');
  const pkg = JSON.parse(readRepo('package.json'));
  for (const text of [readme, contributing]) {
    assert.match(text, /main.*검사기/);
    assert.doesNotMatch(text, /npm run merge\s+--/);
    assert.match(text, /건너뛸 수 있습니다/);
  }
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
  assert.match(readme, /표시 이름이 `CI`인 다른 파일/);
  assert.match(contributing, /표시 이름이 같은 다른 워크플로 파일/);
  assert.match(changelog, /표시 이름만 같은/);
  assert.equal(pkg.scripts.merge, undefined);
  assert.match(readme, /--bootstrap "\$BASE_SHA:\$HEAD_SHA"/);
  assert.doesNotMatch(readme, /scripts\/bootstrap-merge-pr\.js/);
  assert.match(readme, /#### 최초 설치/);
  assert.match(readme, /merge 진입점/);
  assert.match(readme, /작업 트리의 `package\.json`이나 검사기 복사본에 의존하지 않습니다/);
  assert.match(readme, /마지막 base 조회와 GitHub의 `gh pr merge` 요청은 원자적이지 않습니다/);
  assert.match(readme, /\(\$source -join "`n"\) \+ "`n"/);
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

function ciWithoutMergeTest() {
  const current = readRepo('.github/workflows/ci.yml');
  const base = current.replace('node scripts/run-tests.js docs', 'node --test test/test-check-docs.js test/test-workflow-pinning.js');
  assert.notEqual(base, current);
  return base;
}

function treeGateChanges(before, after, { truncated = false } = {}) {
  const trees = { [BASE]: before, [SHA]: after };
  return createGhClient('owner/repo', (args) => {
    const endpoint = args.at(-1);
    const ref = endpoint.match(/\/git\/commits\/([0-9a-f]{40})$/)?.[1];
    if (ref && Object.hasOwn(trees, ref)) return JSON.stringify({ tree: { sha: ref } });
    const sha = endpoint.match(/\/git\/trees\/([0-9a-f]{40})\?recursive=1$/)?.[1];
    if (sha && Object.hasOwn(trees, sha)) return JSON.stringify({ sha, truncated: sha === SHA && truncated, tree: trees[sha] });
    throw new Error(endpoint);
  }).gateChanges;
}

function treeFile(filename, sha = BASE, mode = '100644') {
  return { path: filename, sha, mode };
}

test('changed trust inputs block green CI, including under bootstrap', () => {
  for (const [label, filename, variant] of [
    ['GitHub workflow', '.github/workflows/extra.yml', 'add'],
    ['local action', '.github/actions/setup/action.yml', 'remove'],
    ['GitHub markdown', '.github/PULL_REQUEST_TEMPLATE.md'],
    ['manifest dependencies', 'package.json', (pkg) => { pkg.dependencies.ws = '^9.0.0'; }],
    ['manifest devDependencies', 'package.json', (pkg) => { pkg.devDependencies.eslint = '^11.0.0'; }],
    ['manifest overrides', 'package.json', (pkg) => { pkg.overrides = { eslint: '$eslint' }; }],
    ['manifest metadata', 'package.json', (pkg) => { pkg.description += '.'; }],
    ['lockfile', 'package-lock.json'],
    ['shrinkwrap addition', 'npm-shrinkwrap.json', 'add'],
    ['npm config removal', '.npmrc', 'remove'],
    ['implicit npm install hook', 'binding.gyp', 'add'],
    ['install hook target', 'tooling/setup', 'mode'],
    ['workflow runner rename', 'test/test-lint.js', 'rename'],
    ['npm test helper', 'test/test-helpers.js'],
    ['lint config', 'eslint.config.js'],
    ['lint suppressions', 'eslint-suppressions.json'],
    ['docs runner', 'scripts/check-docs.js'],
    ['product symlink', 'bridge/server.js', 'symlink'],
    ['nested npm manifest', 'bridge/package.json', 'add'],
    ['markdown replaced by a symlink', 'docs/guide.md', 'symlink'],
  ]) {
    const before = variant === 'add' ? [] : [treeFile(filename)];
    let after = [treeFile(filename, SHA)];
    if (variant === 'remove') after = [];
    if (variant === 'rename') after = [treeFile('tooling/renamed-check.js')];
    if (variant === 'mode') after = [treeFile(filename, BASE, '100755')];
    if (variant === 'symlink') after = [treeFile(filename, BASE, '120000')];
    const { calls, client } = gateClient({
      files: () => [{ filename: 'bridge/feature.js' }],
      gateChanges: treeGateChanges(before, after),
      file: (filePath, ref) => {
        const source = readRepo(filePath);
        if (filePath !== 'package.json' || ref !== SHA || typeof variant !== 'function') return source;
        const pkg = JSON.parse(source);
        variant(pkg);
        return JSON.stringify(pkg);
      },
      jobs: passingCiJobs,
      checkRunCount: () => contract().ciChecks.length,
    });
    const normal = runMerge(['12'], { client, io: capture().io });
    assert.equal(normal.blockers[0]?.code, 'ci-inputs-changed', label);
    assert.ok(normal.blockers[0].message.includes(JSON.stringify(filename)), label);
    const reviewed = runMerge(['12', '--bootstrap', `${BASE}:${SHA}`], { client, io: capture().io });
    assert.equal(reviewed.blockers[0]?.code, 'no-unchanged-checks', label);
    assert.deepEqual(calls, [], label);
  }
});

test('a truncated tree blocks even an otherwise green docs-only PR', () => {
  const { calls, client } = gateClient({ gateChanges: treeGateChanges([], [], { truncated: true }) });
  const result = runMerge(['12'], { client, io: capture().io });
  assert.equal(result.blockers[0]?.code, 'fetch-failed');
  assert.match(result.blockers[0].message, /전체 파일 트리/);
  assert.deepEqual(calls, []);
});

test('security must pass on both lookups even for docs-only PRs', () => {
  const cases = [
    { failAt: null, expectedLookups: 2, merged: true },
    { failAt: 1, expectedLookups: 1, merged: false },
    { failAt: 2, expectedLookups: 2, merged: false },
  ];
  for (const { failAt, expectedLookups, merged } of cases) {
    let lookups = 0;
    const { calls, client } = gateClient({
      jobs: () => {
        lookups += 1;
        return passingJobs(['changes', 'security', 'docs']).map((entry) =>
          entry.name === 'security' && lookups === failAt ? { ...entry, conclusion: 'failure' } : entry);
      },
    });
    const result = runMerge(['12'], { client, io: capture().io });
    assert.equal(result.merged, merged);
    assert.equal(lookups, expectedLookups);
    if (failAt === null) {
      assert.deepEqual(result.blockers, []);
      assert.deepEqual(calls, [{ number: 12, sha: SHA }]);
    } else {
      assert.ok(result.blockers.some(({ code, check }) => code === 'failed' && check === 'security'));
      assert.deepEqual(calls, []);
    }
  }
});

test('bootstrap cannot waive an edited security job when other CI jobs remain trusted', () => {
  const workflow = '.github/workflows/ci.yml';
  const { calls, client } = gateClient({
    files: () => [workflow],
    gateChanges: treeGateChanges([treeFile(workflow)], [treeFile(workflow, SHA)]),
    file: (filePath, ref) => filePath === workflow && ref === SHA
      ? readRepo(filePath).replace('Scan dependencies with OSV-Scanner', 'Scan dependencies')
      : readRepo(filePath),
    jobs: () => assert.fail('신뢰할 수 없는 보안 검사 결과를 조회하면 안 됩니다.'),
  });
  assert.equal(runMerge(['12'], { client, io: capture().io }).blockers[0]?.code, 'workflow-changed');
  const reviewed = runMerge(['12', '--bootstrap', `${BASE}:${SHA}`], { client, io: capture().io });
  assert.equal(reviewed.blockers[0]?.code, 'security-check-changed');
  assert.deepEqual(calls, []);
});

test('bootstrap rejects top-level settings added or changed after the jobs block', () => {
  const workflow = '.github/workflows/ci.yml';
  for (const [baseSuffix, headSuffix] of [
    ['', '\nenv:\n  NODE_OPTIONS: --require=./hook.js\n'],
    ['', '\ndefaults:\n  run:\n    shell: bash\n'],
    ['\nenv:\n  DEBUG: foo\n', '\nenv:\n  DEBUG: bar\n'],
    ['\nenv:\n  DEBUG: foo\n', ''],
  ]) {
    const { calls, client } = gateClient({
      files: () => [workflow],
      gateChanges: treeGateChanges([treeFile(workflow)], [treeFile(workflow, SHA)]),
      file: (filePath, ref) => filePath === workflow
        ? readRepo(filePath) + (ref === SHA ? headSuffix : baseSuffix)
        : readRepo(filePath),
      jobs: () => assert.fail('Changed workflow-level settings invalidate all checks.'),
    });
    const result = runMerge(['12', '--dry-run', '--bootstrap', `${BASE}:${SHA}`], { client, io: capture().io });
    assert.equal(result.ok, false);
    assert.equal(result.blockers[0]?.code, 'no-unchanged-checks');
    assert.deepEqual(calls, []);
  }
});

test('bootstrap treats CRLF-only ci.yml changes as unchanged', () => {
  const workflow = '.github/workflows/ci.yml';
  const baseCi = readRepo(workflow).replace(/\r?\n/g, '\n');
  const headCi = baseCi.replace(/\n/g, '\r\n');
  const expectedChecks = contract().alwaysChecks.concat(contract().ciChecks);
  let checked = [];
  const { client } = gateClient({
    files: () => [workflow],
    gateChanges: treeGateChanges([treeFile(workflow)], [treeFile(workflow, SHA)]),
    file: (filePath, ref) => filePath === workflow ? (ref === SHA ? headCi : baseCi) : readRepo(filePath),
    jobs: (_headSha, checks) => {
      checked = checks;
      return passingJobs(checks.map((check) => check.name));
    },
  });
  const result = runMerge(['12', '--dry-run', '--bootstrap', `${BASE}:${SHA}`], { client, io: capture().io });
  assert.equal(result.ok, true);
  assert.deepEqual(checked, expectedChecks);
});

test('adding a separate security.yml cannot replace or waive the trusted security job', () => {
  const legacy = '.github/workflows/security.yml';
  const { calls, client } = gateClient({
    files: () => [legacy],
    gateChanges: treeGateChanges([], [treeFile(legacy, SHA)]),
    jobs: () => assert.fail('신뢰 입력이 바뀌면 검사 결과를 조회하면 안 됩니다.'),
  });
  assert.equal(runMerge(['12'], { client, io: capture().io }).blockers[0]?.code, 'ci-inputs-changed');
  const reviewed = runMerge(['12', '--bootstrap', `${BASE}:${SHA}`], { client, io: capture().io });
  assert.equal(reviewed.blockers[0]?.code, 'no-unchanged-checks');
  assert.deepEqual(calls, []);
});

test('a base without an unconditional integrated security job requires manual installation', () => {
  const workflow = '.github/workflows/ci.yml';
  for (const baseSecurity of ['', "  security:\n    if: needs.changes.outputs.code == 'true'\n"]) {
    const { calls, client } = gateClient({
      file: (filePath, ref) => filePath === workflow && ref === BASE
        ? readRepo(filePath).replace(/^  security:\r?\n[\s\S]*?(?=^  lint:)/m, baseSecurity)
        : readRepo(filePath),
      jobs: () => assert.fail('base에 필수 보안 검사가 없으면 결과를 조회하면 안 됩니다.'),
    });
    for (const args of [[], ['--bootstrap', `${BASE}:${SHA}`]]) {
      const result = runMerge(['12', ...args], { client, io: capture().io });
      assert.equal(result.merged, false);
      assert.match(result.blockers[0]?.message, /security.*최초 설치/);
    }
    assert.deepEqual(calls, []);
  }
});

test('a base security job with a renamed display name requires manual installation', () => {
  const workflow = '.github/workflows/ci.yml';
  const { calls, client } = gateClient({
    file: (filePath, ref) => filePath === workflow && ref === BASE
      ? readRepo(filePath).replace(/^  security:\r?\n/m, '  security:\n    name: Security scan\n')
      : readRepo(filePath),
    jobs: () => assert.fail('security 표시 이름이 다르면 검사 결과를 조회하면 안 됩니다.'),
  });
  for (const args of [[], ['--bootstrap', `${BASE}:${SHA}`]]) {
    const result = runMerge(['12', ...args], { client, io: capture().io });
    assert.equal(result.merged, false);
    assert.match(result.blockers[0]?.message, /security.*최초 설치/);
  }
  assert.deepEqual(calls, []);
});

test('ordinary markdown remains eligible with a green Docs job', () => {
  const { calls, client } = gateClient({ gateChanges: treeGateChanges([treeFile('README.md')], [treeFile('README.md', SHA)]) });
  assert.equal(runMerge(['12'], { client, io: capture().io }).merged, true);
  assert.deepEqual(calls, [{ number: 12, sha: SHA }]);
});

test('product code changes merge when required CI checks pass', () => {
  const productOnly = gateClient({
    files: () => [{ filename: 'bridge/server.js' }, { filename: 'extension/sidepanel.js' }],
    gateChanges: treeGateChanges(
      [treeFile('bridge/server.js'), treeFile('extension/sidepanel.js')],
      [treeFile('bridge/server.js', SHA), treeFile('extension/sidepanel.js', SHA)],
    ),
    jobs: passingCiJobs,
    checkRunCount: () => contract().ciChecks.length,
  });
  assert.equal(runMerge(['12'], { client: productOnly.client, io: capture().io }).merged, true);
  assert.deepEqual(productOnly.calls, [{ number: 12, sha: SHA }]);

  const productAndDocs = gateClient({
    files: () => [{ filename: 'bridge/server.js' }, { filename: 'README.md' }],
    gateChanges: treeGateChanges(
      [treeFile('bridge/server.js'), treeFile('README.md')],
      [treeFile('bridge/server.js', SHA), treeFile('README.md', SHA)],
    ),
    jobs: () => [
      ...passingCiJobs(),
      job({ ...contract().docsChecks[0], id: 99, conclusion: 'success', steps: 3, runId: 1 }),
    ],
    checkRunCount: () => contract().alwaysChecks.length + contract().ciChecks.length + contract().docsChecks.length,
  });
  assert.equal(runMerge(['12'], { client: productAndDocs.client, io: capture().io }).merged, true);
  assert.deepEqual(productAndDocs.calls, [{ number: 12, sha: SHA }]);
});

test('uppercase product path variants cannot bypass CI with a green Docs job', () => {
  for (const filename of ['Bridge/server.js', 'EXTENSION/sidepanel.js', 'Bridge/README.md']) {
    const { calls, client } = gateClient({
      files: () => [{ filename }],
      gateChanges: treeGateChanges([treeFile(filename)], [treeFile(filename, SHA)]),
      jobs: () => [job({ ...contract().docsChecks[0], id: 99, conclusion: 'success', steps: 3, runId: 2 })],
      checkRunCount: () => contract().docsChecks.length,
    });
    const normal = runMerge(['12'], { client, io: capture().io });
    assert.equal(normal.ok, false, filename);
    assert.equal(normal.merged, false, filename);
    assert.equal(normal.blockers[0]?.code, 'ci-inputs-changed', filename);
    const reviewed = runMerge(['12', '--bootstrap', `${BASE}:${SHA}`], { client, io: capture().io });
    assert.equal(reviewed.ok, false, filename);
    assert.equal(reviewed.merged, false, filename);
    assert.equal(reviewed.blockers[0]?.code, 'no-unchanged-checks', filename);
    assert.deepEqual(calls, [], filename);
  }
});

function installFiles() {
  return ['scripts/merge-pr.js', 'package.json', 'README.md', '.github/workflows/ci.yml', 'test/test-merge-pr.js'];
}

function installFile(filePath, ref) {
  if (filePath === 'scripts/merge-pr.js' && ref === SHA) return 'export {};';
  if (filePath === 'package.json' && ref === BASE) return packageWithMerge();
  if (filePath === '.github/workflows/ci.yml' && ref === BASE) return ciWithoutMergeTest();
  return readRepo(filePath);
}

function passingCiJobs() {
  return passingJobs(contract().alwaysChecks.concat(contract().ciChecks).map((check) => check.name));
}

test('CI script changes cannot use green jobs as proof, including under bootstrap', () => {
  for (const name of ['test', 'test:chromium', 'lint', 'pretest', 'posttest:chromium', 'prelint', 'prepare',
    'pretest:coverage', 'test:coverage', 'posttest:coverage']) {
    const { calls, client } = gateClient({
      files: () => [{ filename: 'package.json' }],
      file: (filePath, ref) => {
        const source = readRepo(filePath);
        if (filePath !== 'package.json' || ref !== SHA) return source;
        const pkg = JSON.parse(source);
        pkg.scripts[name] = 'node -e "process.exit(0)"';
        return JSON.stringify(pkg);
      },
      jobs: passingCiJobs,
      checkRunCount: () => contract().ciChecks.length,
    });
    const normal = runMerge(['12'], { client, io: capture().io });
    assert.equal(normal.blockers[0].code, 'ci-scripts-changed', name);
    assert.ok(normal.blockers[0].message.includes(`: ${name}.`));
    const reviewed = runMerge(['12', '--bootstrap', `${BASE}:${SHA}`], { client, io: capture().io });
    assert.equal(reviewed.blockers[0].code, 'no-unchanged-checks', name);
    assert.deepEqual(calls, []);
  }
});

test('detached main checker runs bootstrap without loading the worktree or PR HEAD checker', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-pr-cli-'));
  const checker = path.join(dir, 'merge-pr.mjs');
  const marker = path.join(dir, 'pr-checker-ran');
  const prSource = `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'ran');`;
  try {
    fs.writeFileSync(checker, readRepo('scripts/merge-pr.js'));
    const cli = spawnSync(process.execPath, [checker], { cwd: dir, encoding: 'utf8', timeout: 5000 });
    assert.equal(cli.status, 1, cli.stderr);
    assert.match(cli.stderr, /사용법: node merge-pr\.mjs/);
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.writeFileSync(path.join(dir, 'scripts', 'merge-pr.js'), prSource);
    const { runMerge: detachedMerge } = await import(pathToFileURL(checker).href);
    const { calls, client } = gateClient({
      gateChanges: treeGateChanges([treeFile('scripts/merge-pr.js')], [treeFile('scripts/merge-pr.js', SHA)]),
      file: (filePath, ref) => ref === SHA && filePath === 'scripts/merge-pr.js'
        ? prSource
        : readRepo(filePath),
    });
    const result = detachedMerge(['12', '--bootstrap', `${BASE}:${SHA}`], { client, io: capture().io });
    assert.equal(result.blockers[0]?.code, 'no-unchanged-checks');
    assert.deepEqual(calls, []);
    assert.equal(fs.existsSync(marker), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a stale checker stops instead of executing downloaded replacement code', () => {
  const refs = [];
  const { calls, client } = gateClient({
    file(filePath, ref) {
      refs.push(ref);
      return ref === 'main' ? 'process.exit(0);' : readRepo(filePath);
    },
  });
  for (const flags of [[], ['--bootstrap', `${BASE}:${SHA}`]]) {
    const result = runMerge(['12', ...flags], { client, io: capture().io });
    assert.equal(result.blockers[0].code, 'checker-untrusted');
    assert.equal(result.merged, false);
  }
  assert.deepEqual(refs, ['main', 'main']);
  assert.deepEqual(calls, []);
});

test('a gutted head checker and a replaced merge entry do not merge', () => {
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
  const result = runMerge(['12'], { client, io: capture().io });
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

test('a workflow update can merge only through reviewed bootstrap and still requires unchanged checks', () => {
  const allChecks = contract().alwaysChecks.concat(contract().ciChecks, contract().docsChecks);
  const blocked = gateClient({
    files: installFiles,
    gateChanges: treeGateChanges(installFiles().map((filename) => treeFile(filename)), installFiles().map((filename) => treeFile(filename, SHA))),
    file: installFile,
    jobs: () => passingJobs(allChecks.map((check) => check.name)),
    checkRunCount: () => allChecks.length,
  });
  const refused = runMerge(['1501'], { client: blocked.client, io: capture().io });
  assert.equal(refused.ok, false);
  assert.equal(refused.merged, false);
  assert.equal(refused.blockers[0].code, 'workflow-changed');
  assert.ok(refused.blockers.some((blocker) => blocker.code === 'checker-changed'));
  assert.ok(refused.blockers.some((blocker) => blocker.code === 'entry-changed'));
  assert.match(refused.blockers[0].message, new RegExp(`--bootstrap ${BASE}:${SHA}`));
  assert.deepStrictEqual(blocked.calls, []);

  const reviewed = runMerge(['1501', '--bootstrap', `${BASE}:${SHA}`], { client: blocked.client, io: capture().io });
  assert.equal(reviewed.blockers[0]?.code, 'no-unchanged-checks');
  assert.deepEqual(blocked.calls, []);

  const workflow = '.github/workflows/ci.yml';
  const expectedUnchanged = allChecks.filter((check) => check.name !== 'lint');
  for (const [changedJob, expected] of [[job({ name: 'docs' }), true], [job({ name: 'docs', steps: 0 }), false]]) {
    const { calls, client } = gateClient({
      files: () => [workflow, 'README.md'],
      gateChanges: treeGateChanges([treeFile(workflow)], [treeFile(workflow, SHA)]),
      file: (filePath, ref) => filePath === workflow && ref === SHA
        ? readRepo(filePath).replace('npm run lint', 'node --version')
        : readRepo(filePath),
      jobs: (_sha, checks) => {
        assert.deepEqual(checks, expectedUnchanged);
        return expectedUnchanged.map((check, index) => (
          check.name === 'docs'
            ? { ...changedJob, id: index + 1 }
            : job({ name: check.name, workflow: 'CI', id: index + 1, conclusion: 'success', steps: 4, runId: 1 })
        ));
      },
      checkRunCount: () => expectedUnchanged.length,
    });
    const { lines, io } = capture();
    const result = runMerge(['1501', '--bootstrap', `${BASE}:${SHA}`], { client, io });
    assert.equal(result.merged, expected);
    assert.deepEqual(calls, expected ? [{ number: 1501, sha: SHA }] : []);
    if (expected) assert.match(lines.log.join('\n'), /결과로 보지 않습니다: lint/);
    else assert.equal(result.blockers[0]?.code, 'zero-step');
  }

  for (const [label, transform] of [
    ['header', (yaml) => yaml.replace('contents: read', 'contents: write')],
    ['changes job', (yaml) => yaml.replace('echo "docs=$docs"', 'echo "docs=false"')],
  ]) {
    const { calls, client } = gateClient({
      files: () => [workflow, 'README.md'],
      gateChanges: treeGateChanges([treeFile(workflow)], [treeFile(workflow, SHA)]),
      file: (filePath, ref) => filePath === workflow && ref === SHA
        ? transform(readRepo(filePath))
        : readRepo(filePath),
      jobs: () => {
        throw new Error(`${label} 변경 시 잡을 조회하면 안 됩니다.`);
      },
    });
    const result = runMerge(['1501', '--bootstrap', `${BASE}:${SHA}`], { client, io: capture().io });
    assert.equal(result.ok, false, label);
    assert.equal(result.blockers[0]?.code, 'no-unchanged-checks', label);
    assert.deepEqual(calls, [], label);
  }
});

test('bootstrap refuses when every required workflow is changed', () => {
  let jobReads = 0;
  const { calls, client } = gateClient({
    files: () => [...installFiles()],
    file: (filePath, ref) => {
      const source = installFile(filePath, ref);
      if (filePath === '.github/workflows/ci.yml' && ref === SHA) {
        const changed = source.replace(/timeout-minutes: \d+/g, 'timeout-minutes: 11');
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
    checkRunCount: () => contract().alwaysChecks.length + contract().ciChecks.length,
    file: (filePath, ref) => {
      const text = readRepo(filePath);
      if (filePath === '.github/workflows/ci.yml' && ref === SHA) {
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

test('ci.yml changes job diffs from merge-base instead of base tree', () => {
  const ci = readRepo('.github/workflows/ci.yml');
  assert.match(ci, /merge_base="\$\(git merge-base "\$BASE_SHA" "\$HEAD_SHA"\)"/);
  assert.match(ci, /diff --name-only -z --no-renames "\$merge_base" "\$HEAD_SHA"/);
});
