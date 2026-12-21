import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const CHROME_PATHS = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);

export async function findChrome(candidates = CHROME_PATHS, loadPlaywright = () => import('playwright')) {
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (found) return found;
  try {
    const { chromium } = await loadPlaywright();
    const executablePath = chromium.executablePath();
    if (executablePath && fs.existsSync(executablePath)) return executablePath;
  } catch {}
  throw new Error('Chrome or Edge not found; set CHROME_PATH');
}

export async function startChrome({ executable, profileRoot = os.tmpdir(), timeoutMs = 20000 } = {}) {
  const chromePath = executable ?? await findChrome();
  const profile = fs.mkdtempSync(path.join(profileRoot, 'agy-observation-'));
  let proc;
  let closed;
  let started = false;
  const close = async (requestShutdown) => {
    try {
      if (proc) {
        try {
          if (requestShutdown?.()) {
            await Promise.race([closed, delay(2000, undefined, { ref: false })]);
          }
        } finally {
          proc.kill();
          await closed;
        }
      }
    } finally {
      await fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  };

  try {
    proc = spawn(chromePath, [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      'about:blank',
    ], { stdio: 'ignore' });
    closed = new Promise((resolve) => proc.once('close', resolve));
    let spawnError;
    proc.once('error', (error) => { spawnError = error; });

    const portFile = path.join(profile, 'DevToolsActivePort');
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (spawnError) throw spawnError;
      const port = await fs.promises.readFile(portFile, 'utf8').catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return '';
      });
      const [number, endpoint] = port.trim().split(/\r?\n/);
      if (number && endpoint) {
        started = true;
        return { close, url: `ws://127.0.0.1:${number}${endpoint}` };
      }
      await delay(Math.min(100, Math.max(0, deadline - Date.now())));
    }
    throw new Error('Chrome did not expose a DevTools port');
  } finally {
    if (!started) await close();
  }
}

