import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isProcessAlive } from './process-tree.js';

const pendingTempDirs = new Set();
export const activeSessionDirs = new Set();

export function cleanupDir(dirPath) {
  if (!dirPath) return false;
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
    pendingTempDirs.delete(dirPath);
    return true;
  } catch {
    pendingTempDirs.add(dirPath);
    return false;
  }
}

export async function cleanupDirAsync(dirPath) {
  if (!dirPath) return false;
  try {
    await fs.promises.rm(dirPath, { recursive: true, force: true });
    pendingTempDirs.delete(dirPath);
    return true;
  } catch {
    pendingTempDirs.add(dirPath);
    return false;
  }
}

export function cleanupStaleDirs() {
  for (const dirPath of Array.from(pendingTempDirs)) {
    if (!activeSessionDirs.has(dirPath)) {
      cleanupDir(dirPath);
    }
  }
  try {
    const tmpRoot = os.tmpdir();
    const entries = fs.readdirSync(tmpRoot);
    for (const entry of entries) {
      if (entry.startsWith('agy-browser-') || entry.startsWith('browser-bridge-grok-')) {
        const fullPath = path.join(tmpRoot, entry);
        if (activeSessionDirs.has(fullPath)) continue;
        const pidFile = path.join(fullPath, '.owner-pid');
        try {
          const pidText = fs.readFileSync(pidFile, 'utf8').trim();
          if (!/^\d+$/.test(pidText)) continue;
          const pid = Number(pidText);
          if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2147483647) continue;
          if (isProcessAlive(pid)) continue;
        } catch (err) {
          if (err.code !== 'ENOENT') {
            console.warn(`Failed to read or parse PID from ${pidFile}:`, err);
            continue;
          }
          try {
            const stat = fs.statSync(fullPath);
            const createdAt = stat.birthtimeMs || stat.mtimeMs;
            if (Date.now() - createdAt < 60_000) continue;
          } catch (statErr) {
            if (statErr.code !== 'ENOENT') console.warn('Failed to stat stale dir:', statErr);
            continue;
          }
        }
        cleanupDir(fullPath);
      }
    }
  } catch (err) {
    console.warn('Failed to cleanup stale dirs:', err);
  }
}

export function retryPendingCleanup() {
  for (const dirPath of Array.from(pendingTempDirs)) {
    if (!activeSessionDirs.has(dirPath)) {
      cleanupDir(dirPath);
    }
  }
}

export async function retryPendingCleanupAsync() {
  const dirs = Array.from(pendingTempDirs).filter((dirPath) => !activeSessionDirs.has(dirPath));
  await Promise.all(dirs.map((dirPath) => cleanupDirAsync(dirPath)));
}

process.once('exit', () => {
  for (const dirPath of Array.from(pendingTempDirs)) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
    } catch (err) {
      console.warn(`Failed to cleanup temp dir on exit ${dirPath}:`, err);
    }
  }
});
