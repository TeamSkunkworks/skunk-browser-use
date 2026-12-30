import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import timersPromises from 'node:timers/promises';
import { toMillis } from '../extension/schedule/scheduler.js';

const SYSTEM_TMPDIR = os.tmpdir();
const WORKTREE_ROOT = path.resolve(import.meta.dirname, '..');
const WORKTREE_LOCK_KEY = createHash('sha256')
  .update(process.platform === 'win32' ? WORKTREE_ROOT.toLowerCase() : WORKTREE_ROOT)
  .digest('hex')
  .slice(0, 12);

let scratchTmpDir = null;

function isLockOwnerAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function removeLockEntry(remove, target) {
  try {
    remove(target);
  } catch (err) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST', 'EBUSY', 'EPERM', 'EACCES'].includes(err.code)) throw err;
  }
}

async function acquireDirectoryLock(lockDir, { timeoutMs, pollMs = 25 }) {
  const owner = `${process.pid}-${randomBytes(8).toString('hex')}`;
  const candidate = fs.mkdtempSync(`${lockDir}.pending-`);
  const deadline = performance.now() + timeoutMs;
  try {
    fs.writeFileSync(path.join(candidate, owner), '');
    for (;;) {
      try {
        fs.renameSync(candidate, lockDir);
        break;
      } catch (err) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err;
      }

      let entries;
      try {
        entries = fs.readdirSync(lockDir);
      } catch (err) {
        if (!['ENOENT', 'EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
      }
      const entry = entries?.[0];
      const pid = Number(entry?.match(/^(\d+)-[a-f0-9]{16}$/)?.[1]);
      if (pid && !isLockOwnerAlive(pid)) {
        removeLockEntry(fs.unlinkSync, path.join(lockDir, entry));
        removeLockEntry(fs.rmdirSync, lockDir);
      } else if (entries?.length === 0) {
        removeLockEntry(fs.rmdirSync, lockDir);
      }

      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        throw new Error(`Timed out after ${timeoutMs}ms waiting for lock ${lockDir} (held by ${pid ? `pid ${pid}` : 'unknown owner'})`);
      }
      await timersPromises.setTimeout(Math.min(pollMs, remaining));
    }
  } finally {
    fs.rmSync(candidate, { recursive: true, force: true });
  }

  const release = () => {
    process.off('exit', release);
    removeLockEntry(fs.unlinkSync, path.join(lockDir, owner));
    removeLockEntry(fs.rmdirSync, lockDir);
  };
  process.once('exit', release);
  return release;
}

export async function acquireWindowsPsLock(options = {}) {
  if (process.platform !== 'win32') return () => {};
  const lockDir = path.join(SYSTEM_TMPDIR, `agy-win-ps-test-lock-${WORKTREE_LOCK_KEY}`);
  return acquireDirectoryLock(lockDir, {
    timeoutMs: 600000,
    ...options,
  });
}

export async function withSecretTokenLock(tokenFile, fn, options = {}) {
  const normalized = process.platform === 'win32' ? path.resolve(tokenFile).toLowerCase() : path.resolve(tokenFile);
  const lockKey = createHash('sha256').update(normalized).digest('hex').slice(0, 16);
  const lockDir = path.join(SYSTEM_TMPDIR, `agy-secret-token-lock-${lockKey}`);
  const release = await acquireDirectoryLock(lockDir, {
    timeoutMs: 120000,
    ...options,
  });
  try {
    return await fn();
  } finally {
    release();
  }
}

export function isolateTempDir() {
  if (scratchTmpDir) return scratchTmpDir;
  scratchTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-test-'));
  process.env.TEMP = scratchTmpDir;
  process.env.TMP = scratchTmpDir;
  process.env.TMPDIR = scratchTmpDir;
  const dir = scratchTmpDir;
  process.on('exit', () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  });
  return scratchTmpDir;
}

export function ensureMockAgy() {
  isolateTempDir();
  if (process.env.AGY_TEST_USE_REAL_AGY === '1') return;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-agy-'));
  const mockAgy = path.join(tmpDir, process.platform === 'win32' ? 'agy.cmd' : 'agy');
  if (process.platform === 'win32') {
    fs.writeFileSync(mockAgy, '@echo off\r\nif "%~1"=="models" echo gemini-3.8-flash-low Gemini 3.8 Flash (Low)\r\n');
  } else {
    fs.writeFileSync(mockAgy, '#!/usr/bin/env node\nif (process.argv[2] === "models") { console.log("gemini-3.8-flash-low Gemini 3.8 Flash (Low)"); }\n');
    fs.chmodSync(mockAgy, 0o755);
  }
  process.env.AGY_PATH = mockAgy;
}

export function wsAuth(token) {
  return ['agy-bridge', `agy-auth.${Buffer.from(token).toString('base64url')}`];
}

export async function markShortcutExecutedForTest(scheduler, shortcutId, now = new Date()) {
  return scheduler.withShortcutLock(async () => {
    const list = await scheduler.readShortcutsBody(now);
    const item = list.find((s) => s.id === shortcutId);
    if (!item || !item.schedule) {
      throw new Error(`Scheduled shortcut not found: ${shortcutId}`);
    }

    item.schedule.lastRunTimestamp = toMillis(now);
    if (item.schedule.type === 'once') item.schedule.enabled = false;
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      await chrome.storage.local.set({ savedShortcuts: list });
    }
  });
}
