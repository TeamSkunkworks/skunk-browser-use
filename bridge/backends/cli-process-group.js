import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const groups = new WeakMap();
const GRACE_MS = 500;
const FORCE_WAIT_MS = 1500;
export const CLI_GROUP_STOP_TIMEOUT_MS = GRACE_MS + FORCE_WAIT_MS;

function signalGroup(group, signal) {
  if (!group.pid) return false;
  try {
    process.kill(-group.pid, signal);
    return true;
  } catch (err) {
    if (err.code !== 'ESRCH') throw err;
    group.pid = null;
    return false;
  }
}

export function spawnCliProcess(command, args, options) {
  if (process.platform === 'win32') return spawn(command, args, options);
  const proc = spawn(command, args, { ...options, detached: true });
  if (proc.pid) {
    const group = { pid: proc.pid, stopping: null };
    groups.set(proc, group);
    proc.once('exit', () => {
      try { signalGroup(group, 0); } catch {}
    });
  }
  return proc;
}

async function waitForGroupExit(group, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  while (signalGroup(group, 0)) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return false;
    await delay(Math.min(25, remaining));
  }
  return true;
}

async function stopGroup(group) {
  try {
    if (!signalGroup(group, 'SIGTERM') || await waitForGroupExit(group, GRACE_MS)) return;
    if (!signalGroup(group, 'SIGKILL') || await waitForGroupExit(group, FORCE_WAIT_MS)) return;
  } catch (cause) {
    throw cleanupError(cause);
  }
  throw cleanupError();
}

export function cleanupError(cause) {
  return Object.assign(new Error('CLI process exit could not be confirmed.', { cause }), { code: 'cliCleanupFailed' });
}

export function stopCliGroup(proc) {
  const group = groups.get(proc);
  if (!group) return;
  return group.stopping ??= stopGroup(group);
}

export const cliGroupCleanup = { stop: stopCliGroup };
