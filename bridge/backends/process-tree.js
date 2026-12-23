import { spawn } from 'node:child_process';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { appendBoundedText, STDERR_LIMIT } from './cli-output-limits.js';

const TASKKILL_TIMEOUT_MS = 5000;
const PROCESS_GONE_TIMEOUT_MS = 1000;
const WINDOWS_PROCESS_LIST_TIMEOUT_MS = 10000;
const WINDOWS_PROCESS_LIST_MAX_BYTES = 1024 * 1024;

function isValidPid(pid) {
  return Number.isInteger(pid) && pid > 0;
}

function hasExited(proc) {
  return typeof proc === 'object' && (proc.exitCode != null || proc.signalCode != null);
}

function taskkillPath() {
  const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  return path.join(systemRoot, 'System32', 'taskkill.exe');
}

function powershellPath() {
  const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  return path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function taskkillTree(pid) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(taskkillPath(), ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: TASKKILL_TIMEOUT_MS,
      });
    } catch {
      resolve(null);
      return;
    }
    let finished = false;
    const finish = (code) => {
      if (finished) return;
      finished = true;
      resolve(code);
    };
    child.on('error', () => finish(null));
    child.on('exit', (code) => finish(code));
  });
}

export function isProcessAlive(pid) {
  if (!isValidPid(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export async function waitForProcessGone(pid, timeoutMs = PROCESS_GONE_TIMEOUT_MS) {
  if (!isValidPid(pid)) return false;
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (!isProcessAlive(pid)) return true;
    if (Date.now() >= deadline) return false;
    await delay(25);
  }
}

async function taskkillConfirmed(pid) {
  const code = await taskkillTree(pid);
  if (code === 128) return true;
  return waitForProcessGone(pid);
}

function firstLine(text) {
  return String(text ?? '').trim().split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? '';
}

const WINDOWS_PROCESS_LIST_SENTINEL = '__BRIDGE_WIN32_PROCESS_END__';
const WINDOWS_PROCESS_SENTINEL_OVERLAP = WINDOWS_PROCESS_LIST_SENTINEL.length - 1;
const WINDOWS_PROCESS_WORKER_IDLE_MS = 15000;
const WINDOWS_PROCESS_LIST_COMMAND = [
  'while (($line = [Console]::In.ReadLine()) -ne $null) {',
  '  try {',
  '    Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate -ErrorAction Stop | ForEach-Object { if ($null -ne $_.CreationDate) { "$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.Name)`t$($_.CreationDate.ToString(\'o\'))" } };',
  `    [Console]::Out.WriteLine('${WINDOWS_PROCESS_LIST_SENTINEL}')`,
  '  } catch {',
  '    [Console]::Error.WriteLine($_.Exception.Message);',
  '    exit 1',
  '  }',
  '}',
].join(' ');

let windowsProcessWorker = null;
let windowsProcessQueue = Promise.resolve();
let windowsProcessExitHookRegistered = false;

function parseWindowsProcessLines(output) {
  const processes = [];
  for (const line of output.split(/\r?\n/)) {
    const [pidText, parentPidText, name, creationDate] = line.split('\t');
    const pid = Number(pidText);
    const parentPid = Number(parentPidText);
    if (!isValidPid(pid) || !Number.isInteger(parentPid) || parentPid < 0 || !name || !creationDate) continue;
    processes.push({ pid, parentPid, name, creationDate });
  }
  return processes.length > 0 ? processes : null;
}

function disposeWindowsProcessWorker(worker, kill = false) {
  if (!worker) return;
  clearTimeout(worker.idleTimer);
  worker.idleTimer = null;
  if (windowsProcessWorker === worker) windowsProcessWorker = null;
  if (kill) {
    try { worker.child.kill(); } catch {}
  } else {
    try { worker.child.stdin?.end?.(); } catch {}
  }
}

function ensureWindowsProcessWorker() {
  if (windowsProcessWorker && !windowsProcessWorker.closed) return windowsProcessWorker;
  let child;
  try {
    child = spawn(powershellPath(), [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      WINDOWS_PROCESS_LIST_COMMAND,
    ], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    console.warn(`[Bridge] Windows process listing failed: ${err?.message || String(err)}`);
    return null;
  }
  if (!windowsProcessExitHookRegistered) {
    windowsProcessExitHookRegistered = true;
    process.once('exit', () => disposeWindowsProcessWorker(windowsProcessWorker, true));
  }
  const setWorkerRef = (ref) => {
    const fn = ref ? 'ref' : 'unref';
    child[fn]?.();
    child.stdin?.[fn]?.();
    child.stdout?.[fn]?.();
    child.stderr?.[fn]?.();
  };
  setWorkerRef(false);
  child.stdin?.on?.('error', () => {});
  const worker = {
    child,
    closed: false,
    idleTimer: null,
    active: null,
    setRef: setWorkerRef,
  };
  const failActive = (reason) => {
    const req = worker.active;
    if (!req) return;
    worker.active = null;
    clearTimeout(req.timer);
    worker.setRef(false);
    const stderrLine = firstLine(req.stderrOutput);
    const detail = [reason, stderrLine].filter(Boolean).join(': ');
    console.warn(`[Bridge] Windows process listing failed${detail ? `: ${detail}` : ''}`);
    req.resolve(null);
  };
  const armIdle = () => {
    worker.setRef(false);
    clearTimeout(worker.idleTimer);
    worker.idleTimer = setTimeout(() => {
      if (!worker.active) disposeWindowsProcessWorker(worker, false);
    }, WINDOWS_PROCESS_WORKER_IDLE_MS);
    worker.idleTimer.unref?.();
  };
  child.stdout?.setEncoding?.('utf8');
  child.stdout?.on('data', (chunk) => {
    const req = worker.active;
    if (!req) return;
    const incoming = String(chunk);
    req.outputBytes += Buffer.byteLength(incoming);
    if (req.outputBytes > WINDOWS_PROCESS_LIST_MAX_BYTES) {
      failActive(`output exceeded ${WINDOWS_PROCESS_LIST_MAX_BYTES}`);
      disposeWindowsProcessWorker(worker, true);
      return;
    }
    const tail = req.outputTail;
    const boundaryIndex = tail
      ? (tail + incoming.slice(0, WINDOWS_PROCESS_SENTINEL_OVERLAP)).indexOf(WINDOWS_PROCESS_LIST_SENTINEL)
      : -1;
    const chunkIndex = boundaryIndex < 0 ? incoming.indexOf(WINDOWS_PROCESS_LIST_SENTINEL) : -1;
    req.output.push(incoming);
    if (boundaryIndex < 0 && chunkIndex < 0) {
      req.outputTail = (incoming.length < WINDOWS_PROCESS_SENTINEL_OVERLAP ? tail + incoming : incoming)
        .slice(-WINDOWS_PROCESS_SENTINEL_OVERLAP);
      return;
    }
    const output = req.output.join('');
    const sentinelIndex = boundaryIndex < 0 ? chunkIndex : boundaryIndex - tail.length;
    const payload = output.slice(0, output.length - incoming.length + sentinelIndex);
    worker.active = null;
    clearTimeout(req.timer);
    armIdle();
    req.resolve(parseWindowsProcessLines(payload));
  });
  child.stderr?.setEncoding?.('utf8');
  child.stderr?.on('data', (chunk) => {
    const req = worker.active;
    if (req) req.stderrOutput = appendBoundedText(req.stderrOutput, chunk, STDERR_LIMIT);
  });
  child.on('error', (err) => {
    worker.closed = true;
    disposeWindowsProcessWorker(worker, false);
    failActive(err?.message || String(err));
  });
  child.on('close', (code, signal) => {
    worker.closed = true;
    disposeWindowsProcessWorker(worker, false);
    const req = worker.active;
    if (!req) return;
    if (code !== 0) {
      const terminated = signal ? ` (${signal})` : '';
      failActive(`PowerShell exited with code ${code ?? 'unknown'}${terminated}`);
      return;
    }
    failActive('PowerShell exited before completing process listing');
  });
  windowsProcessWorker = worker;
  return worker;
}

export function listWindowsProcesses(timeoutMs = WINDOWS_PROCESS_LIST_TIMEOUT_MS) {
  if (process.platform !== 'win32') return Promise.resolve(null);
  const budgetMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : WINDOWS_PROCESS_LIST_TIMEOUT_MS;
  const deadline = Date.now() + budgetMs;
  return new Promise((resolve) => {
    let settled = false;
    let cancelled = false;
    let queueTimer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(queueTimer);
      resolve(value);
    };
    queueTimer = setTimeout(() => {
      cancelled = true;
      console.warn('[Bridge] Windows process listing failed: timed out waiting for process listing');
      finish(null);
    }, budgetMs);
    const execute = () => new Promise((done) => {
      clearTimeout(queueTimer);
      const remaining = deadline - Date.now();
      if (cancelled || settled || remaining <= 0) {
        if (!settled) {
          console.warn('[Bridge] Windows process listing failed: timed out waiting for process listing');
          finish(null);
        }
        done();
        return;
      }
      const worker = ensureWindowsProcessWorker();
      if (!worker) {
        finish(null);
        done();
        return;
      }
      clearTimeout(worker.idleTimer);
      const req = {
        output: [],
        outputBytes: 0,
        outputTail: '',
        stderrOutput: '',
        timer: null,
        resolve: (value) => {
          finish(value);
          done();
        },
      };
      worker.active = req;
      worker.setRef(true);
      req.timer = setTimeout(() => {
        if (worker.active !== req) return;
        worker.active = null;
        worker.setRef(false);
        disposeWindowsProcessWorker(worker, true);
        const stderrLine = firstLine(req.stderrOutput);
        const detail = ['PowerShell exited with code unknown (SIGTERM)', stderrLine].filter(Boolean).join(': ');
        console.warn(`[Bridge] Windows process listing failed${detail ? `: ${detail}` : ''}`);
        req.resolve(null);
      }, remaining);
      try {
        worker.child.stdin?.write?.('list\n');
      } catch (err) {
        if (worker.active === req) {
          worker.active = null;
          clearTimeout(req.timer);
          worker.setRef(false);
          disposeWindowsProcessWorker(worker, true);
          console.warn(`[Bridge] Windows process listing failed: ${err?.message || String(err)}`);
          req.resolve(null);
        }
      }
    });
    const turn = windowsProcessQueue.then(execute, execute);
    windowsProcessQueue = turn.then(() => {}, () => {});
  });
}

const PROCESS_TREE_INFRASTRUCTURE_NAMES = new Set(['conhost.exe', 'openconsole.exe']);
const CREATED_BEFORE_SPAWN_TOLERANCE_MS = 1000;

function processTreeDescendants(processes, rootPid, spawnedAt) {
  const byParent = new Map();
  for (const proc of processes) {
    const children = byParent.get(proc.parentPid) ?? [];
    children.push(proc);
    byParent.set(proc.parentPid, children);
  }

  const descendants = [];
  const seen = new Set([rootPid]);
  const queue = [rootPid];
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    for (const proc of byParent.get(queue[cursor]) ?? []) {
      if (seen.has(proc.pid)) continue;
      if (Number.isFinite(spawnedAt)) {
        const createdAt = Date.parse(proc.creationDate);
        if (Number.isFinite(createdAt) && createdAt < spawnedAt - CREATED_BEFORE_SPAWN_TOLERANCE_MS) continue;
      }
      seen.add(proc.pid);
      descendants.push(proc);
      queue.push(proc.pid);
    }
  }
  return descendants;
}

export async function killWindowsProcessDescendants(rootPid, spawnedAt) {
  if (process.platform !== 'win32' || !isValidPid(rootPid)) return false;

  const processes = await listWindowsProcesses();
  if (!processes || processes.some((proc) => proc.pid === rootPid)) return false;
  const targets = processTreeDescendants(processes, rootPid, spawnedAt)
    .filter((proc) => !PROCESS_TREE_INFRASTRUCTURE_NAMES.has(proc.name.toLowerCase()));
  if (targets.length === 0) return true;

  const kills = await Promise.all(targets.map((proc) => taskkillConfirmed(proc.pid)));
  return kills.every(Boolean);
}

export function killProcessTree(proc, signal) {
  if (!proc) return;
  const pid = typeof proc === 'number' ? proc : proc.pid;
  const killRoot = () => {
    if (typeof proc.kill === 'function') {
      try {
        proc.kill(signal);
      } catch {}
    } else if (isValidPid(pid)) {
      try {
        process.kill(pid, signal || 'SIGTERM');
      } catch {}
    }
  };
  if (process.platform === 'win32' && isValidPid(pid) && !hasExited(proc)) {
    return taskkillTree(pid).then(async (code) => {
      killRoot();
      if (code === 128) return true;
      return waitForProcessGone(pid);
    });
  }
  killRoot();
}
