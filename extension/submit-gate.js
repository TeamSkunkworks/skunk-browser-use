export function createSubmitGate() {
  let locked = false;
  return {
    tryEnter() {
      if (locked) return false;
      locked = true;
      return true;
    },
    leave() {
      locked = false;
    },
  };
}

export function evaluateSubmitPrerequisites({
  runActive = false,
  isLoopRunning = false,
  submitGate = null,
  goal = '',
  isConnected = false,
  agyState = {},
} = {}) {
  if (runActive || isLoopRunning || (submitGate && !submitGate.tryEnter())) {
    return { ok: false, reason: 'busy' };
  }
  if (!goal) {
    submitGate?.leave();
    return { ok: false, reason: 'empty_goal' };
  }
  if (!isConnected) {
    submitGate?.leave();
    return { ok: false, reason: 'bridge_offline' };
  }
  if (!agyState?.installed || !agyState?.loggedIn) {
    submitGate?.leave();
    return { ok: false, reason: 'agy_not_ready' };
  }
  return { ok: true };
}
