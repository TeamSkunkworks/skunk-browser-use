import fs from 'fs';
import os from 'os';
import path from 'path';
import { findAgyPath } from '../bridge/agy-client.js';

export function ensureMockAgy() {
  if (process.env.AGY_PATH && fs.existsSync(process.env.AGY_PATH)) return;
  const currentPath = findAgyPath();
  if (currentPath && currentPath !== 'agy' && fs.existsSync(currentPath)) return;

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
