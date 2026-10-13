import path from 'path';

const REQUIRED_TASK_FIELDS = ['id', 'goal', 'start', 'check'];

export function parseTasks(raw) {
  const list = Array.isArray(raw?.tasks) ? raw.tasks : null;
  if (!list || list.length === 0) {
    throw new Error('tasks file must contain a non-empty "tasks" array');
  }
  const ids = new Set();
  return list.map((task, index) => {
    for (const field of REQUIRED_TASK_FIELDS) {
      if (typeof task?.[field] !== 'string' || task[field].trim() === '') {
        throw new Error(`tasks[${index}].${field} must be a non-empty string`);
      }
    }
    if (ids.has(task.id)) {
      throw new Error(`duplicate task id "${task.id}"`);
    }
    ids.add(task.id);
    const start = path.posix.normalize(task.start.replaceAll('\\', '/'));
    if (path.posix.isAbsolute(start) || start === '..' || start.startsWith('../')) {
      throw new Error(`tasks[${index}].start must stay inside the fixtures directory: "${task.start}"`);
    }
    return { id: task.id, goal: task.goal, start, check: task.check };
  });
}

export function selectTasks(tasks, onlyIds) {
  if (!onlyIds || onlyIds.length === 0) return tasks;
  const known = new Set(tasks.map((task) => task.id));
  const unknown = onlyIds.filter((id) => !known.has(id));
  if (unknown.length > 0) {
    throw new Error(`unknown task id(s): ${unknown.join(', ')}`);
  }
  return tasks.filter((task) => onlyIds.includes(task.id));
}

export function buildTaskResult({ task, run, check, durationMs }) {
  const status = run.error ? 'error' : check.passed ? 'pass' : 'fail';
  return {
    id: task.id,
    goal: task.goal,
    start: task.start,
    check: task.check,
    status,
    checkPassed: check.passed,
    checkError: check.error || '',
    agent: { success: Boolean(run.success), reason: run.reason || '', message: run.message || '' },
    actions: Array.isArray(run.actions) ? run.actions : [],
    metrics: run.metrics || null,
    durationMs,
    error: run.error || '',
  };
}

export function summarizeResults(results) {
  const total = results.length;
  const count = (predicate) => results.filter(predicate).length;
  const passed = count((result) => result.status === 'pass');
  const measured = results.filter((result) => result.metrics);
  const sumMetric = (key) => measured.reduce((acc, result) => acc + (result.metrics[key] || 0), 0);
  return {
    total,
    passed,
    failed: count((result) => result.status === 'fail'),
    errored: count((result) => result.status === 'error'),
    passRate: total === 0 ? 0 : passed / total,
    agentClaimedButFailed: count((result) => result.agent?.success === true && result.status !== 'pass'),
    meanSteps: measured.length === 0 ? 0 : sumMetric('steps') / measured.length,
    totalDurationMs: results.reduce((acc, result) => acc + (result.durationMs || 0), 0),
    totalTokens: sumMetric('totalTokens'),
  };
}
