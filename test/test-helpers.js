import fs from 'fs';
import os from 'os';
import path from 'path';

let scratchTmpDir = null;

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
    } catch (_) {}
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

export function guardUnfinishedRun(name) {
  let finished = false;
  process.on('exit', (code) => {
    if (code === 0 && !finished) {
      console.error(`\n❌ ${name} did not finish: an awaited promise never settled`);
      process.exitCode = 1;
    }
  });
  return () => {
    finished = true;
  };
}

export function wsAuth(token) {
  return ['agy-bridge', `agy-auth.${Buffer.from(token).toString('base64url')}`];
}
