const LATE_RUN_TTL_MS = 30_000;
const LATE_RUN_LIMIT = 16;

export function createLateRunUsageRouter({ activeRun, now = () => performance.now() }) {
  const completedRuns = new Map();

  function remove(runId) {
    const entry = completedRuns.get(runId);
    if (!entry) return;
    clearTimeout(entry.timer);
    completedRuns.delete(runId);
  }

  return {
    remember(runId, record) {
      remove(runId);
      if (completedRuns.size === LATE_RUN_LIMIT) remove(completedRuns.keys().next().value);
      completedRuns.set(runId, {
        record,
        expiresAt: now() + LATE_RUN_TTL_MS,
        timer: setTimeout(() => remove(runId), LATE_RUN_TTL_MS),
      });
    },
    record({ runId, usage, step, queryId }) {
      if (!runId) return;
      const live = activeRun();
      if (live?.runId === runId) {
        live.recordLateUsage(usage, step, queryId);
        return;
      }
      const completed = completedRuns.get(runId);
      if (!completed) return;
      if (completed.expiresAt <= now()) remove(runId);
      else completed.record(usage, step, queryId);
    },
    clear() {
      for (const entry of completedRuns.values()) clearTimeout(entry.timer);
      completedRuns.clear();
    },
  };
}
