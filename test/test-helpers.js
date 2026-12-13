import { createHash, randomBytes } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const SYSTEM_TMPDIR = os.tmpdir();
const WORKTREE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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

function readLockOwner(ownerFile) {
  try {
    return JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
  } catch {
    return null;
  }
}

async function acquireDirectoryLock(lockDir, { timeoutMs = 60000, staleMs = 120000, heartbeatMs = 10000, pollMs = 25 } = {}) {
  const ownerFile = path.join(lockDir, 'owner.json');
  const token = `${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}`;
  const deadline = Date.now() + timeoutMs;
  let released = false;

  while (true) {
    try {
      fs.mkdirSync(lockDir);
      fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, token }));
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      let owner = null;
      try {
        owner = readLockOwner(ownerFile);
        const stat = fs.statSync(lockDir);
        const ownerDead = owner?.pid && !isLockOwnerAlive(owner.pid);
        const stale = Date.now() - stat.mtimeMs > staleMs;
        if (ownerDead || stale) {
          const currentOwner = readLockOwner(ownerFile);
          if (!owner?.token || !currentOwner?.token || currentOwner.token === owner.token) {
            const staleDir = `${lockDir}.stale-${token}`;
            try {
              fs.renameSync(lockDir, staleDir);
              fs.rmSync(staleDir, { recursive: true, force: true });
            } catch {}
            continue;
          }
        }
      } catch {}
      if (Date.now() >= deadline) {
        const ownerDesc = owner?.pid ? `pid ${owner.pid}` : 'unknown owner';
        throw new Error(`Timed out after ${timeoutMs}ms waiting for lock ${lockDir} (held by ${ownerDesc})`);
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  const heartbeat = setInterval(() => {
    try {
      const now = new Date();
      fs.utimesSync(lockDir, now, now);
    } catch {}
  }, heartbeatMs);
  heartbeat.unref?.();

  const release = () => {
    if (released) return;
    released = true;
    clearInterval(heartbeat);
    process.off('exit', release);
    try {
      const currentOwner = readLockOwner(ownerFile);
      if (currentOwner?.token === token) {
        fs.rmSync(lockDir, { recursive: true, force: true });
      }
    } catch {}
  };
  process.once('exit', release);
  return release;
}

export async function acquireWindowsPsLock(options = {}) {
  if (process.platform !== 'win32') return () => {};
  const lockDir = path.join(SYSTEM_TMPDIR, `agy-win-ps-test-lock-${WORKTREE_LOCK_KEY}`);
  return acquireDirectoryLock(lockDir, {
    timeoutMs: 240000,
    staleMs: 120000,
    heartbeatMs: 15000,
    ...options,
  });
}

export async function withSecretTokenLock(tokenFile, fn, options = {}) {
  const normalized = process.platform === 'win32' ? path.resolve(tokenFile).toLowerCase() : path.resolve(tokenFile);
  const lockKey = createHash('sha256').update(normalized).digest('hex').slice(0, 16);
  const lockDir = path.join(SYSTEM_TMPDIR, `agy-secret-token-lock-${lockKey}`);
  const release = await acquireDirectoryLock(lockDir, {
    timeoutMs: 120000,
    staleMs: 60000,
    heartbeatMs: 10000,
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
