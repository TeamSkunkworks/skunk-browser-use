import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const workflow = readFileSync('.github/workflows/omp-pr-review.yml', 'utf8');
const block = workflow.match(/      - name: Resolve PRs for the completed CI run\n[\s\S]*?          script: \|\n([\s\S]*?)\n\n  review:/);
assert.ok(block);
const script = block[1].split('\n').map((line) => line.slice(12)).join('\n');
const resolve = new (Object.getPrototypeOf(async function () {}).constructor)('context', 'github', 'core', script);

function pr(number, sha = 'abc', options = {}) {
  return { number, state: options.state ?? 'open', draft: options.draft ?? false, head: { sha, repo: { full_name: options.repo ?? 'fork/project' } } };
}

function setup(prs, eventName = 'workflow_run') {
  const notices = [];
  const context = {
    eventName,
    repo: { owner: 'upstream', repo: 'project' },
    payload: {
      workflow_run: { head_sha: 'abc', head_branch: 'feature', head_repository: { full_name: 'fork/project', owner: { login: 'fork' } }, pull_requests: [] },
      inputs: { pr_number: '7' },
    },
  };
  const github = {
    rest: { pulls: { list() {}, get: async () => ({ data: prs[0] }) } },
    paginate: async (_method, params) => {
      assert.equal(params.head, 'fork:feature');
      return prs;
    },
  };
  return { context, github, core: { notice: (message) => notices.push(message) }, notices };
}

test('포크 CI의 PR 연결이 비어도 저장소와 커밋이 일치하는 모든 PR을 찾는다', async () => {
  const env = setup([pr(1), pr(2), pr(3, 'old'), pr(4, 'abc', { repo: 'other/project' }), pr(5, 'abc', { draft: true })]);
  assert.deepEqual(await resolve(env.context, env.github, env.core), [{ number: 1, head: 'abc' }, { number: 2, head: 'abc' }]);
});

test('오래된 커밋이나 드래프트만 남으면 알림을 남기고 건너뛴다', async () => {
  const env = setup([pr(1, 'new'), pr(2, 'abc', { draft: true })]);
  assert.deepEqual(await resolve(env.context, env.github, env.core), []);
  assert.equal(env.notices.length, 1);
});

test('수동 실행은 현재 열린 PR의 커밋을 고정한다', async () => {
  const env = setup([pr(7, 'current')], 'workflow_dispatch');
  assert.deepEqual(await resolve(env.context, env.github, env.core), [{ number: 7, head: 'current' }]);
  env.context.payload.inputs.pr_number = '7x';
  await assert.rejects(resolve(env.context, env.github, env.core), /positive integer/);
});

test('CI 실행의 출처가 불명확하면 실패한다', async () => {
  const env = setup([]);
  delete env.context.payload.workflow_run.head_repository;
  await assert.rejects(resolve(env.context, env.github, env.core), /missing head repository/);
});

test('CI 헤드 브랜치나 커밋이 없으면 실패한다', async () => {
  for (const field of ['head_branch', 'head_sha']) {
    const env = setup([]);
    delete env.context.payload.workflow_run[field];
    await assert.rejects(resolve(env.context, env.github, env.core), /missing head repository/);
  }
});

test('소유자 로그인이 없어도 전체 저장소 이름으로 포크 PR을 찾는다', async () => {
  const env = setup([pr(1)]);
  delete env.context.payload.workflow_run.head_repository.owner;
  assert.deepEqual(await resolve(env.context, env.github, env.core), [{ number: 1, head: 'abc' }]);
});

test('수동 실행에서 닫혔거나 드래프트인 PR을 건너뛴다', async () => {
  for (const options of [{ state: 'closed' }, { draft: true }]) {
    const env = setup([pr(7, 'current', options)], 'workflow_dispatch');
    assert.deepEqual(await resolve(env.context, env.github, env.core), []);
    assert.match(env.notices[0], /requested PR/);
  }
});

const publishBlock = workflow.match(/      - name: Publish review as a single PR comment\n[\s\S]*?          script: \|\n([\s\S]*)$/);
assert.ok(publishBlock);
const publishScript = publishBlock[1].trimEnd().split('\n').map((line) => line.slice(12)).join('\n');
const publish = new (Object.getPrototypeOf(async function () {}).constructor)('context', 'github', 'core', 'process', 'require', publishScript);

async function publishWith(current) {
  const actions = [];
  const context = { repo: { owner: 'upstream', repo: 'project' } };
  const github = {
    rest: {
      pulls: { get: async () => ({ data: current }) },
      issues: { listComments() {}, updateComment: async () => actions.push('update'), createComment: async () => actions.push('create') },
    },
    paginate: async () => [],
  };
  const core = { notice: () => actions.push('skip') };
  const process = { env: { REVIEW_FILE: 'review.md', PR_NUMBER: '7', REVIEWED_HEAD: 'head', REVIEWED_BASE: 'base' } };
  const require = () => ({ readFileSync: () => 'review' });
  await publish(context, github, core, process, require);
  return actions;
}

test('게시 직전에 PR이 바뀌거나 닫히면 댓글을 남기지 않는다', async () => {
  for (const current of [
    { state: 'open', draft: false, head: { sha: 'new' }, base: { sha: 'base' } },
    { state: 'closed', draft: false, head: { sha: 'head' }, base: { sha: 'base' } },
    { state: 'open', draft: true, head: { sha: 'head' }, base: { sha: 'base' } },
    { state: 'open', draft: false, head: { sha: 'head' }, base: { sha: 'new' } },
  ]) assert.deepEqual(await publishWith(current), ['skip']);
});

test('게시 직전 PR이 일치하면 리뷰 댓글을 남긴다', async () => {
  assert.deepEqual(await publishWith({ state: 'open', draft: false, head: { sha: 'head' }, base: { sha: 'base' } }), ['create']);
});
