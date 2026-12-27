import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { killProcessTree, killWindowsProcessDescendants } from './process-tree.js';

const groups = new WeakMap();
const GRACE_MS = 500;
const FORCE_WAIT_MS = 1500;
export const CLI_GROUP_STOP_TIMEOUT_MS = GRACE_MS + FORCE_WAIT_MS;
export const CLI_PROCESS_ENV = Object.freeze([
  'PATH', 'PATHEXT', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
  'HOMEDRIVE', 'HOMEPATH', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
]);
const CLI_PROCESS_ENV_SET = new Set(CLI_PROCESS_ENV);

export function isCliProcessEnv(name) {
  return CLI_PROCESS_ENV_SET.has(name);
}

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
  if (!group.stopping) {
    const stopping = stopGroup(group).catch((err) => {
      if (group.stopping === stopping) group.stopping = null;
      throw err;
    });
    group.stopping = stopping;
  }
  return group.stopping;
}

export const cliGroupCleanup = { stop: stopCliGroup };

function reapWindowsCliDescendants(proc, spawnedAt) {
  return killWindowsProcessDescendants(proc.pid, spawnedAt).then((stopped) => {
    if (!stopped) throw cleanupError();
  });
}

export function reapCliProcessTree(proc, spawnedAt) {
  return cliGroupCleanup.stop(proc) ??
    (process.platform === 'win32' && proc.pid ? reapWindowsCliDescendants(proc, spawnedAt) : undefined);
}

export async function stopUnmanagedCliProcessTree(proc, spawnedAt, { signal, waitForClose } = {}) {
  if (proc.exitCode == null && proc.signalCode == null && await killProcessTree(proc, signal) === false) {
    throw cleanupError();
  }
  if (waitForClose) await waitForClose();
  if (process.platform === 'win32' && proc.pid) await reapWindowsCliDescendants(proc, spawnedAt);
}

export async function waitForCliClose(exited, timeoutMs) {
  let timer;
  const closed = await Promise.race([
    exited.then(() => true),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
  if (!closed) throw cleanupError();
}
