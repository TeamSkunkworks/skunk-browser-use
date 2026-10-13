import assert from 'assert';
import { buildTaskResult, parseTasks, selectTasks, summarizeResults } from '../benchmark/lib.js';

const validTask = { id: 'click', goal: 'press ok', start: 'click.html', check: 'true' };

function testParseTasks() {
  console.log('\n[TEST] benchmark tasks parse and reject malformed entries...');
  assert.deepStrictEqual(parseTasks({ tasks: [validTask] }), [validTask]);
  assert.deepStrictEqual(parseTasks({ tasks: [{ ...validTask, start: 'sub\\page.html' }] })[0].start, 'sub/page.html');
  assert.throws(() => parseTasks({}), /non-empty "tasks" array/);
  assert.throws(() => parseTasks({ tasks: [] }), /non-empty "tasks" array/);
  assert.throws(() => parseTasks({ tasks: [{ ...validTask, check: '  ' }] }), /tasks\[0\]\.check must be a non-empty string/);
  assert.throws(() => parseTasks({ tasks: [validTask, { ...validTask, goal: 'again' }] }), /duplicate task id "click"/);
  assert.throws(() => parseTasks({ tasks: [{ ...validTask, start: '../secret.html' }] }), /must stay inside the fixtures directory/);
  assert.throws(() => parseTasks({ tasks: [{ ...validTask, start: '/etc/passwd' }] }), /must stay inside the fixtures directory/);
  console.log('  ✓ valid tasks pass, malformed or escaping entries throw');
}

function testSelectTasks() {
  console.log('\n[TEST] --only selects known task ids and rejects unknown ones...');
  const tasks = [validTask, { ...validTask, id: 'form' }];
  assert.deepStrictEqual(selectTasks(tasks, null), tasks);
  assert.deepStrictEqual(selectTasks(tasks, ['form']).map((task) => task.id), ['form']);
  assert.throws(() => selectTasks(tasks, ['form', 'nope']), /unknown task id\(s\): nope/);
  console.log('  ✓ selection keeps file order and reports unknown ids');
}

function testBuildTaskResult() {
  console.log('\n[TEST] task status comes from the page check, not the agent claim...');
  const metrics = { steps: 3, totalTokens: 900 };
  const pass = buildTaskResult({
    task: validTask,
    run: { success: true, message: 'done', actions: ['click', 'done'], metrics },
    check: { passed: true, error: '' },
    durationMs: 1200,
  });
  assert.strictEqual(pass.status, 'pass');
  assert.strictEqual(pass.agent.success, true);

  const falseSuccess = buildTaskResult({
    task: validTask,
    run: { success: true, actions: ['done'], metrics },
    check: { passed: false, error: '' },
    durationMs: 800,
  });
  assert.strictEqual(falseSuccess.status, 'fail');
  assert.strictEqual(falseSuccess.agent.success, true);

  const errored = buildTaskResult({
    task: validTask,
    run: { success: false, error: 'bridge closed', metrics: null },
    check: { passed: true, error: '' },
    durationMs: 50,
  });
  assert.strictEqual(errored.status, 'error', 'a run error wins even if the page check passes');
  assert.strictEqual(errored.error, 'bridge closed');
  assert.deepStrictEqual(errored.actions, []);
  console.log('  ✓ pass/fail follow the check; run errors are reported as error');
}

function testSummarizeResults() {
  console.log('\n[TEST] summary counts statuses and flags agent false successes...');
  const results = [
    { status: 'pass', agent: { success: true }, durationMs: 1000, metrics: { steps: 2, totalTokens: 100 } },
    { status: 'fail', agent: { success: true }, durationMs: 3000, metrics: { steps: 4, totalTokens: 300 } },
    { status: 'fail', agent: { success: false }, durationMs: 2000, metrics: { steps: 6, totalTokens: 200 } },
    { status: 'error', agent: { success: false }, durationMs: 500, metrics: null },
  ];
  const summary = summarizeResults(results);
  assert.strictEqual(summary.total, 4);
  assert.strictEqual(summary.passed, 1);
  assert.strictEqual(summary.failed, 2);
  assert.strictEqual(summary.errored, 1);
  assert.strictEqual(summary.passRate, 0.25);
  assert.strictEqual(summary.agentClaimedButFailed, 1);
  assert.strictEqual(summary.meanSteps, 4);
  assert.strictEqual(summary.totalDurationMs, 6500);
  assert.strictEqual(summary.totalTokens, 600);

  const empty = summarizeResults([]);
  assert.strictEqual(empty.passRate, 0);
  assert.strictEqual(empty.meanSteps, 0);
  console.log('  ✓ counts, pass rate, false-success count, and empty input are correct');
}

testParseTasks();
testSelectTasks();
testBuildTaskResult();
testSummarizeResults();
console.log('\n✅ benchmark lib tests passed');
